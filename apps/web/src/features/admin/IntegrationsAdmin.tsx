import { useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { adminCall, modelSensorsQuery, orgDevicesQuery, orgIntegrationsQuery, type ConfigField, type OrgIntegrations } from "@/lib/admin-api";
import { t } from "@/i18n";
import { AccordionItem } from "@/components/ui/accordion";
import { lnsServersQuery } from "@/lib/lns";
import { pmConnectionsQuery } from "@/lib/pm";
import { ConnectForm, NetworkServers } from "./NetworkServersAdmin";
import { OpenProjectAdmin } from "./OpenProjectAdmin";
import { LakeExportsAdmin } from "./LakeExportsAdmin";
import { influxQuery, InfluxInstancesTab } from "./InfluxAdmin";
import { StorageTab } from "./StorageAdmin";

// Integrations (D83; apps/docs/src/content/docs/apps/administration.md): the external systems zc8 talks to, each group
// independent and with its own "Add" -- network servers (D30/D53), data storage (InfluxDB 3 servers, where each kind of
// data lives, and the InfluxDB read/write services, D79), forwarding (webhooks, MQTT out: each carries its own "what to
// send") and work management (OpenProject, D63). Agents (TV agents, kiosk players, lab PCs) are not integrations: they
// live in Administration > Agents. Secrets are write-only: the API only says whether one is set.

const input = "rounded border bg-background px-2 py-1.5 text-sm";
type Svc = OrgIntegrations["services"][number];
type Source = Svc["sources"][number];
type Act = (fn: () => Promise<unknown>) => void;
const STORAGE_TYPES = ["output.influxdb3", "input.influxdb3"];
const TYPE_LABEL: Record<string, () => string> = {
  "output.influxdb3": () => t("integ.typeLabel.influxWrite"),
  "input.influxdb3": () => t("integ.typeLabel.influxRead"),
  "output.http-push": () => t("integ.typeLabel.webhook"),
  "output.mqtt": () => t("integ.typeLabel.mqttOut"),
};
const typeLabel = (type: string) => TYPE_LABEL[type]?.() ?? type;
const FORWARD_TYPES = ["output.http-push", "output.mqtt"];

export function IntegrationsTab({ org }: { org: string }) {
  const query = useQuery(orgIntegrationsQuery(org));
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["org-admin", org, "integrations"] }),
  });
  const act: Act = (fn) => run.mutate(fn);

  if (query.isPending) return <p className="text-sm text-muted-foreground">{t("integ.loading")}</p>;
  if (query.isError || !query.data) return <p className="text-sm text-destructive">{query.error?.message}</p>;
  const data = query.data;
  const storageSvcs = data.services.filter((s) => STORAGE_TYPES.includes(s.service_type));
  const forwardSvcs = data.services.filter((s) => FORWARD_TYPES.includes(s.service_type));

  return (
    <div className="grid gap-3">
      {error && <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      <AccordionItem title={t("lnsAdmin.title")} meta={<LnsMeta org={org} />} remember={`${org}:integ:lns`}>
        <div className="grid gap-3">
          <LnsConnect org={org} />
          <NetworkServers org={org} />
        </div>
      </AccordionItem>
      <AccordionItem title={t("integ.storage.title")} meta={<InfluxMeta org={org} />} remember={`${org}:integ:storage`}>
        <div className="grid gap-3">
          <p className="text-sm text-muted-foreground">{t("integ.storage.lead")}</p>
          <AccordionItem variant="inner" title={t("influx.title")} remember={`${org}:integ:storage:servers`}>
            <InfluxInstancesTab base={`/api/orgs/${org}/influx/instances`} />
          </AccordionItem>
          <AccordionItem variant="inner" title={t("storage.title")} meta={t("storage.meta")} remember={`${org}:integ:storage:routes`}>
            <StorageTab org={org} />
          </AccordionItem>
          <AccordionItem variant="inner" title={t("integ.storage.services")} meta={t("integ.meta.services", { n: storageSvcs.length, on: storageSvcs.filter((s) => s.is_active).length })} remember={`${org}:integ:storage:services`}>
            <ServiceList org={org} data={data} list={storageSvcs} types={STORAGE_TYPES} act={act} busy={run.isPending} />
          </AccordionItem>
        </div>
      </AccordionItem>
      <AccordionItem title={t("integ.forwarding.title")} meta={t("integ.meta.services", { n: forwardSvcs.length, on: forwardSvcs.filter((s) => s.is_active).length })} remember={`${org}:integ:forwarding`}>
        <div className="grid gap-3">
          <p className="text-sm text-muted-foreground">{t("integ.forwarding.lead")}</p>
          <ServiceList org={org} data={data} list={forwardSvcs} types={FORWARD_TYPES} act={act} busy={run.isPending} />
        </div>
      </AccordionItem>
      <AccordionItem title={t("exports.title")} remember={`${org}:integ:exports`}>
        <LakeExportsAdmin org={org} />
      </AccordionItem>
      <AccordionItem title={t("pm.admin.title")} meta={<PmMeta org={org} />} remember={`${org}:integ:pm`}>
        <OpenProjectAdmin org={org} />
      </AccordionItem>
    </div>
  );
}

// A group's services (each with its configuration and "what to send") and its own "Add".
function ServiceList({ org, data, list, types, act, busy }: { org: string; data: OrgIntegrations; list: Svc[]; types: string[]; act: Act; busy: boolean }) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="grid gap-2">
      {list.length === 0 && <p className="text-sm text-muted-foreground">{t("integ.noServices")}</p>}
      <ul className="divide-y">
        {list.map((s) => (
          <ServiceRow key={s.id} org={org} svc={s} data={data} act={act} busy={busy} />
        ))}
      </ul>
      <div>
        <Button size="sm" variant="outline" onClick={() => setAdding(!adding)}>
          {adding ? t("common.close") : t("integ.add")}
        </Button>
      </div>
      {adding && <NewService org={org} data={data} types={types} act={act} busy={busy} onDone={() => setAdding(false)} />}
    </div>
  );
}

// Network servers have their own connection form (D30, D53).
function LnsConnect({ org }: { org: string }) {
  const [provider, setProvider] = useState<"chirpstackv4" | "thingpark" | null>(null);
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setProvider(provider === "chirpstackv4" ? null : "chirpstackv4")}>{t("integ.connectChirpstack")}</Button>
        <Button size="sm" variant="outline" onClick={() => setProvider(provider === "thingpark" ? null : "thingpark")}>{t("integ.connectThingpark")}</Button>
      </div>
      {provider && <ConnectForm key={provider} org={org} provider={provider} onDone={() => setProvider(null)} />}
    </div>
  );
}

// Closed-header summaries: each reads the same query its section uses (shared cache).
function LnsMeta({ org }: { org: string }) {
  const q = useQuery(lnsServersQuery(org));
  if (!q.data) return null;
  const failing = q.data.filter((s) => s.lastError).length;
  return <>{t("integ.meta.lns", { n: q.data.length })}{failing > 0 && <span className="text-destructive"> · {t("integ.meta.failing", { n: failing })}</span>}</>;
}
function InfluxMeta({ org }: { org: string }) {
  const q = useQuery(influxQuery(`/api/orgs/${org}/influx/instances`));
  if (!q.data) return null;
  const down = q.data.instances.filter((i) => i.ok === false).length;
  return <>{t("integ.meta.influx", { n: q.data.instances.length, dbs: q.data.instances.reduce((n, i) => n + i.databases.length, 0) })}{down > 0 && <span className="text-destructive"> · {t("integ.meta.failing", { n: down })}</span>}</>;
}
function PmMeta({ org }: { org: string }) {
  const q = useQuery(pmConnectionsQuery(org));
  if (!q.data) return null;
  return <>{t("integ.meta.pm", { n: q.data.connections.length })}</>;
}

// D79 step 3: an InfluxDB service on a registered server (Integrations > InfluxDB 3) picks server › database;
// the API fills in the address and token. "Typed address" keeps the old fields.
const INFLUX_TYPES = new Set(["input.influxdb3", "output.influxdb3"]);
const LINKED_FIELDS = new Set(["host", "port", "use_tls", "token", "database"]);

function InfluxLinkPicker({ org, instanceId, database, onChange }: { org: string; instanceId: string; database: string; onChange: (instanceId: string, database: string) => void }) {
  const q = useQuery(influxQuery(`/api/orgs/${org}/influx/instances`));
  const list = (q.data?.instances ?? []).filter((i) => i.databases.length > 0);
  const inst = list.find((i) => i.id === instanceId);
  return (
    <div className="flex flex-wrap items-center gap-2 sm:col-span-3">
      <select className={input} value={instanceId} onChange={(e) => onChange(e.target.value, "")} aria-label={t("integ.influxServer")}>
        <option value="">{t("integ.influxTyped")}</option>
        {list.map((i) => (
          <option key={i.id} value={i.id}>{i.name}{i.shared ? ` (${t("influx.shared")})` : ""}</option>
        ))}
      </select>
      {instanceId && (
        <select required className={input} value={database} onChange={(e) => onChange(instanceId, e.target.value)} aria-label={t("influx.col.database")}>
          <option value="">{t("integ.influxPickDb")}</option>
          {(inst?.databases ?? []).map((d) => (
            <option key={d.name} value={d.name}>{d.name}{d.retention ? ` · ${d.retention}` : ""}{d.dataClass ? ` · ${t(`influx.class.${d.dataClass}`)}` : ""}</option>
          ))}
        </select>
      )}
      {q.isSuccess && list.length === 0 && <span className="text-xs text-muted-foreground">{t("integ.influxNone")}</span>}
    </div>
  );
}

// Typed input for one config field. Secrets: empty = unchanged (edit) / unset (create).
function FieldInput({ field, value, onChange, secretSet }: { field: ConfigField; value: unknown; onChange: (v: unknown) => void; secretSet?: boolean }) {
  const label = (
    <span className="text-xs text-muted-foreground">
      {field.name}
      {field.required && " *"}
    </span>
  );
  if (field.kind === "boolean")
    return (
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={Boolean(value ?? field.default)} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
    );
  return (
    <label className="flex flex-col gap-1">
      {label}
      {field.kind === "json" ? (
        <textarea
          rows={2}
          className={`${input} font-mono text-xs`}
          defaultValue={JSON.stringify(value ?? field.default ?? null)}
          onBlur={(e) => {
            try {
              onChange(JSON.parse(e.target.value || "null"));
            } catch {
              /* keep last valid value */
            }
          }}
        />
      ) : (
        <input
          className={input}
          type={field.kind === "number" ? "number" : field.kind === "secret" ? "password" : "text"}
          required={field.required}
          autoComplete={field.kind === "secret" ? "new-password" : "off"}
          placeholder={field.kind === "secret" ? (secretSet ? t("integ.secretSet") : t("integ.secretUnset")) : field.default != null ? String(field.default) : ""}
          value={field.kind === "secret" ? String(value ?? "") : String(value ?? "")}
          onChange={(e) => onChange(field.kind === "number" ? (e.target.value === "" ? undefined : Number(e.target.value)) : e.target.value)}
        />
      )}
    </label>
  );
}

function NewService({ org, data, types, act, busy, onDone }: { org: string; data: OrgIntegrations; types: string[]; act: Act; busy: boolean; onDone: () => void }) {
  const [type, setType] = useState(types[0] ?? "");
  const [name, setName] = useState("");
  const [provider, setProvider] = useState("");
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const spec = data.types.find((tm) => tm.type === type);
  return (
    <form
      className="flex flex-col gap-3 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        const cfg = Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined && v !== ""));
        act(async () => {
          await adminCall("POST", `/api/orgs/${org}/services`, { name, service_type: type, ...(provider ? { provider_id: provider } : {}), config: cfg });
          setName("");
          setConfig({});
          onDone();
        });
      }}
    >
      <div className="flex flex-wrap gap-2">
        <select required value={type} onChange={(e) => (setType(e.target.value), setConfig({}))} className={input} aria-label={t("integ.serviceType")}>
          {data.types
            .filter((tm) => types.includes(tm.type))
            .map((tm) => (
              <option key={tm.type} value={tm.type}>{typeLabel(tm.type)}</option>
            ))}
        </select>
        <input required placeholder={t("integ.serviceName")} value={name} onChange={(e) => setName(e.target.value)} className={`${input} min-w-56 flex-1`} />
        {spec?.direction === "input" && data.providers.length > 0 && (
          <select value={provider} onChange={(e) => setProvider(e.target.value)} className={input} aria-label={t("integ.provider")}>
            <option value="">{t("integ.providerPlaceholder")}</option>
            {data.providers.map((p) => (
              <option key={p.id} value={p.id}>{p.display_name}</option>
            ))}
          </select>
        )}
      </div>
      {spec && (
        <div className="grid gap-2 sm:grid-cols-3">
          {INFLUX_TYPES.has(spec.type) && (
            <InfluxLinkPicker
              org={org}
              instanceId={String(config.instance_id ?? "")}
              database={String(config.database ?? "")}
              onChange={(instanceId, database) => setConfig({ ...config, instance_id: instanceId || undefined, database: database || undefined })}
            />
          )}
          {spec.fields
            .filter((f) => !(config.instance_id && LINKED_FIELDS.has(f.name)))
            .map((f) => (
              <FieldInput key={f.name} field={f} value={config[f.name]} onChange={(v) => setConfig({ ...config, [f.name]: v })} />
            ))}
        </div>
      )}
      {spec?.direction === "output" && <p className="text-xs text-muted-foreground">{t("integ.whatToSendAfter")}</p>}
      <div>
        <Button type="submit" size="sm" disabled={busy || !spec}>{t("integ.createService")}</Button>
      </div>
    </form>
  );
}

function ServiceRow({ org, svc, data, act, busy }: { org: string; svc: Svc; data: OrgIntegrations; act: Act; busy: boolean }) {
  const [editing, setEditing] = useState(false);
  const [patch, setPatch] = useState<Record<string, unknown>>({});
  const spec = data.types.find((tm) => tm.type === svc.service_type);
  return (
    <li className="py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-medium">{svc.name}</span>{" "}
          <span className="text-muted-foreground">
            · {typeLabel(svc.service_type)}
            {svc.config.instance_id ? ` · ${t("integ.influxLinked", { db: String(svc.config.database ?? "") })}` : ""}
            {svc.direction === "output" ? ` · ${t("integ.sourcesCount", { n: svc.sources.length })}` : ""}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1 text-xs">
            <input type="checkbox" checked={svc.is_active} disabled={busy} onChange={() => act(() => adminCall("PATCH", `/api/orgs/${org}/services/${svc.id}`, { is_active: !svc.is_active }))} />
            {t("integ.active")}
          </label>
          <Button size="xs" variant="outline" onClick={() => (setEditing(!editing), setPatch({}))}>
            {editing ? t("common.close") : t("integ.configure")}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            title={t("integ.rotateHelp")}
            onClick={() => confirm(t("integ.rotateConfirm", { name: svc.name })) && act(() => adminCall("POST", `/api/orgs/${org}/services/${svc.id}/credential`))}
          >
            {t("integ.rotate")}
          </Button>
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => confirm(t("integ.deleteServiceConfirm", { name: svc.name })) && act(() => adminCall("DELETE", `/api/orgs/${org}/services/${svc.id}`))}>
            {t("common.delete")}
          </Button>
        </div>
      </div>
      {editing && spec && (
        <form
          className="mt-2 grid gap-2 rounded bg-muted/40 p-3 sm:grid-cols-3"
          onSubmit={(e) => {
            e.preventDefault();
            const cfg = Object.fromEntries(Object.entries(patch).filter(([k, v]) => !(spec.fields.find((f) => f.name === k)?.kind === "secret" && v === "")));
            act(() => adminCall("PATCH", `/api/orgs/${org}/services/${svc.id}`, { config: cfg }));
            setEditing(false);
          }}
        >
          {INFLUX_TYPES.has(svc.service_type) && (
            <InfluxLinkPicker
              org={org}
              instanceId={String(("instance_id" in patch ? patch.instance_id : svc.config.instance_id) ?? "")}
              database={String(("database" in patch ? patch.database : svc.config.database) ?? "")}
              onChange={(instanceId, database) => setPatch({ ...patch, instance_id: instanceId || null, database: database || (instanceId ? undefined : svc.config.database) })}
            />
          )}
          {spec.fields
            .filter((f) => !(("instance_id" in patch ? patch.instance_id : svc.config.instance_id) && LINKED_FIELDS.has(f.name)))
            .map((f) => (
            <FieldInput
              key={f.name}
              field={f}
              secretSet={f.kind === "secret" ? (svc.config[f.name] as { set?: boolean } | undefined)?.set : undefined}
              value={f.name in patch ? patch[f.name] : f.kind === "secret" ? "" : svc.config[f.name]}
              onChange={(v) => setPatch({ ...patch, [f.name]: v })}
            />
          ))}
          <div className="sm:col-span-3">
            <Button type="submit" size="sm" disabled={busy || Object.keys(patch).length === 0}>{t("integ.saveConfig")}</Button>
          </div>
        </form>
      )}
      {svc.direction === "output" && svc.profile_id && <WhatToSend org={org} svc={svc} data={data} act={act} busy={busy} />}
    </li>
  );
}

// D83: what an output service receives -- the organization, a team, a device group or a device (also other
// organizations' public data), optionally only some sensor types. Stored as its own profile's sources, which
// the Go workers and nats-auth read.
function WhatToSend({ org, svc, data, act, busy }: { org: string; svc: Svc; data: OrgIntegrations; act: Act; busy: boolean }) {
  return (
    <div className="mt-2 grid gap-2 rounded border p-2">
      <div className="text-xs font-semibold uppercase text-muted-foreground">{t("integ.whatToSend")}</div>
      {svc.sources.length === 0 && <p className="text-xs text-muted-foreground">{t("integ.nothingYet")}</p>}
      <ul className="divide-y text-sm">
        {svc.sources.map((x) => (
          <li key={x.id} className="flex items-start justify-between gap-2 py-1.5">
            <span>
              {sourceLabel(x, data, svc.organization_id)}
              <span className="block text-xs text-muted-foreground">{x.sensor_types.length ? x.sensor_types.join(", ") : t("integ.allSensorTypes")}</span>
            </span>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => act(() => adminCall("DELETE", `/api/orgs/${org}/profiles/${svc.profile_id}/sources/${x.id}`))}>
              {t("common.remove")}
            </Button>
          </li>
        ))}
      </ul>
      <NewSource org={org} profileId={svc.profile_id!} data={data} act={act} busy={busy} />
    </div>
  );
}

function sourceLabel(s: Source, data: OrgIntegrations, ownOrgId: string): string {
  const o = data.options;
  switch (s.kind) {
    case "organization": {
      if (s.source_organization_id === ownOrgId) return t("integ.src.wholeOrg");
      const slug = [...o.publicDevices, ...o.publicGroups].find((x) => x.org_id === s.source_organization_id)?.org;
      return t("integ.src.externalOrg", { org: slug ?? "?" });
    }
    case "team":
      return `${t("admin.members.team")} ${o.teams.find((tm) => tm.id === s.team_id)?.name ?? s.team_id}`;
    case "device_group": {
      const g = o.groups.find((x) => x.id === s.device_group_id) ?? o.publicGroups.find((x) => x.id === s.device_group_id);
      return `${t("integ.src.group")} ${g?.name ?? s.device_group_id}${"org" in (g ?? {}) ? ` (${(g as { org: string }).org}, ${t("integ.src.public")})` : ""}`;
    }
    case "device": {
      const d = o.devices.find((x) => x.id === s.device_id);
      if (d) return `${t("prov.device")} ${d.model.toUpperCase()} · ${d.serial ?? d.dev_eui ?? d.id.slice(0, 8)}`;
      const p = o.publicDevices.find((x) => x.id === s.device_id);
      return p ? `${t("prov.device")} ${p.model.toUpperCase()} · ${p.serial ?? p.id.slice(0, 8)} (${p.org}, ${t("integ.src.public")})` : `${t("prov.device")} ${s.device_id}`;
    }
  }
}

// Source picker: kind -> entity (own org, or other orgs' public data) -> optional sensor types.
// Sensor types offered are what that device/group's models emit (catalog); for an organization or
// team source, the full decoder vocabulary. The API re-checks all of it.
function NewSource({ org, profileId, data, act, busy }: { org: string; profileId: string; data: OrgIntegrations; act: Act; busy: boolean }) {
  const [kind, setKind] = useState<"organization" | "team" | "device_group" | "device">("organization");
  const [target, setTarget] = useState(""); // "<orgSlug>|<id>" for cross-org choices, "|<id>" for own
  const [types, setTypes] = useState<string[]>([]);
  const o = data.options;
  const [srcOrg, id] = target.split("|");
  const ownDevices = useQuery({ ...orgDevicesQuery(org), enabled: kind === "device_group" });

  // Models whose sensors can be filtered on.
  const models =
    kind === "device"
      ? [o.devices.find((d) => d.id === id)?.model ?? o.publicDevices.find((d) => d.id === id)?.model].filter(Boolean)
      : kind === "device_group" && !srcOrg
        ? [...new Set((ownDevices.data?.devices ?? []).filter((d) => d.groups.includes(id ?? "")).map((d) => d.device_model))]
        : [];
  const perModel = useQueries({ queries: (models as string[]).map((m) => modelSensorsQuery(m)) });
  const narrowed = kind === "device" || (kind === "device_group" && !srcOrg);
  const typeChoices = narrowed ? [...new Set(perModel.flatMap((q) => q.data ?? []).map((s) => s.sensor_type))].sort() : o.sensorTypes.map((s) => s.code);
  const needsTarget = kind !== "organization";

  return (
    <form
      className="flex flex-col gap-2 rounded bg-muted/40 p-2"
      onSubmit={(e) => {
        e.preventDefault();
        const body: Record<string, unknown> = { kind, ...(types.length ? { sensor_types: types } : {}) };
        if (srcOrg) body.source_org = srcOrg;
        if (kind === "team") body.team_id = id;
        if (kind === "device_group") body.device_group_id = id;
        if (kind === "device") body.device_id = id;
        act(() => adminCall("POST", `/api/orgs/${org}/profiles/${profileId}/sources`, body));
        setTarget("");
        setTypes([]);
      }}
    >
      <div className="flex flex-wrap gap-2">
        <select value={kind} onChange={(e) => (setKind(e.target.value as typeof kind), setTarget(""), setTypes([]))} className={input} aria-label={t("integ.sourceKind")}>
          <option value="organization">{t("integ.src.wholeOrg")}</option>
          <option value="team">{t("admin.members.team")}</option>
          <option value="device_group">{t("integ.src.deviceGroup")}</option>
          <option value="device">{t("prov.device")}</option>
        </select>
        {needsTarget && (
          <select required value={target} onChange={(e) => (setTarget(e.target.value), setTypes([]))} className={`${input} min-w-48 flex-1`} aria-label={t("integ.source")}>
            <option value="">{t("integ.choose")}</option>
            {kind === "team" &&
              o.teams.map((tm) => (
                <option key={tm.id} value={`|${tm.id}`}>{tm.name}</option>
              ))}
            {kind === "device_group" && (
              <>
                {o.groups.map((g) => (
                  <option key={g.id} value={`|${g.id}`}>{g.name}</option>
                ))}
                {o.publicGroups.length > 0 && (
                  <optgroup label={t("integ.publicFromOthers")}>
                    {o.publicGroups.map((g) => (
                      <option key={g.id} value={`${g.org}|${g.id}`}>{g.org} · {g.name}</option>
                    ))}
                  </optgroup>
                )}
              </>
            )}
            {kind === "device" && (
              <>
                {o.devices.map((d) => (
                  <option key={d.id} value={`|${d.id}`}>{d.model.toUpperCase()} · {d.serial ?? d.dev_eui ?? d.id.slice(0, 8)}</option>
                ))}
                {o.publicDevices.length > 0 && (
                  <optgroup label={t("integ.publicFromOthers")}>
                    {o.publicDevices.map((d) => (
                      <option key={d.id} value={`${d.org}|${d.id}`}>{d.org} · {d.model.toUpperCase()} · {d.serial ?? d.id.slice(0, 8)}</option>
                    ))}
                  </optgroup>
                )}
              </>
            )}
          </select>
        )}
        <Button type="submit" size="sm" disabled={busy || (needsTarget && !target)}>{t("integ.addSource")}</Button>
      </div>
      {(!needsTarget || target) && typeChoices.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">
            {t("integ.filterTypes")} ({types.length ? t("integ.selected", { n: types.length }) : t("common.all").toLowerCase()})
          </summary>
          <div className="mt-2 flex max-h-40 flex-wrap gap-x-3 gap-y-1 overflow-y-auto">
            {typeChoices.map((st) => (
              <label key={st} className="flex items-center gap-1">
                <input type="checkbox" checked={types.includes(st)} onChange={() => setTypes(types.includes(st) ? types.filter((x) => x !== st) : [...types, st])} />
                {st}
              </label>
            ))}
          </div>
        </details>
      )}
    </form>
  );
}
