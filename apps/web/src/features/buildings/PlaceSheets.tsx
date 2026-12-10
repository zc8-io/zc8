import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, Trash2 } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { bCall, BOOKING_MODES, candidatesQuery, isSpaceKind, MAPPED_PLACE_KINDS, SPACE_USES, type BookingMode, type GeoPolygon, type Overview, type Place, type PlaceKind } from "@/lib/buildings";
import { BoundaryMap } from "./BoundaryMap";
import { t } from "@/i18n";

const input = "h-9 w-full rounded-md border bg-background px-3 text-sm";
const label = "mb-1 block text-xs font-medium text-muted-foreground";
// D93: where each kind may sit (apps/api src/places/register.ts PLACE_PARENTS); ROOT = may also have no parent.
const PARENT: Record<PlaceKind, PlaceKind[]> = {
  site: [],
  building: ["site"],
  floor: ["building"],
  room: ["floor", "building"],
  zone: ["floor", "building", "area"],
  area: ["site", "building", "area"],
};
const ROOT: PlaceKind[] = ["site", "building", "area"];
const HAS_COORDS = MAPPED_PLACE_KINDS;

// Create (kind + parent given) or edit (place given) any place. Rooms, zones and areas are spaces (use, capacity,
// booking); sites, buildings and areas have a position and an outline on the map (D94).
export function PlaceSheet({
  org,
  ov,
  place,
  create,
  onClose,
  onSaved,
}: {
  org: string;
  ov: Overview;
  place?: Place;
  create?: { kind: PlaceKind; parentId: string | null };
  onClose: () => void;
  onSaved: (id?: string) => void;
}) {
  const kind = place?.kind ?? create!.kind;
  const isSpace = isSpaceKind(kind);
  const [boundary, setBoundary] = useState<GeoPolygon | null | undefined>(undefined); // undefined = unchanged
  const [f, setF] = useState({
    name: place?.name ?? "",
    parentId: place?.parentId ?? create?.parentId ?? null,
    teamId: place?.teamId ?? (create?.parentId ? undefined : ov.orgAdmin ? null : (ov.leadTeams[0] ?? null)),
    level: place?.level?.toString() ?? "",
    areaM2: place?.areaM2?.toString() ?? "",
    capacity: place?.capacity?.toString() ?? "",
    use: place?.use ?? "",
    booking: (place?.booking ?? "off") as BookingMode,
    lat: place?.coords?.latitude.toString() ?? "",
    lng: place?.coords?.longitude.toString() ?? "",
  });
  const parents = ov.places.filter((s) => PARENT[kind].includes(s.kind) && s.id !== place?.id);
  const num = (v: string) => (v.trim() === "" ? null : Number(v.replace(",", ".")));
  const save = useMutation({
    mutationFn: async () => {
      const lat = num(f.lat),
        lng = num(f.lng);
      const body: Record<string, unknown> = {
        name: f.name,
        level: kind === "floor" ? num(f.level) : undefined,
        areaM2: num(f.areaM2),
        capacity: isSpace ? num(f.capacity) : undefined,
        use: isSpace ? f.use || null : undefined,
        // Who may book it (D42); only on edit -- a new room starts "off" until someone opens it.
        booking: place && isSpace ? f.booking : undefined,
        coords: HAS_COORDS.includes(kind) ? (lat !== null && lng !== null ? { latitude: lat, longitude: lng } : null) : undefined,
        boundary: HAS_COORDS.includes(kind) ? boundary : undefined,
      };
      if (PARENT[kind].length) body.parentId = f.parentId;
      if (f.teamId !== undefined) body.teamId = f.teamId;
      if (place) {
        await bCall(org, "PATCH", `/places/${place.id}`, body);
        return place.id;
      }
      return (await bCall<{ id: string }>(org, "POST", "/places", { kind, ...body })).id;
    },
    onSuccess: (id) => onSaved(id),
  });
  const del = useMutation({
    mutationFn: () => bCall(org, "DELETE", `/places/${place!.id}`),
    onSuccess: () => onSaved(undefined),
  });
  const teamChoices = ov.orgAdmin ? ov.teams : ov.teams.filter((tm) => ov.leadTeams.includes(tm.id));

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{place ? t("buildings.editPlace", { kind: t(`buildings.kind.${kind}`) }) : t("buildings.newPlace", { kind: t(`buildings.kind.${kind}`) })}</SheetTitle>
          <SheetDescription>{t(`buildings.kindHelp.${kind}`)}</SheetDescription>
        </SheetHeader>
        <form
          className="flex flex-col gap-3 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <label>
            <span className={label}>{t("buildings.name")}</span>
            <input required autoFocus maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} className={input} />
          </label>
          {PARENT[kind].length > 0 && (
            <label>
              <span className={label}>{t("buildings.inside")}</span>
              <select required={!ROOT.includes(kind)} value={f.parentId ?? ""} onChange={(e) => setF({ ...f, parentId: e.target.value || null })} className={input}>
                <option value="" disabled={!ROOT.includes(kind)}>
                  {ROOT.includes(kind) ? t("buildings.atTop") : "—"}
                </option>
                {parents.map((p) => (
                  <option key={p.id} value={p.id}>
                    {t(`buildings.kind.${p.kind}`)}: {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            <span className={label}>{t("buildings.team")}</span>
            <select
              value={f.teamId === undefined ? "_inherit" : (f.teamId ?? "")}
              onChange={(e) =>
                setF({
                  ...f,
                  teamId: e.target.value === "_inherit" ? undefined : e.target.value || null,
                })
              }
              className={input}
            >
              {!place && kind !== "building" && <option value="_inherit">{t("buildings.teamInherit")}</option>}
              {ov.orgAdmin && <option value="">{t("buildings.teamOrg")}</option>}
              {teamChoices.map((tm) => (
                <option key={tm.id} value={tm.id}>
                  {tm.name}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-xs text-muted-foreground">{t("buildings.teamHelp")}</span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            {kind === "floor" && (
              <label>
                <span className={label}>{t("buildings.level")}</span>
                <input type="number" step={1} value={f.level} onChange={(e) => setF({ ...f, level: e.target.value })} className={input} />
              </label>
            )}
            <label>
              <span className={label}>{t("buildings.area")}</span>
              <input inputMode="decimal" value={f.areaM2} onChange={(e) => setF({ ...f, areaM2: e.target.value })} className={input} />
            </label>
            {isSpace && (
              <label>
                <span className={label}>{t("buildings.capacity")}</span>
                <input type="number" min={0} value={f.capacity} onChange={(e) => setF({ ...f, capacity: e.target.value })} className={input} />
              </label>
            )}
          </div>
          {isSpace && (
            <label>
              <span className={label}>{t("buildings.use")}</span>
              <select value={f.use} onChange={(e) => setF({ ...f, use: e.target.value })} className={input}>
                <option value="">—</option>
                {SPACE_USES.map((u) => (
                  <option key={u} value={u}>
                    {t(`buildings.uses.${u}`)}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-xs text-muted-foreground">{t("buildings.spaceHelp")}</span>
            </label>
          )}
          {place && isSpace && (
            <label>
              <span className={label}>{t("buildings.sched.mode")}</span>
              <select value={f.booking} onChange={(e) => setF({ ...f, booking: e.target.value as BookingMode })} className={input}>
                {BOOKING_MODES.map((m) => (
                  <option key={m} value={m}>
                    {t(`buildings.sched.modes.${m}`)}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-xs text-muted-foreground">{t(`buildings.sched.modeHelp.${f.booking}`)}</span>
            </label>
          )}
          {HAS_COORDS.includes(kind) && (
            <div>
              <span className={label}>{t("buildings.coords")}</span>
              <div className="grid grid-cols-2 gap-3">
                <input placeholder={t("buildings.lat")} inputMode="decimal" value={f.lat} onChange={(e) => setF({ ...f, lat: e.target.value })} className={input} />
                <input placeholder={t("buildings.lng")} inputMode="decimal" value={f.lng} onChange={(e) => setF({ ...f, lng: e.target.value })} className={input} />
              </div>
              <span className="mt-1 block text-xs text-muted-foreground">{t("buildings.coordsHelp")}</span>
            </div>
          )}
          {HAS_COORDS.includes(kind) && (
            <div>
              <span className={label}>{t("buildings.outline.title")}</span>
              <BoundaryMap
                org={org}
                value={place?.boundary ?? null}
                center={num(f.lat) !== null && num(f.lng) !== null ? { lat: num(f.lat)!, lng: num(f.lng)! } : null}
                onChange={setBoundary}
              />
            </div>
          )}
          {(save.error || del.error) && <p className="text-sm text-destructive">{(save.error ?? del.error)!.message}</p>}
          <div className="mt-2 flex items-center justify-between gap-2">
            {place ? (
              <button
                type="button"
                disabled={del.isPending}
                onClick={() => confirm(t("buildings.confirmDelete", { name: place.name })) && del.mutate()}
                className="inline-flex items-center gap-1 rounded-md px-3 py-2 text-sm text-destructive hover:bg-destructive/10"
              >
                <Trash2 className="size-4" /> {t("common.delete")}
              </button>
            ) : (
              <span />
            )}
            <button type="submit" disabled={save.isPending} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
              {t("common.save")}
            </button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}

// The devices mounted in one place (devices.asset_id): tick to mount, untick to take out. Mounting
// a device that sits on another asset moves it here (it has one home).
export function DevicesSheet({ org, ov, place, onClose }: { org: string; ov: Overview; place: Place; onClose: () => void }) {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const cands = useQuery(candidatesQuery(org, q));
  const [sel, setSel] = useState<Set<string>>(() => new Set(ov.devices.filter((d) => d.assetId === place.id && !d.via).map((d) => d.id)));
  const save = useMutation({
    mutationFn: () => bCall(org, "PUT", `/places/${place.id}/devices`, { deviceIds: [...sel] }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["buildings", org] });
      onClose();
    },
  });
  const list = [...(cands.data ?? [])].sort((a, b) => Number(sel.has(b.id)) - Number(sel.has(a.id)));
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>{t("buildings.devicesIn", { name: place.name })}</SheetTitle>
          <SheetDescription>{t("buildings.devicesHelp")}</SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
          <label className="relative block">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("buildings.searchDevices")} className={`${input} pl-9`} />
          </label>
          <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
            {list.map((d) => {
              const elsewhere = d.assetId && d.assetId !== place.id;
              return (
                <label key={d.id} className={`flex items-center gap-3 border-b px-3 py-2 text-sm last:border-0 ${d.canMove ? "cursor-pointer hover:bg-muted/50" : "opacity-60"}`}>
                  <input
                    type="checkbox"
                    disabled={!d.canMove}
                    checked={sel.has(d.id)}
                    onChange={(e) => {
                      const n = new Set(sel);
                      if (e.target.checked) n.add(d.id);
                      else n.delete(d.id);
                      setSel(n);
                    }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      <span className="uppercase">{d.model}</span> · {d.label}
                    </span>
                    {elsewhere && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {sel.has(d.id)
                          ? t("buildings.movesFrom", {
                              name: d.assetName ?? "?",
                            })
                          : t("buildings.mountedAt", {
                              name: d.assetName ?? "?",
                            })}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
            {cands.data && !list.length && <p className="p-4 text-sm text-muted-foreground">{t("buildings.noDevices")}</p>}
          </div>
          {save.error && <p className="text-sm text-destructive">{save.error.message}</p>}
          <div className="flex justify-end">
            <button type="button" disabled={save.isPending} onClick={() => save.mutate()} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
              {t("buildings.saveDevices", { n: sel.size })}
            </button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
