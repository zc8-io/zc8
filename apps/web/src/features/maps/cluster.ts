// Zoom-dependent grouping of nearby map points (DECISIONS.md D28): points closer than ~56 px at the
// current zoom merge into one cluster marker showing how many it holds; zooming in splits them.
export type Cluster<T> = { key: string; lat: number; lng: number; items: T[] };

export function clusterPoints<T>(items: T[], pos: (t: T) => { lat: number; lng: number }, zoom: number, px = 56): Cluster<T>[] {
  // Degrees per pixel at this zoom (Web Mercator, 256 px tiles); latitude cells are corrected
  // for the latitude so cells stay roughly square on screen.
  const deg = (360 / (256 * 2 ** zoom)) * px;
  const cells = new Map<string, T[]>();
  for (const it of items) {
    const p = pos(it);
    const k = `${Math.floor(p.lng / deg)}:${Math.floor(p.lat / (deg * Math.cos((p.lat * Math.PI) / 180)))}`;
    const list = cells.get(k);
    if (list) list.push(it);
    else cells.set(k, [it]);
  }
  return [...cells].map(([key, list]) => ({
    key,
    items: list,
    lat: list.reduce((a, it) => a + pos(it).lat, 0) / list.length,
    lng: list.reduce((a, it) => a + pos(it).lng, 0) / list.length,
  }));
}

// A Map3D "range" (meters from the camera) as an equivalent 2D zoom, for clustering in 3D.
export const zoomFromRange = (range: number) => Math.max(3, Math.min(21, Math.log2(5e7 / Math.max(range, 1))));
