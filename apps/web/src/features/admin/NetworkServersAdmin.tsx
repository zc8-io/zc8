import { useState } from "react";
import { LnsMirror } from "@/features/devices/LnsMirror";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { AccordionItem } from "@/components/ui/accordion";
import { useNow } from "@/features/can2/use-now";
import { lnsCall, lnsCertsQuery, lnsMqttQuery, lnsServersQuery, lnsTenantsQuery, saveServerEvents, type LnsProvider, type LnsServer, type NatsMqtt, type ThingParkProbe } from "@/lib/lns";
import { fmtDateTime, t } from "@/i18n";

// Network servers (Administration > Integrations; DECISIONS.md D30, D31, D53): the org's LoRaWAN
// network-server connections and their credentials -- ChirpStack (API key, tenant, MQTT events) and
// ThingPark Community/Enterprise (service account). Secrets are write-only. The mirror (devices,
// gateways, registration, commands) lives in Devices > LoRaWAN.

const input = "rounded border bg-background px-2 py-1.5 text-sm";
const COMMUNITY = "https://community.thingpark.io";

export function NetworkServers({ org }: { org: string }) {
  const servers = useQuery(lnsServersQuery(org));
  if (servers.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (servers.isError) return <p className="text-sm text-destructive">{servers.error.message}</p>;
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {t("lnsAdmin.help")}{" "}
        <Link to="/$org/devices" params={{ org }} search={{ tab: "devices" }} className="text-primary hover:underline">
          {t("lnsAdmin.newDeviceLink")}
        </Link>
      </p>
      {servers.data.length === 0 && <p className="text-sm text-muted-foreground">{t("lnsAdmin.none")}</p>}
      {servers.data.map((s) => (
        <ServerCard key={s.id} org={org} server={s} />
      ))}
    </div>
  );
}

export function ConnectForm({ org, provider, onDone }: { org: string; provider: LnsProvider; onDone: () => void }) {
  const qc = useQueryClient();
  const tp = provider === "thingpark";
  const [f, setF] = useState({ name: tp ? "ThingPark" : "ChirpStack", apiUrl: tp ? COMMUNITY : "https://", apiKey: "", clientId: "", edition: "community" as "community" | "enterprise" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="space-y-3 rounded-lg border p-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await lnsCall(org, "POST", "/servers", tp ? { provider, name: f.name, edition: f.edition, apiUrl: f.apiUrl, clientId: f.clientId, apiKey: f.apiKey } : { name: f.name, apiUrl: f.apiUrl, apiKey: f.apiKey });
          await qc.invalidateQueries({ queryKey: ["lns", org] });
          onDone();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3 className="font-medium">{tp ? t("lnsAdmin.connectThingPark") : t("lns.connectTitle")}</h3>
      <div className="grid gap-2 sm:grid-cols-2">
        <input required className={input} placeholder={t("lns.name")} aria-label={t("lns.name")} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        {tp && (
          <select className={input} aria-label={t("lnsAdmin.edition")} value={f.edition} onChange={(e) => setF({ ...f, edition: e.target.value as typeof f.edition, apiUrl: e.target.value === "community" ? COMMUNITY : "https://" })}>
            <option value="community">ThingPark Community</option>
            <option value="enterprise">ThingPark Enterprise</option>
          </select>
        )}
        <input
          required
          className={`${input} font-mono`}
          placeholder={tp ? "https://thingparkenterprise.eu.actility.com" : "https://networkserver.example"}
          aria-label={t("lns.apiUrl")}
          value={f.apiUrl}
          disabled={tp && f.edition === "community"}
          onChange={(e) => setF({ ...f, apiUrl: e.target.value })}
        />
        {tp && <input required autoComplete="off" className={`${input} font-mono`} placeholder={t("lnsAdmin.clientId")} aria-label={t("lnsAdmin.clientId")} value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} />}
        <input
          required
          type="password"
          autoComplete="off"
          className={input}
          placeholder={tp ? t("lnsAdmin.clientSecret") : t("lns.apiKey")}
          aria-label={tp ? t("lnsAdmin.clientSecret") : t("lns.apiKey")}
          value={f.apiKey}
          onChange={(e) => setF({ ...f, apiKey: e.target.value })}
        />
      </div>
      <p className="text-xs text-muted-foreground">{tp ? t("lnsAdmin.thingParkHelp") : t("lns.apiKeyHelp")}</p>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy}>
          {busy ? t("lnsAdmin.checking") : t("lns.connect")}
        </Button>
        <Button size="sm" type="button" variant="ghost" onClick={onDone}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

function ServerCard({ org, server }: { org: string; server: LnsServer }) {
  const qc = useQueryClient();
  const tp = server.provider === "thingpark";
  const tenants = useQuery({ ...lnsTenantsQuery(org, server.id), enabled: !tp });
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState("");
  const [probe, setProbe] = useState<ThingParkProbe | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["lns", org] });
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      if (ok) setMsg(ok);
      await refresh();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const tenantName = tenants.data?.tenants.find((x) => x.id === server.tenantId)?.name ?? null;
  // One accordion item per server (closed: name, kind, devices, last sync or error).
  return (
    <AccordionItem
      variant="inner"
      remember={`${org}:lns:${server.id}`}
      title={server.name}
      badge={
        <>
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-normal">{tp ? `ThingPark ${server.edition === "enterprise" ? "Enterprise" : "Community"}` : "ChirpStack"}</span>
          {server.lastError && <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-normal text-destructive">{t("lnsAdmin.error")}</span>}
        </>
      }
      meta={`${t("lns.devicesCount", { n: server.devices, r: server.registered })} · ${server.lastSyncAt ? t("lns.lastSync", { when: fmtDateTime(server.lastSyncAt) }) : t("lns.never")}`}
    >
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate font-mono text-xs text-muted-foreground">{server.apiUrl}</p>
          {tp && server.clientId && <p className="font-mono text-xs text-muted-foreground">{t("lnsAdmin.clientId")}: {server.clientId}</p>}
          {server.lastError && <p className="mt-1 text-xs text-destructive">{server.lastError}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => void run(() => lnsCall(org, "POST", `/servers/${server.id}/sync`), t("lnsAdmin.synced"))}>
            {t("lns.sync")}
          </Button>
          {tp && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => setProbe(await lnsCall<ThingParkProbe>(org, "POST", `/servers/${server.id}/probe`)))}>
              {t("lnsAdmin.probe")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => window.confirm(t("lns.disconnectConfirm", { name: server.name })) && void run(() => lnsCall(org, "DELETE", `/servers/${server.id}`))}
          >
            {t("lns.disconnect")}
          </Button>
        </div>
      </div>

      {!tp && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t("lns.tenant")}:</span>
          {tenants.data && tenants.data.tenants.length > 1 ? (
            <select
              className={`${input} h-7 py-0 text-xs`}
              value={server.tenantId ?? ""}
              aria-label={t("lns.tenant")}
              disabled={busy}
              onChange={(e) => {
                const id = e.target.value;
                if (id && window.confirm(t("lns.tenantConfirm"))) void run(() => lnsCall(org, "PATCH", `/servers/${server.id}`, { tenantId: id }));
              }}
            >
              {!server.tenantId && <option value="">{t("lns.tenantPick")}</option>}
              {tenants.data.tenants.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          ) : (
            <b className="font-medium text-foreground">{tenantName ?? (server.tenantId ? `${server.tenantId.slice(0, 8)}…` : t("lns.tenantNone"))}</b>
          )}
        </div>
      )}

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => lnsCall(org, "PATCH", `/servers/${server.id}`, { apiKey: secret }), t("lns.panel.saved")).then(() => setSecret(""));
        }}
      >
        <input
          type="password"
          autoComplete="off"
          className={`${input} min-w-60 flex-1`}
          placeholder={tp ? t("lnsAdmin.newSecret") : t("lnsAdmin.newKey")}
          aria-label={tp ? t("lnsAdmin.newSecret") : t("lnsAdmin.newKey")}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <Button size="sm" variant="outline" type="submit" disabled={busy || secret.length < 8}>
          {t("lnsAdmin.replace")}
        </Button>
      </form>

      {tp && <NatsMqttPanel org={org} server={server} />}
      <EventsForm org={org} server={server} onSaved={refresh} />
      <details className="rounded-md border">
        <summary className="cursor-pointer px-3 py-2 text-sm font-medium">{t("lnsAdmin.mirror", { n: server.devices, r: server.registered })}</summary>
        <div className="border-t p-3">
          <LnsMirror org={org} server={server} />
        </div>
      </details>
      {probe && <ProbeTable probe={probe} />}
      {msg && (
        <p className="text-xs" role="status">
          {msg}
        </p>
      )}
    </div>
    </AccordionItem>
  );
}

// The recommended way for ThingPark (D53): its MQTT connection publishes to zc8's NATS (an MQTT
// broker itself) with a password zc8 generates -- nothing to create by hand anywhere, and the
// password only opens this connection's own topics.
function NatsMqttPanel({ org, server }: { org: string; server: LnsServer }) {
  const qc = useQueryClient();
  const q = useQuery(lnsMqttQuery(org, server.id));
  const [issued, setIssued] = useState<NatsMqtt | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const d = issued ?? q.data;
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ["lns", org] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!d) return null;
  const has = !!issued || (q.data?.issued ?? server.hasNatsMqtt);
  return (
    <div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{t("lnsAdmin.nats.title")}</span>
        <span className="text-xs text-muted-foreground">{has ? (q.data?.issuedAt ? t("lnsAdmin.nats.issuedAt", { when: fmtDateTime(q.data.issuedAt) }) : t("lnsAdmin.nats.issued")) : t("lnsAdmin.nats.notIssued")}</span>
      </div>
      <p className="text-xs text-muted-foreground">{t("lnsAdmin.nats.help")}</p>
      <dl className="grid gap-1.5 text-xs sm:grid-cols-[9rem_1fr]">
        <CopyRow label={t("lnsAdmin.nats.url")} value={d.url} />
        <CopyRow label={t("lnsAdmin.nats.username")} value={d.username} />
        {issued?.password ? (
          <CopyRow label={t("lnsAdmin.nats.password")} value={issued.password} secret />
        ) : (
          <>
            <dt className="text-muted-foreground">{t("lnsAdmin.nats.password")}</dt>
            <dd className="text-muted-foreground">{has ? t("lnsAdmin.nats.passwordHidden") : "—"}</dd>
          </>
        )}
        <CopyRow label={t("lnsAdmin.nats.uplink")} value={d.uplinkTopic} />
        <CopyRow label={t("lnsAdmin.nats.downlink")} value={d.downlinkTopic} />
        <dt className="text-muted-foreground">QoS</dt>
        <dd>1</dd>
      </dl>
      {issued?.password && <p className="text-xs font-medium text-amber-700 dark:text-amber-300">{t("lnsAdmin.nats.onceWarning")}</p>}
      {err && <p className="text-xs text-destructive">{err}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy}
          onClick={() => (!has || window.confirm(t("lnsAdmin.nats.replaceConfirm"))) && void act(async () => setIssued(await lnsCall<NatsMqtt>(org, "POST", `/servers/${server.id}/mqtt`)))}
        >
          {has ? t("lnsAdmin.nats.replace") : t("lnsAdmin.nats.generate")}
        </Button>
        {has && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() =>
              window.confirm(t("lnsAdmin.nats.revokeConfirm")) &&
              void act(async () => {
                await lnsCall(org, "DELETE", `/servers/${server.id}/mqtt`);
                setIssued(null);
              })
            }
          >
            {t("lnsAdmin.nats.revoke")}
          </Button>
        )}
      </div>
    </div>
  );
}

function CopyRow({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <dt className="self-center text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1.5">
        <code className={`min-w-0 flex-1 truncate rounded bg-background px-1.5 py-1 font-mono ${secret ? "text-amber-700 dark:text-amber-300" : ""}`}>{value}</code>
        <Button
          size="xs"
          variant="outline"
          type="button"
          onClick={() =>
            void navigator.clipboard?.writeText(value).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? t("common.copied") : t("common.copy")}
        </Button>
      </dd>
    </>
  );
}

function ProbeTable({ probe }: { probe: ThingParkProbe }) {
  if (!probe.token) return <p className="text-sm text-destructive">{probe.tokenError}</p>;
  return (
    <div className="overflow-x-auto rounded border">
      <p className="px-3 pt-2 text-xs text-emerald-700 dark:text-emerald-400">{t("lnsAdmin.probeSignedIn")}</p>
      <table className="w-full text-xs">
        <thead className="text-left text-muted-foreground">
          <tr>
            <th className="px-3 py-1.5 font-medium">{t("lnsAdmin.probeEndpoint")}</th>
            <th className="px-3 py-1.5 font-medium">HTTP</th>
            <th className="px-3 py-1.5 font-medium">{t("lnsAdmin.probeItems")}</th>
            <th className="px-3 py-1.5 font-medium">{t("lnsAdmin.probeFields")}</th>
          </tr>
        </thead>
        <tbody>
          {probe.endpoints.map((e) => (
            <tr key={e.path} className="border-t align-top">
              <td className="px-3 py-1.5">
                {e.name}
                <span className="block font-mono text-[10px] text-muted-foreground">{e.path}</span>
              </td>
              <td className={`px-3 py-1.5 tabular-nums ${e.status && e.status < 400 ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{e.status ?? e.error ?? "—"}</td>
              <td className="px-3 py-1.5 tabular-nums">{e.count ?? "—"}</td>
              <td className="px-3 py-1.5 font-mono text-[10px] text-muted-foreground">{e.fields.join(", ") || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ChirpStack's MQTT integration (services/input/lns, DECISIONS.md D31): uplinks for verification
// and forwarding, txack/ack for delivery status.
function EventsForm({ org, server, onSaved }: { org: string; server: LnsServer; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const tp = server.provider === "thingpark";
  // ThingPark (D53): default topics under the org's prefix; the API applies the same on save.
  const base = `zc8/${org}/thingpark/${server.id.replaceAll("-", "").slice(-8)}`;
  const chirpDefault = server.mqttTopic === "application/+/device/+/event/+";
  const [f, setF] = useState({
    mqttUrl: server.mqttUrl ?? "",
    mqttUsername: server.mqttUsername ?? "",
    mqttPassword: "",
    mqttTopic: tp && chirpDefault ? `${base}/uplink/+` : server.mqttTopic,
    mqttDownlinkTopic: server.mqttDownlinkTopic ?? `${base}/downlink/+`,
    forwardUplinks: server.forwardUplinks,
    mqttAuth: server.mqttAuth,
  });
  const certs = f.mqttAuth === "certificates";
  const [msg, setMsg] = useState<string | null>(null);
  const now = useNow(30_000);
  const live = server.eventsSeenAt && now - new Date(server.eventsSeenAt).getTime() < 15 * 60_000;
  return (
    <div className="rounded-lg border p-3">
      <button type="button" className="flex w-full items-center justify-between gap-2 text-left text-sm" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="font-medium">{tp ? t("lnsAdmin.mqtt.titleOwn") : t("lns.events.title")}</span>
        <span className={`rounded px-1.5 py-0.5 text-xs ${live ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground"}`}>
          {server.mqttUrl ? (server.eventsSeenAt ? t("lns.events.last", { when: fmtDateTime(server.eventsSeenAt) }) : t("lns.events.waiting")) : t("lns.events.off")}
        </span>
      </button>
      {open && (
        <form
          className="mt-3 space-y-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setMsg(null);
            try {
              const r = (await saveServerEvents(org, server.id, { ...f, mqttPassword: f.mqttPassword || undefined, mqttAuth: tp ? undefined : f.mqttAuth })) as LnsServer & { certificates?: { issued: number; failed: number; errors: string[] } };
              if (r.certificates) setMsg(t("lnsAdmin.certs.switched", { issued: r.certificates.issued, failed: r.certificates.failed }) + (r.certificates.errors[0] ? ` ${r.certificates.errors[0]}` : ""));
              setF({ ...f, mqttPassword: "" });
              setMsg((m) => m ?? t("lns.panel.saved"));
              onSaved();
            } catch (err) {
              setMsg((err as Error).message);
            }
          }}
        >
          <p className="text-xs text-muted-foreground">{tp ? t("lnsAdmin.mqtt.help") : t("lns.events.help")}</p>
          {!tp && (
            <div className="flex flex-wrap gap-3 text-sm">
              {(["certificates", "password"] as const).map((m) => (
                <label key={m} className="flex items-center gap-1.5">
                  <input type="radio" name={`auth-${server.id}`} checked={f.mqttAuth === m} onChange={() => setF({ ...f, mqttAuth: m })} />
                  {t(`lnsAdmin.certs.mode.${m}`)}
                </label>
              ))}
            </div>
          )}
          {!tp && certs && <p className="rounded-md bg-muted/50 p-2.5 text-xs text-muted-foreground">{t("lnsAdmin.certs.help")}</p>}
          <div className="grid gap-2 sm:grid-cols-2">
            <input className={`${input} font-mono`} placeholder={tp ? "mqtts://mqtt.example.com:8883" : "tcp://networkserver.example:1883"} aria-label={t("lns.events.url")} value={f.mqttUrl} onChange={(e) => setF({ ...f, mqttUrl: e.target.value })} />
            {certs ? (
              <span className="self-center font-mono text-xs text-muted-foreground">application/{"{id}"}/device/+/event/+</span>
            ) : (
              <input className={`${input} font-mono`} aria-label={t("lns.events.topic")} value={f.mqttTopic} onChange={(e) => setF({ ...f, mqttTopic: e.target.value })} />
            )}
            {!certs && <input className={input} placeholder={t("lns.events.username")} aria-label={t("lns.events.username")} value={f.mqttUsername} onChange={(e) => setF({ ...f, mqttUsername: e.target.value })} />}
            {!certs && <input
              type="password"
              autoComplete="off"
              className={input}
              placeholder={server.hasMqttPassword ? t("lns.events.passwordKeep") : t("lns.events.password")}
              aria-label={t("lns.events.password")}
              value={f.mqttPassword}
              onChange={(e) => setF({ ...f, mqttPassword: e.target.value })}
            />}
            {tp && (
              <input className={`${input} font-mono sm:col-span-2`} aria-label={t("lnsAdmin.mqtt.downlinkTopic")} placeholder={t("lnsAdmin.mqtt.downlinkTopic")} value={f.mqttDownlinkTopic} onChange={(e) => setF({ ...f, mqttDownlinkTopic: e.target.value })} />
            )}
          </div>
          {tp && (
            <div className="space-y-1 rounded-md bg-muted/50 p-2.5 text-xs">
              <p className="font-medium">{t("lnsAdmin.mqtt.inThingPark")}</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                <li>{t("lnsAdmin.mqtt.tpBroker")}</li>
                <li>
                  {t("lnsAdmin.mqtt.tpUplink")} <code className="font-mono text-foreground">{f.mqttTopic.replace(/\/\+$/, "/{DevEUI}")}</code>
                </li>
                <li>
                  {t("lnsAdmin.mqtt.tpDownlink")} <code className="font-mono text-foreground">{f.mqttDownlinkTopic}</code>
                </li>
                <li>{t("lnsAdmin.mqtt.tpQos")}</li>
              </ul>
            </div>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={f.forwardUplinks} onChange={(e) => setF({ ...f, forwardUplinks: e.target.checked })} /> {t("lns.events.forward")}
          </label>
          {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
          <Button size="sm" type="submit">
            {t("common.save")}
          </Button>
          {!tp && server.mqttAuth === "certificates" && <CertList org={org} server={server} />}
        </form>
      )}
    </div>
  );
}

// Per-application certificates (D53): issued and renewed by zc8 through the ChirpStack API; each
// opens one TLS connection limited to its application's topics.
function CertList({ org, server }: { org: string; server: LnsServer }) {
  const qc = useQueryClient();
  const q = useQuery(lnsCertsQuery(org, server.id));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const issue = async (renew: boolean) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await lnsCall<{ issued: number; failed: number; errors: string[] }>(org, "POST", `/servers/${server.id}/certificates${renew ? "?renew=1" : ""}`);
      setMsg(t("lnsAdmin.certs.switched", { issued: r.issued, failed: r.failed }) + (r.errors[0] ? ` ${r.errors[0]}` : ""));
      await qc.invalidateQueries({ queryKey: ["lns", org, server.id, "certs"] });
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const apps = q.data?.applications ?? [];
  return (
    <div className="space-y-2 pt-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium">{t("lnsAdmin.certs.title", { n: apps.length })}</span>
        <Button size="xs" variant="outline" type="button" disabled={busy} onClick={() => void issue(false)}>
          {t("lnsAdmin.certs.issueMissing")}
        </Button>
        <Button size="xs" variant="ghost" type="button" disabled={busy} onClick={() => window.confirm(t("lnsAdmin.certs.renewConfirm")) && void issue(true)}>
          {t("lnsAdmin.certs.renewAll")}
        </Button>
      </div>
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
      <div className="max-h-72 overflow-auto rounded border">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-muted/80 text-left text-muted-foreground">
            <tr>
              <th className="px-2 py-1 font-medium">{t("lns.col.application")}</th>
              <th className="px-2 py-1 font-medium">{t("lnsAdmin.certs.expires")}</th>
              <th className="px-2 py-1 font-medium">{t("lnsAdmin.certs.connection")}</th>
            </tr>
          </thead>
          <tbody>
            {apps.map((a) => (
              <tr key={a.id} className="border-t align-top">
                <td className="px-2 py-1">{a.name}</td>
                <td className={`px-2 py-1 ${a.certError ? "text-destructive" : ""}`}>{a.certError ? a.certError : a.expiresAt ? fmtDateTime(a.expiresAt) : a.hasCert ? "—" : t("lnsAdmin.certs.none")}</td>
                <td className={`px-2 py-1 ${a.connError ? "text-destructive" : a.seenAt ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}`}>
                  {a.connError ?? (a.seenAt ? t("lnsAdmin.certs.connected", { when: fmtDateTime(a.seenAt) }) : "—")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
