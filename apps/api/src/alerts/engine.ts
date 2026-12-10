// The rule state machine (DECISIONS.md D21). evaluate*() produce a value + whether the condition
// holds; apply() turns that into state, events and notifications:
//   ok -> firing      condition met and the cooldown since the last firing has passed: open an
//                     event, email notify_emails, notify recipients in-app
//   firing -> ok      condition no longer met: close the open event
// The ok->firing claim is a conditional UPDATE (state = 'ok'), so two evaluations racing on the
// same rule (a burst of live readings) can't fire it twice.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { member, organization, teamMember } from "../db/auth/schema";
import { devices } from "../db/schema";
import { alertEvents, alertRules, notifications } from "../db/alerts/schema";
import { mailConfigured, sendMail } from "../lib/mail";
import { alertStrings, fill } from "./i18n";
import { webUrl } from "../lib/public-url";
import { alertFirings } from "../lib/metrics";

export type Rule = typeof alertRules.$inferSelect;
// detail: what the value refers to, when a number alone doesn't say it (agent_offline: the players' names).
// group (D58): how many members meet the condition, of how many, and the group's name.
export type Outcome = { value: number | null; met: boolean; change?: boolean; error?: string; detail?: string; group?: { name: string; met: number; total: number } };

const webOrigin = () => webUrl();
const fmt = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(1) : n.toFixed(2)).replace(/\.?0+$/, "");

// Who sees an alert in-app: the org's owners/admins, the rule's author and its team's members.
async function recipients(rule: Rule): Promise<string[]> {
  const ids = new Set<string>();
  const admins = await ownerDb
    .select({ userId: member.userId })
    .from(member)
    .where(and(eq(member.organizationId, rule.organizationId), inArray(member.role, ["owner", "admin"])));
  admins.forEach((a) => ids.add(a.userId));
  if (rule.createdBy) ids.add(rule.createdBy);
  if (rule.teamId) (await ownerDb.select({ userId: teamMember.userId }).from(teamMember).where(eq(teamMember.teamId, rule.teamId))).forEach((m) => ids.add(m.userId));
  return [...ids];
}

export function describe(rule: Rule, o: Outcome) {
  const s = alertStrings(rule.locale);
  if (rule.mode === "agent_offline") return fill(s.agentOffline, { name: rule.name, count: o.value ?? 0, minutes: rule.windowMinutes, names: o.detail || "—" });
  if (rule.mode === "site") return fill(s.site[rule.siteCheck ?? "offline"], { name: rule.name, count: o.value ?? 0, minutes: rule.windowMinutes, threshold: rule.threshold, names: o.detail || "—" });
  const what = rule.aggregate === "last" || rule.mode === "live" ? rule.sensorType : `${rule.aggregate}(${rule.sensorType}, ${rule.windowMinutes} min)`;
  if (o.group)
    return fill(o.change ? s.firingGroupChange : s.firingGroup, { name: rule.name, what, group: o.group.name, met: o.group.met, total: o.group.total, value: o.value === null ? "—" : fmt(o.value), op: rule.operator, threshold: fmt(rule.threshold), window: rule.windowMinutes, names: o.detail || "—" });
  return o.change
    ? fill(s.firingChange, { name: rule.name, what, value: fmt(o.value ?? 0), op: rule.operator, threshold: fmt(rule.threshold), window: rule.windowMinutes })
    : fill(s.firing, { name: rule.name, what, value: o.value === null ? "—" : fmt(o.value), op: rule.operator, threshold: fmt(rule.threshold) });
}

export async function apply(rule: Rule, o: Outcome): Promise<void> {
  const now = new Date();
  // Engine work is cross-org by nature (one job evaluates every org's rules): owner pool, always
  // filtered by the rule's own organization_id.
  await ownerDb
    .update(alertRules)
    .set({ lastValue: o.value, lastEvaluatedAt: now, lastError: o.error ?? null })
    .where(eq(alertRules.id, rule.id));
  if (o.error) return;

  if (o.met && rule.state === "ok") {
    if (rule.lastFiredAt && now.getTime() - rule.lastFiredAt.getTime() < rule.cooldownMinutes * 60_000) return;
    const [claimed] = await ownerDb
      .update(alertRules)
      .set({ state: "firing", lastFiredAt: now })
      .where(and(eq(alertRules.id, rule.id), eq(alertRules.state, "ok")))
      .returning({ id: alertRules.id });
    if (!claimed) return;
    await fire(rule, o, now);
  } else if (!o.met && rule.state === "firing") {
    const [claimed] = await ownerDb
      .update(alertRules)
      .set({ state: "ok" })
      .where(and(eq(alertRules.id, rule.id), eq(alertRules.state, "firing")))
      .returning({ id: alertRules.id });
    if (!claimed) return;
    await ownerDb.update(alertEvents).set({ resolvedAt: now }).where(and(eq(alertEvents.ruleId, rule.id), isNull(alertEvents.resolvedAt)));
  }
}

async function fire(rule: Rule, o: Outcome, now: Date) {
  alertFirings.inc({ mode: rule.mode });
  const s = alertStrings(rule.locale);
  const message = describe(rule, o);
  const [org] = await ownerDb.select({ slug: organization.slug, name: organization.name }).from(organization).where(eq(organization.id, rule.organizationId));
  const [dev] = rule.deviceId ? await ownerDb.select().from(devices).where(eq(devices.id, rule.deviceId)) : [];
  const link = `${webOrigin()}/${org?.slug ?? ""}/alerts?tab=history`;
  const [event] = await ownerDb
    .insert(alertEvents)
    .values({ organizationId: rule.organizationId, ruleId: rule.id, severity: rule.severity, value: o.value, message, startedAt: now, emailedTo: rule.notifyEmails })
    .returning();
  if (rule.notifyInApp) {
    const users = await recipients(rule);
    if (users.length)
      await ownerDb.insert(notifications).values(
        users.map((userId) => ({
          organizationId: rule.organizationId,
          userId,
          eventId: event!.id,
          severity: rule.severity,
          title: rule.name,
          body: message,
          link: `/${org?.slug ?? ""}/alerts?tab=history`,
        })),
      );
  }
  if (rule.notifyEmails.length) {
    const device = dev
      ? `${dev.device_model.toUpperCase()} · ${dev.serial_number ?? dev.dev_eui ?? dev.mac_address ?? dev.id}`
      : o.group
        ? `${s.group}: ${o.group.name} (${o.detail || "—"})`
        : rule.mode === "agent_offline"
        ? `${s.players}: ${o.detail || "—"}`
        : rule.mode === "site"
        ? `${s.sites}: ${o.detail || "—"}`
        : (rule.deviceId ?? "");
    const vars = { severity: s.severity[rule.severity], name: rule.name, org: org?.name ?? "", message, device, time: now.toISOString(), link };
    await sendMail(rule.notifyEmails, fill(s.emailSubject, vars), fill(s.emailBody, vars)).catch((err) =>
      console.error(`[alerts] email for rule ${rule.id} failed:`, (err as Error).message),
    );
  }
  if (rule.action?.kind === "command") await runCommandAction(rule);
  console.log(`[alerts] FIRING ${org?.slug}/${rule.name}: ${message}${mailConfigured() ? "" : " (mail not configured)"}`);
}

// Rule action (DECISIONS.md D33): send a device command through the command engine, as the rule's
// author (checked when the rule was saved). The target must be in the rule's own org.
async function runCommandAction(rule: Rule) {
  const a = rule.action!;
  const [target] = await ownerDb.select().from(devices).where(and(eq(devices.id, a.deviceId), eq(devices.organization_id, rule.organizationId)));
  if (!target) return console.warn(`[alerts] rule ${rule.id}: action device ${a.deviceId} not found in its org`);
  const { runAction } = await import("../lns/engine");
  await runAction(target, { kind: "command", command: a.command, params: a.params }, { userId: rule.createdBy, source: "alert" }).catch((err) =>
    console.error(`[alerts] rule ${rule.id} command ${a.command} failed:`, (err as Error).message),
  );
}
