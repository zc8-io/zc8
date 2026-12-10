import { useEffect, useState } from "react";
import { useMap, useMap3D, useMapsLibrary } from "@vis.gl/react-google-maps";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FLOW_KINDS, LAYER_COLOR, flowUid, type FlowData, type FlowDesign, type FlowEdge, type FlowLayer, type FlowNode, type FlowValues, type NodeKind } from "@/lib/flows";
import { t } from "@/i18n";

// Flow layers of the sensor map (DECISIONS.md D25/D28): directed water/energy edges between nodes,
// in 2D (google.maps.Polyline with travelling arrows) and 3D (Polyline3DElement floating above
// the ground), plus the editor panel owners/admins use to draw them.

const weightOf = (value?: FlowValues[string]) => (value && value.value > 0 ? Math.min(10, 3 + Math.log10(1 + value.value) * 2.5) : 3);

// A directed edge: polyline with arrows travelling from -> to; faster and thicker with more flow.
export function FlowLine2D({ edge, from, to, value }: { edge: FlowEdge; from: FlowNode; to: FlowNode; value?: FlowValues[string] }) {
  const map = useMap();
  const maps = useMapsLibrary("maps");
  useEffect(() => {
    if (!map || !maps) return;
    const live = !!value && value.value > 0;
    const weight = weightOf(value);
    const color = LAYER_COLOR[edge.layer];
    const arrow = { path: "M 0,-2 L 2,2 L -2,2 z", fillColor: color, fillOpacity: 1, strokeColor: "#0f172a", strokeWeight: 1, scale: weight / 1.6 };
    const line = new maps.Polyline({
      map,
      path: [
        { lat: from.lat, lng: from.lng },
        { lat: to.lat, lng: to.lng },
      ],
      strokeColor: color,
      strokeOpacity: live ? 0.9 : 0.45,
      strokeWeight: weight,
      icons: [{ icon: arrow, offset: "0%", repeat: "60px" }],
      clickable: false,
    });
    let offset = 0;
    const speed = live ? 0.6 + Math.min(3, Math.log10(1 + value!.value)) : 0.25;
    const timer = setInterval(() => {
      offset = (offset + speed) % 100;
      line.set("icons", [{ icon: arrow, offset: `${offset}%`, repeat: "60px" }]);
    }, 50);
    return () => {
      clearInterval(timer);
      line.setMap(null);
    };
  }, [map, maps, edge.layer, from.lat, from.lng, to.lat, to.lng, value]);
  return null;
}

// 3D: one Polyline3DElement per edge, 15 m above ground, visible through buildings.
export function FlowLines3D({ edges, nodes, values }: { edges: FlowEdge[]; nodes: Map<string, FlowNode>; values: FlowValues }) {
  const map3d = useMap3D();
  const lib = useMapsLibrary("maps3d");
  useEffect(() => {
    if (!map3d || !lib) return;
    const els = edges.flatMap((e) => {
      const a = nodes.get(e.from);
      const b = nodes.get(e.to);
      if (!a || !b) return [];
      const el = new lib.Polyline3DElement({
        path: [
          { lat: a.lat, lng: a.lng, altitude: 15 },
          { lat: b.lat, lng: b.lng, altitude: 15 },
        ],
        strokeColor: LAYER_COLOR[e.layer],
        strokeWidth: weightOf(values[e.id]),
        altitudeMode: "RELATIVE_TO_GROUND",
        drawsOccludedSegments: true,
      });
      map3d.append(el);
      return [el];
    });
    return () => els.forEach((el) => el.remove());
  }, [map3d, lib, edges, nodes, values]);
  return null;
}

export function FlowEditorPanel({
  data,
  design,
  patch,
  selected,
  setSelected,
  placing,
  setPlacing,
}: {
  data: FlowData;
  design: FlowDesign;
  patch: (fn: (d: FlowDesign) => FlowDesign) => void;
  selected: string | null;
  setSelected: (id: string | null) => void;
  placing: boolean;
  setPlacing: (v: boolean) => void;
}) {
  const [asset, setAsset] = useState("");
  const [edge, setEdge] = useState<{ from: string; to: string; layer: FlowLayer; meter: string; label: string }>({ from: "", to: "", layer: "energy", meter: "", label: "" });
  const sel = design.nodes.find((n) => n.id === selected);
  const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
  const used = new Set(design.nodes.map((n) => n.assetId).filter(Boolean));

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">{t("flows.addNode")}</h2>
        <div className="flex gap-2">
          <select value={asset} onChange={(e) => setAsset(e.target.value)} className={input} aria-label={t("flows.fromAsset")}>
            <option value="">{t("flows.fromAsset")}</option>
            {data.assets.filter((a) => !used.has(a.id)).map((a) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
          <Button
            size="sm"
            disabled={!asset}
            onClick={() => {
              const a = data.assets.find((x) => x.id === asset)!;
              patch((d) => ({ ...d, nodes: [...d.nodes, { id: flowUid("n"), label: a.name, assetId: a.id, kind: "building", lat: a.lat, lng: a.lng }] }));
              setAsset("");
            }}
          >
            <Plus className="size-4" />
          </Button>
        </div>
        <Button size="sm" variant={placing ? "default" : "outline"} onClick={() => setPlacing(!placing)}>
          {placing ? t("flows.placing") : t("flows.placeOnMap")}
        </Button>
        <p className="text-xs text-muted-foreground">{t("flows.dragHint")}</p>
      </section>

      {sel && (
        <section className="flex flex-col gap-2 rounded-lg border p-3">
          <h2 className="text-sm font-semibold">{t("flows.selectedNode")}</h2>
          <input value={sel.label} onChange={(e) => patch((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === sel.id ? { ...n, label: e.target.value } : n)) }))} className={input} />
          <select value={sel.kind} onChange={(e) => patch((d) => ({ ...d, nodes: d.nodes.map((n) => (n.id === sel.id ? { ...n, kind: e.target.value as NodeKind } : n)) }))} className={input}>
            {FLOW_KINDS.map((k) => (
              <option key={k} value={k}>{t(`flows.kind.${k}`)}</option>
            ))}
          </select>
          <Button
            size="sm"
            variant="destructive"
            onClick={() => {
              patch((d) => ({ nodes: d.nodes.filter((n) => n.id !== sel.id), edges: d.edges.filter((e) => e.from !== sel.id && e.to !== sel.id) }));
              setSelected(null);
            }}
          >
            <Trash2 className="size-4" /> {t("flows.removeNode")}
          </Button>
        </section>
      )}

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">{t("flows.addEdge")}</h2>
        <div className="grid grid-cols-2 gap-2">
          {(["from", "to"] as const).map((k) => (
            <select key={k} value={edge[k]} onChange={(e) => setEdge({ ...edge, [k]: e.target.value })} className={input} aria-label={t(`flows.${k}`)}>
              <option value="">{t(`flows.${k}`)}</option>
              {design.nodes.map((n) => (
                <option key={n.id} value={n.id}>{n.label}</option>
              ))}
            </select>
          ))}
        </div>
        <select value={edge.layer} onChange={(e) => setEdge({ ...edge, layer: e.target.value as FlowLayer, meter: "" })} className={input}>
          <option value="energy">{t("flows.layer.energy")}</option>
          <option value="water">{t("flows.layer.water")}</option>
        </select>
        <select value={edge.meter} onChange={(e) => setEdge({ ...edge, meter: e.target.value })} className={input}>
          <option value="">{t("flows.noMeter")}</option>
          {data.meters[edge.layer].map((m) => (
            <option key={m.deviceId} value={m.deviceId}>{m.label}</option>
          ))}
        </select>
        <input value={edge.label} onChange={(e) => setEdge({ ...edge, label: e.target.value })} placeholder={t("flows.edgeLabel")} className={input} maxLength={80} />
        <Button
          size="sm"
          disabled={!edge.from || !edge.to || edge.from === edge.to}
          onClick={() => {
            patch((d) => ({
              ...d,
              edges: [...d.edges, { id: flowUid("e"), from: edge.from, to: edge.to, layer: edge.layer, meterDeviceId: edge.meter || null, ...(edge.label ? { label: edge.label } : {}) }],
            }));
            setEdge({ ...edge, from: "", to: "", meter: "", label: "" });
          }}
        >
          <Plus className="size-4" /> {t("flows.connect")}
        </Button>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold">{t("flows.edges", { n: design.edges.length })}</h2>
        <ul className="space-y-1.5">
          {design.edges.map((e) => (
            <li key={e.id} className="flex items-center gap-2 text-sm">
              <span className="size-2.5 shrink-0 rounded-full" style={{ background: LAYER_COLOR[e.layer] }} />
              <span className="min-w-0 flex-1 truncate">
                {design.nodes.find((n) => n.id === e.from)?.label} → {design.nodes.find((n) => n.id === e.to)?.label}
              </span>
              <button type="button" className="rounded p-1 text-muted-foreground hover:text-destructive" aria-label={t("common.remove")} onClick={() => patch((d) => ({ ...d, edges: d.edges.filter((x) => x.id !== e.id) }))}>
                <Trash2 className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
