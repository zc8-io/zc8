import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download, FileUp, MapPin, PenLine, Square, Trash2, X } from "lucide-react";
import type { BuildingMetric } from "@zc8/types";
import { API_URL, apiFetch } from "@/lib/api";
import { bCall, bUpload, childrenOf, descendants, type Live, type Overview, type PlanInfo, type Place } from "@/lib/buildings";
import { FloorPlan, type Layout } from "./FloorPlan";
import { pdfPages, preparePlan } from "./planFile";
import { t } from "@/i18n";

// The plan of one building/floor: view (rooms coloured by the metric, click to open), and for
// editors: upload/replace the drawing (PDF rendered to PNG here), draw each room's rectangle,
// place devices, save the layout in one PUT.
export function PlanPanel({
  org,
  ov,
  live,
  host,
  plan,
  metric,
  selected,
  go,
}: {
  org: string;
  ov: Overview;
  live: Live | undefined;
  host: Place;
  plan?: PlanInfo;
  metric: BuildingMetric;
  selected: string | null;
  go: (id?: string) => void;
}) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [layout, setLayout] = useState<Layout>({ rooms: {}, devices: {} });
  const [drawing, setDrawing] = useState<string | null>(null);
  const [placing, setPlacing] = useState<string | null>(null);
  const [pdf, setPdf] = useState<{
    file: File;
    pages: number;
    page: number;
  } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const rooms = childrenOf(ov.places, host.id).filter((s) => s.kind === "room" || s.kind === "zone");
  const inside = new Set([host.id, ...descendants(ov.places, host.id).map((s) => s.id)]);
  const devices = ov.devices.filter((d) => inside.has(d.assetId));
  const dirty = Object.keys(layout.rooms).length + Object.keys(layout.devices).length > 0;
  const refresh = () => void qc.invalidateQueries({ queryKey: ["buildings", org] });

  const upload = useMutation({
    mutationFn: async ({ file, page }: { file: File; page: number }) => {
      const p = await preparePlan(file, page);
      await bUpload(org, `/plans/${host.id}?w=${p.width}&h=${p.height}`, p.image, p.type);
      if (p.source) await bUpload(org, `/plans/${host.id}/source?name=${encodeURIComponent(p.source.name)}`, p.source, "application/pdf");
    },
    onSuccess: () => {
      setPdf(null);
      refresh();
    },
  });
  const pick = async (file: File) => {
    if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
      const pages = await pdfPages(file).catch(() => 1);
      if (pages > 1) return setPdf({ file, pages, page: 1 });
    }
    upload.mutate({ file, page: 1 });
  };
  const save = useMutation({
    mutationFn: () =>
      bCall(org, "PUT", `/plans/${host.id}/layout`, {
        rooms: Object.entries(layout.rooms).map(([id, shape]) => ({
          id,
          shape,
        })),
        devices: Object.entries(layout.devices).map(([id, p]) => (p ? { id, x: p.x, y: p.y } : { id, remove: true })),
      }),
    onSuccess: () => {
      setLayout({ rooms: {}, devices: {} });
      setEditing(false);
      refresh();
    },
  });
  const removePlan = useMutation({
    mutationFn: () => bCall(org, "DELETE", `/plans/${host.id}`),
    onSuccess: refresh,
  });
  const download = async () => {
    const res = await apiFetch(`${API_URL}${plan!.source!.url}`);
    const url = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement("a"), {
      href: url,
      download: plan!.source!.name ?? "plan.pdf",
    });
    a.click();
    URL.revokeObjectURL(url);
  };

  const shapeOf = (r: Place) => (r.id in layout.rooms ? layout.rooms[r.id] : r.shape);
  const placedHere = (id: string) => {
    if (id in layout.devices) return !!layout.devices[id];
    const d = devices.find((x) => x.id === id);
    return d?.placement?.planId === host.id;
  };

  const fileInput = (
    <input
      ref={fileRef}
      type="file"
      accept="application/pdf,image/png,image/jpeg,image/webp,image/svg+xml"
      className="hidden"
      onChange={(e) => (e.target.files?.[0] && void pick(e.target.files[0]), (e.target.value = ""))}
    />
  );

  if (!plan)
    return (
      <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed bg-card/50 p-6 text-center text-sm text-muted-foreground">
        {fileInput}
        <FileUp className="size-6" />
        <p>{t("buildings.noPlan")}</p>
        <button
          type="button"
          disabled={upload.isPending}
          onClick={() => fileRef.current?.click()}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {upload.isPending ? t("buildings.uploading") : t("buildings.uploadPlan")}
        </button>
        <p className="text-xs">{t("buildings.planFormats")}</p>
        <PdfPagePicker pdf={pdf} setPdf={setPdf} busy={upload.isPending} onPick={(page) => upload.mutate({ file: pdf!.file, page })} />
        {upload.error && <p className="text-destructive">{upload.error.message}</p>}
      </div>
    );

  return (
    <div className="flex flex-col gap-2">
      {fileInput}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t("buildings.plan")} · {host.name}
        </h3>
        <div className="flex flex-wrap gap-2">
          {plan.source && (
            <button type="button" onClick={() => void download()} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-sm hover:bg-muted">
              <Download className="size-3.5" /> PDF
            </button>
          )}
          {host.canEdit && !editing && (
            <button type="button" onClick={() => setEditing(true)} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-sm hover:bg-muted">
              <PenLine className="size-3.5" /> {t("buildings.editPlan")}
            </button>
          )}
        </div>
      </div>

      {editing && (
        <div className="flex flex-col gap-2 rounded-xl border bg-card p-3 text-sm shadow-xs">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={upload.isPending} onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 hover:bg-muted">
              <FileUp className="size-3.5" /> {upload.isPending ? t("buildings.uploading") : t("buildings.replacePlan")}
            </button>
            <button
              type="button"
              onClick={() => confirm(t("buildings.confirmRemovePlan")) && removePlan.mutate()}
              className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-destructive hover:bg-destructive/10"
            >
              <Trash2 className="size-3.5" /> {t("buildings.removePlan")}
            </button>
            <span className="flex-1" />
            <button type="button" onClick={() => (setEditing(false), setLayout({ rooms: {}, devices: {} }), setDrawing(null), setPlacing(null))} className="rounded-md px-3 py-1 hover:bg-muted">
              {t("common.cancel")}
            </button>
            <button type="button" disabled={!dirty || save.isPending} onClick={() => save.mutate()} className="rounded-md bg-primary px-3 py-1 font-medium text-primary-foreground disabled:opacity-50">
              {t("common.save")}
            </button>
          </div>
          <PdfPagePicker pdf={pdf} setPdf={setPdf} busy={upload.isPending} onPick={(page) => upload.mutate({ file: pdf!.file, page })} />
          {(drawing || placing) && (
            <p className="flex items-center gap-2 rounded-md bg-primary/10 px-2 py-1 text-primary">
              {drawing
                ? t("buildings.drawHint", {
                    name: rooms.find((r) => r.id === drawing)?.name ?? "",
                  })
                : t("buildings.placeHint", {
                    name: devices.find((d) => d.id === placing)?.label ?? "",
                  })}
              <button type="button" aria-label={t("common.cancel")} onClick={() => (setDrawing(null), setPlacing(null))} className="ml-auto">
                <X className="size-4" />
              </button>
            </p>
          )}
          <div className="grid gap-2 md:grid-cols-2">
            <div>
              <div className="mb-1 text-xs font-medium text-muted-foreground">{t("buildings.roomsOnPlan")}</div>
              <div className="flex flex-wrap gap-1">
                {rooms.length ? (
                  rooms.map((r) => (
                    <span key={r.id} className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 ${drawing === r.id ? "border-primary bg-primary/10" : ""}`}>
                      <button
                        type="button"
                        disabled={!r.canEdit}
                        onClick={() => (setPlacing(null), setDrawing(r.id))}
                        title={t("buildings.drawRoom")}
                        className="inline-flex items-center gap-1 disabled:opacity-50"
                      >
                        <Square className={`size-3 ${shapeOf(r) ? "fill-current text-primary" : "text-muted-foreground"}`} /> {r.name}
                      </button>
                      {shapeOf(r) && r.canEdit && (
                        <button
                          type="button"
                          aria-label={t("buildings.clearShape")}
                          onClick={() =>
                            setLayout({
                              ...layout,
                              rooms: { ...layout.rooms, [r.id]: null },
                            })
                          }
                          className="text-muted-foreground hover:text-destructive"
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-muted-foreground">{t("buildings.noRoomsYet")}</span>
                )}
              </div>
            </div>
            <div>
              <div className="mb-1 text-xs font-medium text-muted-foreground">{t("buildings.devicesOnPlan")}</div>
              <div className="flex flex-wrap gap-1">
                {devices.length ? (
                  devices.map((d) => (
                    <span key={d.id} className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 ${placing === d.id ? "border-primary bg-primary/10" : ""}`}>
                      <button
                        type="button"
                        disabled={!d.canMove}
                        onClick={() => (setDrawing(null), setPlacing(d.id))}
                        title={t("buildings.placeDevice")}
                        className="inline-flex items-center gap-1 disabled:opacity-50"
                      >
                        <MapPin className={`size-3 ${placedHere(d.id) ? "text-primary" : "text-muted-foreground"}`} />
                        <span className="uppercase">{d.model}</span> {d.label}
                      </button>
                      {placedHere(d.id) && d.canMove && (
                        <button
                          type="button"
                          aria-label={t("buildings.unplace")}
                          onClick={() =>
                            setLayout({
                              ...layout,
                              devices: { ...layout.devices, [d.id]: null },
                            })
                          }
                          className="text-muted-foreground hover:text-destructive"
                        >
                          <X className="size-3" />
                        </button>
                      )}
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-muted-foreground">{t("buildings.noDevicesYet")}</span>
                )}
              </div>
            </div>
          </div>
          {(save.error || upload.error) && <p className="text-destructive">{(save.error ?? upload.error)!.message}</p>}
        </div>
      )}

      <FloorPlan
        plan={plan}
        rooms={rooms}
        devices={devices}
        places={ov.places}
        allDevices={ov.devices}
        live={live}
        metric={metric}
        selected={selected}
        onSelect={(id, kind) => (kind === "room" ? go(id) : go(devices.find((d) => d.id === id)?.assetId))}
        editing={editing}
        layout={layout}
        onLayout={setLayout}
        drawing={drawing}
        placing={placing}
        onDone={() => (setDrawing(null), setPlacing(null))}
      />
    </div>
  );
}

function PdfPagePicker({
  pdf,
  setPdf,
  busy,
  onPick,
}: {
  pdf: { file: File; pages: number; page: number } | null;
  setPdf: (p: { file: File; pages: number; page: number } | null) => void;
  busy: boolean;
  onPick: (page: number) => void;
}) {
  if (!pdf) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span>{t("buildings.pdfPage", { n: pdf.pages })}</span>
      <input
        type="number"
        min={1}
        max={pdf.pages}
        value={pdf.page}
        onChange={(e) =>
          setPdf({
            ...pdf,
            page: Math.min(pdf.pages, Math.max(1, Number(e.target.value) || 1)),
          })
        }
        className="h-8 w-20 rounded-md border bg-background px-2"
      />
      <button type="button" disabled={busy} onClick={() => onPick(pdf.page)} className="rounded-md bg-primary px-3 py-1 font-medium text-primary-foreground disabled:opacity-50">
        {busy ? t("buildings.uploading") : t("buildings.usePage")}
      </button>
      <button type="button" onClick={() => setPdf(null)} className="rounded-md px-2 py-1 hover:bg-muted">
        {t("common.cancel")}
      </button>
    </div>
  );
}
