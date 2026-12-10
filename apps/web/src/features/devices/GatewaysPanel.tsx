import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RadioTower } from "lucide-react";
import { Button } from "@/components/ui/button";
import { type GatewayMetric, type LnsGateway, type LnsServer, gatewayMetricsQuery, lnsCall, lnsGatewaysQuery } from "@/lib/lns";
import { fmtDateTime, fmtNumber, fmtTime, fmtDate, t } from "@/i18n";
import { RegisterFields, type RegisterBody } from "./LnsMirror";

// LoRaWAN gateways of one ChirpStack connection (DECISIONS.md D37): state from ChirpStack (synced
// every 2 min; owners/admins are notified when one goes offline), the devices each one heard in
// the last 24 h, registration in zc8 (a registry device of kind "gateway"), packet metrics.
const input = "h-8 rounded-md border bg-background px-2 text-sm";

const STATE: Record<LnsGateway["state"], string> = {
  online: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  offline: "bg-destructive/15 text-destructive",
  never_seen: "bg-muted text-muted-foreground",
};

// New gateways are created from Devices > New device (D55); this lists and imports what the server has.
export function GatewaysPanel({ org, server }: { org: string; server: LnsServer }) {
  const qc = useQueryClient();
  const gws = useQuery(lnsGatewaysQuery(org, server.id));
  const [open, setOpen] = useState<{ id: string; mode: "register" | "metrics" } | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["lns", org] });
  const list = gws.data ?? [];
  const online = list.filter((g) => g.state === "online").length;

  return (
    <section className="space-y-2 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-3">
        <RadioTower className="size-4 text-muted-foreground" aria-hidden />
        <h3 className="font-medium">{t("lns.gw.title")}</h3>
        {gws.data && <span className="text-xs text-muted-foreground">{t("lns.gw.summary", { online, total: list.length })}</span>}
      </div>
      {gws.isPending ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : gws.isError ? (
        <p className="text-sm text-destructive">{gws.error.message}</p>
      ) : !list.length ? (
        <p className="text-sm text-muted-foreground">{t("lns.gw.none")}</p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t("lns.gw.col.gateway")}</th>
                <th className="px-3 py-2 font-medium">{t("lns.gw.col.state")}</th>
                <th className="hidden px-3 py-2 font-medium md:table-cell">{t("lns.gw.col.lastSeen")}</th>
                <th className="px-3 py-2 font-medium">{t("lns.gw.col.heard")}</th>
                <th className="px-3 py-2 font-medium">zc8</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {list.map((g) => {
                const o = open?.id === g.id ? open.mode : null;
                return (
                  <GatewayRow
                    key={g.id}
                    org={org}
                    g={g}
                    open={o}
                    setOpen={(m) => setOpen(m ? { id: g.id, mode: m } : null)}
                    onChanged={async () => {
                      setOpen(null);
                      await refresh();
                    }}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function GatewayRow({ org, g, open, setOpen, onChanged }: { org: string; g: LnsGateway; open: "register" | "metrics" | null; setOpen: (m: "register" | "metrics" | null) => void; onChanged: () => void }) {
  return (
    <>
      <tr className="border-t align-middle">
        <td className="px-3 py-2">
          <div className="font-medium">{g.name}</div>
          <div className="font-mono text-xs text-muted-foreground">{g.gatewayId}</div>
        </td>
        <td className="px-3 py-2">
          <span className={`rounded px-1.5 py-0.5 text-xs ${STATE[g.state]}`}>{t(`lns.gw.state.${g.state}`)}</span>
        </td>
        <td className="hidden px-3 py-2 text-muted-foreground md:table-cell">{g.lastSeenAt ? fmtDateTime(g.lastSeenAt) : "—"}</td>
        <td className="px-3 py-2 text-xs">
          {g.heard.devices ? (
            <span>
              {t("lns.gw.devices", { n: g.heard.devices })}
              {g.heard.rssi != null && <span className="text-muted-foreground"> · {fmtNumber(g.heard.rssi, { maximumFractionDigits: 0 })} dBm</span>}
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </td>
        <td className="px-3 py-2">
          {g.registryDeviceId ? <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-xs text-emerald-700 dark:text-emerald-300">{g.model}</span> : <span className="text-xs text-muted-foreground">{t("lns.notRegistered")}</span>}
        </td>
        <td className="whitespace-nowrap px-3 py-2 text-right">
          <Button size="sm" variant="ghost" onClick={() => setOpen(open === "metrics" ? null : "metrics")}>
            {t("lns.gw.traffic")}
          </Button>
          {!g.registryDeviceId && (
            <Button size="sm" variant="outline" onClick={() => setOpen(open === "register" ? null : "register")}>
              {t("lns.register")}
            </Button>
          )}
        </td>
      </tr>
      {open && (
        <tr className="bg-muted/30">
          <td colSpan={6} className="px-3 py-3">
            {open === "metrics" ? <GatewayTraffic org={org} id={g.id} /> : <RegisterGateway org={org} g={g} onDone={onChanged} />}
          </td>
        </tr>
      )}
    </>
  );
}

function RegisterGateway({ org, g, onDone }: { org: string; g: LnsGateway; onDone: () => void }) {
  const [v, setV] = useState<RegisterBody & { mac?: string }>({ model: "", assetId: null, teamId: null });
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
          await lnsCall(org, "POST", `/gateways/${g.id}/register`, { ...v, mac: v.mac || undefined });
          onDone();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="text-sm font-medium">{t("lns.gw.registerTitle", { name: g.name })}</p>
      <RegisterFields org={org} kind="gateway" value={v} onChange={(x) => setV({ ...v, ...x })} />
      <input className={`${input} w-56 font-mono`} placeholder={t("lns.gw.mac")} aria-label={t("lns.gw.mac")} value={v.mac ?? ""} onChange={(e) => setV({ ...v, mac: e.target.value.trim() })} />
      <p className="text-xs text-muted-foreground">{t("lns.gw.modelHint")}</p>
      {error && <p className="text-xs text-destructive">{error}</p>}
      <Button type="submit" size="sm" disabled={busy || !v.model}>
        {t("lns.register")}
      </Button>
    </form>
  );
}

// Packets per hour (24 h) or per day (7 d / 30 d), received vs sent, from ChirpStack.
function GatewayTraffic({ org, id }: { org: string; id: string }) {
  const [range, setRange] = useState<"24h" | "7d" | "30d">("24h");
  const m = useQuery(gatewayMetricsQuery(org, id, range));
  const sum = (x?: GatewayMetric) => (x?.series[0]?.data ?? []).reduce((a, b) => a + b, 0);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex rounded-md bg-muted p-0.5" role="radiogroup" aria-label={t("lns.gw.range")}>
          {(["24h", "7d", "30d"] as const).map((r) => (
            <button key={r} type="button" role="radio" aria-checked={range === r} onClick={() => setRange(r)} className={`rounded px-2 py-0.5 text-xs ${range === r ? "bg-card shadow-sm" : "text-muted-foreground"}`}>
              {r}
            </button>
          ))}
        </div>
        {m.data && (
          <span className="text-xs text-muted-foreground">
            <span className="inline-block size-2 rounded-sm bg-[var(--chart-1)]" /> {t("lns.gw.rx", { n: fmtNumber(sum(m.data.rx)) })} · <span className="inline-block size-2 rounded-sm bg-[var(--chart-3)]" /> {t("lns.gw.tx", { n: fmtNumber(sum(m.data.tx)) })}
          </span>
        )}
      </div>
      {m.isPending ? <p className="text-xs text-muted-foreground">{t("common.loading")}</p> : m.isError ? <p className="text-xs text-destructive">{m.error.message}</p> : <Bars rx={m.data.rx} tx={m.data.tx} daily={range !== "24h"} />}
    </div>
  );
}

function Bars({ rx, tx, daily }: { rx: GatewayMetric; tx: GatewayMetric; daily: boolean }) {
  const r = rx.series[0]?.data ?? [];
  const s = tx.series[0]?.data ?? [];
  const n = rx.t.length;
  if (!n || Math.max(0, ...r, ...s) === 0) return <p className="text-xs text-muted-foreground">{t("lns.gw.noTraffic")}</p>;
  const max = Math.max(1, ...r, ...s);
  const W = 600, H = 120, B = 18, bw = W / n;
  const every = Math.ceil(n / 8);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-32 w-full max-w-3xl" role="img" aria-label={t("lns.gw.traffic")}>
      <line x1="0" x2={W} y1={H - B} y2={H - B} className="stroke-border" />
      {rx.t.map((ts, i) => {
        const hr = ((r[i] ?? 0) / max) * (H - B - 6);
        const ht = ((s[i] ?? 0) / max) * (H - B - 6);
        return (
          <g key={ts}>
            <rect x={i * bw + bw * 0.1} y={H - B - hr} width={bw * 0.45} height={hr} fill="var(--chart-1)" rx="1">
              <title>{`${daily ? fmtDate(ts) : fmtTime(ts, { hour: "2-digit", minute: "2-digit" })}: ${r[i] ?? 0} rx · ${s[i] ?? 0} tx`}</title>
            </rect>
            <rect x={i * bw + bw * 0.55} y={H - B - ht} width={bw * 0.35} height={ht} fill="var(--chart-3)" rx="1" />
            {i % every === 0 && (
              <text x={i * bw + bw / 2} y={H - 4} textAnchor="middle" fontSize="10" className="fill-muted-foreground">
                {daily ? fmtDate(ts, { day: "2-digit", month: "2-digit" }) : fmtTime(ts, { hour: "2-digit", hourCycle: "h23" })}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
