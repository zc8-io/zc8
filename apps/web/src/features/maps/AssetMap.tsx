import {
  AdvancedMarker,
  APIProvider,
  Map,
  Map3D,
  Marker3D,
  useMap,
  useMap3D,
  useMapsLibrary,
} from "@vis.gl/react-google-maps";
import { useEffect, useMemo, useRef, useState } from "react";
import { Building, Cctv, Navigation, Wrench } from "lucide-react";
import type { AssetPlace } from "@zc8/assets/types";
import type { MapStream } from "@/lib/tvs";
import type { MapBuilding, MapOutline } from "@/lib/buildings";
import { PIN_HEX, type MapPin } from "@/lib/facilities";
import { LAYER_COLOR, type FlowEdge, type FlowNode, type FlowValues } from "@/lib/flows";
import { FlowLine2D, FlowLines3D } from "@/features/flows/flow-parts";
import { num } from "@/lib/energy";
import { clusterPoints, zoomFromRange } from "./cluster";
import { isPulsing, type LiveVehicle } from "./use-live-map";
import { cn } from "@/lib/utils";
import { AssetMarker } from "./AssetMarker";
import { AssetMarkerGlyph } from "./AssetMarkerGlyph";
import { t } from "@/i18n";

// The sensor map's scene (DECISIONS.md D28): sensor places (clustered by zoom, shining on live
// readings), cameras, water/energy flows and live vehicles, in 2D and in 3D. 3D markers float
// above the ground and draw through buildings (drawsWhenOccluded) -- clamped to the ground they
// were hidden by photorealistic buildings/terrain as soon as you zoomed in.
export interface AssetMapProps {
  apiKey: string;
  mapId: string;
  // Called once, when the base map first finished drawing (or after READY_FALLBACK_MS).
  onReady?: () => void;
  places: AssetPlace[];
  selectedAssetId: string | null;
  onSelectAsset: (id: string | null) => void;
  pulses: Map<string, number>;
  now: number;
  cameras: MapStream[];
  selectedCameraId: string | null;
  onSelectCamera: (id: string | null) => void;
  buildings: MapBuilding[];
  // D94: outlines of sites, buildings and outdoor areas (a soccer field, a crop field, a parking lot)
  outlines: MapOutline[];
  selectedBuildingId: string | null;
  onSelectBuilding: (id: string | null) => void;
  // Facilities service requests (D44): red = waiting, yellow = being worked on, green = resolved.
  requests: MapPin[];
  selectedRequestId: string | null;
  onSelectRequest: (id: string | null) => void;
  flows: { nodes: FlowNode[]; edges: FlowEdge[]; values: FlowValues } | null;
  vehicles: LiveVehicle[];
  // "report" = picking the spot of a new service request (a map click reports it).
  editing: "flows" | "cameras" | "report" | null;
  selectedNodeId: string | null;
  onSelectNode: (id: string | null) => void;
  onMoveNode: (id: string, lat: number, lng: number) => void;
  onMoveCamera: (id: string, lat: number, lng: number) => void;
  onMapClick: (lat: number, lng: number) => void;
}

type ViewMode = "2d" | "3d";

interface View3D {
  lat: number;
  lng: number;
  altitude: number;
  range: number;
  heading: number;
  tilt: number;
}

interface View2D {
  lat: number;
  lng: number;
  zoom: number;
}

// Layers wait for the base map's first frame (2D tilesloaded / 3D steady), but never longer than
// this: a slow tile server must not hide the markers forever.
const READY_FALLBACK_MS = 4000;

const CAMPUS_CENTER = { lat: -23.6478, lng: -46.5754 };
const MIN_TILT = 0;
const MAX_TILT = 85;

const DEFAULT_VIEW_3D: View3D = {
  lat: -23.648073,
  lng: -46.574574,
  altitude: 751.0,
  range: 400.8,
  heading: 100.1,
  tilt: 56.7,
};
const DEFAULT_VIEW_2D: View2D = { ...CAMPUS_CENTER, zoom: 16 };

// A posição padrão é por navegador (localStorage), não global para todos os usuários
const VIEW_STORAGE_KEY = "zc8:mapDefaultView";

function loadStoredView<T>(mode: ViewMode, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(VIEW_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed?.[mode] ?? fallback;
  } catch {
    return fallback;
  }
}

function saveStoredView(mode: ViewMode, view: View3D | View2D) {
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(VIEW_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    parsed[mode] = view;
    window.localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // modo privado / quota excedida: segue sem persistir
  }
}

// Mantém o ângulo de inclinação do Map3D sincronizado com o slider de tilt
function TiltSync3D({ tilt }: { tilt: number }) {
  const map3d = useMap3D();
  useEffect(() => {
    // useMap3D() returns the raw, mutable Google Maps JS SDK Map3DElement, not React state -
    // this is @vis.gl/react-google-maps's own documented way to control tilt, there's no setter.
    // eslint-disable-next-line react-hooks/immutability
    if (map3d) map3d.tilt = tilt;
  }, [map3d, tilt]);
  return null;
}

function ViewControls({
  mode,
  onModeChange,
  tilt,
  onTiltChange,
  onSaveView,
  saved,
}: {
  mode: ViewMode;
  onModeChange: (mode: ViewMode) => void;
  tilt: number;
  onTiltChange: (tilt: number) => void;
  onSaveView: () => void;
  saved: boolean;
}) {
  return (
    <div className="absolute right-3 top-3 z-10 flex flex-col items-end gap-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onSaveView}
          title={t("maps.saveViewHelp")}
          className="rounded-full bg-white/90 px-3 py-1.5 text-xs font-medium text-gray-600 shadow-md backdrop-blur transition-colors hover:bg-gray-100"
        >
          {saved ? t("maps.viewSaved") : t("maps.saveView")}
        </button>

        <div className="flex overflow-hidden rounded-full bg-white/90 shadow-md backdrop-blur">
          {(["2d", "3d"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => onModeChange(m)}
              className={cn(
                "px-4 py-1.5 text-sm font-medium transition-colors",
                mode === m
                  ? "bg-[#4f46e5] text-white"
                  : "text-gray-600 hover:bg-gray-100"
              )}
            >
              {m.toUpperCase()}
            </button>
          ))}
        </div>
      </div>

      {mode === "3d" && (
        <div className="flex items-center gap-2 rounded-full bg-white/90 px-3 py-1.5 shadow-md backdrop-blur">
          <span className="text-xs font-medium text-gray-500">{t("maps.tilt")}</span>
          <input
            type="range"
            min={MIN_TILT}
            max={MAX_TILT}
            step={5}
            value={tilt}
            onChange={(e) => onTiltChange(Number(e.target.value))}
            className="h-1 w-24 accent-[#4f46e5]"
          />
          <span className="w-8 text-right text-xs tabular-nums text-gray-500">
            {tilt}°
          </span>
        </div>
      )}
    </div>
  );
}

export function AssetMap(props: AssetMapProps) {
  const { apiKey, mapId, onSelectAsset, onSelectCamera, onSelectRequest, editing, onReady } = props;
  const [modeState, setMode] = useState<ViewMode>("3d");
  // Photorealistic 3D needs the Map Tiles API on the key and WebGL; when it fails, stay in 2D.
  const [no3d, setNo3d] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // Editing (dragging nodes/cameras, placing points) is done in 2D.
  const mode: ViewMode = editing || no3d ? "2d" : modeState;
  // The mode whose base map has drawn; layers render only into a drawn map.
  const [drawn, setDrawn] = useState<ViewMode | null>(null);
  const layersOn = drawn === mode;
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);
  const reported = useRef(false);
  const markDrawn = (m: ViewMode) => {
    setDrawn((prev) => (prev === m ? prev : m));
    if (!reported.current) {
      reported.current = true;
      onReadyRef.current?.();
    }
  };
  const markDrawnRef = useRef(markDrawn);
  useEffect(() => {
    markDrawnRef.current = markDrawn;
  });
  useEffect(() => {
    if (drawn === mode) return;
    const timer = setTimeout(() => markDrawnRef.current(mode), READY_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [mode, drawn]);
  const [initialView3D] = useState(() => loadStoredView("3d", DEFAULT_VIEW_3D));
  const [initialView2D] = useState(() => loadStoredView("2d", DEFAULT_VIEW_2D));
  const [tilt, setTilt] = useState(initialView3D.tilt);
  const [saved, setSaved] = useState(false);
  const [zoom, setZoom] = useState(initialView2D.zoom);
  const [zoom3d, setZoom3d] = useState(() => zoomFromRange(initialView3D.range));
  const savedTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveView3D = useRef<View3D>(initialView3D);
  const liveView2D = useRef<View2D>(initialView2D);

  useEffect(() => {
    return () => {
      if (savedTimeout.current) clearTimeout(savedTimeout.current);
    };
  }, []);

  // Esc closes the side panels in either mode.
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        onSelectAsset(null);
        onSelectCamera(null);
        onSelectRequest(null);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onSelectAsset, onSelectCamera, onSelectRequest]);

  const handleSaveView = () => {
    saveStoredView(mode, mode === "3d" ? liveView3D.current : liveView2D.current);
    setSaved(true);
    if (savedTimeout.current) clearTimeout(savedTimeout.current);
    savedTimeout.current = setTimeout(() => setSaved(false), 1800);
  };

  return (
    <APIProvider apiKey={apiKey} onError={() => setLoadError(true)}>
      <div className="relative h-full w-full">
        {loadError && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-muted/80">
            <div role="alert" className="max-w-sm rounded-xl bg-card p-6 text-center shadow">
              <p className="mb-3 text-sm">{t("maps.loadFailed")}</p>
              <button type="button" onClick={() => window.location.reload()} className="rounded-full bg-[#4f46e5] px-4 py-1.5 text-sm font-medium text-white">
                {t("maps.retry")}
              </button>
            </div>
          </div>
        )}
        <ViewControls mode={mode} onModeChange={(m) => (m === "3d" && no3d ? undefined : setMode(m))} tilt={tilt} onTiltChange={setTilt} onSaveView={handleSaveView} saved={saved} />

        {mode === "3d" ? (
          <Map3D
            mode="SATELLITE"
            defaultCenter={{ lat: initialView3D.lat, lng: initialView3D.lng, altitude: initialView3D.altitude }}
            defaultRange={initialView3D.range}
            defaultTilt={tilt}
            defaultHeading={initialView3D.heading}
            className="h-full w-full"
            onClick={() => {
              onSelectAsset(null);
              onSelectCamera(null);
              onSelectRequest(null);
            }}
            onSteadyChange={(e) => {
              if (e.detail.isSteady) markDrawn("3d");
            }}
            onError={() => setNo3d(true)}
            onCameraChanged={(e) => {
              liveView3D.current = {
                lat: e.detail.center.lat,
                lng: e.detail.center.lng,
                altitude: e.detail.center.altitude,
                range: e.detail.range,
                heading: e.detail.heading,
                tilt: e.detail.tilt,
              };
              const z = Math.round(zoomFromRange(e.detail.range) * 2) / 2;
              setZoom3d((prev) => (prev === z ? prev : z));
            }}
          >
            {layersOn && <Layers3D {...props} zoom={zoom3d} />}
            <TiltSync3D tilt={tilt} />
          </Map3D>
        ) : (
          <Map
            mapTypeId="satellite"
            // AdvancedMarker needs a mapId; Google's "satellite + mapId" warning is harmless.
            mapId={mapId}
            defaultCenter={{ lat: initialView2D.lat, lng: initialView2D.lng }}
            defaultZoom={initialView2D.zoom}
            gestureHandling="greedy"
            className="h-full w-full"
            onTilesLoaded={() => markDrawn("2d")}
            onClick={(e) => {
              if (e.detail.latLng) props.onMapClick(e.detail.latLng.lat, e.detail.latLng.lng);
              if (!editing) {
                onSelectAsset(null);
                onSelectCamera(null);
                onSelectRequest(null);
              }
            }}
            onCameraChanged={(e) => {
              liveView2D.current = { lat: e.detail.center.lat, lng: e.detail.center.lng, zoom: e.detail.zoom };
              const z = Math.round(e.detail.zoom);
              setZoom((prev) => (prev === z ? prev : z));
            }}
          >
            {layersOn && <Layers2D {...props} zoom={zoom} />}
          </Map>
        )}
      </div>
    </APIProvider>
  );
}

type LayerProps = AssetMapProps & { zoom: number };

function ClusterBubble({ count, pulse, color = "#4f46e5" }: { count: number; pulse?: boolean; color?: string }) {
  const size = count < 10 ? 38 : count < 100 ? 44 : 52;
  return (
    <div className="relative flex items-center justify-center" style={{ width: size, height: size }}>
      {pulse && <span className="absolute inset-0 animate-ping rounded-full bg-yellow-300/60" />}
      <span className="absolute inset-0 rounded-full opacity-35" style={{ background: color }} />
      <span className="relative flex items-center justify-center rounded-full border-2 border-white text-sm font-bold text-white shadow-lg" style={{ width: size - 10, height: size - 10, background: color }}>
        {count}
      </span>
    </div>
  );
}

// Two-dimensional layers. Clusters zoom in on click.
function Layers2D(p: LayerProps) {
  const map = useMap();
  const placeClusters = useMemo(() => clusterPoints(p.places, (x) => x, p.zoom), [p.places, p.zoom]);
  const placed = p.cameras.filter((c) => c.lat !== null && c.lng !== null);
  const camClusters = useMemo(() => clusterPoints(placed, (c) => ({ lat: c.lat!, lng: c.lng! }), p.zoom, 40), [placed, p.zoom]);
  const nodes = useMemo(() => new globalThis.Map((p.flows?.nodes ?? []).map((n) => [n.id, n])), [p.flows]);
  const zoomInto = (items: { lat: number; lng: number }[]) => {
    if (!map) return;
    const lats = items.map((i) => i.lat);
    const lngs = items.map((i) => i.lng);
    if (Math.max(...lats) - Math.min(...lats) < 1e-5 && Math.max(...lngs) - Math.min(...lngs) < 1e-5) {
      map.setZoom(Math.min(21, p.zoom + 3));
      map.panTo({ lat: lats[0]!, lng: lngs[0]! });
    } else map.fitBounds({ north: Math.max(...lats), south: Math.min(...lats), east: Math.max(...lngs), west: Math.min(...lngs) }, 80);
  };

  return (
    <>
      <Outlines2D outlines={p.outlines} />
      {p.flows?.edges.map((e) => {
        const a = nodes.get(e.from);
        const b = nodes.get(e.to);
        return a && b ? <FlowLine2D key={e.id} edge={e} from={a} to={b} value={p.flows!.values[e.id]} /> : null;
      })}
      {p.flows?.nodes.map((n) => (
        <AdvancedMarker
          key={n.id}
          position={{ lat: n.lat, lng: n.lng }}
          title={n.label}
          draggable={p.editing === "flows"}
          zIndex={20}
          onDragEnd={(e) => e.latLng && p.onMoveNode(n.id, e.latLng.lat(), e.latLng.lng())}
          onClick={() => p.onSelectNode(n.id)}
        >
          <div className={`rounded-full border-2 bg-slate-900/85 px-2 py-0.5 text-[11px] font-semibold text-white shadow ${p.selectedNodeId === n.id ? "border-sky-400" : "border-white/60"}`}>{n.label}</div>
        </AdvancedMarker>
      ))}
      {p.flows?.edges
        .filter((e) => p.flows!.values[e.id])
        .map((e) => {
          const a = nodes.get(e.from);
          const b = nodes.get(e.to);
          if (!a || !b) return null;
          const v = p.flows!.values[e.id]!;
          return (
            <AdvancedMarker key={`v-${e.id}`} position={{ lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 }} zIndex={15}>
              <div className="rounded px-1.5 py-0.5 text-[11px] font-bold text-slate-900 shadow" style={{ background: LAYER_COLOR[e.layer] }}>
                {num(v.value, v.value < 10 ? 2 : 0)} {v.unit}
              </div>
            </AdvancedMarker>
          );
        })}

      {placeClusters.map((c) => {
        const pulse = isPulsing(p.pulses, c.items.flatMap((pl) => pl.assets.map((a) => a.deviceId)), p.now);
        if (c.items.length > 1)
          return (
            <AdvancedMarker key={`pc-${c.key}`} position={{ lat: c.lat, lng: c.lng }} zIndex={5} onClick={() => zoomInto(c.items)}>
              <ClusterBubble count={c.items.reduce((a, pl) => a + pl.assets.length, 0)} pulse={pulse} />
            </AdvancedMarker>
          );
        const place = c.items[0]!;
        const selected = place.assets.some((a) => a.id === p.selectedAssetId);
        return (
          <AdvancedMarker key={place.key} position={{ lat: place.lat, lng: place.lng }} title={place.name} zIndex={selected ? 30 : 10} onClick={() => !selected && p.onSelectAsset(place.assets[0]!.id)}>
            <AssetMarker assets={place.assets} selected={selected} pulse={pulse} />
          </AdvancedMarker>
        );
      })}

      {camClusters.map((c) => {
        if (c.items.length > 1)
          return (
            <AdvancedMarker key={`cc-${c.key}`} position={{ lat: c.lat, lng: c.lng }} zIndex={6} onClick={() => zoomInto(c.items.map((x) => ({ lat: x.lat!, lng: x.lng! })))}>
              <ClusterBubble count={c.items.length} color="#db2777" />
            </AdvancedMarker>
          );
        const cam = c.items[0]!;
        const sel = cam.id === p.selectedCameraId;
        return (
          <AdvancedMarker
            key={cam.id}
            position={{ lat: cam.lat!, lng: cam.lng! }}
            title={cam.name}
            draggable={p.editing === "cameras" && cam.canManage}
            zIndex={sel ? 31 : 11}
            onDragEnd={(e) => e.latLng && p.onMoveCamera(cam.id, e.latLng.lat(), e.latLng.lng())}
            onClick={() => p.onSelectCamera(cam.id)}
          >
            <div className={`flex items-center gap-1 rounded-full border-2 bg-pink-600 px-1.5 py-1 text-white shadow-lg ${sel ? "scale-125 border-white" : "border-white/70"}`}>
              <Cctv className="size-4" />
            </div>
          </AdvancedMarker>
        );
      })}

      {p.buildings.map((b) => (
        <AdvancedMarker key={b.id} position={{ lat: b.coords.latitude, lng: b.coords.longitude }} title={b.name} zIndex={b.id === p.selectedBuildingId ? 32 : 12} onClick={() => p.onSelectBuilding(b.id)}>
          <div className={`flex items-center gap-1 rounded-lg border-2 bg-violet-600 px-1.5 py-1 text-[11px] font-semibold text-white shadow-lg ${b.id === p.selectedBuildingId ? "scale-110 border-white" : "border-white/70"}`}>
            <Building className="size-4" />
            {b.values.temperature !== undefined && <span className="tabular-nums">{num(b.values.temperature, 1)}°</span>}
          </div>
        </AdvancedMarker>
      ))}
      {p.requests.map((r) => {
        const sel = r.id === p.selectedRequestId;
        return (
          <AdvancedMarker key={r.id} position={{ lat: r.lat, lng: r.lng }} title={`${r.code} · ${r.title}`} zIndex={sel ? 33 : r.color === "green" ? 13 : 14} onClick={() => p.onSelectRequest(r.id)}>
            <RequestPin2D color={PIN_HEX[r.color]} selected={sel} urgent={r.priority === "urgent" && r.color !== "green"} />
          </AdvancedMarker>
        );
      })}
      {p.vehicles.map((v) => (
        <VehicleMarker2D key={v.id} v={v} />
      ))}
    </>
  );
}

// A service request's pin: a teardrop in its state's color with a wrench.
function RequestPin2D({ color, selected, urgent }: { color: string; selected: boolean; urgent: boolean }) {
  return (
    <div className={`relative flex flex-col items-center transition ${selected ? "scale-125" : ""}`}>
      {urgent && <span className="absolute top-0 size-7 animate-ping rounded-full opacity-50" style={{ background: color }} />}
      <div className={`relative flex size-7 items-center justify-center rounded-full border-2 text-white shadow-lg ${selected ? "border-white" : "border-white/80"}`} style={{ background: color }}>
        <Wrench className="size-3.5" />
      </div>
      <div className="-mt-1 size-0 border-x-[6px] border-t-[8px] border-x-transparent" style={{ borderTopColor: color }} />
    </div>
  );
}

const OUTLINE_COLOR: Record<string, string> = { site: "#e2e8f0", building: "#818cf8", area: "#f59e0b" };
function Outlines2D({ outlines }: { outlines: MapOutline[] }) {
  const map = useMap();
  const maps = useMapsLibrary("maps");
  useEffect(() => {
    if (!map || !maps || !outlines.length) return;
    const shapes = outlines.map((o) => {
      const c = OUTLINE_COLOR[o.kind] ?? "#f59e0b";
      return new maps.Polygon({
        map,
        paths: o.boundary.coordinates[0]!.map(([lng, lat]) => ({ lat, lng })),
        strokeColor: c,
        strokeOpacity: 0.9,
        strokeWeight: o.kind === "site" ? 1 : 2,
        fillColor: c,
        fillOpacity: o.kind === "site" ? 0 : 0.12,
        clickable: false,
        zIndex: o.kind === "site" ? 0 : 1,
      });
    });
    return () => shapes.forEach((x) => x.setMap(null));
  }, [map, maps, outlines]);
  return null;
}

function VehicleMarker2D({ v }: { v: LiveVehicle }) {
  const map = useMap();
  const maps = useMapsLibrary("maps");
  useEffect(() => {
    if (!map || !maps || v.trail.length < 2) return;
    const line = new maps.Polyline({ map, path: v.trail, strokeColor: "#34d399", strokeOpacity: 0.8, strokeWeight: 3, clickable: false });
    return () => line.setMap(null);
  }, [map, maps, v.trail]);
  return (
    <AdvancedMarker position={{ lat: v.lat, lng: v.lng }} title={v.label} zIndex={40}>
      <div className="flex flex-col items-center">
        <div className="flex size-8 items-center justify-center rounded-full border-2 border-white bg-emerald-500 shadow-lg" style={{ transform: `rotate(${v.heading ?? 0}deg)` }}>
          <Navigation className="size-4 fill-white text-white" />
        </div>
        <div className="mt-0.5 whitespace-nowrap rounded bg-slate-900/85 px-1.5 py-0.5 text-[10px] font-semibold text-white">
          {v.label}
          {v.speed !== undefined && ` · ${num(v.speed, 0)} km/h`}
        </div>
      </div>
    </AdvancedMarker>
  );
}

const M3D = { altitudeMode: "RELATIVE_TO_GROUND" as const, extruded: true, drawsWhenOccluded: true };

// SVG glyphs for 3D markers (they accept only <svg>/<img> content).
function CircleGlyph({ color, text, ring }: { color: string; text: string; ring?: string }) {
  return (
    <svg width="48" height="48" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg">
      {ring && <circle cx="24" cy="24" r="23" fill={ring} fillOpacity="0.45" />}
      <circle cx="24" cy="24" r="17" fill={color} stroke="white" strokeWidth="3" />
      <text x="24" y="29" textAnchor="middle" fontSize="14" fontWeight="700" fill="white" fontFamily="system-ui, sans-serif">
        {text}
      </text>
    </svg>
  );
}

function Layers3D(p: LayerProps) {
  const placeClusters = useMemo(() => clusterPoints(p.places, (x) => x, p.zoom), [p.places, p.zoom]);
  const placed = p.cameras.filter((c) => c.lat !== null && c.lng !== null);
  const nodes = useMemo(() => new globalThis.Map((p.flows?.nodes ?? []).map((n) => [n.id, n])), [p.flows]);
  return (
    <>
      {p.flows && <FlowLines3D edges={p.flows.edges} nodes={nodes} values={p.flows.values} />}
      {p.flows?.nodes.map((n) => (
        <Marker3D key={n.id} position={{ lat: n.lat, lng: n.lng, altitude: 15 }} label={n.label} {...M3D}>
          <CircleGlyph color="#0f172a" text="◆" />
        </Marker3D>
      ))}
      {placeClusters.map((c) => {
        const pulse = isPulsing(p.pulses, c.items.flatMap((pl) => pl.assets.map((a) => a.deviceId)), p.now);
        if (c.items.length > 1)
          return (
            <Marker3D key={`pc-${c.key}-${pulse}`} position={{ lat: c.lat, lng: c.lng, altitude: 30 }} {...M3D} onClick={(e) => e.stopPropagation()}>
              <CircleGlyph color="#4f46e5" text={String(c.items.reduce((a, pl) => a + pl.assets.length, 0))} ring={pulse ? "#facc15" : undefined} />
            </Marker3D>
          );
        const place = c.items[0]!;
        const selected = place.assets.some((a) => a.id === p.selectedAssetId);
        return (
          <Marker3D
            key={`${place.key}-${pulse}-${selected}`}
            position={{ lat: place.lat, lng: place.lng, altitude: 25 }}
            {...M3D}
            onClick={(e) => {
              // keep the click from reaching Map3D's onClick (which closes the panel)
              e.stopPropagation();
              if (!selected) p.onSelectAsset(place.assets[0]!.id);
            }}
          >
            <AssetMarkerGlyph assets={place.assets} selected={selected} pulse={pulse} />
          </Marker3D>
        );
      })}
      {placed.map((cam) => (
        <Marker3D
          key={cam.id}
          position={{ lat: cam.lat!, lng: cam.lng!, altitude: 20 }}
          label={cam.name}
          {...M3D}
          onClick={(e) => {
            e.stopPropagation();
            p.onSelectCamera(cam.id);
          }}
        >
          <CircleGlyph color="#db2777" text="◉" />
        </Marker3D>
      ))}
      {p.buildings.map((b) => (
        <Marker3D
          key={b.id}
          position={{ lat: b.coords.latitude, lng: b.coords.longitude, altitude: 35 }}
          label={b.name}
          {...M3D}
          onClick={(e) => {
            e.stopPropagation();
            p.onSelectBuilding(b.id);
          }}
        >
          <CircleGlyph color="#7c3aed" text="▦" />
        </Marker3D>
      ))}
      {p.requests.map((r) => (
        <Marker3D
          key={`${r.id}-${r.color}`}
          position={{ lat: r.lat, lng: r.lng, altitude: 18 }}
          label={r.code}
          {...M3D}
          onClick={(e) => {
            e.stopPropagation();
            p.onSelectRequest(r.id);
          }}
        >
          <CircleGlyph color={PIN_HEX[r.color]} text={r.color === "green" ? "✓" : "!"} />
        </Marker3D>
      ))}
      {p.vehicles.map((v) => (
        <Vehicle3D key={v.id} v={v} />
      ))}
    </>
  );
}

function Vehicle3D({ v }: { v: LiveVehicle }) {
  const map3d = useMap3D();
  const lib = useMapsLibrary("maps3d");
  useEffect(() => {
    if (!map3d || !lib || v.trail.length < 2) return;
    const el = new lib.Polyline3DElement({
      path: v.trail.map((pt) => ({ ...pt, altitude: 3 })),
      strokeColor: "#34d399",
      strokeWidth: 6,
      altitudeMode: "RELATIVE_TO_GROUND",
      drawsOccludedSegments: true,
    });
    map3d.append(el);
    return () => el.remove();
  }, [map3d, lib, v.trail]);
  return (
    <Marker3D position={{ lat: v.lat, lng: v.lng, altitude: 12 }} label={v.speed !== undefined ? `${v.label} · ${Math.round(v.speed)} km/h` : v.label} {...M3D}>
      <CircleGlyph color="#10b981" text="▲" />
    </Marker3D>
  );
}
