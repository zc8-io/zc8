import { useMemo, useState } from "react";
import { Building, Car, Cctv, ChevronDown, ChevronUp, Droplets, Layers, Loader2, MapPin, Radio, RotateCw, Wrench, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { t } from "@/i18n";
import type { LiveStatus } from "./use-live-map";

// Layer switcher of the sensor map (DECISIONS.md D28): sensors (filterable by sensor_type), energy
// and water flows, cameras, live vehicles, Smart Buildings, Facilities service requests (D44) -- plus
// the live-feed status.
export type LayerKey = "sensors" | "energy" | "water" | "cameras" | "vehicles" | "buildings" | "requests";
export type Layers = Record<LayerKey, boolean>;

const ICON: Record<LayerKey, LucideIcon> = { sensors: MapPin, energy: Zap, water: Droplets, cameras: Cctv, vehicles: Car, buildings: Building, requests: Wrench };
const COLOR: Record<LayerKey, string> = { sensors: "#818cf8", energy: "#facc15", water: "#38bdf8", cameras: "#f472b6", vehicles: "#34d399", buildings: "#a78bfa", requests: "#ef4444" };

export function LayerPanel({
  layers,
  onLayers,
  available,
  counts,
  sensorTypes,
  typeFilter,
  onTypeFilter,
  groups = [],
  groupFilter = null,
  onGroupFilter,
  live,
  status = {},
}: {
  layers: Layers;
  onLayers: (l: Layers) => void;
  available: LayerKey[];
  counts: Partial<Record<LayerKey, number>>;
  sensorTypes: { type: string; count: number }[];
  typeFilter: string[];
  onTypeFilter: (types: string[]) => void;
  // D58: show only the sensors of one group (device, asset or sensor group).
  groups?: { id: string; name: string; kind: string }[];
  groupFilter?: string | null;
  onGroupFilter?: (id: string | null) => void;
  live: LiveStatus;
  // Per layer: still loading, or failed (with a reload of just that layer -- its queries also
  // retry themselves every 30 s; the page and the other layers are never reloaded).
  status?: Partial<Record<LayerKey, { loading?: boolean; failed?: boolean; busy?: boolean; retry?: () => void }>>;
}) {
  const [open, setOpen] = useState(true);
  const [typesOpen, setTypesOpen] = useState(false);
  const [q, setQ] = useState("");
  const shownTypes = useMemo(() => sensorTypes.filter((s) => !q || s.type.includes(q.toLowerCase())), [sensorTypes, q]);

  return (
    <div className="pointer-events-auto w-64 rounded-xl border border-white/15 bg-slate-950/80 text-sm text-white shadow-xl backdrop-blur">
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2" onClick={() => setOpen(!open)}>
        <Layers className="size-4" />
        <span className="font-semibold">{t("map.layers")}</span>
        <span className="ml-auto flex items-center gap-1.5 text-[11px] text-white/70" title={t(`map.live.${live}Help`)}>
          <Radio className={`size-3.5 ${live === "live" ? "text-emerald-400" : "text-white/40"}`} />
          {t(`map.live.${live}`)}
        </span>
        {open ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
      </button>
      {open && (
        <div className="flex flex-col gap-1 border-t border-white/10 p-2">
          {available.map((k) => {
            const Icon = ICON[k];
            return (
              <div key={k}>
                <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-white/10">
                  <input type="checkbox" checked={layers[k]} onChange={(e) => onLayers({ ...layers, [k]: e.target.checked })} className="accent-sky-400" />
                  <Icon className="size-4" style={{ color: COLOR[k] }} />
                  <span className="flex-1">{t(`map.layer.${k}`)}</span>
                  {status[k]?.failed ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        status[k]?.retry?.();
                      }}
                      disabled={status[k]?.busy}
                      title={`${t("map.layerFailed")} · ${t("common.partAutoRetry")}`}
                      aria-label={`${t("common.partRetry")}: ${t(`map.layer.${k}`)}`}
                      className="flex size-6 items-center justify-center rounded-full bg-red-500/25 text-red-200 hover:bg-red-500/40 disabled:opacity-70"
                    >
                      <RotateCw className={`size-3.5 ${status[k]?.busy ? "animate-spin" : ""}`} />
                    </button>
                  ) : status[k]?.loading ? (
                    <Loader2 className="size-3.5 animate-spin text-white/60" aria-label={t("common.loading")} />
                  ) : (
                    counts[k] !== undefined && <span className="text-xs text-white/60">{counts[k]}</span>
                  )}
                  {k === "sensors" && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        setTypesOpen(!typesOpen);
                      }}
                      className={`rounded px-1.5 text-[11px] ${typeFilter.length ? "bg-sky-500/30 text-sky-100" : "text-white/60 hover:bg-white/10"}`}
                    >
                      {typeFilter.length ? t("map.nTypes", { n: typeFilter.length }) : t("map.allTypes")}
                    </button>
                  )}
                </label>
                {k === "sensors" && groups.length > 0 && onGroupFilter && (
                  <div className="mx-2 mb-1">
                    <select
                      value={groupFilter ?? ""}
                      onChange={(e) => onGroupFilter(e.target.value || null)}
                      aria-label={t("map.group")}
                      className={`w-full rounded bg-white/10 px-2 py-1 text-xs ${groupFilter ? "text-sky-100" : "text-white/70"}`}
                    >
                      <option value="" className="text-black">{t("map.allGroups")}</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id} className="text-black">
                          {g.name} · {t(`groups.kind.${g.kind as "device"}`)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {k === "sensors" && typesOpen && (
                  <div className="mx-2 mb-1 rounded-md bg-white/5 p-2">
                    <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("map.searchTypes")} className="mb-1 w-full rounded bg-white/10 px-2 py-1 text-xs text-white placeholder:text-white/40" />
                    <ul className="max-h-48 overflow-y-auto">
                      {shownTypes.map((s) => (
                        <li key={s.type}>
                          <label className="flex cursor-pointer items-center gap-2 px-1 py-0.5 text-xs hover:bg-white/10">
                            <input
                              type="checkbox"
                              checked={typeFilter.includes(s.type)}
                              onChange={(e) => onTypeFilter(e.target.checked ? [...typeFilter, s.type] : typeFilter.filter((x) => x !== s.type))}
                              className="accent-sky-400"
                            />
                            <span className="flex-1 truncate">{s.type}</span>
                            <span className="text-white/50">{s.count}</span>
                          </label>
                        </li>
                      ))}
                    </ul>
                    {typeFilter.length > 0 && (
                      <button type="button" className="mt-1 text-[11px] text-sky-300 hover:underline" onClick={() => onTypeFilter([])}>
                        {t("map.allTypes")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
