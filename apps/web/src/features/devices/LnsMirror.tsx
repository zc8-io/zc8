import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { GatewaysPanel } from "./GatewaysPanel";
import { orgDevicesQuery } from "@/lib/admin-api";
import {
  LNS_MAC_VERSIONS,
  LNS_REGIONS,
  LNS_REG_PARAMS,
  lnsCall,
  lnsCatalogQuery,
  lnsTenantsQuery,
  lnsDevicesQuery,
  type LnsDevice,
  type LnsServer,
} from "@/lib/lns";
import { fmtDateTime, t } from "@/i18n";
import { DeviceCommands } from "./DeviceCommands";

// What zc8 mirrors from one network server (owners/admins; DECISIONS.md D30, D53, D55), shown inside
// its card in Administration > Integrations > Network servers: its gateways, the devices it has --
// registered in zc8 or not yet (import them here) -- and, for ChirpStack, its applications and device
// profiles. New devices and gateways are created from Devices > New device, which provisions them on
// the network server picked there.
const input = "rounded border bg-background px-2 py-1.5 text-sm";
type Status = "all" | "registered" | "unregistered";

export function LnsMirror({ org, server }: { org: string; server: LnsServer }) {
  const qc = useQueryClient();
  const devices = useQuery(lnsDevicesQuery(org, server.id));
  const catalog = useQuery(lnsCatalogQuery(org, server.id));
  const tenants = useQuery(lnsTenantsQuery(org, server.id));
  const tenantName = tenants.data?.tenants.find((x) => x.id === server.tenantId)?.name ?? null;
  const [note, setNote] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [app, setApp] = useState("");
  const [status, setStatus] = useState<Status>("all");
  const [open, setOpen] = useState<{ id: string; mode: "register" | "commands" } | null>(null);
  const [creating, setCreating] = useState<"application" | "profile" | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["lns", org] });

  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (devices.data ?? []).filter(
      (d) =>
        (!app || d.applicationId === app) &&
        (status === "all" || (status === "registered") === !!d.registryDeviceId) &&
        (!f || d.name.toLowerCase().includes(f) || d.devEui.includes(f) || (d.model ?? "").includes(f)),
    );
  }, [devices.data, filter, app, status]);

  return (
    <section className="space-y-4">
      {note && (
        <p className="text-xs" role="status">
          {note}
        </p>
      )}
      <GatewaysPanel org={org} server={server} />

      {server.provider === "chirpstackv4" && (
      <div className="flex flex-wrap gap-2">
        {(["application", "profile"] as const).map((k) => (
          <Button key={k} size="sm" variant={creating === k ? "default" : "outline"} onClick={() => setCreating(creating === k ? null : k)}>
            + {t(`lns.create.${k}`)}
          </Button>
        ))}
      </div>
      )}
      {creating && catalog.data && (
        <CreateForm
          org={org}
          server={server.id}
          kind={creating}
          tenant={tenantName}
          onDone={async (msg) => {
            setCreating(null);
            setNote(msg);
            await refresh();
          }}
        />
      )}

      <div className="flex flex-wrap gap-2">
        <input className={`${input} min-w-56 flex-1`} placeholder={t("lns.filter")} aria-label={t("lns.filter")} value={filter} onChange={(e) => setFilter(e.target.value)} />
        <select className={input} value={app} onChange={(e) => setApp(e.target.value)} aria-label={t("lns.col.application")}>
          <option value="">{t("lns.allApps")}</option>
          {catalog.data?.applications.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select className={input} value={status} onChange={(e) => setStatus(e.target.value as Status)} aria-label={t("lns.col.zc8")}>
          {(["all", "registered", "unregistered"] as const).map((s) => (
            <option key={s} value={s}>
              {t(`lns.status.${s}`)}
            </option>
          ))}
        </select>
      </div>

      {app && rows.some((d) => !d.registryDeviceId) && (
        <BulkRegister
          org={org}
          app={app}
          appName={catalog.data?.applications.find((a) => a.id === app)?.name ?? ""}
          count={(devices.data ?? []).filter((d) => d.applicationId === app && !d.registryDeviceId).length}
          onDone={async (msg) => {
            setNote(msg);
            await refresh();
          }}
        />
      )}

      {devices.isPending ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : devices.isError ? (
        <p className="text-sm text-destructive">{devices.error.message}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t("lns.col.device")}</th>
                <th className="px-3 py-2 font-medium">{t("lns.col.application")}</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">{t("lns.col.profile")}</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">{t("lns.col.lastSeen")}</th>
                <th className="px-3 py-2 font-medium">{t("lns.col.zc8")}</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <DeviceRow key={d.id} org={org} d={d} open={open?.id === d.id ? open.mode : null} setOpen={(mode) => setOpen(mode ? { id: d.id, mode } : null)} onChanged={refresh} />
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">
                    {t("common.none")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function DeviceRow({ org, d, open, setOpen, onChanged }: { org: string; d: LnsDevice; open: "register" | "commands" | null; setOpen: (m: "register" | "commands" | null) => void; onChanged: () => void }) {
  return (
    <>
      <tr className="border-t align-top">
        <td className="px-3 py-2">
          <div className="font-medium">{d.name}</div>
          <div className="font-mono text-xs text-muted-foreground">{d.devEui}</div>
        </td>
        <td className="px-3 py-2">{d.application}</td>
        <td className="hidden px-3 py-2 text-muted-foreground md:table-cell">{d.deviceProfile ?? "—"}</td>
        <td className="hidden px-3 py-2 text-muted-foreground md:table-cell">{d.lastSeenAt ? fmtDateTime(d.lastSeenAt) : "—"}</td>
        <td className="px-3 py-2">
          {d.registryDeviceId ? <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-xs text-emerald-700 dark:text-emerald-300">{d.model}</span> : <span className="text-xs text-muted-foreground">{t("lns.notRegistered")}</span>}
        </td>
        <td className="px-3 py-2 text-right">
          {d.registryDeviceId ? (
            <Button size="sm" variant="ghost" onClick={() => setOpen(open === "commands" ? null : "commands")}>
              {t("lns.commands")}
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => setOpen(open === "register" ? null : "register")}>
              {t("lns.register")}
            </Button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="bg-muted/30">
          <td colSpan={6} className="px-3 py-3">
            {open === "commands" && d.registryDeviceId ? (
              <DeviceCommands org={org} deviceId={d.registryDeviceId} deviceName={d.name} />
            ) : (
              <RegisterForm
                org={org}
                title={t("lns.registerTitle", { name: d.name })}
                submit={(body) => lnsCall(org, "POST", `/devices/${d.id}/register`, body)}
                onDone={() => {
                  setOpen(null);
                  onChanged();
                }}
              />
            )}
          </td>
        </tr>
      )}
    </>
  );
}

// Register every not-yet-registered device of the picked application as one model (the network
// server's device name becomes the serial).
function BulkRegister({ org, app, appName, count, onDone }: { org: string; app: string; appName: string; count: number; onDone: (msg: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        {t("lns.bulk.open", { n: count, app: appName })}
      </Button>
    );
  return (
    <div className="rounded-lg border bg-muted/30 p-3">
      <RegisterForm
        org={org}
        bulk
        title={t("lns.bulk.title", { n: count, app: appName })}
        submit={async (body) => {
          const r = (await lnsCall(org, "POST", `/applications/${app}/register`, { model: body.model, assetId: body.assetId, teamId: body.teamId })) as { registered: number; failed: { name: string; error: string }[] };
          onDone(t("lns.bulk.done", { n: r.registered }) + (r.failed.length ? ` ${t("lns.bulk.failed", { n: r.failed.length, first: `${r.failed[0]!.name}: ${r.failed[0]!.error}` })}` : ""));
        }}
        onDone={() => setOpen(false)}
      />
    </div>
  );
}

export type RegisterBody = { model: string; serial?: string; assetId: string | null; teamId: string | null };

// The zc8 fields a ChirpStack device needs before zc8 can decode and place it.
export function RegisterFields({ org, value, onChange, kind = "end_device", bulk = false }: { org: string; value: RegisterBody; onChange: (v: RegisterBody) => void; kind?: "end_device" | "gateway"; bulk?: boolean }) {
  const ref = useQuery(orgDevicesQuery(org));
  const models = (ref.data?.models ?? []).filter((m) => m.device_type === "lorawan" && (m.kind ?? "end_device") === kind);
  return (
    <div className="grid gap-2 sm:grid-cols-4">
      <select required className={input} value={value.model} onChange={(e) => onChange({ ...value, model: e.target.value })} aria-label={t("prov.model")}>
        <option value="">{t("prov.modelPlaceholder")}</option>
        {models.map((m) => (
          <option key={m.code} value={m.code}>
            {m.vendor} · {m.name} ({m.code})
          </option>
        ))}
      </select>
      {bulk ? (
        <span className="self-center text-xs text-muted-foreground">{t("lns.bulk.serial")}</span>
      ) : (
        <input className={input} placeholder={t("lns.serial")} aria-label={t("lns.serial")} value={value.serial ?? ""} onChange={(e) => onChange({ ...value, serial: e.target.value || undefined })} />
      )}
      <select className={input} value={value.assetId ?? ""} onChange={(e) => onChange({ ...value, assetId: e.target.value || null })} aria-label={t("lns.asset")}>
        <option value="">{t("lns.noAsset")}</option>
        {ref.data?.assets.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
      <select className={input} value={value.teamId ?? ""} onChange={(e) => onChange({ ...value, teamId: e.target.value || null })} aria-label={t("lns.team")}>
        <option value="">{t("prov.orgNoTeam")}</option>
        {ref.data?.teams.map((tm) => (
          <option key={tm.id} value={tm.id}>
            {tm.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function RegisterForm({ org, title, submit, onDone, bulk = false }: { org: string; title: string; submit: (b: RegisterBody) => Promise<unknown>; onDone: () => void; bulk?: boolean }) {
  const [v, setV] = useState<RegisterBody>({ model: "", assetId: null, teamId: null });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="space-y-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await submit(v);
          onDone();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h4 className="text-sm font-medium">{title}</h4>
      <RegisterFields org={org} value={v} onChange={setV} bulk={bulk} />
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button size="sm" type="submit" disabled={busy || !v.model}>
        {t("lns.register")}
      </Button>
    </form>
  );
}

function CreateForm({
  org,
  server,
  kind,
  tenant,
  onDone,
}: {
  org: string;
  server: string;
  kind: "application" | "profile";
  tenant: string | null;
  onDone: (msg: string) => void;
}) {
  const [f, setF] = useState({
    name: "",
    description: "",
    region: "AU915",
    macVersion: "LORAWAN_1_0_3",
    regParamsRevision: "A",
    supportsOtaa: true,
    supportsClassC: false,
    uplinkInterval: 900,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const body = () => {
    if (kind === "application") return { path: "applications", body: { name: f.name, description: f.description || undefined } };
    return {
      path: "device-profiles",
      body: { name: f.name, region: f.region, macVersion: f.macVersion, regParamsRevision: f.regParamsRevision, supportsOtaa: f.supportsOtaa, supportsClassC: f.supportsClassC, uplinkInterval: f.uplinkInterval },
    };
  };

  return (
    <form
      className="space-y-3 rounded-lg border p-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const { path, body: b } = body();
          const r = await lnsCall<{ warning?: string }>(org, "POST", `/servers/${server}/${path}`, b);
          onDone(r?.warning ?? t("lns.create.created"));
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3 className="font-medium">
        {t(`lns.create.${kind}`)}
        {tenant && <span className="ml-2 text-xs font-normal text-muted-foreground">{t("lns.inTenant", { name: tenant })}</span>}
      </h3>
      <div className="grid gap-2 sm:grid-cols-3">
        <input required className={input} placeholder={t("lns.name")} aria-label={t("lns.name")} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        {kind !== "profile" && (
          <input className={`${input} sm:col-span-2`} placeholder={t("lns.create.description")} aria-label={t("lns.create.description")} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        )}
        {kind === "profile" && (
          <>
            <Labeled label={t("lns.create.region")}>
              <select className={input} value={f.region} onChange={(e) => setF({ ...f, region: e.target.value })}>
                {LNS_REGIONS.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </Labeled>
            <Labeled label={t("lns.create.mac")}>
              <select className={input} value={f.macVersion} onChange={(e) => setF({ ...f, macVersion: e.target.value })}>
                {LNS_MAC_VERSIONS.map((r) => (
                  <option key={r} value={r}>
                    {r.replace("LORAWAN_", "").replaceAll("_", ".")}
                  </option>
                ))}
              </select>
            </Labeled>
            <Labeled label={t("lns.create.regParams")}>
              <select className={input} value={f.regParamsRevision} onChange={(e) => setF({ ...f, regParamsRevision: e.target.value })}>
                {LNS_REG_PARAMS.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </Labeled>
            <Labeled label={t("lns.create.uplink")}>
              <input type="number" min={60} max={86400} className={input} value={f.uplinkInterval} onChange={(e) => setF({ ...f, uplinkInterval: Number(e.target.value) })} />
            </Labeled>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={f.supportsOtaa} onChange={(e) => setF({ ...f, supportsOtaa: e.target.checked })} /> {t("lns.create.otaa")}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={f.supportsClassC} onChange={(e) => setF({ ...f, supportsClassC: e.target.checked })} /> {t("lns.create.classC")}
            </label>
          </>
        )}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button size="sm" type="submit" disabled={busy}>
        {t("common.create")}
      </Button>
    </form>
  );
}

function Labeled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      {children}
    </label>
  );
}
