// Hot alerts (DECISIONS.md D21): watch NATS KV LAST -- the parser writes every device's newest
// decoded readings there (key {org}.{device}, 32-hex tokens) -- and evaluate the matching live
// rules the moment a reading lands. Needs NATS_URL + NATS_API_CREDS (the "api" user may read KV);
// without them src/alerts/scheduled.ts polls live rules once a minute instead.
//
// Only the job leader watches (one evaluator for the platform). Rules are cached per device and
// refreshed every 30s; a rule's last value is persisted at most once a minute unless its state flips.
import { eq } from "drizzle-orm";
import { KvWatchInclude } from "@nats-io/kv";
import { subjectToken } from "@zc8/types";
import { ownerDb } from "../db/client";
import { alertRules } from "../db/alerts/schema";
import { kvBucket, natsAvailable } from "../lib/nats";
import { isJobLeader, registerJob } from "../jobs/leader";
import { combineMembers, compare } from "./evaluate";
import { deviceLabel, groupOf, groupTargets } from "../data/groups";
import { apply, type Rule } from "./engine";

type LastState = {
  timestamp: string;
  records: { sensor_type: string; sensor_id?: string; value_float?: number; value_int?: number; value_bool?: boolean }[];
};

let running = false;
export const liveWatcherRunning = () => running;

// KV key {org}.{device} -> what to evaluate there: a device rule, or one member stream of a group rule.
type Watch = { rule: Rule; sensorId: string | null; member: { key: string; label: string } | null };
let rulesByKey = new Map<string, Watch[]>();
const lastWrite = new Map<string, number>();
// Group rules (D58): each member stream's latest value (rule id -> member key -> value), and member counts.
const memberValues = new Map<string, Map<string, { label: string; value: number | null }>>();
const groupInfo = new Map<string, { name: string; total: number }>();

async function refreshRules() {
  // Every org's live rules (the watcher serves the whole platform): owner pool.
  const rules = (await ownerDb.select().from(alertRules).where(eq(alertRules.mode, "live"))).filter((x) => x.enabled);
  const next = new Map<string, Watch[]>();
  const add = (org: string, device: string, w: Watch) => {
    const key = `${subjectToken(org)}.${subjectToken(device)}`;
    next.set(key, [...(next.get(key) ?? []), w]);
  };
  for (const r of rules) {
    if (r.groupId) {
      const g = await groupOf(r.organizationId, r.groupId);
      if (!g) continue;
      const targets = await groupTargets(r.organizationId, g);
      groupInfo.set(r.id, { name: g.name, total: targets.length });
      const keep = new Set<string>();
      for (const tg of targets) {
        const member = `${tg.device.id}|${tg.sensorId ?? ""}`;
        keep.add(member);
        add(r.organizationId, tg.device.id, { rule: r, sensorId: tg.sensorId, member: { key: member, label: deviceLabel(tg.device) } });
      }
      // Members that left the group stop counting.
      const vals = memberValues.get(r.id);
      if (vals) for (const k of vals.keys()) if (!keep.has(k)) vals.delete(k);
    } else if (r.deviceId) add(r.organizationId, r.deviceId, { rule: r, sensorId: r.sensorId, member: null });
  }
  rulesByKey = next;
}

const valueOf = (rec: LastState["records"][number]) =>
  rec.value_float ?? rec.value_int ?? (rec.value_bool === undefined ? null : rec.value_bool ? 1 : 0);

async function onEntry(key: string, state: LastState) {
  const watches = rulesByKey.get(key);
  if (!watches) return;
  for (const { rule, sensorId, member } of watches) {
    const rec = state.records.find((r) => r.sensor_type === rule.sensorType && (!sensorId || r.sensor_id === sensorId));
    if (!rec) continue;
    const value = valueOf(rec);
    if (value === null) continue;
    let outcome: { value: number | null; met: boolean; detail?: string; group?: { name: string; met: number; total: number } };
    if (member) {
      const vals = memberValues.get(rule.id) ?? new Map();
      vals.set(member.key, { label: member.label, value });
      memberValues.set(rule.id, vals);
      const c = combineMembers([...vals.values()], rule.operator, rule.threshold);
      const info = groupInfo.get(rule.id);
      outcome = { value: c.value, met: c.met, detail: c.detail, group: { name: info?.name ?? "", met: c.count, total: info?.total ?? vals.size } };
    } else outcome = { value, met: compare(value, rule.operator, rule.threshold) };
    const flips = outcome.met !== (rule.state === "firing");
    if (!flips && Date.now() - (lastWrite.get(rule.id) ?? 0) < 60_000) continue;
    lastWrite.set(rule.id, Date.now());
    await apply(rule, outcome);
    const [fresh] = await ownerDb.select().from(alertRules).where(eq(alertRules.id, rule.id));
    if (fresh) Object.assign(rule, fresh);
  }
}

async function watch() {
  if (running || !natsAvailable() || !isJobLeader()) return;
  running = true;
  try {
    await refreshRules();
    const kv = await kvBucket("LAST");
    const iter = await kv.watch({ key: ">", include: KvWatchInclude.UpdatesOnly });
    console.log("[alerts] live watcher on KV LAST");
    for await (const e of iter) {
      if (e.operation !== "PUT") continue;
      try {
        await onEntry(e.key, e.json<LastState>());
      } catch (err) {
        console.error("[alerts] live evaluation failed:", (err as Error).message);
      }
    }
  } catch (err) {
    console.warn("[alerts] live watcher stopped:", (err as Error).message);
  } finally {
    running = false;
  }
}

registerJob({
  name: "alerts-live",
  everyMs: 30_000,
  run: async () => {
    if (running) await refreshRules();
    else void watch();
  },
});
