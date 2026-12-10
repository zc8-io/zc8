// Postgres row-level security for every tenant table (apps/docs/src/content/docs/engineering/decisions.md D7). Idempotent:
// run it after every migration (`bun run db:rls`); the API refuses to start in production when a
// tenant table is missing its policy (src/db/rls-check.ts), so a new table can't silently skip it.
//
// Model:
//   zc8_tenant   NOLOGIN role, granted to the API's DATABASE_URL user. It owns nothing, so RLS
//                applies to it. The API switches to it per request (SET ROLE + app.org) as soon as
//                the request's org is known -- src/db/client.ts bindTenant.
//   owner (iot)  owns the tables, so RLS doesn't apply: migrations, seed scripts, the Go services
//                (parser, nats-auth, upload -- platform-wide by design), and the API's deliberate
//                cross-org reads (ownerDb: auth, the access guard, the platform console).
//
// Policies:
//   tables with organization_id -- organization_id = app.org
//   tables without it whose foreign key points at a protected table (recursively: committee
//     events -> committees, playlist items -> playlists, transport configs -> services, ...) --
//     EXISTS (the parent row), which the parent's own policy filters
//   not protected: auth.* (Better Auth: sessions, users, the org/member tables the guard itself
//     reads), the platform catalog (vendors/models/sensor types/providers/plans), billing, and the
//     listed exclusions below.
// app.org unset under zc8_tenant -> nothing visible (fail closed).
//
// Creating the role and granting it needs CREATEROLE: RLS_ADMIN_DATABASE_URL (a superuser/
// CREATEROLE connection) when the role doesn't exist yet; everything else runs as DATABASE_URL.
import { SQL } from "bun";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");
const owner = new SQL(url);

const ROLE = "zc8_tenant";
const SKIP_SCHEMAS = ["auth", "billing", "drizzle", "information_schema", "pg_catalog", "pg_toast"];
// No org, and reached before the org is known: a TV's pairing row exists before any display does.
const EXCLUDE = new Set(["kiosk.player_pairings", "settings.platform"]);
const pgArray = (xs: string[]) => `{${xs.join(",")}}`; // Bun binds JS arrays as text here

const [me] = await owner`select current_user as u`;
const user = me.u as string;

const [role] = await owner`select 1 from pg_roles where rolname = ${ROLE}`;
const [member] = await owner`select pg_has_role(current_user, ${ROLE}, 'MEMBER') as ok`.catch(() => [{ ok: false }]);
if (!role || !member?.ok) {
  // The owner itself when it may create roles (a fresh single-node install: the database's own
  // superuser, deploy/node), else a separate CREATEROLE connection given once.
  const [can] = await owner`select rolcreaterole or rolsuper as ok from pg_roles where rolname = current_user`;
  const adminUrl = process.env.RLS_ADMIN_DATABASE_URL || (can?.ok ? url : undefined);
  if (!adminUrl) throw new Error(`role ${ROLE} missing or not granted to ${user}: set RLS_ADMIN_DATABASE_URL (CREATEROLE) once`);
  const admin = new SQL(adminUrl);
  if (!role) await admin.unsafe(`create role ${ROLE} nologin noinherit`);
  await admin.unsafe(`grant ${ROLE} to "${user.replaceAll('"', '""')}"`);
  await admin.close();
  console.log(`role ${ROLE} ready, granted to ${user}`);
}

// Every app schema, auth and billing included (privileges there, no policies).
const schemas = (
  await owner`select nspname from pg_namespace where nspname not like 'pg_%' and nspname not in ('drizzle', 'information_schema') and (pg_get_userbyid(nspowner) = current_user or nspname = 'public')`
).map((r: { nspname: string }) => r.nspname as string);

// Privileges: everything the API does today, now and for tables created later by this owner.
for (const s of schemas) {
  const q = `"${s}"`;
  await owner.unsafe(`grant usage on schema ${q} to ${ROLE}`);
  await owner.unsafe(`grant select, insert, update, delete on all tables in schema ${q} to ${ROLE}`);
  await owner.unsafe(`grant usage, select on all sequences in schema ${q} to ${ROLE}`);
  await owner.unsafe(`alter default privileges in schema ${q} grant select, insert, update, delete on tables to ${ROLE}`);
  await owner.unsafe(`alter default privileges in schema ${q} grant usage, select on sequences to ${ROLE}`);
}

// Owner-only tables: the tenant role gets no access at all (D61: the platform's own settings --
// SMTP, NATS keys, the auth secret -- are read only through ownerDb by the API itself).
// transport.influx_*: InfluxDB admin tokens open every database of an instance (D79).
const OWNER_ONLY = ["settings.platform", "transport.influx_instances", "transport.influx_databases", "sites.releases"];
for (const t of OWNER_ONLY) {
  const [schema, name] = t.split(".");
  const [exists] = await owner`select 1 from information_schema.tables where table_schema = ${schema} and table_name = ${name}`;
  if (exists) await owner.unsafe(`revoke all on "${schema}"."${name}" from ${ROLE}`);
}

type Tbl = { schema: string; name: string };
const key = (t: Tbl) => `${t.schema}.${t.name}`;
const ident = (t: Tbl) => `"${t.schema}"."${t.name}"`;

const tables: Tbl[] = (
  await owner`
    select table_schema as schema, table_name as name from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema <> all(${pgArray(SKIP_SCHEMAS)}::text[])`
).filter((t: Tbl) => !EXCLUDE.has(key(t)));

const withOrg = new Set<string>(
  (
    await owner`
      select table_schema as schema, table_name as name from information_schema.columns
      where column_name = 'organization_id' and table_schema <> all(${pgArray(SKIP_SCHEMAS)}::text[])`
  ).map((t: Tbl) => key(t)),
);

// Single-column foreign keys: child.col -> parent.refcol.
const fks: { child: string; col: string; parent: string; pschema: string; pname: string; refcol: string; notnull: boolean }[] = await owner`
  select cn.nspname || '.' || c.relname as child, a.attname as col,
         pn.nspname || '.' || p.relname as parent, pn.nspname as pschema, p.relname as pname,
         pa.attname as refcol, a.attnotnull as notnull
  from pg_constraint k
  join pg_class c on c.oid = k.conrelid join pg_namespace cn on cn.oid = c.relnamespace
  join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
  join pg_attribute a on a.attrelid = c.oid and a.attnum = k.conkey[1]
  join pg_attribute pa on pa.attrelid = p.oid and pa.attnum = k.confkey[1]
  where k.contype = 'f' and array_length(k.conkey, 1) = 1`;

const protectedSet = new Set([...withOrg].filter((k) => !EXCLUDE.has(k)));
const childPolicy = new Map<string, string>(); // table -> USING expression
for (let changed = true; changed; ) {
  changed = false;
  for (const t of tables) {
    const k = key(t);
    if (protectedSet.has(k)) continue;
    // Prefer a NOT NULL parent link (a nullable one would hide rows whose link is unset).
    const fk = fks.filter((f) => f.child === k && protectedSet.has(f.parent)).sort((a, b) => Number(b.notnull) - Number(a.notnull))[0];
    if (!fk) continue;
    childPolicy.set(k, `exists (select 1 from "${fk.pschema}"."${fk.pname}" p where p."${fk.refcol}" = "${fk.col}")`);
    protectedSet.add(k);
    changed = true;
  }
}

const ORG = `organization_id = nullif(current_setting('app.org', true), '')::uuid`;
let n = 0;
for (const t of tables) {
  const k = key(t);
  const expr = withOrg.has(k) ? ORG : childPolicy.get(k);
  if (!expr) continue;
  await owner.unsafe(`alter table ${ident(t)} enable row level security`);
  await owner.unsafe(`drop policy if exists tenant_isolation on ${ident(t)}`);
  await owner.unsafe(`create policy tenant_isolation on ${ident(t)} to ${ROLE} using (${expr}) with check (${expr})`);
  console.log(`${withOrg.has(k) ? "org  " : "child"}  ${k}`);
  n++;
}
const open = tables.filter((t) => !protectedSet.has(key(t))).map(key);
console.log(`\n${n} tables under RLS. Not tenant-scoped (platform-wide): ${open.join(", ") || "none"}`);
await owner.close();
