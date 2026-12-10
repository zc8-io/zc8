import { useEffect, type ReactNode } from "react";
import { AdvancedMarker, APIProvider, Map, useMap, useMapsLibrary } from "@vis.gl/react-google-maps";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { runtimeConfigQuery } from "@/lib/config";
import { airborne, type Aircraft, type Waypoint } from "@/lib/drones";
import { t } from "@/i18n";
import { useNow } from "@/features/can2/use-now";

// The Drones map (DECISIONS.md D54): satellite, aircraft as arrows along their heading (green in the
// air, slate on the ground, faded when silent), the selected flight's track, and a route -- editable:
// click the map to add a waypoint, drag one to move it, click it to select it.
const CAMPUS = { lat: -23.6478, lng: -46.5754 };
const STALE_MS = 60_000;

function Polyline({ path, color, weight = 3, dashed = false }: { path: { lat: number; lng: number }[]; color: string; weight?: number; dashed?: boolean }) {
  const map = useMap();
  const maps = useMapsLibrary("maps");
  useEffect(() => {
    if (!map || !maps || path.length < 2) return;
    const line = new maps.Polyline({
      map,
      path,
      strokeColor: color,
      strokeOpacity: dashed ? 0 : 0.95,
      strokeWeight: weight,
      icons: dashed ? [{ icon: { path: "M 0,-1 0,1", strokeOpacity: 1, strokeColor: color, scale: 3 }, offset: "0", repeat: "14px" }] : undefined,
      clickable: false,
    });
    return () => line.setMap(null);
  }, [map, maps, path, color, weight, dashed]);
  return null;
}

function FitTo({ points, deps }: { points: { lat: number; lng: number }[]; deps: string }) {
  const map = useMap();
  useEffect(() => {
    if (!map || !points.length) return;
    if (points.length === 1) {
      map.setCenter(points[0]!);
      map.setZoom(18);
      return;
    }
    const lats = points.map((p) => p.lat);
    const lngs = points.map((p) => p.lng);
    map.fitBounds({ north: Math.max(...lats), south: Math.min(...lats), east: Math.max(...lngs), west: Math.min(...lngs) }, 60);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, deps]);
  return null;
}

export function AircraftArrow({ a, selected, now }: { a: Aircraft; selected: boolean; now: number }) {
  const p = a.lastPosition!;
  const stale = now - new Date(p.at).getTime() > STALE_MS;
  const color = stale ? "#94a3b8" : airborne(p.mode) ? "#16a34a" : "#334155";
  return (
    <div className="flex flex-col items-center" style={{ opacity: stale ? 0.6 : 1 }}>
      <svg width={selected ? 38 : 30} height={selected ? 38 : 30} viewBox="0 0 30 30" style={{ transform: `rotate(${p.heading ?? 0}deg)` }} aria-hidden>
        <circle cx="15" cy="15" r="13" fill={color} stroke="white" strokeWidth="2" />
        <path d="M15 5 L21 21 L15 17 L9 21 Z" fill="white" />
      </svg>
      <span className="mt-0.5 rounded bg-black/70 px-1 text-[10px] font-medium text-white">{a.name}</span>
    </div>
  );
}

export function DroneMap({
  aircraft = [],
  selectedAircraft,
  onSelectAircraft,
  track = [],
  route,
  editing = false,
  selectedWaypoint,
  onAddWaypoint,
  onMoveWaypoint,
  onSelectWaypoint,
  fitKey,
  height = 460,
  children,
}: {
  aircraft?: Aircraft[];
  selectedAircraft?: string | null;
  onSelectAircraft?: (id: string) => void;
  track?: { lat: number; lng: number }[];
  route?: Waypoint[];
  editing?: boolean;
  selectedWaypoint?: number | null;
  onAddWaypoint?: (p: { lat: number; lng: number }) => void;
  onMoveWaypoint?: (i: number, p: { lat: number; lng: number }) => void;
  onSelectWaypoint?: (i: number) => void;
  fitKey?: string;
  height?: number | string;
  children?: ReactNode;
}) {
  const { org } = useParams({ strict: false }) as { org?: string };
  const { data: config } = useQuery(runtimeConfigQuery(org));
  const now = useNow(5_000);
  if (!config) return <div className="rounded-xl border bg-muted" style={{ height }} />;
  if (!config.googleMapsApiKey) return <p className="rounded-xl border bg-muted p-4 text-sm text-muted-foreground">{t("maps.keyRequired")}</p>;
  const placed = aircraft.filter((a) => a.lastPosition);
  const fitPoints = route?.length ? route : track.length ? track : placed.map((a) => a.lastPosition!);
  return (
    <div className="relative overflow-hidden rounded-xl border" style={{ height }}>
      <APIProvider apiKey={config.googleMapsApiKey}>
        <Map
          mapTypeId="satellite"
          mapId={config.googleMapId || import.meta.env.VITE_GOOGLE_MAP_ID || "DEMO_MAP_ID"}
          defaultCenter={fitPoints[0] ?? CAMPUS}
          defaultZoom={17}
          gestureHandling="greedy"
          disableDefaultUI
          zoomControl
          className="h-full w-full"
          onClick={(e) => editing && e.detail.latLng && onAddWaypoint?.({ lat: e.detail.latLng.lat, lng: e.detail.latLng.lng })}
        >
          <FitTo points={fitPoints} deps={fitKey ?? ""} />
          {track.length > 1 && <Polyline path={track} color="#facc15" weight={3} />}
          {route && route.length > 1 && <Polyline path={route} color="#38bdf8" weight={3} dashed={!editing} />}
          {route?.map((w, i) => (
            <AdvancedMarker
              key={`wp-${i}`}
              position={w}
              draggable={editing}
              zIndex={20}
              onClick={() => onSelectWaypoint?.(i)}
              onDragEnd={(e) => e.latLng && onMoveWaypoint?.(i, { lat: e.latLng.lat(), lng: e.latLng.lng() })}
            >
              <span
                className={`flex size-6 items-center justify-center rounded-full border-2 text-[11px] font-bold shadow ${selectedWaypoint === i ? "border-white bg-orange-500 text-white" : "border-white bg-sky-600 text-white"}`}
              >
                {i + 1}
              </span>
            </AdvancedMarker>
          ))}
          {placed.map((a) => (
            <AdvancedMarker key={a.id} position={a.lastPosition!} zIndex={30} onClick={() => onSelectAircraft?.(a.id)}>
              <AircraftArrow a={a} selected={a.id === selectedAircraft} now={now} />
            </AdvancedMarker>
          ))}
        </Map>
      </APIProvider>
      {children}
    </div>
  );
}
