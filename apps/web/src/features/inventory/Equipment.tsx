import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MoveRight, Plus, Truck, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { registryFetch } from "@/features/registry/api";
import { whCall, type Overview, type PlaceNode } from "@/lib/inventory";
import { fmtDateTime, t } from "@/i18n";
import { input } from "./ItemForm";
import { placeOptions } from "./Locations";

// D93/D94: equipment -- a hydrometer, a tank, a pump, a vehicle: a thing you own that doesn't send data itself. Created
// here (registerEquipment; the database gives each its inventory item and placement history); it stands in a place
// (Smart Buildings), at a measurement point or in other equipment, and devices are installed on it. Mobile equipment
// (a vehicle) is wherever the GPS of its installed device says.

// Every place and every piece of equipment, as "Campus › Bloco H › Tank 2" labels.
function whereOptions(ov: Overview, except?: string) {
  const all: PlaceNode[] = [...ov.places, ...ov.equipment];
  const byId = new Map(all.map((p) => [p.id, p]));
  return all
    .filter((p) => p.id !== except && !p.ancestors.includes(except ?? "-"))
    .map((p) => ({ id: p.id, label: [...p.ancestors.map((a) => byId.get(a)?.name).filter(Boolean), p.name].join(" › "), equipment: p.category === "equipment" }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function EquipmentTab({ org, ov }: { org: string; ov: Overview }) {
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState<PlaceNode | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const canAdd = ov.orgAdmin || ov.editTeams.length > 0;
  const labels = new Map(whereOptions(ov).map((o) => [o.id, o.label]));
  return (
    <section className="rounded-2xl border bg-card p-3 shadow-xs">
      <div className="mb-2 flex items-center gap-2 px-2">
        <h2 className="text-sm font-semibold">{t("inventory.equipment.list")}</h2>
        <span className="flex-1" />
        {canAdd && (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            <Plus /> {t("inventory.equipment.add")}
          </Button>
        )}
      </div>
      <p className="mx-2 mb-2 text-xs text-muted-foreground">{t("inventory.equipment.help")}</p>
      {msg && <p className="mx-2 mb-2 text-sm text-muted-foreground">{msg}</p>}
      {ov.equipment.length === 0 ? (
        <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t("inventory.equipment.empty")}</p>
      ) : (
        <ul className="divide-y text-sm">
          {ov.equipment.map((a) => (
            <li key={a.id} className="flex flex-wrap items-center gap-2 px-2 py-1.5">
              {a.mobile ? <Truck className="size-4 text-muted-foreground" /> : <Wrench className="size-4 text-muted-foreground" />}
              <span className="font-medium">{a.name}</span>
              {a.kind && <span className="text-xs text-muted-foreground">{a.kind}</span>}
              {a.mobile && <span className="rounded-full bg-accent px-2 text-xs">{t("inventory.equipment.mobileBadge")}</span>}
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{a.parentId ? labels.get(a.parentId) : t("inventory.equipment.nowhere")}</span>
              {canAdd && (
                <Button size="xs" variant="outline" onClick={() => setMoving(a)}>
                  <MoveRight className="size-3.5" /> {t("inventory.equipment.move")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {adding && <NewEquipment org={org} ov={ov} onClose={() => setAdding(false)} onDone={(m) => (setAdding(false), setMsg(m))} />}
      {moving && <MoveEquipment org={org} ov={ov} equipment={moving} onClose={() => setMoving(null)} onDone={(m) => (setMoving(null), setMsg(m))} />}
    </section>
  );
}

function NewEquipment({ org, ov, onClose, onDone }: { org: string; ov: Overview; onClose: () => void; onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const teams = ov.teams.filter((tm) => ov.orgAdmin || ov.editTeams.includes(tm.id));
  const [f, setF] = useState({ name: "", type: "", parentId: "", mobile: false, teamId: ov.slice ?? (ov.orgAdmin ? "" : (teams[0]?.id ?? "")), serialNumber: "", manufacturer: "", model: "", code: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const where = whereOptions(ov);
  const set = (k: keyof typeof f, v: string | boolean) => setF({ ...f, [k]: v });
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await whCall(org, "POST", "/equipment", {
        name: f.name,
        type: f.type || null,
        parentId: f.parentId || null,
        mobile: f.mobile,
        teamId: f.teamId || null,
        serialNumber: f.serialNumber || null,
        manufacturer: f.manufacturer || null,
        model: f.model || null,
        code: f.code || null,
      });
      await qc.invalidateQueries({ queryKey: ["inventory", org] });
      onDone(t("inventory.equipment.created"));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const field = (k: keyof typeof f, label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <label className="grid gap-1 text-sm">
      <span className="text-xs text-muted-foreground">{label}</span>
      <input className={input} value={String(f[k])} onChange={(e) => set(k, e.target.value)} {...extra} />
    </label>
  );
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{t("inventory.equipment.title")}</SheetTitle>
          <SheetDescription>{t("inventory.equipment.help")}</SheetDescription>
        </SheetHeader>
        <form
          className="grid gap-3 px-4 pb-6"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {field("name", t("inventory.equipment.name"), { required: true, maxLength: 120, autoFocus: true })}
          {field("type", t("inventory.equipment.type"), { placeholder: t("inventory.equipment.typePlaceholder"), maxLength: 60 })}
          <label className="grid gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t("inventory.equipment.where")}</span>
            <select className={input} value={f.parentId} onChange={(e) => set("parentId", e.target.value)}>
              <option value="">{t("inventory.equipment.nowhere")}</option>
              {where.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={f.mobile} onChange={(e) => set("mobile", e.target.checked)} />
            <span>{t("inventory.equipment.mobile")}</span>
          </label>
          {(ov.orgAdmin || teams.length > 1) && (
            <label className="grid gap-1 text-sm">
              <span className="text-xs text-muted-foreground">{t("inventory.f.team")}</span>
              <select className={input} value={f.teamId} onChange={(e) => set("teamId", e.target.value)}>
                {ov.orgAdmin && <option value="">{t("inventory.loc.orgWide")}</option>}
                {teams.map((tm) => (
                  <option key={tm.id} value={tm.id}>
                    {tm.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="grid gap-3 sm:grid-cols-3">
            {field("manufacturer", t("inventory.f.manufacturer"), { maxLength: 120 })}
            {field("model", t("inventory.f.model"), { maxLength: 120 })}
            {field("serialNumber", t("inventory.f.serial"), { maxLength: 120 })}
          </div>
          {ov.settings.numbering === "external" && field("code", t("inventory.f.code"), { required: true, maxLength: 60 })}
          {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("inventory.cancel")}
            </Button>
            <Button type="submit" disabled={busy || !f.name.trim()}>
              {t("inventory.save")}
            </Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}

type Placement = { id: string; place_name: string | null; placed_at: string; removed_at: string | null; placed_by: string | null; note: string | null };

function MoveEquipment({ org, ov, equipment, onClose, onDone }: { org: string; ov: Overview; equipment: PlaceNode; onClose: () => void; onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const [to, setTo] = useState(equipment.parentId ?? "");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const history = useQuery({ queryKey: ["equipment-placements", equipment.id], queryFn: () => registryFetch<Placement[]>(`/assets/${equipment.id}/placements`) });
  const where = whereOptions(ov, equipment.id);
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>
            {t("inventory.equipment.move")} · {equipment.name}
          </SheetTitle>
        </SheetHeader>
        <form
          className="grid gap-3 px-4"
          onSubmit={(e) => {
            e.preventDefault();
            registryFetch(`/assets/${equipment.id}/placement`, { method: "PUT", body: JSON.stringify({ parent_id: to || null, note: note || undefined }) })
              .then(async () => {
                await qc.invalidateQueries({ queryKey: ["inventory", org] });
                onDone(t("inventory.equipment.moved"));
              })
              .catch((err) => setError(String(err.message ?? err)));
          }}
        >
          <label className="grid gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t("inventory.equipment.moveTo")}</span>
            <select className={input} value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">{t("inventory.equipment.nowhere")}</option>
              {where.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <input className={input} maxLength={500} placeholder={t("install.note")} value={note} onChange={(e) => setNote(e.target.value)} />
          {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
          <div className="flex justify-end">
            <Button type="submit">{t("inventory.equipment.move")}</Button>
          </div>
        </form>
        <div className="px-4 pt-4 pb-6">
          <h3 className="mb-1 text-sm font-semibold">{t("inventory.equipment.history")}</h3>
          <ul className="divide-y text-sm">
            {(history.data ?? []).map((p) => (
              <li key={p.id} className="py-1.5">
                <span className="font-medium">{p.place_name ?? "—"}</span>
                <span className="block text-xs text-muted-foreground">
                  {fmtDateTime(p.placed_at)} → {p.removed_at ? fmtDateTime(p.removed_at) : "…"}
                  {p.placed_by ? ` · ${p.placed_by}` : ""}
                  {p.note ? ` · ${p.note}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </SheetContent>
    </Sheet>
  );
}
