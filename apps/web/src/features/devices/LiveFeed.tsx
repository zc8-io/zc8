import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Pause, Play, Trash2, X } from "lucide-react";
import { subjectToken } from "@zc8/types";
import { connectRealtime, type RealtimeHandle } from "@/lib/nats-realtime";
import { meContextQuery } from "@/lib/me-context";
import { cn } from "@/lib/utils";
import { fmtNumber, fmtTime, t } from "@/i18n";
import type { Asset, Device, Sensor } from "@/features/registry/types";

// Live data on the Devices app's Devices / Assets / Sensors tabs (DECISIONS.md D56): every reading
// the parser publishes for this org (NATS rt.{org}.{team}.{vis}.{device}, one message per sensor
// type) as a rolling table, newest first -- play/pause, clear, a row limit, and tags to narrow it
// (Devices: connectivity, network server, model, device; Assets: asset; Sensors: sensor type).
// Readings of one device at one timestamp share a row (Devices/Assets); on Sensors each is its own.
// What arrives is exactly what the user may read live (services/nats-auth grants): owners/admins
// the whole org, members org-visible + public + their teams' devices.

export type LiveMode = "devices" | "assets" | "sensors";
type RtPoint = { device: string; sensor_type: string; value: number; timestamp: string };
type Row = { key: string; at: number; device: string; subject: string; values: { type: string; value: number }[] };
// What a click on a reading hands to the page (the Live app pins its real-time chart): the NATS subject
// it came on (rt.{org}.{team}.{vis}.{device}) and the sensor type.
export type LivePick = { subject: string; sensorType: string; label: string };
type Tag = { cat: string; value: string };

const LIMITS = [20, 50, 100, 200] as const;
const CATS: Record<LiveMode, string[]> = { devices: ["conn", "net", "model", "device"], assets: ["asset"], sensors: ["sensor"] };
const NET_LABEL: Record<string, string> = { chirpstackv4: "chirpstack", thingpark: "thingpark" };

const deviceName = (d: Device) => d.serial_number || d.dev_eui || d.gateway_id || `${d.device_model} ${d.id.slice(-6)}`;
const fmtValue = (v: number) => (Number.isInteger(v) ? fmtNumber(v) : fmtNumber(v, { maximumFractionDigits: 3 }));

function readCollapsed(): boolean {
  try {
    return localStorage.getItem("zc8.liveFeed.collapsed") === "1";
  } catch {
    return false;
  }
}

export function LiveFeed({ org, mode, devices, assets, sensors, embedded = false, onPick }: { org: string; mode: LiveMode; devices: Device[]; assets: Asset[]; sensors: Sensor[]; embedded?: boolean; onPick?: (p: LivePick) => void }) {
  const { data: me } = useQuery(meContextQuery);
  const myOrg = me?.orgs.find((o) => o.slug === org);
  const orgId = myOrg?.id;
  const wholeOrg = myOrg?.role === "owner" || myOrg?.role === "admin";
  const teamKey = (myOrg?.teams ?? [])
    .filter((tm) => tm.isMember)
    .map((tm) => tm.id)
    .join(",");

  const [rows, setRows] = useState<Row[]>([]);
  const [limit, setLimit] = useState<number>(50);
  const [paused, setPaused] = useState(false);
  const [skipped, setSkipped] = useState(0);
  const [connected, setConnected] = useState<"connecting" | "up" | "off">("connecting");
  const [collapsedPref, setCollapsed] = useState(readCollapsed);
  const collapsed = !embedded && collapsedPref;
  const [tags, setTags] = useState<Tag[]>([]);
  const [draft, setDraft] = useState("");

  // Registry lookups by the 32-hex subject token the points carry.
  const byToken = useMemo(() => new Map(devices.map((d) => [subjectToken(d.id), d])), [devices]);
  const assetName = useMemo(() => new Map(assets.map((a) => [a.id, a.asset_name])), [assets]);

  // Tags apply as you read (not as messages arrive): changing them re-filters what is already in the table.
  const tagOf = (d: Device | undefined, cat: string): string[] => {
    if (!d) return [];
    if (cat === "conn") return [d.device_type];
    if (cat === "net") return [d.network_server ? (NET_LABEL[d.network_server.provider] ?? d.network_server.provider) : "none"];
    if (cat === "model") return [d.device_model];
    if (cat === "device") return [deviceName(d)];
    if (cat === "asset") return d.asset_id ? [assetName.get(d.asset_id) ?? ""] : [];
    return [];
  };
  const suggestions = useMemo(() => {
    const out = new Set<string>();
    for (const cat of CATS[mode]) {
      if (cat === "sensor") for (const s of sensors) out.add(`sensor:${s.sensor_type}`);
      else for (const d of devices) for (const v of tagOf(d, cat)) if (v) out.add(`${cat}:${v}`);
    }
    return [...out].sort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, devices, sensors, assetName]);

  const pausedRef = useRef(paused);
  const limitRef = useRef(limit);
  const modeRef = useRef(mode);
  useEffect(() => {
    pausedRef.current = paused;
    limitRef.current = limit;
    modeRef.current = mode;
  }, [paused, limit, mode]);

  useEffect(() => {
    if (!orgId) return;
    let closed = false;
    let handle: RealtimeHandle | null = null;
    // Points arrive in bursts (one message per sensor type); render at most every 250 ms.
    let pending: (RtPoint & { subject: string })[] = [];
    const flush = setInterval(() => {
      if (!pending.length) return;
      const batch = pending;
      pending = [];
      setRows((prev) => {
        let next = prev;
        for (const p of batch) {
          const at = Date.parse(p.timestamp);
          const merge = modeRef.current !== "sensors";
          const key = merge ? `${p.device}|${p.timestamp}` : `${p.device}|${p.timestamp}|${p.sensor_type}`;
          const i = merge ? next.findIndex((r) => r.key === key) : -1;
          if (i >= 0) {
            const r = next[i]!;
            const values = [...r.values.filter((v) => v.type !== p.sensor_type), { type: p.sensor_type, value: p.value }].sort((a, b) => a.type.localeCompare(b.type));
            next = [...next.slice(0, i), { ...r, values }, ...next.slice(i + 1)];
          } else next = [{ key, at, device: p.device, subject: p.subject, values: [{ type: p.sensor_type, value: p.value }] }, ...next];
        }
        return next.slice(0, 1000);
      });
    }, 250);
    const o = subjectToken(orgId);
    (async () => {
      try {
        handle = await connectRealtime();
      } catch {
        setConnected("off");
        return;
      }
      if (closed) return void handle.close();
      setConnected("up");
      const subjects = wholeOrg ? [`rt.${o}.>`] : [`rt.${o}.*.o.>`, `rt.${o}.*.p.>`, ...teamKey.split(",").filter(Boolean).map((tm) => `rt.${o}.${subjectToken(tm)}.t.>`)];
      for (const subject of subjects) {
        void (async () => {
          try {
            for await (const msg of handle!.nc.subscribe(subject)) {
              if (pausedRef.current) {
                setSkipped((n) => n + 1);
                continue;
              }
              try {
                const p = JSON.parse(new TextDecoder().decode(msg.data)) as RtPoint;
                if (p.device && p.sensor_type) pending.push({ ...p, subject: msg.subject });
              } catch {
                // not a point
              }
            }
          } catch {
            // a subject this user may not read: keep the others
          }
        })();
      }
    })();
    return () => {
      closed = true;
      clearInterval(flush);
      void handle?.close();
    };
  }, [orgId, wholeOrg, teamKey]);

  const visible = useMemo(() => {
    const byCat = new Map<string, Set<string>>();
    for (const tg of tags) {
      if (!CATS[mode].includes(tg.cat)) continue;
      byCat.set(tg.cat, (byCat.get(tg.cat) ?? new Set()).add(tg.value));
    }
    const out: Row[] = [];
    for (const r of rows) {
      const d = byToken.get(r.device);
      let ok = true;
      let values = r.values;
      for (const [cat, want] of byCat) {
        if (cat === "sensor") {
          values = values.filter((v) => want.has(v.type));
          if (!values.length) ok = false;
        } else if (!tagOf(d, cat).some((v) => want.has(v))) ok = false;
      }
      if (ok) out.push(values === r.values ? r : { ...r, values });
      if (out.length >= limit) break;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, tags, mode, limit, byToken, assetName]);

  const addTag = (raw: string) => {
    const s = raw.trim();
    if (!s) return;
    const i = s.indexOf(":");
    const tag: Tag = i > 0 && CATS[mode].includes(s.slice(0, i)) ? { cat: s.slice(0, i), value: s.slice(i + 1) } : { cat: CATS[mode][CATS[mode].length - 1]!, value: s };
    if (!tags.some((x) => x.cat === tag.cat && x.value === tag.value)) setTags([...tags, tag]);
    setDraft("");
  };
  const toggleCollapsed = () => {
    setCollapsed((c) => {
      try {
        localStorage.setItem("zc8.liveFeed.collapsed", c ? "0" : "1");
      } catch {
        // storage unavailable: just this view
      }
      return !c;
    });
  };
  const modeTags = tags.filter((x) => CATS[mode].includes(x.cat));
  // Clickable filter chips: per category, the values in what is streaming now (most frequent first),
  // plus every connectivity / network server the org has. Toggle several; within a category any
  // matches, across categories all must.
  const chips = useMemo(() => {
    const out: { cat: string; values: string[] }[] = [];
    for (const cat of CATS[mode]) {
      if (cat === "device") continue; // too many to list: type it
      const n = new Map<string, number>();
      for (const r of rows.slice(0, 400)) {
        const vals = cat === "sensor" ? r.values.map((v) => v.type) : tagOf(byToken.get(r.device), cat);
        for (const v of vals) if (v) n.set(v, (n.get(v) ?? 0) + 1);
      }
      if (cat === "conn" || cat === "net") for (const d of devices) for (const v of tagOf(d, cat)) if (v && !n.has(v)) n.set(v, 0);
      for (const tg of modeTags) if (tg.cat === cat && !n.has(tg.value)) n.set(tg.value, 0);
      const values = [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([v]) => v);
      if (values.length) out.push({ cat, values });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, mode, devices, byToken, assetName, tags]);
  const [moreOf, setMoreOf] = useState<string | null>(null);
  const isOn = (cat: string, value: string) => tags.some((x) => x.cat === cat && x.value === value);
  const toggleTag = (cat: string, value: string) => setTags(isOn(cat, value) ? tags.filter((x) => !(x.cat === cat && x.value === value)) : [...tags, { cat, value }]);
  const listId = `live-tags-${mode}`;

  return (
    <section className="mb-5 overflow-hidden rounded-xl border bg-card shadow-xs">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <button type="button" onClick={toggleCollapsed} className="flex flex-1 items-center gap-2 text-left">
          <span className={cn("size-2 rounded-full", connected === "up" ? (paused ? "bg-amber-500" : "bg-emerald-500 animate-pulse") : connected === "off" ? "bg-destructive" : "bg-muted-foreground/40")} />
          <span className="text-sm font-medium">{t("live.feed.title")}</span>
          <span className="rounded-full bg-muted px-2 text-xs tabular-nums text-muted-foreground">{visible.length}</span>
          {collapsed ? <ChevronRight className="size-4 text-muted-foreground" /> : <ChevronDown className="size-4 text-muted-foreground" />}
        </button>
        <button type="button" onClick={() => (paused ? (setPaused(false), setSkipped(0)) : setPaused(true))} className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted">
          {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
          {paused ? t("live.feed.play") : t("live.feed.pause")}
        </button>
        <button type="button" onClick={() => setRows([])} className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted">
          <Trash2 className="size-3.5" />
          {t("live.feed.clear")}
        </button>
        <select value={limit} onChange={(e) => setLimit(Number(e.target.value))} className="rounded-md border bg-background px-1.5 py-1 text-xs">
          {LIMITS.map((n) => (
            <option key={n} value={n}>
              {t("live.feed.rows", { n })}
            </option>
          ))}
        </select>
      </div>
      {!collapsed && (
        <>
          <div className="flex flex-wrap items-center gap-1.5 border-t px-3 py-2">
            {modeTags.map((tg) => (
              <span key={`${tg.cat}:${tg.value}`} className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                <span className="opacity-70">{t(`live.feed.cat.${tg.cat}` as "live.feed.cat.conn")}:</span>
                {tg.value}
                <button type="button" onClick={() => setTags(tags.filter((x) => x !== tg))} aria-label={t("live.feed.removeTag")}>
                  <X className="size-3" />
                </button>
              </span>
            ))}
            <input
              list={listId}
              value={draft}
              onChange={(e) => {
                const v = e.target.value;
                // Picking a suggestion adds it right away.
                if (suggestions.includes(v)) addTag(v);
                else setDraft(v);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") addTag(draft);
                if (e.key === "Backspace" && !draft && modeTags.length) setTags(tags.filter((x) => x !== modeTags[modeTags.length - 1]));
              }}
              placeholder={t(`live.feed.tagHint.${mode}`)}
              className="min-w-48 flex-1 bg-transparent text-xs outline-none"
            />
            <datalist id={listId}>
              {suggestions.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            {paused && skipped > 0 && <span className="text-xs text-amber-700 dark:text-amber-400">{t("live.feed.skipped", { n: skipped })}</span>}
          </div>
          {chips.length > 0 && (
            <div className="space-y-1 border-t px-3 py-2">
              {chips.map(({ cat, values }) => {
                const all = moreOf === cat;
                const shown = all ? values : values.slice(0, 12);
                return (
                  <div key={cat} className="flex flex-wrap items-center gap-1">
                    <span className="mr-1 text-[11px] text-muted-foreground">{t(`live.feed.cat.${cat}` as "live.feed.cat.conn")}</span>
                    {shown.map((v) => (
                      <button
                        key={v}
                        type="button"
                        aria-pressed={isOn(cat, v)}
                        onClick={() => toggleTag(cat, v)}
                        className={cn("rounded-full border px-2 py-0.5 text-[11px]", isOn(cat, v) ? "border-primary bg-primary text-primary-foreground" : "hover:bg-muted")}
                      >
                        {v}
                      </button>
                    ))}
                    {values.length > 12 && (
                      <button type="button" onClick={() => setMoreOf(all ? null : cat)} className="text-[11px] text-primary hover:underline">
                        {all ? t("live.feed.less") : t("live.feed.more", { n: values.length - 12 })}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <div className={cn("overflow-auto border-t", embedded ? "max-h-[60vh]" : "max-h-80")}>
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-muted/70 text-left text-muted-foreground backdrop-blur">
                <tr>
                  <th className="w-24 px-3 py-1.5 font-medium">{t("live.feed.time")}</th>
                  {mode === "assets" && <th className="px-3 py-1.5 font-medium">{t("live.feed.cat.asset")}</th>}
                  <th className="px-3 py-1.5 font-medium">{t("live.feed.cat.device")}</th>
                  {mode === "devices" && <th className="px-3 py-1.5 font-medium">{t("live.feed.cat.model")}</th>}
                  <th className="px-3 py-1.5 font-medium">{t("live.feed.data")}</th>
                </tr>
              </thead>
              <tbody>
                {!visible.length && (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                      {connected === "off" ? t("live.feed.unavailable") : connected === "connecting" ? t("live.feed.connecting") : rows.length ? t("live.feed.noneMatch") : t("live.feed.waiting")}
                    </td>
                  </tr>
                )}
                {visible.map((r) => {
                  const d = byToken.get(r.device);
                  return (
                    <tr key={r.key} className="border-t align-top">
                      <td className="px-3 py-1 font-mono whitespace-nowrap text-muted-foreground">{fmtTime(r.at)}</td>
                      {mode === "assets" && <td className="px-3 py-1">{(d?.asset_id && assetName.get(d.asset_id)) || "—"}</td>}
                      <td className="px-3 py-1 font-medium whitespace-nowrap">
                        {d ? deviceName(d) : r.device.slice(-8)}
                        {d?.network_server && <span className="ml-1.5 rounded bg-muted px-1 text-[10px] font-normal text-muted-foreground">{NET_LABEL[d.network_server.provider] ?? d.network_server.provider}</span>}
                      </td>
                      {mode === "devices" && <td className="px-3 py-1 text-muted-foreground">{d?.device_model ?? "—"}</td>}
                      <td className="px-3 py-1">
                        <span className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono">
                          {r.values.map((v) =>
                            onPick ? (
                              <button
                                key={v.type}
                                type="button"
                                title={t("live.feed.pin")}
                                onClick={() => onPick({ subject: r.subject, sensorType: v.type, label: `${d ? deviceName(d) : r.device.slice(-8)} · ${v.type}` })}
                                className="rounded px-1 hover:bg-primary/10 hover:text-primary"
                              >
                                <span className="text-muted-foreground">{v.type}</span> {fmtValue(v.value)}
                              </button>
                            ) : (
                              <span key={v.type}>
                                <span className="text-muted-foreground">{v.type}</span> {fmtValue(v.value)}
                              </span>
                            ),
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
