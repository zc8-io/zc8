// Evaluating rules against stored history (DECISIONS.md D21). Query rules run every
// check_every_minutes; live rules are evaluated here too (every minute, on their latest reading)
// whenever the NATS live watcher isn't running -- e.g. local dev without NATS -- so they still work,
// just less promptly. Each org's rules run in that org's tenant scope.
import { and, asc, eq, sql } from "drizzle-orm";
import { bindTenant, ownerDb, requestScope } from "../db/client";
import { organization } from "../db/auth/schema";
import { alertRules } from "../db/alerts/schema";
import { players } from "../db/kiosk/schema";
import { sites, releases } from "../db/sites/schema";
import { compareVersions } from "../sites/releases";
import { readSeries, readSensors, type Point } from "../data/series";
import { registerJob } from "../jobs/leader";
import { aggregate, combineMembers, compare, percentChange } from "./evaluate";
import { deviceLabel, groupOf, groupTargets } from "../data/groups";
import { apply, type Outcome, type Rule } from "./engine";
import { liveWatcherRunning } from "./live";

type Stream = { deviceId: string | null; sensorId: string | null };

async function history(orgSlug: string, rule: Rule, start: Date, end: Date, target: Stream = rule): Promise<Point[]> {
  if (!target.deviceId) return [];
  if (target.sensorId) {
    const m = await readSensors(orgSlug, [{ sensorId: target.sensorId, deviceId: target.deviceId, sensorType: rule.sensorType }], start, end);
    return m.get(target.sensorId) ?? [];
  }
  const series = await readSeries(orgSlug, { deviceId: [target.deviceId], sensorType: [rule.sensorType] }, start, end);
  return series.flatMap((s) => s.points).sort((a, b) => a.t - b.t);
}

// One stream's value for the rule: the latest reading (live), the window's aggregate, or its % change.
async function streamValue(orgSlug: string, rule: Rule, now: Date, target: Stream): Promise<number | null> {
  if (rule.mode === "live") return (await history(orgSlug, rule, new Date(now.getTime() - 60 * 60_000), now, target)).at(-1)?.v ?? null;
  const w = rule.windowMinutes * 60_000;
  const current = aggregate(await history(orgSlug, rule, new Date(now.getTime() - w), now, target), rule.aggregate);
  if (rule.compareTo !== "previous_window") return current;
  const previous = aggregate(await history(orgSlug, rule, new Date(now.getTime() - 2 * w), new Date(now.getTime() - w), target), rule.aggregate);
  return current === null ? null : percentChange(current, previous);
}

// A group rule (D58): every member stream, read now; fires when any meets the condition.
const MAX_GROUP_TARGETS = 200;
async function evaluateGroup(rule: Rule, orgSlug: string, now: Date): Promise<Outcome> {
  const g = await groupOf(rule.organizationId, rule.groupId!);
  if (!g) return { value: null, met: false, error: "the rule's group was deleted" };
  const targets = (await groupTargets(rule.organizationId, g)).slice(0, MAX_GROUP_TARGETS);
  const members: { label: string; value: number | null }[] = [];
  for (const tg of targets) members.push({ label: deviceLabel(tg.device), value: await streamValue(orgSlug, rule, now, { deviceId: tg.device.id, sensorId: tg.sensorId }) });
  const c = combineMembers(members, rule.operator, rule.threshold);
  return { value: c.value, met: c.met, detail: c.detail, change: rule.mode === "query" && rule.compareTo === "previous_window", group: { name: g.name, met: c.count, total: targets.length } };
}

// agent_offline (D50): the rule's player -- or every player of its org -- whose agent has been
// silent longer than window_minutes. Players never seen by an agent don't count (no agent yet).
async function offlinePlayers(rule: Rule): Promise<Outcome> {
  const rows = await ownerDb
    .select({ name: players.name })
    .from(players)
    .where(
      and(
        eq(players.organizationId, rule.organizationId),
        rule.playerId ? eq(players.id, rule.playerId) : undefined,
        eq(players.agentState, "offline"),
        sql`${players.agentSeenAt} < now() - make_interval(mins => ${rule.windowMinutes})`,
      ),
    )
    .orderBy(asc(players.name));
  const names = rows.map((r) => r.name);
  return { value: names.length, met: names.length > 0, detail: names.slice(0, 10).join(", ") + (names.length > 10 ? ` +${names.length - 10}` : "") };
}

// site (D84): the rule's site -- or every site of its org -- with the watched problem. Disabled and
// never-enrolled sites don't count.
async function problemSites(rule: Rule): Promise<Outcome> {
  const list = await ownerDb
    .select()
    .from(sites)
    .where(and(eq(sites.organizationId, rule.organizationId), rule.siteId ? eq(sites.id, rule.siteId) : undefined, eq(sites.enabled, true), sql`${sites.publicKey} is not null`))
    .orderBy(asc(sites.name));
  const windowMs = rule.windowMinutes * 60_000;
  const now = Date.now();
  let hit: typeof list = [];
  switch (rule.siteCheck ?? "offline") {
    case "offline":
      hit = list.filter((s) => s.agentState !== "online" && now - (s.lastSeenAt?.getTime() ?? 0) > windowMs);
      break;
    case "backlog":
      hit = list.filter((s) => (s.status?.backlog?.oldestS ?? 0) * 1000 > windowMs);
      break;
    case "disk":
      hit = list.filter((s) => (s.status?.host?.diskPct ?? 0) >= rule.threshold);
      break;
    case "update_failed": {
      const failed = await ownerDb.execute(sql`select distinct site_id from sites.updates where organization_id = ${rule.organizationId} and state in ('failed', 'rolled_back') and finished_at > now() - make_interval(mins => ${rule.windowMinutes})`);
      const ids = new Set((failed as unknown as { site_id: string }[]).map((r) => r.site_id));
      hit = list.filter((s) => ids.has(s.id));
      break;
    }
    case "drift": {
      const rels = (await ownerDb.select({ version: releases.version, channel: releases.channel }).from(releases).where(eq(releases.withdrawn, false))).sort((a, b) => compareVersions(b.version, a.version));
      const latest = { stable: rels.find((r) => r.channel === "stable")?.version, beta: rels[0]?.version };
      hit = list.filter((s) => {
        const l = s.pinnedVersion ?? latest[s.channel];
        return !!l && !!s.agentVersion && compareVersions(l, s.agentVersion) > 0;
      });
      break;
    }
  }
  const names = hit.map((s) => s.name);
  return { value: names.length, met: names.length > 0, detail: names.slice(0, 10).join(", ") + (names.length > 10 ? ` +${names.length - 10}` : "") };
}

// Evaluate one rule now (also the "test" button). Never notifies by itself.
export async function evaluate(rule: Rule, orgSlug: string, now = new Date()): Promise<Outcome> {
  try {
    if (rule.mode === "agent_offline") return await offlinePlayers(rule);
    if (rule.mode === "site") return await problemSites(rule);
    if (rule.groupId) return await evaluateGroup(rule, orgSlug, now);
    if (!rule.deviceId) return { value: null, met: false, error: "the rule has no device or group (its group may have been deleted)" };
    if (rule.mode === "live") {
      const pts = await history(orgSlug, rule, new Date(now.getTime() - 60 * 60_000), now);
      const value = pts.at(-1)?.v ?? null;
      return { value, met: value !== null && compare(value, rule.operator, rule.threshold) };
    }
    const w = rule.windowMinutes * 60_000;
    const current = aggregate(await history(orgSlug, rule, new Date(now.getTime() - w), now), rule.aggregate);
    if (rule.compareTo === "previous_window") {
      const previous = aggregate(await history(orgSlug, rule, new Date(now.getTime() - 2 * w), new Date(now.getTime() - w)), rule.aggregate);
      const change = current === null ? null : percentChange(current, previous);
      return { value: change, met: change !== null && compare(change, rule.operator, rule.threshold), change: true };
    }
    return { value: current, met: current !== null && compare(current, rule.operator, rule.threshold) };
  } catch (err) {
    return { value: null, met: false, error: (err as Error).message };
  }
}

async function runDueRules() {
  const now = Date.now();
  // Cross-org scan for due work (job leader, no request): owner pool, then each org runs RLS-bound.
  const rules = (await ownerDb.select().from(alertRules).where(eq(alertRules.enabled, true))).filter((r) => {
    const last = r.lastEvaluatedAt?.getTime() ?? 0;
    if (r.mode === "query") return now - last >= r.checkEveryMinutes * 60_000;
    if (r.mode === "agent_offline" || r.mode === "site") return now - last >= 60_000;
    return !liveWatcherRunning() && now - last >= 60_000;
  });
  const byOrg = new Map<string, Rule[]>();
  for (const r of rules) byOrg.set(r.organizationId, [...(byOrg.get(r.organizationId) ?? []), r]);
  for (const [orgId, list] of byOrg) {
    const [org] = await ownerDb.select({ slug: organization.slug }).from(organization).where(eq(organization.id, orgId));
    if (!org) continue;
    await requestScope(async () => {
      await bindTenant(orgId);
      for (const rule of list) await apply(rule, await evaluate(rule, org.slug));
    });
  }
}

registerJob({ name: "alert-rules", everyMs: 60_000, run: runDueRules });

// Re-read a rule (state may have changed under the caller).
export async function freshRule(id: string, orgId: string) {
  const [r] = await ownerDb.select().from(alertRules).where(and(eq(alertRules.id, id), eq(alertRules.organizationId, orgId)));
  return r;
}
