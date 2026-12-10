import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, MapPin, X } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { CATEGORIES, PRIORITIES, SUGGESTED_PRIORITY, distanceM, fCall, facilitiesMapQuery, placesQuery, uploadPhoto, type Category, type Priority } from "@/lib/facilities";
import { t } from "@/i18n";
import { PointPicker } from "./PointPicker";
import { CATEGORY_ICON, area, field, input, label } from "./ui";

const NEAR_M = 60;

// Report a problem: what (category + a line), where (map point, a place, or words), how urgent it
// feels, and photos. Few fields on purpose -- the facilities team triages the rest.
export function RequestForm({ org, team, at, onClose, onCreated }: { org: string; team?: string; at?: { lat: number; lng: number }; onClose: () => void; onCreated: (id: string) => void }) {
  const queryClient = useQueryClient();
  const places = useQuery(placesQuery(org));
  const pins = useQuery(facilitiesMapQuery(org));
  const [category, setCategory] = useState<Category | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState<Priority | null>(null);
  const [point, setPoint] = useState<{ lat: number; lng: number } | null>(at ?? null);
  const [assetId, setAssetId] = useState("");
  const [locationText, setLocationText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = useMemo(() => (pins.data?.pins ?? []).filter((p) => p.color !== "green"), [pins.data]);
  const near = point ? open.filter((p) => distanceM(point, p) <= NEAR_M && (!category || p.category === category)) : [];
  const shownPriority = priority ?? (category ? (SUGGESTED_PRIORITY[category] ?? "medium") : "medium");
  const placeOptions = useMemo(() => {
    const list = places.data ?? [];
    const byId = new Map(list.map((p) => [p.id, p]));
    const path = (id: string | null) => {
      const out: string[] = [];
      for (let p = id ? byId.get(id) : undefined, i = 0; p && i < 6; p = p.parentId ? byId.get(p.parentId) : undefined, i++) out.unshift(p.name);
      return out.join(" › ");
    };
    return list.map((p) => ({ id: p.id, label: path(p.id) })).sort((a, b) => a.label.localeCompare(b.label));
  }, [places.data]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!category) return setError(t("facilities.form.pickCategory"));
    if (!title.trim()) return setError(t("facilities.form.sayWhat"));
    if (!point && !assetId && !locationText.trim()) return setError(t("facilities.form.sayWhere"));
    setBusy(true);
    setError(null);
    try {
      const r = await fCall<{ id: string; code: string }>(org, team, "POST", "/requests", {
        title: title.trim(),
        description: description.trim(),
        category,
        priority: shownPriority,
        lat: point?.lat ?? null,
        lng: point?.lng ?? null,
        assetId: assetId || null,
        locationText: locationText.trim() || null,
      });
      // Photos after the request exists; one failing doesn't lose the request.
      const failed: string[] = [];
      for (const f of files) await uploadPhoto(org, team, r.id, f, "report").catch((err: Error) => failed.push(`${f.name}: ${err.message}`));
      void queryClient.invalidateQueries({ queryKey: ["facilities", org] });
      if (failed.length) alert(`${t("facilities.form.photoFailed")}\n${failed.join("\n")}`);
      onCreated(r.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-x-hidden overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>{t("facilities.form.title")}</SheetTitle>
          <SheetDescription>{t("facilities.form.lead")}</SheetDescription>
        </SheetHeader>
        <form onSubmit={submit} className="grid gap-4 px-4 pb-6">
          <fieldset className="grid gap-1.5">
            <legend className={`${label} mb-1.5`}>{t("facilities.form.what")}</legend>
            <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4">
              {CATEGORIES.map((c) => {
                const Icon = CATEGORY_ICON[c];
                return (
                  <button
                    key={c}
                    type="button"
                    aria-pressed={category === c}
                    onClick={() => setCategory(c)}
                    className="flex flex-col items-center gap-1 rounded-lg border px-1 py-2 text-[11px] leading-tight hover:bg-accent aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary"
                  >
                    <Icon className="size-5" />
                    {t(`facilities.category.${c}`)}
                  </button>
                );
              })}
            </div>
          </fieldset>

          <label className={field}>
            <span className={label}>{t("facilities.form.titleField")}</span>
            <input className={input} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder={t("facilities.form.titlePlaceholder")} />
          </label>
          <label className={field}>
            <span className={label}>{t("facilities.form.details")}</span>
            <textarea className={area} value={description} maxLength={5000} onChange={(e) => setDescription(e.target.value)} placeholder={t("facilities.form.detailsPlaceholder")} />
          </label>

          <div className="grid gap-1.5">
            <span className={`${label} flex items-center gap-1`}>
              <MapPin className="size-3.5" /> {t("facilities.form.where")}
            </span>
            <PointPicker value={point} onChange={setPoint} others={open} />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{point ? `${point.lat.toFixed(6)}, ${point.lng.toFixed(6)}` : t("facilities.form.clickMap")}</span>
              {point && (
                <button type="button" className="underline" onClick={() => setPoint(null)}>
                  {t("common.remove")}
                </button>
              )}
            </div>
            {near.length > 0 && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
                <p className="font-medium">{t("facilities.form.nearby", { n: near.length })}</p>
                <ul className="mt-1 list-disc pl-4">
                  {near.slice(0, 4).map((p) => (
                    <li key={p.id}>
                      {p.code} · {p.title} ({t(`facilities.status.${p.status}`)})
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <select className={input} value={assetId} onChange={(e) => setAssetId(e.target.value)} aria-label={t("facilities.form.place")}>
              <option value="">{t("facilities.form.noPlace")}</option>
              {placeOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <input className={input} value={locationText} maxLength={300} onChange={(e) => setLocationText(e.target.value)} placeholder={t("facilities.form.locationPlaceholder")} aria-label={t("facilities.form.locationText")} />
          </div>

          <fieldset>
            <legend className={`${label} mb-1.5`}>{t("facilities.form.urgency")}</legend>
            <div className="flex flex-wrap gap-1.5">
              {PRIORITIES.map((p) => (
                <button key={p} type="button" aria-pressed={shownPriority === p} onClick={() => setPriority(p)} className="rounded-full border px-3 py-1 text-xs aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground">
                  {t(`facilities.priority.${p}`)}
                </button>
              ))}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{t("facilities.form.urgencyHelp")}</p>
          </fieldset>

          <div className="grid gap-1.5">
            <span className={label}>{t("facilities.form.photos")}</span>
            <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-3 text-sm text-muted-foreground hover:bg-accent">
              <Camera className="size-4" /> {t("facilities.form.addPhotos")}
              <input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" multiple className="sr-only" onChange={(e) => setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 6))} />
            </label>
            {files.length > 0 && (
              <ul className="flex flex-wrap gap-1.5 text-xs">
                {files.map((f, i) => (
                  <li key={`${f.name}-${i}`} className="flex items-center gap-1 rounded-full bg-muted px-2 py-0.5">
                    {f.name}
                    <button type="button" aria-label={t("common.remove")} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                      <X className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? t("facilities.form.sending") : t("facilities.form.send")}
            </Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}
