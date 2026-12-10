import { useEffect, useRef, useState } from "react";
import { subjectToken } from "@zc8/types";
import { connectRealtime, type RealtimeHandle } from "@/lib/nats-realtime";
import { getNatsConnection } from "@/lib/nats";

// The sensor map's live feed (DECISIONS.md D28). Subscribes to every rt.* subject the signed-in user
// may read in this org -- rt.{org}.*.o.> (org-visible), rt.{org}.*.p.> (public) and
// rt.{org}.{team}.t.> for each team they belong to (services/nats-auth grants) -- and turns it into:
//   pulses    device token -> time of its last reading (the map makes that pin shine)
//   vehicles  any device reporting latitude + longitude: a moving marker with a short trail
// Orgs whose teams use the Telemetry app also get the CAN vehicle stream (zc2x.js.telemetry.>,
// the pipeline src/features/can2 reads) for vehicle positions.

export type LiveVehicle = { id: string; label: string; lat: number; lng: number; t: number; speed?: number; heading?: number; trail: { lat: number; lng: number }[]; source: "nats" | "can" };
export type LiveStatus = "off" | "connecting" | "live" | "error";
type RtPoint = { device: string; sensor_type: string; value: number; timestamp: string };

const LAT = new Set(["latitude", "lat", "gps_latitude"]);
const LON = new Set(["longitude", "lon", "lng", "gps_longitude"]);
const SPEED = new Set(["gps_speed", "ground_speed", "speed"]);
const HEADING = new Set(["gps_heading", "heading", "course"]);
const TRAIL = 120;
const STALE_MS = 5 * 60_000;

export function useLiveMap({ orgId, teamIds, can, labels }: { orgId: string | undefined; teamIds: string[]; can: boolean; labels: Map<string, string> }) {
  const [status, setStatus] = useState<LiveStatus>("connecting");
  // Snapshot for rendering, refreshed by the timer below (never computed during render).
  const [snap, setSnap] = useState<{ now: number; vehicles: LiveVehicle[]; pulses: Map<string, number> }>({ now: 0, vehicles: [], pulses: new Map() });
  const pulses = useRef(new Map<string, number>());
  const vehicles = useRef(new Map<string, LiveVehicle & { pending: { lat?: number; lng?: number } }>());
  const dirty = useRef(false);
  const labelsRef = useRef(labels);
  useEffect(() => {
    labelsRef.current = labels;
  }, [labels]);
  const teamKey = teamIds.join(",");

  // Re-render at most ~3x a second when something arrived (and once a second so pulses fade).
  useEffect(() => {
    let lastFade = 0;
    const id = setInterval(() => {
      const now = Date.now();
      if (!dirty.current && now - lastFade < 1000) return;
      dirty.current = false;
      lastFade = now;
      const vs = [...vehicles.current.values()]
        .filter((v) => Number.isFinite(v.lat) && now - v.t < STALE_MS)
        .map(({ pending: _pending, ...v }) => ({ ...v, label: labelsRef.current.get(v.id) ?? v.label }));
      setSnap({ now, vehicles: vs, pulses: new Map(pulses.current) });
    }, 350);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!orgId) return;
    let closed = false;
    let handle: RealtimeHandle | null = null;
    const org = subjectToken(orgId);

    const position = (id: string, label: string, source: LiveVehicle["source"], sensor: string, value: number, t: number) => {
      const isLat = LAT.has(sensor);
      const isLon = LON.has(sensor);
      if (!isLat && !isLon && !SPEED.has(sensor) && !HEADING.has(sensor)) return;
      let v = vehicles.current.get(id);
      if (!v) {
        v = { id, label, lat: NaN, lng: NaN, t, trail: [], source, pending: {} };
        vehicles.current.set(id, v);
      }
      if (SPEED.has(sensor)) v.speed = value;
      else if (HEADING.has(sensor)) v.heading = value;
      else if (isLat) v.pending.lat = value;
      else v.pending.lng = value;
      const { lat, lng } = v.pending;
      if (lat !== undefined && lng !== undefined && Math.abs(lat) > 0.0001 && Math.abs(lng) > 0.0001 && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        v.lat = lat;
        v.lng = lng;
        v.t = t;
        v.pending = {};
        const last = v.trail.at(-1);
        if (!last || last.lat !== lat || last.lng !== lng) v.trail = [...v.trail.slice(-(TRAIL - 1)), { lat, lng }];
      }
      dirty.current = true;
    };

    (async () => {
      try {
        handle = await connectRealtime();
      } catch {
        // /api/nats/connect not configured (e.g. local dev without NATS): the map works, just not live.
        if (!closed) setStatus("off");
        return;
      }
      if (closed) return void handle.close();
      setStatus("live");
      const subjects = [`rt.${org}.*.o.>`, `rt.${org}.*.p.>`, ...teamKey.split(",").filter(Boolean).map((tm) => `rt.${org}.${subjectToken(tm)}.t.>`)];
      for (const subject of subjects) {
        void (async () => {
          try {
            for await (const msg of handle!.nc.subscribe(subject)) {
              const p = JSON.parse(new TextDecoder().decode(msg.data)) as RtPoint;
              const t = Date.parse(p.timestamp) || Date.now();
              pulses.current.set(p.device, Date.now());
              position(p.device, labelsRef.current.get(p.device) ?? p.device.slice(0, 8), "nats", p.sensor_type, p.value, t);
              dirty.current = true;
            }
          } catch {
            // a subject this user may not read: ignore it, keep the others
          }
        })();
      }
    })();

    // Legacy CAN vehicle stream (unauthenticated, separate NATS endpoint) -- only for orgs with
    // the Telemetry app, and only for positions.
    let canSub: { unsubscribe: () => void } | null = null;
    if (can) {
      void getNatsConnection()
        .then((nc) => {
          if (closed) return;
          const sub = nc.subscribe(import.meta.env.VITE_NATS_TELEMETRY_SUBJECT ?? "zc2x.js.telemetry.>");
          canSub = sub;
          void (async () => {
            for await (const msg of sub) {
              try {
                const r = JSON.parse(new TextDecoder().decode(msg.data)) as { device_id: string; sensor_type: string; value: number; timestamp_ms: number };
                position(`can:${r.device_id}`, r.device_id, "can", r.sensor_type, r.value, r.timestamp_ms);
              } catch {
                // not a telemetry record
              }
            }
          })();
        })
        .catch(() => {});
    }

    return () => {
      closed = true;
      canSub?.unsubscribe();
      void handle?.close();
    };
  }, [orgId, teamKey, can]);

  return { status, pulses: snap.pulses, vehicles: snap.vehicles, now: snap.now };
}

// Shine for 2.5 s after a reading.
export const isPulsing = (pulses: Map<string, number>, deviceIds: string[], now: number) => deviceIds.some((d) => now - (pulses.get(subjectToken(d)) ?? 0) < 2500);
