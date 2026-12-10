// Separate connection from the registry's db/client.ts — CIPA lives in its own database
// (CIPA_DATABASE_URL), same Postgres server, so the two can later be merged into one database
// with zero renames (see apps/api/README.md's "CIPA (Postgres)" section).
//
// Lazy on purpose: CIPA is local-instance-only and CIPA_DATABASE_URL is deliberately absent
// from the Kubernetes deployment's env (see README.md). This module is still imported at
// startup there (src/routes/cipa.ts is always wired into the app), so throwing eagerly at
// import time — like the registry's own db/client.ts correctly does — would crash every
// request, not just CIPA ones. The Proxy defers the missing-env-var check to the first actual
// query, so a k8s-deployed instance with no CIPA_DATABASE_URL starts and serves every other
// route fine; only an actual /cipa or /energy/water/restaurant/reports request 500s.
import { drizzle } from "drizzle-orm/bun-sql";
import * as schema from "./schema";

type CipaDb = ReturnType<typeof drizzle<typeof schema>>;

let instance: CipaDb | undefined;

function getCipaDb(): CipaDb {
  if (!instance) {
    if (!process.env.CIPA_DATABASE_URL) {
      throw new Error("CIPA_DATABASE_URL is required — see .env.example (the CIPA Postgres connection).");
    }
    instance = drizzle(process.env.CIPA_DATABASE_URL, { schema });
  }
  return instance;
}

export const cipaDb: CipaDb = new Proxy({} as CipaDb, {
  get(_target, prop, receiver) {
    return Reflect.get(getCipaDb(), prop, receiver);
  },
});
