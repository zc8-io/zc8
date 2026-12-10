import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, X } from "lucide-react";
import { LiveFeed, type LiveMode, type LivePick } from "@/features/devices/LiveFeed";
import { LiveChart } from "@/features/realtime/LiveChart";
import { registryFetch } from "@/features/registry/api";
import type { Asset, Device, Sensor } from "@/features/registry/types";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

// Live (DECISIONS.md D59): everything arriving right now, as the Devices app's live feed -- by device,
// asset or sensor, with play/pause, clear and filter tags -- and a click on any reading pins its
// real-time chart here (LiveChart over that reading's own NATS subject). Pins are remembered per org
// in this browser.

const MODES: LiveMode[] = ["devices", "assets", "sensors"];
const MAX_PINS = 8;
const NONE: never[] = [];
type Pin = LivePick;

const storeKey = (org: string) => `zc8.live.pins.${org}`;
function readPins(org: string): Pin[] {
  try {
    const v = JSON.parse(localStorage.getItem(storeKey(org)) ?? "[]") as Pin[];
    return Array.isArray(v) ? v.filter((p) => typeof p.subject === "string" && p.subject.split(".").length === 5).slice(0, MAX_PINS) : [];
  } catch {
    return [];
  }
}

export function LiveApp({ org, initial }: { org: string; initial?: Pin | null }) {
  const [mode, setMode] = useState<LiveMode>("devices");
  const [pins, setPins] = useState<Pin[]>(() => {
    const saved = readPins(org);
    return initial && !saved.some((p) => p.subject === initial.subject && p.sensorType === initial.sensorType) ? [initial, ...saved].slice(0, MAX_PINS) : saved;
  });
  useEffect(() => {
    try {
      localStorage.setItem(storeKey(org), JSON.stringify(pins));
    } catch {
      // per-browser convenience only
    }
  }, [org, pins]);
  const devices = useQuery({ queryKey: ["registry", "devices"], queryFn: () => registryFetch<Device[]>("/devices") }).data ?? (NONE as Device[]);
  const assets = useQuery({ queryKey: ["registry", "assets"], queryFn: () => registryFetch<Asset[]>("/assets") }).data ?? (NONE as Asset[]);
  const sensors = useQuery({ queryKey: ["registry", "sensors"], queryFn: () => registryFetch<Sensor[]>("/sensors") }).data ?? (NONE as Sensor[]);

  const pin = (p: LivePick) =>
    setPins((cur) => (cur.some((x) => x.subject === p.subject && x.sensorType === p.sensorType) ? cur : [p, ...cur].slice(0, MAX_PINS)));

  return (
    <main className="mx-auto w-full max-w-[110rem] space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Activity className="size-5 text-emerald-600" />
        <h1 className="text-xl font-semibold">{t("apps.live")}</h1>
        <nav className="ml-auto flex gap-1 rounded-lg border p-1 text-sm">
          {MODES.map((m) => (
            <button key={m} type="button" onClick={() => setMode(m)} className={cn("rounded-md px-3 py-1", m === mode ? "bg-primary text-primary-foreground" : "hover:bg-muted")}>
              {t(`devices.tabs.${m}`)}
            </button>
          ))}
        </nav>
      </div>
      <p className="text-sm text-muted-foreground">{t("live.lead")}</p>

      {pins.length > 0 && (
        <section className="grid gap-3 lg:grid-cols-2">
          {pins.map((p) => {
            const [, o, team, vis, device] = p.subject.split(".") as [string, string, string, "t" | "o" | "p", string];
            return (
              <div key={`${p.subject}|${p.sensorType}`} className="relative bg-card">
                <button type="button" onClick={() => setPins(pins.filter((x) => x !== p))} className="absolute -top-2 -right-2 z-10 rounded-full border bg-card p-1 text-muted-foreground shadow-xs hover:bg-muted" aria-label={t("live.unpin")}>
                  <X className="size-4" />
                </button>
                <LiveChart org={o} team={team} vis={vis} device={device} sensorType={p.sensorType} label={p.label} />
              </div>
            );
          })}
        </section>
      )}
      {!pins.length && <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{t("live.noPins")}</p>}

      <LiveFeed org={org} mode={mode} devices={devices} assets={assets} sensors={sensors} embedded onPick={pin} />
    </main>
  );
}
