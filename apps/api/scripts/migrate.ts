// Apply every pending migration, then row-level security -- the one command a fresh install or an
// upgrade needs (DECISIONS.md D48). The appliance images run it on start (MIGRATE_ON_START=true,
// apps/api/Dockerfile); on k8s it is a Job / init container before the API rolls out.
//   bun scripts/migrate.ts
// Same migration folders and tracking tables as `drizzle-kit migrate --config drizzle.*.config.ts`
// (each schema keeps its own history), applied in dependency order: auth (organizations, teams),
// registry (devices, assets), projects, then the rest. CIPA's legacy database (CIPA_DATABASE_URL)
// is not touched here.
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { syncVocabulary } from "../src/registry/vocabulary";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const root = join(import.meta.dir, "..");

// out dir -> tracking table, read from the drizzle.*.config.ts files themselves.
type Cfg = { name: string; out: string; table: string };
const configs: Cfg[] = [];
for (const f of readdirSync(root).filter((n) => /^drizzle(\.[a-z]+)?\.config\.ts$/.test(n))) {
  const name = f === "drizzle.config.ts" ? "registry" : f.split(".")[1]!;
  if (name === "cipa") continue;
  const src = await Bun.file(join(root, f)).text();
  const out = /out:\s*"\.\/([^"]+)"/.exec(src)?.[1];
  const table = /table:\s*"([^"]+)"/.exec(src)?.[1] ?? "__drizzle_migrations";
  if (out && existsSync(join(root, out, "meta", "_journal.json"))) configs.push({ name, out, table });
}
const FIRST = ["auth", "registry", "projects"];
configs.sort((a, b) => (FIRST.indexOf(a.name) + 1 || 99) - (FIRST.indexOf(b.name) + 1 || 99) || a.name.localeCompare(b.name));

const client = new SQL(url, { max: 1 });
const db = drizzle({ client });
// Schemas reference each other (projects -> billing.plans, most -> registry devices/assets). Each
// schema's pending migrations run in one transaction, so a schema whose dependency doesn't exist
// yet rolls back cleanly: it waits for the next round, after the others. Stops when a round makes
// no progress (a real error, reported as such).
let pending = configs;
while (pending.length) {
  const waiting: { c: Cfg; err: Error & { cause?: Error } }[] = [];
  for (const c of pending) {
    const t0 = performance.now();
    try {
      await migrate(db, { migrationsFolder: join(root, c.out), migrationsTable: c.table, migrationsSchema: "drizzle" });
      console.log(`[migrate] ${c.name.padEnd(12)} up to date (${Math.round(performance.now() - t0)} ms)`);
    } catch (err) {
      const e = err as Error & { cause?: Error };
      if (!/does not exist/.test(`${e.message} ${e.cause?.message ?? ""}`)) throw err;
      waiting.push({ c, err: e });
    }
  }
  if (waiting.length === pending.length) {
    for (const w of waiting) console.error(`[migrate] ${w.c.name}: ${w.err.cause?.message ?? w.err.message}`);
    throw new Error("migrations can't proceed (missing dependencies above)");
  }
  pending = waiting.map((w) => w.c);
}
// The sensor-type vocabulary with its units (D86): the decoders' definition, kept in step on every run.
const vocab = await syncVocabulary(db);
console.log(`[migrate] sensor types: ${vocab.codes} in the vocabulary, ${vocab.changed} added/updated${vocab.retired.length ? `, no longer emitted: ${vocab.retired.join(", ")}` : ""}`);
await client.close();

// Row-level security for every tenant table (idempotent; production refuses to start without it).
const rls = Bun.spawnSync(["bun", join(root, "scripts", "apply-rls.ts")], { stdout: "inherit", stderr: "inherit", env: process.env });
if (rls.exitCode !== 0) process.exit(rls.exitCode ?? 1);
// A fresh install's first platform admin (ZC8_ADMIN_EMAIL / ZC8_ADMIN_PASSWORD; no-op otherwise).
const first = Bun.spawnSync(["bun", join(root, "scripts", "first-admin.ts")], { stdout: "inherit", stderr: "inherit", env: process.env });
if (first.exitCode !== 0) process.exit(first.exitCode ?? 1);
console.log("[migrate] done");
