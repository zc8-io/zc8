// D86: where a device is installed and has been (Devices, Inventory), and what a place / point / equipment has been
// measured by. Every change is recorded by the database (public.device_installations); installing here also records
// who and why. D94: a meter goes to a measurement point ("Water inlet - Bloco A") -- pick one, or create it inside a
// place or equipment -- so its history survives swapping the device. Times in the viewer's locale.
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { fmtDateTime, t } from "@/i18n";
import { registryFetch } from "./api";

export type Installation = {
  id: string;
  device_id: string;
  device_model: string;
  serial_number: string | null;
  dev_eui: string | null;
  asset_id: string | null;
  asset_name: string | null;
  installed_at: string;
  removed_at: string | null;
  installed_by: string | null;
  removed_by: string | null;
  note: string | null;
  removal_note: string | null;
};

const deviceKey = (id: string) => ["installations", "device", id];
const assetKey = (id: string) => ["installations", "asset", id];

function Period({ r }: { r: Installation }) {
  return (
    <span className="tabular-nums">
      {fmtDateTime(r.installed_at)} → {r.removed_at ? fmtDateTime(r.removed_at) : <b>{t("install.now")}</b>}
    </span>
  );
}

function Who({ r }: { r: Installation }) {
  const parts = [r.installed_by && t("install.by", { name: r.installed_by }), r.note].filter(Boolean);
  const out = [r.removed_by && t("install.removedBy", { name: r.removed_by }), r.removal_note].filter(Boolean);
  if (!parts.length && !out.length) return null;
  return (
    <span className="block text-xs text-muted-foreground">
      {parts.join(" · ")}
      {out.length ? ` | ${out.join(" · ")}` : ""}
    </span>
  );
}

// A device: where it is now, Install / Move / Remove (canEdit), and where it has been.
type TreeNode = { id: string; asset_name: string; parent_asset_id?: string | null; category?: string | null };
const GROUPS = ["point", "place", "equipment", null] as const;

// Every node with its path ("Campus › Bloco A › Water inlet"), grouped points / places / equipment / to classify.
function useTargets(assets: TreeNode[] | undefined) {
  return useMemo(() => {
    const byId = new Map((assets ?? []).map((a) => [a.id, a]));
    const path = (a: TreeNode) => {
      const out: string[] = [];
      for (let cur: TreeNode | undefined = a, i = 0; cur && i < 12; cur = cur.parent_asset_id ? byId.get(cur.parent_asset_id) : undefined, i++) out.unshift(cur.asset_name);
      return out.join(" › ");
    };
    const rows = (assets ?? []).map((a) => ({ id: a.id, category: a.category ?? null, label: path(a) })).sort((x, y) => x.label.localeCompare(y.label));
    return GROUPS.map((g) => ({ group: g, rows: rows.filter((r) => r.category === g) })).filter((g) => g.rows.length);
  }, [assets]);
}

export function DeviceInstallation({ deviceId, assets, canEdit, onChanged }: { deviceId: string; assets?: TreeNode[]; canEdit: boolean; onChanged?: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: deviceKey(deviceId), queryFn: () => registryFetch<Installation[]>(`/devices/${deviceId}/installations`) });
  const open = q.data?.find((r) => !r.removed_at);
  const [assetId, setAssetId] = useState("");
  const [note, setNote] = useState("");
  const [pointName, setPointName] = useState(""); // non-empty = create a measurement point inside assetId
  const groups = useTargets(assets);
  const chosen = assets?.find((a) => a.id === assetId);
  const canHoldPoint = chosen?.category === "place" || chosen?.category === "equipment";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go(target: string | null) {
    setBusy(true);
    setError(null);
    try {
      const point = target && canHoldPoint && pointName.trim() ? { name: pointName.trim() } : undefined;
      await registryFetch(`/devices/${deviceId}/installation`, { method: "PUT", body: JSON.stringify({ asset_id: target, note: note.trim() || undefined, point }) });
      setAssetId("");
      setNote("");
      setPointName("");
      await qc.invalidateQueries({ queryKey: ["installations"] });
      onChanged?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-lg border p-4" aria-label={t("install.title")}>
      <h3 className="mb-2 text-sm font-semibold">{t("install.title")}</h3>
      <p className="mb-3 text-sm">
        {open ? (
          <>
            {t("install.installedOn")} <b>{open.asset_name ?? t("install.deletedAsset")}</b> <span className="text-muted-foreground">({t("install.since", { at: fmtDateTime(open.installed_at) })})</span>
          </>
        ) : (
          <span className="text-muted-foreground">{t("install.notInstalled")}</span>
        )}
      </p>
      {canEdit && assets && (
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <select value={assetId} onChange={(e) => setAssetId(e.target.value)} aria-label={t("install.asset")} className="max-w-sm rounded border px-2 py-1.5 text-sm">
            <option value="">{t("install.pickAsset")}</option>
            {groups.map((g) => (
              <optgroup key={g.group ?? "none"} label={t(`install.group.${g.group ?? "none"}`)}>
                {g.rows.filter((r) => r.id !== open?.asset_id || canHoldPoint).map((r) => (
                  <option key={r.id} value={r.id}>{r.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
          {canHoldPoint && (
            <input value={pointName} onChange={(e) => setPointName(e.target.value)} maxLength={120} placeholder={t("install.newPoint")} aria-label={t("install.newPoint")} title={t("install.newPointHelp")} className="w-56 rounded border px-2 py-1.5 text-sm" />
          )}
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder={t("install.note")} aria-label={t("install.note")} className="w-64 rounded border px-2 py-1.5 text-sm" />
          <Button type="button" size="sm" disabled={busy || !assetId} onClick={() => go(assetId)}>
            {open ? t("install.move") : t("install.install")}
          </Button>
          {open && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => go(null)}>
              {t("install.remove")}
            </Button>
          )}
        </div>
      )}
      {error && <p className="mb-2 text-sm text-red-600">{error}</p>}
      <History rows={q.data} loading={q.isLoading} show="asset" />
    </section>
  );
}

// An asset: the devices it has had, and when.
export function AssetInstallations({ assetId }: { assetId: string }) {
  const q = useQuery({ queryKey: assetKey(assetId), queryFn: () => registryFetch<Installation[]>(`/assets/${assetId}/installations`) });
  return <History rows={q.data} loading={q.isLoading} show="device" />;
}

function History({ rows, loading, show }: { rows?: Installation[]; loading: boolean; show: "asset" | "device" }) {
  if (loading) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (!rows?.length) return <p className="text-sm text-muted-foreground">{t("install.noHistory")}</p>;
  return (
    <div>
      <h4 className="mb-1 text-xs font-medium uppercase text-muted-foreground">{show === "asset" ? t("install.historyDevice") : t("install.historyAsset")}</h4>
      <ul className="divide-y text-sm">
        {rows.map((r) => (
          <li key={r.id} className="py-1.5">
            <span className="font-medium">
              {show === "asset" ? (r.asset_name ?? t("install.deletedAsset")) : [r.device_model.toUpperCase(), r.serial_number ?? r.dev_eui].filter(Boolean).join(" · ")}
            </span>{" "}
            <span className="text-muted-foreground">
              <Period r={r} />
            </span>
            <Who r={r} />
          </li>
        ))}
      </ul>
    </div>
  );
}
