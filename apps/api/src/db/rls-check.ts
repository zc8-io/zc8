// Startup check for tenant RLS (apps/docs/src/content/docs/engineering/decisions.md D7, scripts/apply-rls.ts): the API's DB
// user must be able to SET ROLE zc8_tenant, and every table with organization_id (outside auth/
// billing) must have row security on. Production refuses to start otherwise -- a new tenant table
// added without re-running `bun run db:rls` would be readable across orgs. In development it warns
// and, without the role, disables binding so a fresh local database still serves requests.
import { ownerDb, setTenantBinding, TENANT_ROLE } from "./client";
import { sql } from "drizzle-orm";

export async function assertRls(): Promise<void> {
  const prod = process.env.NODE_ENV === "production";
  const [role] = await ownerDb.execute<{ ok: boolean }>(
    sql`select coalesce((select pg_has_role(current_user, oid, 'MEMBER') from pg_roles where rolname = ${TENANT_ROLE}), false) as ok`,
  );
  const missing = await ownerDb.execute<{ t: string }>(sql`
    select n.nspname || '.' || c.relname as t
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and not c.relrowsecurity
      and n.nspname not in ('auth', 'billing', 'drizzle', 'pg_catalog', 'information_schema')
      and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'organization_id' and not a.attisdropped)`);
  const problems = [
    ...(role?.ok ? [] : [`role ${TENANT_ROLE} missing or not granted to the API's database user`]),
    ...(missing.length ? [`tenant tables without RLS: ${missing.map((r) => r.t).join(", ")}`] : []),
  ];
  if (!problems.length) return;
  const msg = `[rls] ${problems.join("; ")} -- run \`bun run db:rls\` (scripts/apply-rls.ts)`;
  if (prod) throw new Error(msg);
  console.warn(`${msg}. Development: continuing${role?.ok ? "" : " WITHOUT tenant binding"}.`);
  if (!role?.ok) setTenantBinding(false);
}
