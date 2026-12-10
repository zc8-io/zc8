import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Cctv, HardDrive, Plane, Radio, RadioTower, Wifi } from "lucide-react";
import { DJI_CONTROLLER_NAMES, controllersFor, isChargerModel, type DjiController } from "@zc8/types";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { lnsCall, lnsCatalogQuery, lnsServersQuery, thingParkCatalogQuery, type LnsServer } from "@/lib/lns";
import { registryFetch } from "@/features/registry/api";
import { builtInSensorsFor } from "@/features/registry/builtInSensors";
import type { Asset, Device } from "@/features/registry/types";
import { t } from "@/i18n";

// Devices > New device (DECISIONS.md D55): vendor, then model -- the catalog model decides the rest.
//   connectivity  model.device_type: lorawan | ip | other (never picked by hand)
//   kind          model.kind: a gateway is identified by its Gateway ID, an end device by DevEUI/MAC
//   aircraft      DJI aircraft (AIRCRAFT_MODELS): created in the Drones app (with its registry device and
//                 camera), flown with one of several controllers -- all reach zc8 over IP (Pilot 2)
//   video         cameras / recorders (DVR/NVR, D71): address + login, read from the device (model, serial,
//                 MAC, firmware), then the device + its stream(s) in one call (Cameras app API)
//   where         LoRaWAN: which network server provisions it -- a ChirpStack or ThingPark connection
//                 (owners/admins), or none (already provisioned there / registered in zc8 only)
// The form then calls the one endpoint that does both: create on the network server + register in zc8.
export type ModelVideo = { profile: string; streams: { key: "main" | "sub"; subtype: number; note?: string }[]; live: "main" | "sub"; channels: number; push: boolean; rtspPort: number; httpPort: number; events?: string[] };
export type CatalogModel = { code: string; name: string; description: string | null; device_type: "lorawan" | "ip" | "other"; kind: "end_device" | "gateway" | "camera" | "recorder"; video: ModelVideo | null; vendor_code: string; vendor: string; aircraft: boolean; sensors: string[] };
type Team = { id: string; name: string };

const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
const hex = (n: number) => new RegExp(`^[0-9a-fA-F]{${n}}$`);
const modelsQuery = { queryKey: ["registry", "device-models"], queryFn: () => registryFetch<CatalogModel[]>("/device-models"), staleTime: 5 * 60_000 };

function F({ label, hint, children, wide }: { label: string; hint?: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`flex flex-col gap-1 text-sm ${wide ? "sm:col-span-2" : ""}`}>
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

function Connectivity({ m }: { m: CatalogModel }) {
  const Icon = m.aircraft ? Plane : m.kind === "gateway" ? RadioTower : m.kind === "camera" ? Cctv : m.kind === "recorder" ? HardDrive : m.device_type === "lorawan" ? Radio : Wifi;
  const label = m.aircraft
    ? t("newDevice.conn.aircraft")
    : m.kind === "gateway"
      ? t("newDevice.conn.gateway")
      : m.kind === "camera" || m.kind === "recorder"
        ? t(`newDevice.conn.${m.kind}`, { how: m.video?.push ? t("newDevice.video.pushOrPull") : t("newDevice.video.pull") })
        : t(`newDevice.conn.${m.device_type}`);
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium">
      <Icon className="size-3.5" aria-hidden /> {label}
    </span>
  );
}

export function NewDevice({ org, canAdmin, assets, teams, defaultTeamId, onCreated, onCancel }: { org: string; canAdmin: boolean; assets: Asset[]; teams: Team[]; defaultTeamId: string; onCreated: (msg: string) => void; onCancel: () => void }) {
  const models = useQuery(modelsQuery);
  const [vendor, setVendor] = useState("");
  const [code, setCode] = useState("");
  const vendors = useMemo(() => [...new Map((models.data ?? []).map((m) => [m.vendor_code, m.vendor])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [models.data]);
  const vendorModels = (models.data ?? []).filter((m) => m.vendor_code === vendor);
  const m = vendorModels.find((x) => x.code === code);
  return (
    <section className="mb-6 space-y-4 rounded-lg border p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold">{t("newDevice.title")}</h2>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
      {models.isError && <p className="text-sm text-destructive">{(models.error as Error).message}</p>}
      <div className="grid gap-3 sm:grid-cols-3">
        <F label={t("newDevice.vendor")}>
          <select className={input} value={vendor} onChange={(e) => (setVendor(e.target.value), setCode(""))}>
            <option value="">{models.isPending ? t("common.loading") : t("newDevice.pickVendor")}</option>
            {vendors.map(([c, n]) => (
              <option key={c} value={c}>
                {n}
              </option>
            ))}
          </select>
        </F>
        <F label={t("newDevice.model")}>
          <select className={input} value={code} disabled={!vendor} onChange={(e) => setCode(e.target.value)}>
            <option value="">{t("newDevice.pickModel")}</option>
            {vendorModels.map((x) => (
              <option key={x.code} value={x.code}>
                {x.name} ({x.code})
              </option>
            ))}
          </select>
        </F>
        <div className="flex flex-col justify-end gap-1 pb-1">{m && <Connectivity m={m} />}</div>
      </div>
      {m?.description && <p className="text-xs text-muted-foreground">{m.description}</p>}
      {m && <Details key={m.code} org={org} canAdmin={canAdmin} m={m} assets={assets} teams={teams} defaultTeamId={defaultTeamId} onCreated={onCreated} />}
      {!vendor && <p className="text-xs text-muted-foreground">{t("newDevice.catalogHint")}</p>}
    </section>
  );
}

type Common = { serial: string; assetId: string; teamId: string; restricted: boolean };

function Details({ org, canAdmin, m, assets, teams, defaultTeamId, onCreated }: { org: string; canAdmin: boolean; m: CatalogModel; assets: Asset[]; teams: Team[]; defaultTeamId: string; onCreated: (msg: string) => void }) {
  const lorawan = m.device_type === "lorawan" && !m.aircraft;
  const servers = useQuery({ ...lnsServersQuery(org), enabled: canAdmin && lorawan });
  const usable = (servers.data ?? []).filter((s) => s.provider === "thingpark" || s.tenantId);
  const [serverId, setServerId] = useState<string | null>(null);
  const server: LnsServer | undefined = serverId === "" ? undefined : (usable.find((s) => s.id === serverId) ?? usable[0]);
  const [c, setC] = useState<Common>({ serial: "", assetId: "", teamId: defaultTeamId, restricted: !!defaultTeamId });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const register = { model: m.code, serial: c.serial.trim() || undefined, assetId: c.assetId || null, teamId: c.teamId || null };

  const submit = async (fn: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      onCreated(await fn());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const common = (
    <div className="grid gap-3 sm:grid-cols-4">
      {!m.aircraft && !m.video && (
        <F label={t("registry.serial")}>
          <input className={input} value={c.serial} onChange={(e) => setC({ ...c, serial: e.target.value })} />
        </F>
      )}
      <F label={t("registry.homeAsset")}>
        <select className={input} value={c.assetId} onChange={(e) => setC({ ...c, assetId: e.target.value })}>
          <option value="">{t("registry.none")}</option>
          {assets.map((a) => (
            <option key={a.id} value={a.id}>
              {a.asset_name} ({a.asset_slug})
            </option>
          ))}
        </select>
      </F>
      <F label={t("registry.team")}>
        <select className={input} value={c.teamId} onChange={(e) => setC({ ...c, teamId: e.target.value, restricted: e.target.value ? c.restricted : false })}>
          <option value="">{t("registry.orgDevice")}</option>
          {teams.map((tm) => (
            <option key={tm.id} value={tm.id}>
              {tm.name}
            </option>
          ))}
        </select>
      </F>
      {c.teamId && !m.aircraft && (
        <label className="flex items-center gap-1.5 self-end pb-1.5 text-sm" title={t("registry.restrictHelp")}>
          <input type="checkbox" checked={c.restricted} onChange={(e) => setC({ ...c, restricted: e.target.checked })} /> {t("registry.restrictToTeam")}
        </label>
      )}
    </div>
  );

  // Where a LoRaWAN device/gateway is provisioned.
  const where = lorawan && (
    <F label={t("newDevice.server")} hint={!canAdmin ? t("newDevice.serverAdminOnly") : usable.length ? undefined : t("newDevice.noServers")}>
      <select className={input} value={server?.id ?? ""} disabled={!canAdmin} onChange={(e) => setServerId(e.target.value)}>
        {usable.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name} · {s.provider === "thingpark" ? "ThingPark" : "ChirpStack"}
          </option>
        ))}
        <option value="">{t("newDevice.serverNone")}</option>
      </select>
    </F>
  );

  let body: ReactNode;
  if (m.aircraft) body = <AircraftFields org={org} m={m} c={c} busy={busy} submit={submit} />;
  else if (m.video) body = <VideoFields org={org} m={m} c={c} busy={busy} submit={submit} />;
  // EV chargers (D60) are added in the xEV Charging app: it creates their OCPP login with the device.
  else if (isChargerModel(m.code))
    body = (
      <p className="rounded-lg border border-dashed p-3 text-sm">
        {t("newDevice.chargerHere")}{" "}
        <Link to="/$org/ev" params={{ org }} search={{ tab: "manage" }} className="text-primary hover:underline">
          {t("apps.ev")}
        </Link>
      </p>
    );
  else if (m.kind === "gateway")
    body = server ? (
      server.provider === "thingpark" ? (
        <ThingParkGateway org={org} server={server} register={register} busy={busy} submit={submit} />
      ) : (
        <ChirpStackGateway org={org} server={server} register={register} busy={busy} submit={submit} />
      )
    ) : (
      <PlainGateway org={org} canAdmin={canAdmin} m={m} c={c} busy={busy} submit={submit} />
    );
  else if (lorawan && server)
    body =
      server.provider === "thingpark" ? (
        <ThingParkDevice org={org} server={server} register={register} busy={busy} submit={submit} />
      ) : (
        <ChirpStackDevice org={org} server={server} register={register} busy={busy} submit={submit} />
      );
  else body = <RegistryDevice m={m} c={c} busy={busy} submit={submit} />;

  return (
    <div className="space-y-4">
      {where && <div className="grid gap-3 sm:grid-cols-3">{where}</div>}
      {common}
      {body}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

type Submit = (fn: () => Promise<string>) => Promise<void>;
type Register = { model: string; serial?: string; assetId: string | null; teamId: string | null };

function Actions({ busy, disabled, label }: { busy: boolean; disabled?: boolean; label?: string }) {
  return (
    <Button type="submit" disabled={busy || disabled}>
      {busy ? t("newDevice.creating") : (label ?? t("registry.createDevice"))}
    </Button>
  );
}

// ── zc8 only (IP / other, or LoRaWAN without provisioning) ──────────────────────────────────────
function RegistryDevice({ m, c, busy, submit }: { m: CatalogModel; c: Common; busy: boolean; submit: Submit }) {
  const [eui, setEui] = useState("");
  const [mac, setMac] = useState("");
  const builtIns = builtInSensorsFor(m.code);
  const [checks, setChecks] = useState<Record<number, boolean>>({});
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const created = await registryFetch<Device>("/devices", {
            method: "POST",
            body: JSON.stringify({
              device_model: m.code,
              device_type: m.device_type,
              serial_number: c.serial.trim() || null,
              dev_eui: m.device_type === "lorawan" ? eui.trim().toLowerCase() || null : null,
              mac_address: m.device_type !== "lorawan" ? mac.trim().toLowerCase() || null : null,
              asset_id: c.assetId || null,
              team_id: c.teamId || null,
              visibility: c.restricted && c.teamId ? "team" : "org",
            }),
          });
          // Sensors: the hand-curated built-ins (with channel indexes) when there are, else the catalog's.
          const list = builtIns ? builtIns.filter((s, i) => checks[i] ?? (s.exclusive ? false : s.defaultChecked !== false)).map((s) => ({ t: s.t, i: s.i ?? null })) : m.sensors.map((x) => ({ t: x, i: null }));
          let n = 0;
          for (const s of list) {
            await registryFetch("/sensors", { method: "POST", body: JSON.stringify({ sensor_type: s.t, device_id: created.id, device_index: s.i }) }).then(
              () => n++,
              () => undefined,
            );
          }
          return t("newDevice.created", { model: m.name, n });
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-4">
        {m.device_type === "lorawan" ? (
          <F label="DevEUI" hint={t("newDevice.euiZc8Only")}>
            <input className={`${input} font-mono`} pattern="[0-9a-fA-F]{16}" value={eui} onChange={(e) => setEui(e.target.value.trim())} placeholder="16 hex" />
          </F>
        ) : (
          <F label={t("registry.mac")}>
            <input className={`${input} font-mono`} value={mac} onChange={(e) => setMac(e.target.value)} />
          </F>
        )}
      </div>
      {builtIns ? (
        <div className="flex flex-wrap gap-x-4 gap-y-2 rounded bg-muted/40 p-3">
          <p className="w-full text-xs text-muted-foreground">{t("registry.builtInsHelp")}</p>
          {builtIns.map((s, i) => (
            <label key={i} className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" checked={checks[i] ?? (s.exclusive ? false : s.defaultChecked !== false)} onChange={(e) => setChecks({ ...checks, [i]: e.target.checked })} />
              {s.i ? `${s.t} (${t("registry.indexOf", { n: s.i })})` : s.t}
            </label>
          ))}
        </div>
      ) : (
        m.sensors.length > 0 && <p className="text-xs text-muted-foreground">{t("newDevice.sensors", { list: m.sensors.join(", ") })}</p>
      )}
      <Actions busy={busy} />
    </form>
  );
}

// ── ChirpStack ──────────────────────────────────────────────────────────────────────────────────
function ChirpStackDevice({ org, server, register, busy, submit }: { org: string; server: LnsServer; register: Register; busy: boolean; submit: Submit }) {
  const cat = useQuery(lnsCatalogQuery(org, server.id));
  const [f, setF] = useState({ devEui: "", name: "", applicationId: "", deviceProfileId: "", appKey: "" });
  const otaa = cat.data?.deviceProfiles.find((p) => p.id === f.deviceProfileId)?.supportsOtaa;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const r = await lnsCall<{ warning?: string }>(org, "POST", `/servers/${server.id}/devices`, { ...f, appKey: f.appKey || undefined, register });
          return r?.warning ?? t("newDevice.createdOn", { name: f.name, server: server.name });
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <F label="DevEUI">
          <input required pattern="[0-9a-fA-F]{16}" className={`${input} font-mono`} value={f.devEui} onChange={(e) => setF({ ...f, devEui: e.target.value.trim() })} placeholder="16 hex" />
        </F>
        <F label={t("lns.name")}>
          <input required className={input} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </F>
        <F label={t("lns.col.application")}>
          <select required className={input} value={f.applicationId} onChange={(e) => setF({ ...f, applicationId: e.target.value })}>
            <option value="">{cat.isPending ? t("common.loading") : "…"}</option>
            {cat.data?.applications.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </F>
        <F label={t("lns.col.profile")}>
          <select required className={input} value={f.deviceProfileId} onChange={(e) => setF({ ...f, deviceProfileId: e.target.value })}>
            <option value="">…</option>
            {cat.data?.deviceProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </F>
        {otaa && (
          <F label={t("lns.create.appKey")} wide>
            <input type="password" autoComplete="off" pattern="[0-9a-fA-F]{32}" className={`${input} font-mono`} value={f.appKey} onChange={(e) => setF({ ...f, appKey: e.target.value.trim() })} placeholder="32 hex" />
          </F>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("newDevice.chirpstackHint")}</p>
      <Actions busy={busy} label={t("newDevice.createOn", { server: server.name })} />
    </form>
  );
}

function ChirpStackGateway({ org, server, register, busy, submit }: { org: string; server: LnsServer; register: Register; busy: boolean; submit: Submit }) {
  const [f, setF] = useState({ gatewayId: "", name: "", lat: "", lng: "", statsIntervalSec: 30 });
  const num = (s: string) => (s.trim() === "" ? null : Number(s));
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const r = await lnsCall<{ warning?: string }>(org, "POST", `/servers/${server.id}/gateways`, { gatewayId: f.gatewayId, name: f.name, lat: num(f.lat), lng: num(f.lng), statsIntervalSec: f.statsIntervalSec, register });
          return r?.warning ?? t("newDevice.createdOn", { name: f.name, server: server.name });
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-4">
        <F label="Gateway ID">
          <input required pattern="[0-9a-fA-F]{16}" className={`${input} font-mono`} value={f.gatewayId} onChange={(e) => setF({ ...f, gatewayId: e.target.value.trim() })} placeholder="16 hex" />
        </F>
        <F label={t("lns.name")}>
          <input required className={input} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </F>
        <F label={t("lns.gw.lat")}>
          <input inputMode="decimal" className={input} value={f.lat} onChange={(e) => setF({ ...f, lat: e.target.value })} />
        </F>
        <F label={t("lns.gw.lng")}>
          <input inputMode="decimal" className={input} value={f.lng} onChange={(e) => setF({ ...f, lng: e.target.value })} />
        </F>
      </div>
      <Actions busy={busy} label={t("newDevice.createOn", { server: server.name })} />
    </form>
  );
}

// ── ThingPark ───────────────────────────────────────────────────────────────────────────────────
function ThingParkDevice({ org, server, register, busy, submit }: { org: string; server: LnsServer; register: Register; busy: boolean; submit: Submit }) {
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const cat = useQuery(thingParkCatalogQuery(org, server.id, search));
  const [f, setF] = useState({ devEui: "", name: "", profileId: "", profileName: "", appKey: "", appEui: "", connectionId: "" });
  const valid = hex(16).test(f.devEui) && hex(32).test(f.appKey) && (!f.appEui || hex(16).test(f.appEui)) && f.name.trim() && f.profileId;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const r = await lnsCall<{ warning?: string }>(org, "POST", `/servers/${server.id}/thingpark/devices`, {
            devEui: f.devEui,
            name: f.name,
            profileId: f.profileId,
            profileName: f.profileName || undefined,
            appKey: f.appKey,
            ...(f.appEui ? { appEui: f.appEui } : {}),
            ...(f.connectionId ? { connectionIds: [f.connectionId] } : {}),
            register,
          });
          return r.warning ?? t("newDevice.createdOn", { name: f.name, server: server.name });
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-4">
        <F label="DevEUI">
          <input required className={`${input} font-mono`} value={f.devEui} onChange={(e) => setF({ ...f, devEui: e.target.value.trim() })} placeholder="16 hex" />
        </F>
        <F label={t("lns.name")}>
          <input required className={input} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </F>
        <F label="AppKey">
          <input required type="password" autoComplete="off" className={`${input} font-mono`} value={f.appKey} onChange={(e) => setF({ ...f, appKey: e.target.value.trim() })} placeholder="32 hex" />
        </F>
        <F label={t("tpCreate.appEui")}>
          <input className={`${input} font-mono`} value={f.appEui} onChange={(e) => setF({ ...f, appEui: e.target.value.trim() })} />
        </F>
      </div>
      <div className="space-y-1">
        <span className="text-xs font-medium text-muted-foreground">{t("tpCreate.profile")}</span>
        <div className="flex gap-2">
          <input
            className={`${input} flex-1`}
            placeholder={t("tpCreate.profileSearch")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                setSearch(q);
              }
            }}
          />
          <Button type="button" size="sm" variant="outline" onClick={() => setSearch(q)} disabled={q.trim().length < 2}>
            {t("common.search")}
          </Button>
        </div>
        {cat.data && search && (
          <select
            className={input}
            size={Math.min(8, Math.max(2, cat.data.profiles.length))}
            value={f.profileId}
            onChange={(e) => setF({ ...f, profileId: e.target.value, profileName: cat.data!.profiles.find((p) => p.id === e.target.value)?.name ?? "" })}
          >
            {cat.data.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} -- {p.id}
              </option>
            ))}
          </select>
        )}
        {cat.data && search && !cat.data.profiles.length && <p className="text-xs text-muted-foreground">{t("tpCreate.noProfiles", { total: cat.data.profilesTotal })}</p>}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <F label={t("tpCreate.connection")}>
          <select className={input} value={f.connectionId} onChange={(e) => setF({ ...f, connectionId: e.target.value })}>
            <option value="">{cat.data?.connections.length ? "—" : t("tpCreate.noConnections")}</option>
            {cat.data?.connections.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </F>
      </div>
      <Actions busy={busy} disabled={!valid} label={t("newDevice.createOn", { server: server.name })} />
    </form>
  );
}

function ThingParkGateway({ org, server, register, busy, submit }: { org: string; server: LnsServer; register: Register; busy: boolean; submit: Submit }) {
  const cat = useQuery(thingParkCatalogQuery(org, server.id, ""));
  const [f, setF] = useState({ gatewayId: "", name: "", modelId: "", rfRegionId: "" });
  const valid = hex(16).test(f.gatewayId) && f.name.trim() && f.modelId && f.rfRegionId;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const r = await lnsCall<{ warning?: string }>(org, "POST", `/servers/${server.id}/thingpark/gateways`, { ...f, register });
          return r.warning ?? t("newDevice.createdOn", { name: f.name, server: server.name });
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-4">
        <F label={t("tpCreate.gatewayEui")}>
          <input required className={`${input} font-mono`} value={f.gatewayId} onChange={(e) => setF({ ...f, gatewayId: e.target.value.trim() })} placeholder="16 hex" />
        </F>
        <F label={t("lns.name")}>
          <input required className={input} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </F>
        <F label={t("tpCreate.model")}>
          <select required className={input} value={f.modelId} onChange={(e) => setF({ ...f, modelId: e.target.value })}>
            <option value="">{cat.isPending ? t("common.loading") : "…"}</option>
            {cat.data?.bsModels.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </F>
        <F label={t("tpCreate.rfRegion")}>
          <select required className={input} value={f.rfRegionId} onChange={(e) => setF({ ...f, rfRegionId: e.target.value })}>
            <option value="">…</option>
            {cat.data?.rfRegions.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </F>
      </div>
      <p className="text-xs text-muted-foreground">{t("tpCreate.gatewayHelp")}</p>
      <Actions busy={busy} disabled={!valid} label={t("newDevice.createOn", { server: server.name })} />
    </form>
  );
}

// A gateway registered in zc8 only (it's already on a network server zc8 doesn't manage): owners/admins.
function PlainGateway({ org, canAdmin, m, c, busy, submit }: { org: string; canAdmin: boolean; m: CatalogModel; c: Common; busy: boolean; submit: Submit }) {
  const [gatewayId, setGatewayId] = useState("");
  if (!canAdmin) return <p className="text-sm text-muted-foreground">{t("newDevice.gatewayAdminOnly")}</p>;
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const res = await apiFetch(`${API_URL}/api/orgs/${org}/devices`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_model: m.code, gateway_id: gatewayId, serial_number: c.serial.trim() || undefined, asset_id: c.assetId || null, team_id: c.teamId || null, visibility: c.restricted && c.teamId ? "team" : "org" }),
          });
          if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
          return t("newDevice.created", { model: m.name, n: 0 });
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-4">
        <F label="Gateway ID">
          <input required pattern="[0-9a-fA-F]{16}" className={`${input} font-mono`} value={gatewayId} onChange={(e) => setGatewayId(e.target.value.trim())} placeholder="16 hex" />
        </F>
      </div>
      <Actions busy={busy} />
    </form>
  );
}

// ── DJI aircraft (Drones app, D54) ──────────────────────────────────────────────────────────────
function AircraftFields({ org, m, c, busy, submit }: { org: string; m: CatalogModel; c: Common; busy: boolean; submit: Submit }) {
  const [name, setName] = useState("");
  const options = controllersFor(m.code);
  const [controller, setController] = useState<DjiController>(options[0]!);
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const res = await apiFetch(`${API_URL}/api/orgs/${org}/drones/aircraft`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, model: m.code, controller, teamId: c.teamId || null, assetId: c.assetId || null }),
          });
          if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status}`);
          return t("newDevice.aircraftCreated", { name });
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <F label={t("drones.name")}>
          <input required maxLength={80} className={input} value={name} onChange={(e) => setName(e.target.value)} placeholder="M4T-01" />
        </F>
        <F label={t("newDevice.controller")} hint={t("newDevice.controllerHint")}>
          <select className={input} value={controller} onChange={(e) => setController(e.target.value as DjiController)}>
            {options.map((k) => (
              <option key={k} value={k}>
                {DJI_CONTROLLER_NAMES[k]}
              </option>
            ))}
          </select>
        </F>
      </div>
      <p className="text-xs text-muted-foreground">{t("newDevice.aircraftHint")}</p>
      <Actions busy={busy} label={t("newDevice.createAircraft")} />
    </form>
  );
}

// ── Cameras and recorders (D71) ─────────────────────────────────────────────────────────────────
type ProbeInfo = { model?: string; vendor?: string; serial?: string; mac?: string; firmware?: string; channels?: number; subStream?: boolean };
type Found = { ip: string; name?: string; hardware?: string; mac?: string; deviceId: string | null };
async function cameraCall<T>(org: string, path: string, body: unknown): Promise<T> {
  const res = await apiFetch(`${API_URL}/api/orgs/${org}/tvs/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(j?.error ?? `${res.status}`);
  return j as T;
}

function VideoFields({ org, m, c, busy, submit }: { org: string; m: CatalogModel; c: Common; busy: boolean; submit: Submit }) {
  const v = m.video!;
  const recorder = m.kind === "recorder";
  const [f, setF] = useState({ name: "", host: "", rtspPort: String(v.rtspPort), httpPort: String(v.httpPort), username: "admin", password: "" });
  const [info, setInfo] = useState<{ info: ProbeInfo; matches: boolean; via?: string | null } | null>(null);
  const [probing, setProbing] = useState(false);
  // ONVIF discovery by a ZCTV agent on the cameras' network (D74)
  const [found, setFound] = useState<{ gateway: string; found: Found[] } | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const search = async () => {
    setSearching(true);
    setSearchError(null);
    try {
      setFound(await cameraCall<{ gateway: string; found: Found[] }>(org, "discover", { seconds: 4 }));
    } catch (e) {
      setSearchError((e as Error).message);
    } finally {
      setSearching(false);
    }
  };
  const [probeError, setProbeError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Record<number, string>>({});
  // An existing Cameras-app entry (RTSP, no device yet) can become this camera's stream.
  const [cameraId, setCameraId] = useState("");
  const entries = useQuery({
    queryKey: ["cameras", org, "attachable"],
    enabled: !recorder,
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/tvs`);
      if (!res.ok) return [];
      const j = (await res.json()) as { cameras: { id: string; name: string; kind: string; url: string; deviceId: string | null; canManage: boolean }[] };
      return j.cameras.filter((x) => x.kind === "rtsp" && !x.deviceId && x.canManage);
    },
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setF({ ...f, [k]: e.target.value });
    if (k !== "name") setInfo(null);
  };
  const channels = Array.from({ length: Math.min(v.channels, 64) }, (_, i) => i + 1);
  const read = async () => {
    setProbing(true);
    setProbeError(null);
    try {
      setInfo(await cameraCall<{ info: ProbeInfo; matches: boolean; via?: string | null }>(org, "probe", { model: m.code, host: f.host.trim(), httpPort: Number(f.httpPort), username: f.username || undefined, password: f.password || undefined }));
    } catch (e) {
      setProbeError((e as Error).message);
    } finally {
      setProbing(false);
    }
  };
  const chosen = Object.entries(picked).map(([ch, name]) => ({ channel: Number(ch), name: name.trim() || `${f.name.trim() || m.name} ${ch}` }));
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(async () => {
          const r = await cameraCall<{ cameras: unknown[] }>(org, "devices", {
            model: m.code,
            name: f.name.trim(),
            host: f.host.trim(),
            rtspPort: Number(f.rtspPort),
            httpPort: Number(f.httpPort),
            username: f.username || undefined,
            password: f.password || undefined,
            assetId: c.assetId || null,
            teamId: c.teamId || null,
            visibility: c.restricted && c.teamId ? "team" : "org",
            channels: recorder ? chosen : undefined,
            cameraId: cameraId || undefined,
            info: info?.info,
          });
          return t(recorder ? "newDevice.video.recorderCreated" : "newDevice.video.cameraCreated", { name: f.name.trim(), n: r.cameras.length });
        });
      }}
    >
      {!recorder && !!entries.data?.length && (
        <F label={t("newDevice.video.existing")} hint={t("newDevice.video.existingHint")}>
          <select
            className={input}
            value={cameraId}
            onChange={(e) => {
              const cam = entries.data!.find((x) => x.id === e.target.value);
              setCameraId(e.target.value);
              if (cam) {
                try {
                  const u = new URL(cam.url.replace(/^rtsps?:/, "http:"));
                  setF({ ...f, name: f.name || cam.name, host: u.hostname.replace(/^\[|\]$/g, ""), rtspPort: u.port || f.rtspPort });
                } catch {
                  setF({ ...f, name: f.name || cam.name });
                }
                setInfo(null);
              }
            }}
          >
            <option value="">{t("newDevice.video.existingNone")}</option>
            {entries.data!.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </F>
      )}
      <div className="space-y-2 rounded-lg border border-dashed p-3">
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" size="sm" disabled={searching} onClick={() => void search()}>
            {searching ? t("newDevice.video.searching") : t("newDevice.video.search")}
          </Button>
          <span className="text-xs text-muted-foreground">{searchError ?? (found ? t("newDevice.video.searchResult", { n: found.found.length, gateway: found.gateway }) : t("newDevice.video.searchHint"))}</span>
        </div>
        {!!found?.found.length && (
          <ul className="grid gap-1 text-sm">
            {found.found.map((x) => (
              <li key={x.ip}>
                <button
                  type="button"
                  disabled={!!x.deviceId}
                  className="flex w-full flex-wrap items-center gap-x-3 rounded-md px-2 py-1 text-left hover:bg-muted disabled:opacity-60 disabled:hover:bg-transparent"
                  onClick={() => {
                    setF({ ...f, host: x.ip, name: f.name || x.name || "" });
                    setInfo(null);
                  }}
                >
                  <span className="font-mono">{x.ip}</span>
                  <span>{x.hardware ?? x.name ?? "—"}</span>
                  {x.mac && <span className="font-mono text-xs text-muted-foreground">{x.mac}</span>}
                  {x.deviceId && <span className="text-xs text-muted-foreground">{t("newDevice.video.alreadyAdded")}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="grid gap-3 sm:grid-cols-4">
        <F label={t("newDevice.video.name")} wide>
          <input required maxLength={80} className={input} value={f.name} onChange={set("name")} placeholder={recorder ? "NVR Bloco H" : "Hall Bloco H"} />
        </F>
        <F label={t("newDevice.video.host")} hint={t("newDevice.video.hostHint")} wide>
          <input required className={`${input} font-mono`} value={f.host} onChange={set("host")} placeholder="10.0.0.20" />
        </F>
        <F label={t("newDevice.video.username")}>
          <input className={input} autoComplete="off" value={f.username} onChange={set("username")} />
        </F>
        <F label={t("newDevice.video.password")} hint={t("newDevice.video.passwordHint")}>
          <input type="password" className={input} autoComplete="new-password" value={f.password} onChange={set("password")} />
        </F>
        <F label={t("newDevice.video.rtspPort")}>
          <input required type="number" min={1} max={65535} className={input} value={f.rtspPort} onChange={set("rtspPort")} />
        </F>
        <F label={t("newDevice.video.httpPort")}>
          <input required type="number" min={1} max={65535} className={input} value={f.httpPort} onChange={set("httpPort")} />
        </F>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" disabled={!f.host.trim() || probing} onClick={() => void read()}>
          {probing ? t("newDevice.video.reading") : t("newDevice.video.read")}
        </Button>
        {probeError && <span className="text-sm text-destructive">{probeError}</span>}
        {!info && !probeError && <span className="text-xs text-muted-foreground">{t("newDevice.video.readHint")}</span>}
      </div>
      {info && (
        <div className={`grid gap-1 rounded-lg border p-3 text-sm sm:grid-cols-2 ${info.matches ? "" : "border-amber-500/60 bg-amber-500/5"}`}>
          <span>
            {t("newDevice.video.reported")}: <b>{info.info.model ?? "—"}</b> {info.info.vendor ? `· ${info.info.vendor}` : ""}
          </span>
          <span>
            {t("registry.serial")}: <span className="font-mono">{info.info.serial ?? "—"}</span>
          </span>
          <span>
            MAC: <span className="font-mono">{info.info.mac ?? "—"}</span>
          </span>
          <span>
            {t("newDevice.video.firmware")}: <span className="font-mono">{info.info.firmware ?? "—"}</span>
          </span>
          {info.info.subStream === false && <p className="text-muted-foreground sm:col-span-2">{t("newDevice.video.subOff")}</p>}
          <p className="text-xs text-muted-foreground sm:col-span-2">{info.via ? t("newDevice.video.readBy", { gateway: info.via }) : t("newDevice.video.readByApi")}</p>
          {!info.matches && <p className="text-amber-700 dark:text-amber-400 sm:col-span-2">{t("newDevice.video.mismatch", { reported: info.info.model ?? "?", model: m.name })}</p>}
        </div>
      )}
      {recorder && (
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-muted-foreground">{t("newDevice.video.channels", { n: v.channels })}</legend>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {channels.map((ch) => (
              <label key={ch} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={ch in picked}
                  onChange={(e) => {
                    const next = { ...picked };
                    if (e.target.checked) next[ch] = "";
                    else delete next[ch];
                    setPicked(next);
                  }}
                />
                <span className="w-10 shrink-0 text-muted-foreground">#{ch}</span>
                {ch in picked && <input className={input} value={picked[ch]} onChange={(e) => setPicked({ ...picked, [ch]: e.target.value })} placeholder={`${f.name.trim() || m.name} ${ch}`} />}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <p className="text-xs text-muted-foreground">{t("newDevice.video.hint", { stream: v.streams.find((s) => s.key === v.live)?.note ?? v.live })}</p>
      <Actions busy={busy} disabled={recorder && !chosen.length} label={recorder ? t("newDevice.video.createRecorder") : t("newDevice.video.createCamera")} />
    </form>
  );
}
