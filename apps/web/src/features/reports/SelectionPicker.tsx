import { useMemo, useState } from "react";
import type { ReportOptions, Selection } from "@/lib/reports";
import { t } from "@/i18n";

// Pick assets and/or devices and/or individual sensors. A report covers the union: every sensor
// picked, every sensor of the picked devices, every sensor located at the picked assets.
type Kind = "assets" | "devices" | "sensors" | "groups";

export function SelectionPicker({ options, value, onChange, typeFilter }: { options: ReportOptions; value: Selection; onChange: (s: Selection) => void; typeFilter?: string[] }) {
  const [kind, setKind] = useState<Kind>("assets");
  const [q, setQ] = useState("");
  const typeKey = typeFilter?.join(",") ?? "";

  const rows = useMemo(() => {
    const wanted = typeKey ? typeKey.split(",") : null;
    const relevant = (types: string[]) => !wanted || types.some((x) => wanted.includes(x));
    const needle = q.trim().toLowerCase();
    const typesOfDevice = new Map<string, string[]>();
    const typesOfAsset = new Map<string, string[]>();
    for (const s of options.sensors) {
      typesOfDevice.set(s.deviceId, [...(typesOfDevice.get(s.deviceId) ?? []), s.type]);
      if (s.assetId) typesOfAsset.set(s.assetId, [...(typesOfAsset.get(s.assetId) ?? []), s.type]);
    }
    const list =
      kind === "assets"
        ? options.assets.filter((x) => relevant(typesOfAsset.get(x.id) ?? [])).map((x) => ({ id: x.id, label: x.name, sub: `${(typesOfAsset.get(x.id) ?? []).length} ${t("reports.sensorsLower")}` }))
        : kind === "devices"
          ? options.devices.filter((x) => relevant(typesOfDevice.get(x.id) ?? [])).map((x) => ({ id: x.id, label: x.label, sub: `${(typesOfDevice.get(x.id) ?? []).length} ${t("reports.sensorsLower")}`, search: x.search }))
          : kind === "sensors"
            ? options.sensors.filter((x) => relevant([x.type])).map((x) => ({ id: x.id, label: x.label, sub: x.type, search: x.search }))
            : (options.groups ?? []).map((g) => ({ id: g.id, label: g.name, sub: `${t(`groups.kind.${g.kind}`)} · ${(g.devices ?? g.assets ?? g.sensors ?? []).length}` }));
    return needle ? list.filter((r) => `${r.label} ${r.sub} ${"search" in r ? (r.search ?? "") : ""}`.toLowerCase().includes(needle)) : list;
  }, [options, kind, q, typeKey]);

  const picked = new Set(value[kind] ?? []);
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    onChange({ ...value, [kind]: [...next] });
  };
  const count = (k: Kind) => value[k]?.length ?? 0;

  return (
    <div className="rounded-lg border">
      <div className="flex flex-wrap items-center gap-1 border-b p-2">
        {(["assets", "devices", "sensors", ...(options.groups?.length ? (["groups"] as const) : [])] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setKind(k)}
            className={`rounded-md px-2.5 py-1 text-sm ${kind === k ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted"}`}
          >
            {t(`reports.kind.${k}`)}
            {count(k) > 0 && <span className="ml-1 rounded-full bg-background/30 px-1.5 text-xs">{count(k)}</span>}
          </button>
        ))}
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("common.search")} className="ml-auto w-48 rounded border bg-background px-2 py-1 text-sm" />
      </div>
      <div className="flex items-center justify-between px-3 py-1.5 text-xs text-muted-foreground">
        <span>{t("reports.shown", { n: rows.length })}</span>
        <span className="flex gap-3">
          <button type="button" className="hover:underline" onClick={() => onChange({ ...value, [kind]: [...new Set([...picked, ...rows.map((r) => r.id)])] })}>
            {t("reports.selectShown")}
          </button>
          <button type="button" className="hover:underline" onClick={() => onChange({ ...value, [kind]: [] })}>
            {t("reports.clear")}
          </button>
        </span>
      </div>
      <ul className="max-h-64 overflow-y-auto px-1 pb-1">
        {rows.map((r) => (
          <li key={r.id}>
            <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted/60">
              <input type="checkbox" checked={picked.has(r.id)} onChange={(e) => toggle(r.id, e.target.checked)} />
              <span className="min-w-0 flex-1 truncate">{r.label}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{r.sub}</span>
            </label>
          </li>
        ))}
        {rows.length === 0 && <li className="px-2 py-4 text-center text-sm text-muted-foreground">{t("reports.nothing")}</li>}
      </ul>
    </div>
  );
}
