// Late readings -> recompute exactly the days they belong to (DECISIONS.md D46). Watches NATS
// JetStream DATA (every decoded message, with its reading time and the SD-card `backfill` flag)
// for the rolled-up meters only -- subject filters data.{org}.*.*.{device}, so high-rate devices
// (CAN, test benches) never reach the API. A message whose reading falls on a closed local day
// marks (meter, day); every few minutes the marked days are recomputed from InfluxDB, a changed
// day is marked revised and browsers re-read it. The nightly recheck of the last 3 days
// (job.ts) stays as the backstop for anything not seen here (restarts, the legacy MQTT path).
//
// An ordered consumer: ephemeral, no acks -- it needs only what the api NATS user already has
// ($JS.API to create it, _INBOX to receive). Runs on the job leader only.
import { subjectToken } from "@zc8/types";
import { bindTenant, requestScope } from "../db/client";
import { isJobLeader, registerJob } from "../jobs/leader";
import { jetstreamClient, natsAvailable } from "../lib/nats";
import { centerPeriod } from "../data/aggregates";
import { localDayKey } from "../reports/period";
import { refreshOrg, rollupOrgs, targets } from "./job";

type Decoded = { org: string; device: string; backfill?: boolean; timestamp: string };

const dashed = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
// orgId -> deviceId -> local days with late readings
const marked = new Map<string, Map<string, Set<string>>>();

// Pure: which (org, device, day) a DATA message marks, if any (test/rollups.test.ts).
export function lateMark(msg: Decoded, today: string): { orgId: string; deviceId: string; day: string } | null {
  const t = Date.parse(msg.timestamp);
  if (!Number.isFinite(t) || !/^[0-9a-f]{32}$/.test(msg.org) || !/^[0-9a-f]{32}$/.test(msg.device)) return null;
  const day = localDayKey(t);
  return day < today ? { orgId: dashed(msg.org), deviceId: dashed(msg.device), day } : null;
}

function mark(m: { orgId: string; deviceId: string; day: string }) {
  const byDevice = marked.get(m.orgId) ?? new Map<string, Set<string>>();
  byDevice.set(m.deviceId, (byDevice.get(m.deviceId) ?? new Set()).add(m.day));
  marked.set(m.orgId, byDevice);
}

let watcher: { key: string; stop: () => void } | null = null;
let lastSeen = 0; // reading-independent: when the watcher last received anything (resume point)

async function subjects(): Promise<string[]> {
  const out: string[] = [];
  for (const [orgId, o] of await rollupOrgs()) {
    await requestScope(async () => {
      await bindTenant(orgId);
      const ids = new Set((await targets({ orgId, orgSlug: o.slug }, o.apps)).flatMap((t) => t.ids));
      for (const id of ids) out.push(`data.${subjectToken(orgId)}.*.*.${subjectToken(id)}`);
    });
  }
  return out.sort();
}

async function startWatcher(filter: string[]) {
  const key = filter.join(",");
  if (watcher?.key === key) return;
  watcher?.stop();
  watcher = null;
  if (!filter.length) return;
  const js = await jetstreamClient();
  // Resume a little before the last message seen (or 10 minutes back on start): a gap here is
  // covered by the nightly recheck anyway.
  const start = new Date((lastSeen || Date.now()) - 10 * 60_000).toISOString();
  const consumer = await js.consumers.get("DATA", { filter_subjects: filter, opt_start_time: start });
  const messages = await consumer.consume();
  watcher = { key, stop: () => void messages.close() };
  console.log(`[rollups] watching DATA for late readings of ${filter.length} meter(s)`);
  void (async () => {
    try {
      for await (const m of messages) {
        lastSeen = Date.now();
        try {
          const hit = lateMark(m.json<Decoded>(), centerPeriod().today);
          if (hit) mark(hit);
        } catch {
          // not a decoded payload
        }
      }
    } catch (err) {
      console.warn("[rollups] DATA watch ended:", (err as Error).message);
    }
    if (watcher?.key === key) watcher = null;
  })();
}

let subjectsAt = 0;
let filter: string[] = [];
async function tick() {
  if (!natsAvailable() || !isJobLeader()) return;
  if (!watcher || Date.now() - subjectsAt > 60 * 60_000) {
    filter = await subjects();
    subjectsAt = Date.now();
  }
  await startWatcher(filter);

  // Recompute what was marked: per org, per day, only the meters that got readings for it.
  if (!marked.size) return;
  const orgs = await rollupOrgs();
  const work = [...marked];
  marked.clear();
  for (const [orgId, byDevice] of work) {
    const o = orgs.get(orgId);
    if (!o) continue;
    const byDay = new Map<string, Set<string>>();
    for (const [dev, days] of byDevice) for (const d of days) byDay.set(d, (byDay.get(d) ?? new Set()).add(dev));
    try {
      await requestScope(async () => {
        await bindTenant(orgId);
        let revised = 0;
        for (const [day, devs] of byDay) revised += await refreshOrg({ orgId, orgSlug: o.slug }, o.apps, day, day, devs);
        console.log(`[rollups] ${o.slug}: late readings on ${byDay.size} day(s), ${revised} revised`);
      });
    } catch (err) {
      // Put the marks back for the next tick.
      for (const [dev, days] of byDevice) for (const day of days) mark({ orgId, deviceId: dev, day });
      console.error(`[rollups] ${o.slug} late recompute failed:`, (err as Error).message);
    }
  }
}

registerJob({ name: "rollups-late", everyMs: 5 * 60_000, run: tick });
