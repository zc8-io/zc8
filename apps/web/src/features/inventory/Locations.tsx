import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Building, Box, MapPin, Pencil, Plus, Rows3, Trash2, Warehouse as WarehouseIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LOCATION_KINDS, whCall, type Location, type LocationKind, type Overview, type PlaceNode } from "@/lib/inventory";
import { t } from "@/i18n";
import { input } from "./ItemForm";

const KIND_ICON: Record<LocationKind, LucideIcon> = { cabinet: WarehouseIcon, shelf: Rows3, bin: Box, other: MapPin };

// D93: the place tree (Smart Buildings) as "Campus › Bloco H › Room 12" labels, depth-first.
export function placeOptions(places: PlaceNode[]) {
  const byId = new Map(places.map((p) => [p.id, p]));
  const label = (p: PlaceNode) => [...p.ancestors.map((a) => byId.get(a)?.name).filter(Boolean), p.name].join(" › ");
  return places.map((p) => ({ id: p.id, label: label(p) })).sort((a, b) => a.label.localeCompare(b.label));
}

// Storage (D93): cabinets, shelves and bins, each inside a place; a bin can sit on a shelf. Org storage is edited by
// owners/admins; a team's own by its leads. Places themselves are Smart Buildings'.
export function Locations({ org, ov }: { org: string; ov: Overview }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<{ parentId: string | null; loc: Location | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const kids = new Map<string | null, Location[]>();
  const ids = new Set(ov.locations.map((l) => l.id));
  for (const l of ov.locations) {
    const p = l.parentId && ids.has(l.parentId) ? l.parentId : null;
    kids.set(p, [...(kids.get(p) ?? []), l]);
  }
  const places = placeOptions(ov.places);
  const placeLabel = new Map(places.map((p) => [p.id, p.label]));
  const canAdd = (ov.orgAdmin || ov.editTeams.length > 0) && places.length > 0;
  const remove = async (l: Location) => {
    if (!window.confirm(t("inventory.loc.deleteConfirm", { name: l.name }))) return;
    try {
      await whCall(org, "DELETE", `/locations/${l.id}`);
      await qc.invalidateQueries({ queryKey: ["inventory", org] });
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const render = (parent: string | null, depth: number, roots?: Location[]): React.ReactNode =>
    (roots ?? kids.get(parent) ?? []).map((l) => {
      const Icon = KIND_ICON[l.kind] ?? MapPin;
      return (
        <li key={l.id}>
          <div className="group flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50" style={{ paddingLeft: 8 + depth * 20 }}>
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate font-medium">{l.name}</span>
            {l.code && <span className="font-mono text-xs text-muted-foreground">{l.code}</span>}
            {l.teamId && <span className="rounded-full bg-accent px-2 text-xs text-accent-foreground">{ov.teams.find((tm) => tm.id === l.teamId)?.name}</span>}
            <span className="flex-1" />
            {l.canEdit && (
              <span className="flex gap-1 opacity-70 group-hover:opacity-100">
                <Button size="icon-sm" variant="ghost" aria-label={t("inventory.loc.addInside", { name: l.name })} onClick={() => setEditing({ parentId: l.id, loc: null })}>
                  <Plus />
                </Button>
                <Button size="icon-sm" variant="ghost" aria-label={t("inventory.loc.edit")} onClick={() => setEditing({ parentId: l.parentId, loc: l })}>
                  <Pencil />
                </Button>
                <Button size="icon-sm" variant="ghost" aria-label={t("inventory.loc.delete")} onClick={() => void remove(l)}>
                  <Trash2 />
                </Button>
              </span>
            )}
          </div>
          {editing && editing.parentId === l.id && !editing.loc && <LocationForm org={org} ov={ov} parentId={l.id} loc={null} depth={depth + 1} onDone={() => setEditing(null)} />}
          {editing?.loc?.id === l.id && <LocationForm org={org} ov={ov} parentId={l.parentId} loc={l} depth={depth} onDone={() => setEditing(null)} />}
          <ul>{render(l.id, depth + 1)}</ul>
        </li>
      );
    });

  // top-level storage grouped under its place
  const byPlace = new Map<string, Location[]>();
  for (const l of kids.get(null) ?? []) byPlace.set(l.placeId ?? "", [...(byPlace.get(l.placeId ?? "") ?? []), l]);
  const groups = [...byPlace.entries()].sort((a, b) => (placeLabel.get(a[0]) ?? "").localeCompare(placeLabel.get(b[0]) ?? ""));

  return (
    <section className="rounded-2xl border bg-card p-3 shadow-xs">
      <div className="mb-2 flex items-center gap-2 px-2">
        <h2 className="text-sm font-semibold">{t("inventory.tabs.locations")}</h2>
        <span className="flex-1" />
        {canAdd && (
          <Button size="sm" variant="outline" onClick={() => setEditing({ parentId: null, loc: null })}>
            <Plus /> {t("inventory.loc.add")}
          </Button>
        )}
      </div>
      <p className="mx-2 mb-2 text-xs text-muted-foreground">{places.length ? t("inventory.loc.help") : t("inventory.loc.noPlaces")}</p>
      {error && <p className="mx-2 mb-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
      {editing && editing.parentId === null && !editing.loc && <LocationForm org={org} ov={ov} parentId={null} loc={null} depth={0} onDone={() => setEditing(null)} />}
      {ov.locations.length === 0 && !editing ? (
        <p className="px-2 py-6 text-center text-sm text-muted-foreground">{t("inventory.loc.empty")}</p>
      ) : (
        groups.map(([placeId, list]) => (
          <div key={placeId} className="mb-2">
            <div className="flex items-center gap-2 px-2 py-1 text-xs font-medium text-muted-foreground">
              <Building className="size-3.5" /> {placeLabel.get(placeId) ?? "—"}
            </div>
            <ul className="text-sm">{render(null, 1, list)}</ul>
          </div>
        ))
      )}
    </section>
  );
}

function LocationForm({ org, ov, parentId, loc, depth, onDone }: { org: string; ov: Overview; parentId: string | null; loc: Location | null; depth: number; onDone: () => void }) {
  const qc = useQueryClient();
  const parent = parentId ? ov.locations.find((l) => l.id === parentId) : null;
  const defaultKind: LocationKind = !parent ? "cabinet" : parent.kind === "cabinet" ? "shelf" : "bin";
  const teamChoices = ov.teams.filter((tm) => ov.editTeams.includes(tm.id));
  const places = placeOptions(ov.places);
  const [name, setName] = useState(loc?.name ?? "");
  const [code, setCode] = useState(loc?.code ?? "");
  const [kind, setKind] = useState<LocationKind>(loc?.kind ?? defaultKind);
  const [placeId, setPlaceId] = useState(loc?.placeId ?? "");
  const [teamId, setTeamId] = useState(loc ? (loc.teamId ?? "") : (parent?.teamId ?? (ov.orgAdmin ? "" : (teamChoices[0]?.id ?? ""))));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const topLevel = !parentId;
  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (loc) await whCall(org, "PATCH", `/locations/${loc.id}`, { name, code: code || null, kind, ...(topLevel && placeId ? { placeId } : {}) });
      else await whCall(org, "POST", "/locations", { name, code: code || null, kind, parentId, ...(topLevel ? { placeId: placeId || null } : {}), teamId: teamId || null });
      await qc.invalidateQueries({ queryKey: ["inventory", org] });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="my-1 grid gap-2 rounded-xl border bg-muted/30 p-2 sm:grid-cols-[1fr_8rem_8rem_auto]"
      style={{ marginLeft: 8 + depth * 20 }}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {topLevel && (
        <select className={`${input} sm:col-span-4`} required aria-label={t("inventory.loc.place")} value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
          <option value="">{t("inventory.loc.pickPlace")}</option>
          {places.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      )}
      <input className={input} required autoFocus maxLength={120} placeholder={t("inventory.loc.name")} aria-label={t("inventory.loc.name")} value={name} onChange={(e) => setName(e.target.value)} />
      <input className={`${input} font-mono`} maxLength={40} placeholder={t("inventory.loc.code")} aria-label={t("inventory.loc.code")} value={code} onChange={(e) => setCode(e.target.value)} />
      <select className={input} aria-label={t("inventory.loc.kind")} value={kind} onChange={(e) => setKind(e.target.value as LocationKind)}>
        {LOCATION_KINDS.map((k) => (
          <option key={k} value={k}>
            {t(`inventory.loc.kinds.${k}`)}
          </option>
        ))}
      </select>
      <div className="flex gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          {t("inventory.cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || !name.trim() || (topLevel && !placeId)}>
          {t("inventory.save")}
        </Button>
      </div>
      {!loc && !parent && (ov.orgAdmin || teamChoices.length > 1) && (
        <select className={`${input} sm:col-span-2`} aria-label={t("inventory.f.team")} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
          {ov.orgAdmin && <option value="">{t("inventory.loc.orgWide")}</option>}
          {teamChoices.map((tm) => (
            <option key={tm.id} value={tm.id}>
              {tm.name}
            </option>
          ))}
        </select>
      )}
      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm sm:col-span-4">{error}</p>}
    </form>
  );
}

export function Settings({ org, ov }: { org: string; ov: Overview }) {
  const qc = useQueryClient();
  const [prefix, setPrefix] = useState(ov.settings.codePrefix);
  const [digits, setDigits] = useState(ov.settings.codeDigits);
  const [next, setNext] = useState(ov.settings.nextSeq);
  const [numbering, setNumbering] = useState(ov.settings.numbering);
  const [msg, setMsg] = useState<string | null>(null);
  const example = `${prefix}${String(next).padStart(digits, "0")}`;
  async function save() {
    setMsg(null);
    try {
      await whCall(org, "PUT", "/settings", { codePrefix: prefix, codeDigits: digits, nextSeq: next, numbering });
      await qc.invalidateQueries({ queryKey: ["inventory", org] });
      setMsg(t("inventory.settings.saved"));
    } catch (err) {
      setMsg((err as Error).message);
    }
  }
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <form
        className="grid gap-4 rounded-2xl border bg-card p-4 shadow-xs"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div>
          <h2 className="font-semibold">{t("inventory.settings.numbering")}</h2>
          <p className="text-sm text-muted-foreground">{t("inventory.settings.numberingDesc")}</p>
        </div>
        {/* D81: numbers from the org's own asset system (barcode labels) vs zc8's sequence */}
        <div className="grid gap-1.5 text-sm">
          {(["external", "auto"] as const).map((m) => (
            <label key={m} className="flex items-start gap-2">
              <input type="radio" name="numbering" className="mt-1" checked={numbering === m} onChange={() => setNumbering(m)} />
              <span>
                {t(`inventory.settings.mode.${m}`)}
                <span className="block text-xs text-muted-foreground">{t(`inventory.settings.modeHelp.${m}`)}</span>
              </span>
            </label>
          ))}
        </div>
        {numbering === "auto" && <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t("inventory.settings.prefix")}</span>
            <input className={`${input} font-mono`} maxLength={20} pattern="[A-Za-z0-9._/\-]*" value={prefix} onChange={(e) => setPrefix(e.target.value)} />
          </label>
          <label className="grid gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t("inventory.settings.digits")}</span>
            <input type="number" min={1} max={12} className={input} value={digits} onChange={(e) => setDigits(Math.max(1, Math.min(12, Number(e.target.value) || 1)))} />
          </label>
          <label className="grid gap-1 text-sm">
            <span className="text-xs text-muted-foreground">{t("inventory.settings.next")}</span>
            <input type="number" min={1} className={input} value={next} onChange={(e) => setNext(Math.max(1, Number(e.target.value) || 1))} />
          </label>
        </div>}
        {numbering === "auto" && <p className="text-sm">
          {t("inventory.settings.example")} <span className="rounded bg-muted px-2 py-0.5 font-mono">{example}</span>
        </p>}
        {msg && <p className="text-sm text-muted-foreground">{msg}</p>}
        <div className="flex justify-end">
          <Button type="submit">{t("inventory.save")}</Button>
        </div>
      </form>
      <div className="grid content-start gap-2 rounded-2xl border bg-card p-4 text-sm shadow-xs">
        <h2 className="font-semibold">{t("inventory.settings.tagsTitle")}</h2>
        <p className="text-muted-foreground">{t("inventory.settings.tagsQr")}</p>
        <p className="text-muted-foreground">{t("inventory.settings.tagsRfid")}</p>
        <p className="text-muted-foreground">{t("inventory.settings.tagsScan")}</p>
      </div>
    </div>
  );
}
