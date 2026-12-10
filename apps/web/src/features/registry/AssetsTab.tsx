import { Fragment, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { registryFetch } from "./api";
import { useNow } from "@/features/can2/use-now";
import { activityQuery, assetSeen } from "./activity";
import { useSort } from "./use-sort";
import { SeenCell, SortTh } from "./table-parts";
import { useBulkSelection, bulkDelete } from "./useBulkSelection";
import type { Asset, AssetRights, Device, Sensor } from "./types";
import type { Status } from "./RegistryPage";
import { t } from "@/i18n";
import { AssetInstallations } from "./Installations";

interface Props {
  assets: Asset[];
  devices: Device[];
  sensors: Sensor[];
  reload: () => Promise<void>;
  setStatus: (s: Status) => void;
}

type FormState = { id: string; name: string; slug: string; parentId: string; teamId: string; type: string; lat: string; lng: string; alt: string };
const emptyForm: FormState = { id: "", name: "", slug: "", parentId: "", teamId: "", type: "", lat: "", lng: "", alt: "" };

function formatCoords(coords: Asset["asset_coords"]): string {
  if (!coords) return "—";
  const base = `${coords.latitude.toFixed(5)}, ${coords.longitude.toFixed(5)}`;
  return coords.altitude != null ? `${base} (${coords.altitude}m)` : base;
}

export function AssetsTab({ assets, devices, sensors, reload, setStatus }: Props) {
  const [form, setForm] = useState<FormState>(emptyForm);
  const [filter, setFilter] = useState("");
  const [attachSelect, setAttachSelect] = useState<Record<string, string>>({});
  const [historyOf, setHistoryOf] = useState<string | null>(null); // D86: the asset whose device history is open
  const bulk = useBulkSelection();
  // Who edits what (D35): owners/admins every asset, team leads their team's, members nothing.
  const { data: rights } = useQuery({ queryKey: ["registry", "asset-rights"], queryFn: () => registryFetch<AssetRights>("/assets/rights"), staleTime: 60_000 });
  const canEdit = (teamId: string | null | undefined) => !!rights && (rights.orgAdmin || (!!teamId && rights.lead.includes(teamId)));
  const canCreate = !!rights && (rights.orgAdmin || rights.lead.length > 0);
  const ownerOptions = rights ? rights.teams.filter((tm) => rights.orgAdmin || rights.lead.includes(tm.id)) : [];
  const teamName = (id: string | null | undefined) => (id ? (rights?.teams.find((tm) => tm.id === id)?.name ?? "…") : null);

  const byId = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return assets.filter((a) => {
      if (!q) return true;
      const attached = devices.filter((d) => d.asset_id === a.id);
      const haystack = `${a.id} ${a.asset_name} ${a.asset_slug} ${attached
        .map((d) => `${d.id} ${d.device_model} ${d.dev_eui ?? ""} ${d.mac_address ?? ""} ${d.serial_number ?? ""}`)
        .join(" ")}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [assets, devices, filter]);

  const activity = useQuery(activityQuery).data;
  const now = useNow(30_000);
  const byIdForSort = new Map(assets.map((a) => [a.id, a]));
  const { sorted, sort, toggle } = useSort(filtered, {
    name: (a) => a.asset_name,
    slug: (a) => a.asset_slug,
    parent: (a) => (a.parent_asset_id ? byIdForSort.get(a.parent_asset_id)?.asset_name : null),
    team: (a) => teamName(a.team_id),
    location: (a) => (a.asset_coords ? `${a.asset_coords.latitude},${a.asset_coords.longitude}` : null),
    devices: (a) => devices.filter((d) => d.asset_id === a.id).length || null,
    seen: (a) => assetSeen(activity, a.id, devices, sensors)?.t,
  });

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const asset_coords =
      form.lat.trim() !== "" && form.lng.trim() !== ""
        ? { latitude: Number(form.lat), longitude: Number(form.lng), ...(form.alt.trim() !== "" ? { altitude: Number(form.alt) } : {}) }
        : null;
    const body = { asset_name: form.name.trim(), asset_slug: form.slug.trim(), parent_asset_id: form.parentId || null, asset_coords, team_id: form.teamId || (rights?.orgAdmin ? null : (ownerOptions[0]?.id ?? null)), asset_type: form.type.trim() || null };
    try {
      if (form.id) {
        await registryFetch(`/assets/${form.id}`, { method: "PATCH", body: JSON.stringify(body) });
        setStatus({ message: t("registry.assetUpdated"), kind: "ok" });
      } else {
        setStatus({ message: t("registry.assetsWhereCreated"), kind: "error" });
        return;
      }
      setForm(emptyForm);
      await reload();
    } catch (err) {
      setStatus({ message: String((err as Error).message ?? err), kind: "error" });
    }
  }

  async function handleDelete(a: Asset) {
    if (!confirm(t("registry.confirmDeleteAsset", { name: a.asset_name }))) return;
    try {
      await registryFetch(`/assets/${a.id}`, { method: "DELETE" });
      setStatus({ message: t("registry.deleted"), kind: "ok" });
      await reload();
    } catch (err) {
      setStatus({ message: String((err as Error).message ?? err), kind: "error" });
    }
  }

  async function handleAttach(assetId: string) {
    const deviceId = attachSelect[assetId];
    if (!deviceId) return;
    try {
      await registryFetch(`/devices/${deviceId}`, { method: "PATCH", body: JSON.stringify({ asset_id: assetId }) });
      setStatus({ message: t("registry.deviceAttached"), kind: "ok" });
      await reload();
    } catch (err) {
      setStatus({ message: String((err as Error).message ?? err), kind: "error" });
    }
  }

  async function handleBulkDelete() {
    const ids = [...bulk.selected];
    if (!ids.length) return;
    if (!confirm(t("registry.confirmDeleteMany", { n: ids.length }))) return;
    const { message, failed } = await bulkDelete(ids, (id) => registryFetch(`/assets/${id}`, { method: "DELETE" }));
    setStatus({ message, kind: failed ? "error" : "ok" });
    bulk.clear();
    await reload();
  }

  return (
    <section>
      <h2 className="mb-3 text-base font-semibold">{t("registry.editAsset")}</h2>
      {rights && !canCreate && <p className="mb-6 rounded-lg border p-4 text-sm text-muted-foreground">{t("registry.assetsReadOnly")}</p>}
      {/* D93: places are created in Smart Buildings, equipment in Inventory > Assets -- here only edited */}
      <p className="mb-4 rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">{t("registry.assetsWhereCreated")}</p>
      <form onSubmit={handleSubmit} className={`mb-6 flex flex-col gap-3 rounded-lg border p-4 ${canCreate && form.id ? "" : "hidden"}`}>
        <div className="flex flex-wrap gap-3">
          <F label={t("registry.name")}>
            <input required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="Pump Station 3" className="rounded border px-2 py-1.5 text-sm" />
          </F>
          <F label={t("registry.slugLabel")}>
            <input
              required
              value={form.slug}
              onChange={(e) => setForm((f) => ({ ...f, slug: e.target.value }))}
              pattern="[a-z0-9]+(-[a-z0-9]+)*"
              placeholder="pump-station-3"
              className="rounded border px-2 py-1.5 text-sm"
            />
          </F>
          <F label={t("registry.ownerTeam")}>
            <select value={form.teamId} onChange={(e) => setForm((f) => ({ ...f, teamId: e.target.value }))} className="rounded border px-2 py-1.5 text-sm">
              {rights?.orgAdmin && <option value="">{t("registry.orgOwned")}</option>}
              {ownerOptions.map((tm) => (
                <option key={tm.id} value={tm.id}>{tm.name}</option>
              ))}
            </select>
          </F>
          <F label={t("registry.assetType")}>
            <input value={form.type} maxLength={60} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))} placeholder="building, robot, pump…" className="w-36 rounded border px-2 py-1.5 text-sm" />
          </F>
          <F label={t("registry.parentOptional")}>
            <select value={form.parentId} onChange={(e) => setForm((f) => ({ ...f, parentId: e.target.value }))} className="rounded border px-2 py-1.5 text-sm">
              <option value="">{t("registry.none")}</option>
              {assets.filter((a) => a.id !== form.id).map((a) => (
                <option key={a.id} value={a.id}>{a.asset_name} ({a.asset_slug})</option>
              ))}
            </select>
          </F>
        </div>
        <div className="flex flex-wrap gap-3">
          <F label={t("registry.latitude")}>
            <input type="number" step="any" value={form.lat} onChange={(e) => setForm((f) => ({ ...f, lat: e.target.value }))} placeholder="-23.600000" className="w-36 rounded border px-2 py-1.5 text-sm" />
          </F>
          <F label={t("registry.longitude")}>
            <input type="number" step="any" value={form.lng} onChange={(e) => setForm((f) => ({ ...f, lng: e.target.value }))} placeholder="-46.550000" className="w-36 rounded border px-2 py-1.5 text-sm" />
          </F>
          <F label={t("registry.altitude")}>
            <input type="number" step="any" value={form.alt} onChange={(e) => setForm((f) => ({ ...f, alt: e.target.value }))} placeholder="760" className="w-28 rounded border px-2 py-1.5 text-sm" />
          </F>
        </div>
        <div className="flex gap-2">
          <Button type="submit">{form.id ? t("registry.saveChanges") : t("registry.createAsset")}</Button>
          {form.id && <Button type="button" variant="outline" onClick={() => setForm(emptyForm)}>{t("registry.cancelEdit")}</Button>}
        </div>
      </form>

      <h2 className="mb-3 text-base font-semibold">{t("registry.existingAssets")}</h2>
      <div className="mb-3 flex items-center gap-3">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t("registry.assetFilter")}
          className="w-96 rounded border px-2 py-1.5 text-sm"
        />
        <Button variant="outline" size="sm" disabled={bulk.selected.size === 0} onClick={handleBulkDelete} className="text-red-600">
          {t("registry.deleteSelected")}
        </Button>
        {bulk.selected.size > 0 && <span className="text-xs text-muted-foreground">{t("registry.selectedCount", { n: bulk.selected.size })}</span>}
      </div>
      <div className="max-h-[70vh] overflow-auto rounded-lg border">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-background">
            <tr className="border-b text-left text-xs uppercase text-muted-foreground">
              <th className="p-2"><input type="checkbox" onChange={(e) => bulk.selectAll(filtered.filter((a) => canEdit(a.team_id)).map((a) => a.id), e.target.checked)} /></th>
              <SortTh k="name" sort={sort} onSort={toggle}>{t("registry.name")}</SortTh>
              <SortTh k="slug" sort={sort} onSort={toggle}>{t("registry.slug")}</SortTh>
              <SortTh k="parent" sort={sort} onSort={toggle}>{t("registry.parent")}</SortTh>
              <SortTh k="team" sort={sort} onSort={toggle}>{t("registry.ownerTeam")}</SortTh>
              <SortTh k="location" sort={sort} onSort={toggle}>{t("registry.location")}</SortTh>
              <SortTh k="devices" sort={sort} onSort={toggle}>{t("registry.devicesAttached")}</SortTh>
              <SortTh k="seen" sort={sort} onSort={toggle}>{t("registry.lastActivity")}</SortTh>
              <th className="p-2">{t("registry.attachDevice")}</th>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {sorted.map((a) => {
              const attached = devices.filter((d) => d.asset_id === a.id);
              const parent = a.parent_asset_id ? byId.get(a.parent_asset_id) : undefined;
              const attachable = devices.filter((d) => d.asset_id !== a.id);
              const editable = canEdit(a.team_id);
              return (
                <Fragment key={a.id}>
                <tr className="border-b hover:bg-muted/40">
                  <td className="p-2"><input type="checkbox" disabled={!editable} checked={bulk.selected.has(a.id)} onChange={(e) => bulk.toggle(a.id, e.target.checked)} /></td>
                  <td className="p-2">
                    {a.asset_name}{" "}
                    <CategoryBadge a={a} canClassify={!!rights?.orgAdmin} onDone={reload} setStatus={setStatus} />
                  </td>
                  <td className="p-2 font-mono text-xs">{a.asset_slug}</td>
                  <td className="p-2">{parent ? parent.asset_name : <span className="text-muted-foreground">—</span>}</td>
                  <td className="p-2">{teamName(a.team_id) ?? <span className="text-muted-foreground">{t("registry.orgOwned")}</span>}</td>
                  <td className="p-2 font-mono text-xs">{formatCoords(a.asset_coords)}</td>
                  <td className="p-2">
                    {attached.length ? attached.map((d) => d.device_model).join(", ") : <span className="text-muted-foreground">{t("registry.noneLower")}</span>}
                    <button type="button" className="ml-2 text-xs text-primary underline" aria-expanded={historyOf === a.id} onClick={() => setHistoryOf(historyOf === a.id ? null : a.id)}>
                      {historyOf === a.id ? t("install.hideHistory") : t("install.showHistory")}
                    </button>
                  </td>
                  <SeenCell seen={assetSeen(activity, a.id, devices, sensors)} now={now} />
                  <td className="p-2">
                    <div className={`flex gap-1 ${editable ? "" : "hidden"}`}>
                      <select
                        value={attachSelect[a.id] ?? ""}
                        onChange={(e) => setAttachSelect((s) => ({ ...s, [a.id]: e.target.value }))}
                        className="min-w-36 rounded border px-1.5 py-1 text-xs"
                      >
                        <option value="">{t("registry.chooseDevice")}</option>
                        {attachable.map((d) => (
                          <option key={d.id} value={d.id}>{d.device_model} · {d.dev_eui ?? d.mac_address ?? d.id.slice(0, 8)}</option>
                        ))}
                      </select>
                      <Button type="button" variant="outline" size="sm" onClick={() => handleAttach(a.id)}>{t("registry.attach")}</Button>
                    </div>
                  </td>
                  <td className="p-2">
                    <div className={`flex gap-1 ${editable ? "" : "hidden"}`}>
                      <Button type="button" variant="outline" size="sm" onClick={() => setForm({
                        id: a.id, name: a.asset_name, slug: a.asset_slug, parentId: a.parent_asset_id ?? "", teamId: a.team_id ?? "", type: a.asset_type ?? "",
                        lat: a.asset_coords?.latitude?.toString() ?? "", lng: a.asset_coords?.longitude?.toString() ?? "",
                        alt: a.asset_coords?.altitude?.toString() ?? "",
                      })}>
                        {t("registry.edit")}
                      </Button>
                      <Button type="button" variant="outline" size="sm" onClick={() => handleDelete(a)} className="text-red-600">
                        {t("registry.delete")}
                      </Button>
                    </div>
                  </td>
                </tr>
                {historyOf === a.id && (
                  <tr className="border-b bg-muted/20">
                    <td />
                    <td colSpan={9} className="p-3">
                      <AssetInstallations assetId={a.id} />
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function F({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}

// D93/D94: what a node is -- a place (Smart Buildings), a measurement point (what a meter measures, where) or
// equipment (Inventory); org owners/admins classify the ones made before that split.
type Category = "place" | "point" | "equipment";
function CategoryBadge({ a, canClassify, onDone, setStatus }: { a: Asset; canClassify: boolean; onDone: () => Promise<void> | void; setStatus: Props["setStatus"] }) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<Category>(a.parent_asset_id ? "point" : "equipment");
  const [type, setType] = useState(a.asset_type ?? "");
  const [mobile, setMobile] = useState(false);
  if (a.category) return <span className="rounded-full bg-muted px-2 text-xs text-muted-foreground">{t(`registry.category.${a.category}`)}{a.mobile ? ` · ${t("registry.category.mobile")}` : ""}</span>;
  if (!canClassify) return <span className="rounded-full bg-amber-500/15 px-2 text-xs text-amber-800 dark:text-amber-300">{t("registry.category.none")}</span>;
  if (!open)
    return (
      <button type="button" className="rounded-full bg-amber-500/15 px-2 text-xs text-amber-800 underline dark:text-amber-300" onClick={() => setOpen(true)}>
        {t("registry.category.classify")}
      </button>
    );
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1 text-xs">
      <select className="rounded border px-1 py-0.5" value={category} onChange={(e) => setCategory(e.target.value as Category)}>
        <option value="point" disabled={!a.parent_asset_id}>{t("registry.category.point")}</option>
        <option value="equipment">{t("registry.category.equipment")}</option>
        <option value="place">{t("registry.category.place")}</option>
      </select>
      {category === "place" ? (
        <select className="rounded border px-1 py-0.5" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">—</option>
          {(["site", "building", "floor", "room", "zone", "area"] as const).map((k) => (
            <option key={k} value={k}>
              {t(`buildings.kind.${k}`)}
            </option>
          ))}
        </select>
      ) : category === "point" ? (
        <input className="w-28 rounded border px-1 py-0.5" placeholder={t("registry.category.pointTypePlaceholder")} value={type} onChange={(e) => setType(e.target.value)} />
      ) : (
        <>
          <input className="w-28 rounded border px-1 py-0.5" placeholder={t("inventory.equipment.typePlaceholder")} value={type} onChange={(e) => setType(e.target.value)} />
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={mobile} onChange={(e) => setMobile(e.target.checked)} /> {t("registry.category.mobile")}
          </label>
        </>
      )}
      <Button
        type="button"
        size="xs"
        onClick={() =>
          registryFetch(`/assets/${a.id}/classify`, { method: "PATCH", body: JSON.stringify({ category, type: type || undefined, mobile }) })
            .then(async () => {
              setOpen(false);
              await onDone();
            })
            .catch((err) => setStatus({ message: String((err as Error).message ?? err), kind: "error" }))
        }
      >
        {t("registry.category.save")}
      </Button>
    </span>
  );
}
