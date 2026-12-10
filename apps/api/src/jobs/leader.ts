// Background jobs (alert evaluation, scheduled reports) must run on exactly one API replica.
// Leadership = holding a Postgres session-level advisory lock on a dedicated connection: whoever
// gets it runs the jobs; if that replica dies its connection closes, the lock is released, and the
// next replica's retry (every 30s) takes over. JOBS_ENABLED=false opts a replica out entirely.
import { reserveOwnerConnection } from "../db/client";
import { gaugeFn, jobDuration, jobRuns } from "../lib/metrics";

const LOCK_KEY = 0x7a63385f6a6f6273n; // "zc8_jobs"
type Job = { name: string; everyMs: number; run: () => Promise<void> };

const jobs: Job[] = [];
let leader = false;

export const isJobLeader = () => leader;
gaugeFn("zc8_jobs_leader", "1 on the replica that runs the background jobs.", () => (leader ? 1 : 0));

export function registerJob(job: Job) {
  jobs.push(job);
}

async function acquire(): Promise<boolean> {
  try {
    const conn = await reserveOwnerConnection();
    const [row] = await conn`select pg_try_advisory_lock(${LOCK_KEY.toString()}::bigint) as ok`;
    if (row?.ok) {
      // Keep the connection (and with it the lock) for the life of the process; detect loss.
      const ping = setInterval(async () => {
        try {
          await conn`select 1`;
        } catch {
          clearInterval(ping);
          leader = false;
          console.warn("[jobs] lost the leader connection; will try to re-acquire");
        }
      }, 30_000);
      return true;
    }
    conn.release();
  } catch (err) {
    console.warn("[jobs] leader election failed:", (err as Error).message);
  }
  return false;
}

export function startJobs() {
  if (process.env.JOBS_ENABLED === "false") return;
  const timers = new Map<string, number>();
  const tick = async () => {
    if (!leader) {
      leader = await acquire();
      if (leader) console.log(`[jobs] this replica runs background jobs: ${jobs.map((j) => j.name).join(", ")}`);
    }
    if (!leader) return;
    const now = Date.now();
    for (const job of jobs) {
      if ((timers.get(job.name) ?? 0) > now) continue;
      timers.set(job.name, now + job.everyMs);
      const t0 = performance.now();
      job
        .run()
        .then(() => jobRuns.inc({ job: job.name, result: "ok" }))
        .catch((err) => {
          jobRuns.inc({ job: job.name, result: "error" });
          console.error(`[jobs] ${job.name} failed:`, err);
        })
        .finally(() => jobDuration.observe({ job: job.name }, (performance.now() - t0) / 1000));
    }
  };
  void tick();
  setInterval(tick, 15_000);
}
