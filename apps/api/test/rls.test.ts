// Tenant RLS mechanism (src/db/client.ts, scripts/apply-rls.ts; DECISIONS.md D7). Needs a database
// with `bun run db:rls` applied and at least one org with devices: DATABASE_URL=... bun test test/rls.test.ts
import { expect, test } from "bun:test";
import { count, sql } from "drizzle-orm";
import { bindTenant, boundTenant, db, ownerDb, requestScope } from "../src/db/client";
import { devices } from "../src/db/schema";
import { organization } from "../src/db/auth/schema";

const [org] = await ownerDb.select({ id: organization.id }).from(organization).limit(1);
const [{ n: total }] = await ownerDb.select({ n: count() }).from(devices);
const [{ n: own }] = await ownerDb.select({ n: count() }).from(devices).where(sql`${devices.organization_id} = ${org!.id}`);
const OTHER = "01900000-0000-7000-8000-000000000000"; // an org id with no rows

test("unbound request = owner pool (sees every org)", async () => {
  const [{ n }] = await requestScope(() => db.select({ n: count() }).from(devices));
  expect(n).toBe(total);
});

test("bound request sees only its org, even with no WHERE", async () => {
  const [{ n }] = await requestScope(async () => {
    await bindTenant(org!.id);
    return db.select({ n: count() }).from(devices);
  });
  expect(n).toBe(own);
});

test("bound to an empty org sees nothing; child tables follow their parent", async () => {
  const r = await requestScope(async () => {
    await bindTenant(OTHER);
    const [d] = await db.select({ n: count() }).from(devices);
    const [c] = await db.execute<{ n: number }>(sql`select count(*)::int as n from public.device_credentials`);
    return [d!.n, c!.n];
  });
  expect(r).toEqual([0, 0]);
});

test("writes into another org are rejected (WITH CHECK)", async () => {
  const p = requestScope(async () => {
    await bindTenant(OTHER);
    await db.execute(sql`update public.devices set device_model = device_model where organization_id = ${org!.id}`); // 0 rows, invisible
    await db.execute(sql`insert into projects.org_apps (organization_id, app_slug) values (${org!.id}, 'query')`);
  });
  const err = await p.then(() => null, (e: { cause?: Error }) => e);
  expect(String(err?.cause?.message ?? err)).toMatch(/row-level security/);
});

test("a request can't switch orgs; the connection returns to the pool clean", async () => {
  const p = requestScope(async () => {
    await bindTenant(org!.id);
    await bindTenant(OTHER);
  });
  expect(p).rejects.toThrow(/already bound/);
  await p.catch(() => {});
  // Exhaust-and-check: every pooled connection is back to the owner role with no app.org.
  const rows = await Promise.all(
    Array.from({ length: 25 }, () => ownerDb.execute<{ u: string; o: string | null }>(sql`select current_user as u, nullif(current_setting('app.org', true), '') as o`)),
  );
  for (const [r] of rows) expect([r!.u, r!.o]).toEqual(["iot", null]);
  expect(boundTenant()).toBeUndefined();
});

test("transactions work on the bound connection", async () => {
  const n = await requestScope(async () => {
    await bindTenant(org!.id);
    return db.transaction(async (tx) => (await tx.select({ n: count() }).from(devices))[0]!.n);
  });
  expect(n).toBe(own);
});

// Regression for Bun 1.3.14's ReservedSQL.begin() leaking the failed callback's rejection (see
// src/db/client.ts withManualTransactions). The other Bun bug (prepare: false) only reproduces in
// the running server -- see the note on the pool in src/db/client.ts.
test("a failing transaction rolls back, nested savepoints work, and nothing escapes unhandled", async () => {
  const stray: unknown[] = [];
  const onStray = (e: unknown) => stray.push(e);
  process.on("unhandledRejection", onStray);
  try {
    const err = await requestScope(async () => {
      await bindTenant(org!.id);
      return db
        .transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          await tx.execute(sql`select 1/0`);
        })
        .then(() => null, (e) => e);
    });
    expect(err).not.toBeNull();
    const kept = await requestScope(async () => {
      await bindTenant(org!.id);
      return db.transaction(async (tx) => {
        await tx.transaction(async (inner) => inner.execute(sql`select 1`));
        await tx.transaction(async (inner) => inner.execute(sql`select 1/0`)).catch(() => {});
        const [r] = await tx.execute<{ ok: number }>(sql`select 1 as ok`); // outer tx still usable
        return r!.ok;
      });
    });
    expect(kept).toBe(1);
    await Bun.sleep(100);
    expect(stray).toEqual([]);
  } finally {
    process.off("unhandledRejection", onStray);
  }
});
