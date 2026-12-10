// D94: draw a place's outline (a site, a building, an outdoor area: a soccer field, a crop field, a parking lot) on the
// satellite map. Click to add corners; drag a corner to move it, drag a midpoint to add one. Stored as a GeoJSON
// Polygon ([lng, lat]); maps draw it and src/places/locate.ts (apps/api) tells which area a vehicle is in.
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { APIProvider, Map, useMap, useMapsLibrary } from "@vis.gl/react-google-maps";
import { runtimeConfigQuery } from "@/lib/config";
import type { GeoPolygon } from "@/lib/buildings";
import { fmtNumber, t } from "@/i18n";

type LatLng = { lat: number; lng: number };

const toPath = (b: GeoPolygon | null): LatLng[] => (b ? b.coordinates[0]!.slice(0, -1).map(([lng, lat]) => ({ lat, lng })) : []);
const toPolygon = (path: LatLng[]): GeoPolygon | null =>
  path.length < 3 ? null : { type: "Polygon", coordinates: [[...path.map((p) => [p.lng, p.lat] as [number, number]), [path[0]!.lng, path[0]!.lat]]] };

// Area of a closed ring in m2 (spherical excess approximation, good enough for a field or a block).
function ringAreaM2(path: LatLng[]) {
  if (path.length < 3) return 0;
  const R = 6378137;
  const rad = (d: number) => (d * Math.PI) / 180;
  let s = 0;
  for (let i = 0; i < path.length; i++) {
    const a = path[i]!,
      b = path[(i + 1) % path.length]!;
    s += rad(b.lng - a.lng) * (2 + Math.sin(rad(a.lat)) + Math.sin(rad(b.lat)));
  }
  return Math.abs((s * R * R) / 2);
}

function Editor({ path, setPath }: { path: LatLng[]; setPath: (p: LatLng[]) => void }) {
  const map = useMap();
  const maps = useMapsLibrary("maps");
  const latest = useRef(setPath);
  useEffect(() => {
    latest.current = setPath;
  });

  useEffect(() => {
    if (!map || !maps) return;
    const p = new maps.Polygon({ map, editable: true, strokeColor: "#f59e0b", strokeWeight: 2, fillColor: "#f59e0b", fillOpacity: 0.2 });
    // setPath, not `paths`: with no corners yet (a new place) `paths: []` leaves the polygon without a path, and
    // getPath() is undefined -- setPath always makes one (an empty MVCArray the clicks push into)
    p.setPath(path);
    const read = () => latest.current(p.getPath().getArray().map((x: { lat(): number; lng(): number }) => ({ lat: x.lat(), lng: x.lng() })));
    const ls = [p.getPath().addListener("set_at", read), p.getPath().addListener("insert_at", read), p.getPath().addListener("remove_at", read)];
    const click = map.addListener("click", (e: { latLng: Parameters<ReturnType<typeof p.getPath>["push"]>[0] | null }) => e.latLng && p.getPath().push(e.latLng));
    return () => {
      ls.forEach((l) => l.remove());
      click.remove();
      p.setMap(null);
    };
    // the polygon owns its path while mounted; outside changes (clear, undo) remount it through `key`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, maps]);
  return null;
}

export function BoundaryMap({ org, value, center, onChange }: { org: string; value: GeoPolygon | null; center: LatLng | null; onChange: (b: GeoPolygon | null) => void }) {
  const config = useQuery(runtimeConfigQuery(org));
  const [path, setPathState] = useState<LatLng[]>(() => toPath(value));
  const [gen, setGen] = useState(0); // remounts the editor after clear / undo
  const setPath = (p: LatLng[]) => {
    setPathState(p);
    onChange(toPolygon(p));
  };
  const key = config.data?.googleMapsApiKey;
  if (!key) return <p className="text-xs text-muted-foreground">{t("buildings.outline.noKey")}</p>;
  const start = path[0] ?? center ?? { lat: -23.6475, lng: -46.5735 };
  const area = ringAreaM2(path);
  return (
    <div>
      <div className="h-64 overflow-hidden rounded-md border">
        <APIProvider apiKey={key}>
          <Map defaultCenter={start} defaultZoom={path.length || center ? 18 : 15} mapTypeId="satellite" disableDefaultUI zoomControl gestureHandling="greedy" clickableIcons={false} style={{ width: "100%", height: "100%" }}>
            <Editor key={gen} path={path} setPath={setPath} />
          </Map>
        </APIProvider>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{path.length < 3 ? t("buildings.outline.help") : t("buildings.outline.points", { n: path.length, area: fmtNumber(Math.round(area)) })}</span>
        <span className="flex gap-2">
          <button type="button" className="underline disabled:opacity-40" disabled={!path.length} onClick={() => (setPath(path.slice(0, -1)), setGen(gen + 1))}>
            {t("buildings.outline.undo")}
          </button>
          <button type="button" className="underline disabled:opacity-40" disabled={!path.length} onClick={() => (setPath([]), setGen(gen + 1))}>
            {t("buildings.outline.clear")}
          </button>
        </span>
      </div>
    </div>
  );
}
