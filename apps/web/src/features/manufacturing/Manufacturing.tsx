import { createElement, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LucideIcon } from "lucide-react";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Box,
  ChevronLeft,
  ChevronRight,
  Cog,
  Factory,
  GripVertical,
  Layers,
  Package,
  PackagePlus,
  Pencil,
  Plus,
  ScanEye,
  Trash2,
  Waypoints,
  Wrench,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { TeamViewBar } from "@/components/TeamViewBar";
import { meContextQuery } from "@/lib/me-context";
import {
  BLOCK_TYPES,
  blockState,
  manufacturingCall,
  manufacturingLiveQuery,
  manufacturingQuery,
  type DeviceState,
  type IndustryAsset,
  type IndustryLine,
  type IndustryLive,
  type ManufacturingSnapshot,
} from "@/lib/manufacturing";
import { fmtDateTime, fmtNumber, t, type MessageKey } from "@/i18n";

// Manufacturing (/{org}/manufacturing, was Industry Process until D80; ?team= = a team's view; DECISIONS.md D35, an org app since D43):
// the org's production lines, each run by a team. Each
// block is a registry asset (robot, conveyor, station, ...) with the devices mounted on it; a line
// is the blocks in process order. Org owners/admins and the team's leads edit -- drag blocks from
// the palette into a line, reorder them by dragging (or with the arrow buttons), create and edit
// assets and the devices on them. Members see the lines live, read-only. The same assets are
// editable in the Devices app's Assets table under the same rule.

const TYPE_ICON: Record<string, LucideIcon> = {
  robot: Bot,
  conveyor: Waypoints,
  feeder: PackagePlus,
  station: Wrench,
  inspection: ScanEye,
  packing: Package,
  machine: Cog,
  buffer: Layers,
  plant: Factory,
};
const iconFor = (type: string | null) => (type && TYPE_ICON[type]) || Box;
function TypeIcon({ type, className }: { type: string | null; className: string }) {
  return createElement(iconFor(type), { className, "aria-hidden": true });
}
// asset_type is open vocabulary: the suggested kinds are translated, anything else shows as typed.
const typeLabel = (type: string | null) =>
  !type ? t("manufacturing.type.none") : (BLOCK_TYPES as readonly string[]).includes(type) ? t(`manufacturing.type.${type}` as MessageKey) : type;

const STATE_STYLE: Record<DeviceState | "empty", { ring: string; dot: string }> = {
  running: { ring: "border-emerald-500/70", dot: "bg-emerald-500" },
  idle: { ring: "border-amber-500/70", dot: "bg-amber-500" },
  fault: { ring: "border-red-500/80", dot: "bg-red-500 animate-pulse" },
  offline: { ring: "border-border", dot: "bg-muted-foreground/40" },
  empty: { ring: "border-dashed border-border", dot: "bg-transparent border border-muted-foreground/40" },
};

// Headline reading of a block: active power when it has a meter, else its first numeric reading.
function headline(values: Record<string, number>) {
  if (values.power_p_total !== undefined) return `${fmtNumber(values.power_p_total / 1000, { maximumFractionDigits: 2 })} kW`;
  const [k, v] = Object.entries(values)[0] ?? [];
  return k ? `${k} ${fmtNumber(v!, { maximumFractionDigits: 2 })}` : null;
}

type Drag = { assetId: string; from: { lineId: string; index: number } | null };
const DRAG_MIME = "application/x-zc8-block";

export function Manufacturing({ org, team }: { org: string; team: string | undefined }) {
  const qc = useQueryClient();
  const key = manufacturingQuery(org, team).queryKey;
  const { data, isPending, error } = useQuery(manufacturingQuery(org, team));
  const { data: me } = useQuery(meContextQuery);
  const { data: live } = useQuery({ ...manufacturingLiveQuery(org, team), enabled: !!data });
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [assetForm, setAssetForm] = useState<{ id: string | null } | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const fail = (e: unknown) => setMessage((e as Error).message);
  const refresh = () => qc.invalidateQueries({ queryKey: ["manufacturing", org] });

  // Optimistic: the order changes on drop, the server confirms (or the refetch puts it back).
  const saveSteps = useMutation({
    mutationFn: async (changes: { lineId: string; steps: string[] }[]) => {
      for (const c of changes) await manufacturingCall(org, team, "PUT", `/lines/${c.lineId}/steps`, { assetIds: c.steps });
    },
    onMutate: (changes) => {
      qc.setQueryData<ManufacturingSnapshot>(key, (old) =>
        old ? { ...old, lines: old.lines.map((l) => ({ ...l, steps: changes.find((c) => c.lineId === l.id)?.steps ?? l.steps })) } : old,
      );
    },
    onError: (e) => {
      fail(e);
      void refresh();
    },
  });

  if (isPending) return <main className="p-6 text-sm text-muted-foreground">{t("common.loading")}</main>;
  if (error || !data) return <main className="p-6 text-sm text-red-600">{(error as Error | null)?.message ?? t("manufacturing.loadFailed")}</main>;

  const assetById = new Map(data.assets.map((a) => [a.id, a]));
  const devicesOn = (assetId: string) => data.devices.filter((d) => d.assetId === assetId);
  const stateOf = (assetId: string) => blockState(devicesOn(assetId).map((d) => d.id), live);
  const placed = new Set(data.lines.flatMap((l) => l.steps));
  const canEditAll = data.canManage && editing;
  const canEdit = canEditAll; // the side panel (palette, asset form); lines check their own right
  const teamName = (slug: string) => me?.orgs.find((o) => o.slug === org)?.teams.find((tm) => tm.slug === slug)?.name ?? slug;

  const counts = { running: 0, idle: 0, fault: 0, offline: 0 } as Record<DeviceState, number>;
  for (const id of placed) {
    const s = stateOf(id);
    if (s !== "empty") counts[s]++;
  }

  function drop(drag: Drag, lineId: string, index: number) {
    const lines = data!.lines;
    const target = lines.find((l) => l.id === lineId)!;
    const changes: { lineId: string; steps: string[] }[] = [];
    if (drag.from?.lineId === lineId) {
      const steps = [...target.steps];
      const [moved] = steps.splice(drag.from.index, 1);
      steps.splice(index > drag.from.index ? index - 1 : index, 0, moved!);
      changes.push({ lineId, steps });
    } else {
      if (target.steps.includes(drag.assetId)) return setMessage(t("manufacturing.alreadyOnLine"));
      const steps = [...target.steps];
      steps.splice(index, 0, drag.assetId);
      changes.push({ lineId, steps });
      if (drag.from) {
        const src = lines.find((l) => l.id === drag.from!.lineId)!;
        changes.push({ lineId: src.id, steps: src.steps.filter((_, i) => i !== drag.from!.index) });
      }
    }
    setMessage(null);
    saveSteps.mutate(changes);
  }

  const lineOps = {
    add: async () => {
      const name = prompt(t("manufacturing.lineName"), t("manufacturing.newLineDefault", { n: data.lines.length + 1 }));
      if (!name?.trim()) return;
      await manufacturingCall(org, team, "POST", "/lines", { name: name.trim() }).catch(fail);
      void refresh();
    },
    rename: async (l: IndustryLine) => {
      const name = prompt(t("manufacturing.lineName"), l.name);
      if (!name?.trim() || name === l.name) return;
      const description = prompt(t("manufacturing.lineDescription"), l.description ?? "") ?? l.description;
      await manufacturingCall(org, team, "PATCH", `/lines/${l.id}`, { name: name.trim(), description: description?.trim() || null }).catch(fail);
      void refresh();
    },
    remove: async (l: IndustryLine) => {
      if (!confirm(t("manufacturing.deleteLineConfirm", { name: l.name }))) return;
      await manufacturingCall(org, team, "DELETE", `/lines/${l.id}`).catch(fail);
      void refresh();
    },
    move: async (i: number, dir: -1 | 1) => {
      const ids = data.lines.map((l) => l.id);
      const j = i + dir;
      if (j < 0 || j >= ids.length) return;
      [ids[i], ids[j]] = [ids[j]!, ids[i]!];
      qc.setQueryData<ManufacturingSnapshot>(key, (old) => (old ? { ...old, lines: ids.map((id) => old.lines.find((l) => l.id === id)!) } : old));
      await manufacturingCall(org, team, "PUT", "/lines/order", { ids }).catch(fail);
    },
  };

  const selectedAsset = selected ? assetById.get(selected) : undefined;

  return (
    <main className="flex min-h-screen w-full min-w-0 flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b px-4 py-3 sm:px-6">
        <Factory className="size-5 text-muted-foreground" aria-hidden />
        <h1 className="text-lg font-semibold">{t("apps.manufacturing")}</h1>
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          {(["running", "idle", "fault", "offline"] as const).map((s) => (
            <span key={s} className="flex items-center gap-1.5">
              <span className={`size-2 rounded-full ${STATE_STYLE[s].dot}`} />
              {t(`manufacturing.state.${s}`)} <b className="tabular-nums text-foreground">{counts[s]}</b>
            </span>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {data.canManage ? (
            <Button variant={editing ? "default" : "outline"} size="sm" onClick={() => setEditing((e) => !e)}>
              <Pencil className="size-4" /> {editing ? t("manufacturing.done") : t("manufacturing.edit")}
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">{t("manufacturing.readOnly")}</span>
          )}
        </div>
      </header>

      <div className="mx-4 mt-3 sm:mx-6">
        <TeamViewBar org={org} app="manufacturing" team={team} />
      </div>
      {message && (
        <div role="alert" className="mx-4 mt-3 flex items-center justify-between rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300 sm:mx-6">
          {message}
          <button type="button" onClick={() => setMessage(null)} aria-label={t("common.close")}>
            <X className="size-4" />
          </button>
        </div>
      )}

      <div className="flex flex-1 flex-col gap-4 p-4 sm:p-6 lg:flex-row">
        <section className="flex min-w-0 flex-1 flex-col gap-4">
          {data.lines.length === 0 && (
            <p className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">{data.canManage ? t("manufacturing.emptyManage") : t("manufacturing.empty")}</p>
          )}
          {data.lines.map((line, li) => {
            // Per line (D43): its team's leads, manager teams and org admins edit it.
            const canEdit = canEditAll && line.canManage;
            return (
            <article key={line.id} className="rounded-lg border bg-card">
              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
                <h2 className="font-medium">{line.name}</h2>
                {line.team && <span className="rounded-full border px-2 py-px text-[11px] text-muted-foreground">{teamName(line.team)}</span>}
                {line.description && <span className="text-xs text-muted-foreground">{line.description}</span>}
                <span className="text-xs text-muted-foreground">· {t("manufacturing.nBlocks", { n: line.steps.length })}</span>
                {canEdit && (
                  <div className="ml-auto flex items-center gap-1">
                    <Button variant="ghost" size="icon" className="size-7" disabled={li === 0} onClick={() => void lineOps.move(li, -1)} aria-label={t("manufacturing.lineUp")}>
                      <ArrowUp className="size-4" />
                    </Button>
                    <Button variant="ghost" size="icon" className="size-7" disabled={li === data.lines.length - 1} onClick={() => void lineOps.move(li, 1)} aria-label={t("manufacturing.lineDown")}>
                      <ArrowDown className="size-4" />
                    </Button>
                    <Button variant="ghost" size="icon" className="size-7" onClick={() => void lineOps.rename(line)} aria-label={t("manufacturing.renameLine")}>
                      <Pencil className="size-4" />
                    </Button>
                    <Button variant="ghost" size="icon" className="size-7 text-red-600" onClick={() => void lineOps.remove(line)} aria-label={t("manufacturing.deleteLine")}>
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-stretch gap-y-3 p-4">
                {line.steps.length === 0 && !canEdit && <p className="text-sm text-muted-foreground">{t("manufacturing.noBlocks")}</p>}
                {line.steps.map((assetId, i) => {
                  const a = assetById.get(assetId);
                  if (!a) return null;
                  return (
                    <div key={assetId} className="flex items-stretch">
                      {canEdit ? <Slot onDrop={(d) => drop(d, line.id, i)} /> : i > 0 && <ChevronRight className="mx-1 size-5 shrink-0 self-center text-muted-foreground" aria-hidden />}
                      <Block
                        asset={a}
                        step={i + 1}
                        state={stateOf(assetId)}
                        devices={devicesOn(assetId).map((d) => ({ id: d.id, text: `${d.model.toUpperCase()} · ${d.label}`, reading: live?.[d.id] ? headline(live[d.id]!.values) : null }))}
                        editing={canEdit}
                        selected={selected === assetId}
                        onSelect={() => setSelected(selected === assetId ? null : assetId)}
                        drag={{ assetId, from: { lineId: line.id, index: i } }}
                        onMove={(dir) => {
                          const j = i + dir;
                          if (j < 0 || j >= line.steps.length) return;
                          const steps = [...line.steps];
                          [steps[i], steps[j]] = [steps[j]!, steps[i]!];
                          saveSteps.mutate([{ lineId: line.id, steps }]);
                        }}
                        onRemove={() => saveSteps.mutate([{ lineId: line.id, steps: line.steps.filter((x) => x !== assetId) }])}
                        onEdit={() => setAssetForm({ id: assetId })}
                        first={i === 0}
                        last={i === line.steps.length - 1}
                      />
                    </div>
                  );
                })}
                {canEdit && <Slot wide={line.steps.length === 0} onDrop={(d) => drop(d, line.id, line.steps.length)} />}
              </div>
            </article>
            );
          })}
          {canEditAll && data.canCreate && (
            <Button variant="outline" className="self-start" onClick={() => void lineOps.add()}>
              <Plus className="size-4" /> {t("manufacturing.addLine")}
            </Button>
          )}
        </section>

        {(canEdit || selectedAsset) && (
          <aside className="flex w-full shrink-0 flex-col gap-4 lg:w-80">
            {selectedAsset && !canEdit && (
              <BlockDetail
                asset={selectedAsset}
                devices={devicesOn(selectedAsset.id)}
                live={live}
                onClose={() => setSelected(null)}
              />
            )}
            {canEdit && (
              <div className="rounded-lg border bg-card">
                <div className="flex items-center justify-between border-b px-3 py-2">
                  <h2 className="text-sm font-medium">{t("manufacturing.palette")}</h2>
                  <Button size="sm" variant="outline" onClick={() => setAssetForm({ id: null })}>
                    <Plus className="size-4" /> {t("manufacturing.newAsset")}
                  </Button>
                </div>
                <p className="px-3 pt-2 text-xs text-muted-foreground">{t("manufacturing.paletteHelp")}</p>
                <ul className="flex flex-col gap-1.5 p-3">
                  {data.assets.filter((a) => a.teamOwned).map((a) => {
                    return (
                      <li
                        key={a.id}
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ assetId: a.id, from: null } satisfies Drag));
                          e.dataTransfer.effectAllowed = "copyMove";
                        }}
                        className="flex cursor-grab items-center gap-2 rounded border bg-background px-2 py-1.5 text-sm active:cursor-grabbing"
                      >
                        <GripVertical className="size-3.5 text-muted-foreground" aria-hidden />
                        <TypeIcon type={a.type} className="size-4 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{a.name}</span>
                        {!placed.has(a.id) && <span className="text-[10px] uppercase text-muted-foreground">{t("manufacturing.unplaced")}</span>}
                        <span className="text-[11px] text-muted-foreground">{devicesOn(a.id).length}</span>
                        <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setAssetForm({ id: a.id })} aria-label={t("manufacturing.editAsset")}>
                          <Pencil className="size-3.5" />
                        </button>
                      </li>
                    );
                  })}
                  {!data.assets.some((a) => a.teamOwned) && <li className="text-xs text-muted-foreground">{t("manufacturing.noAssets")}</li>}
                </ul>
              </div>
            )}
            {canEdit && assetForm && (
              <AssetEditor
                key={assetForm.id ?? "new"}
                org={org}
                team={team}
                data={data}
                asset={assetForm.id ? assetById.get(assetForm.id) ?? null : null}
                onClose={() => setAssetForm(null)}
                onSaved={() => {
                  setAssetForm(null);
                  void refresh();
                }}
                onError={fail}
              />
            )}
          </aside>
        )}
      </div>
    </main>
  );
}

function Slot({ onDrop, wide }: { onDrop: (d: Drag) => void; wide?: boolean }) {
  const [over, setOver] = useState(false);
  return (
    <div
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(DRAG_MIME)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const raw = e.dataTransfer.getData(DRAG_MIME);
        if (raw) onDrop(JSON.parse(raw) as Drag);
      }}
      className={`mx-1 shrink-0 self-stretch rounded border-2 border-dashed transition-all ${over ? "border-primary bg-primary/10" : "border-transparent"} ${wide ? "flex min-h-28 min-w-64 items-center justify-center border-border text-xs text-muted-foreground" : "w-3"}`}
    >
      {wide && t("manufacturing.dropHere")}
    </div>
  );
}

function Block(props: {
  asset: IndustryAsset;
  step: number;
  state: DeviceState | "empty";
  devices: { id: string; text: string; reading: string | null }[];
  editing: boolean;
  selected: boolean;
  first: boolean;
  last: boolean;
  drag: Drag;
  onSelect: () => void;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
  onEdit: () => void;
}) {
  const { asset, state, editing } = props;
  const style = STATE_STYLE[state];
  return (
    <div
      draggable={editing}
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_MIME, JSON.stringify(props.drag));
        e.dataTransfer.effectAllowed = "move";
      }}
      onClick={editing ? undefined : props.onSelect}
      className={`flex w-52 shrink-0 flex-col gap-2 rounded-lg border-2 bg-background p-3 text-left ${style.ring} ${editing ? "cursor-grab active:cursor-grabbing" : "cursor-pointer hover:bg-muted/40"} ${props.selected ? "ring-2 ring-primary" : ""}`}
      title={t(`manufacturing.state.${state}`)}
    >
      <div className="flex items-start gap-2">
        <TypeIcon type={asset.type} className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
            {props.step} · {typeLabel(asset.type)}
          </div>
          <div className="line-clamp-2 text-sm font-medium leading-snug">{asset.name}</div>
        </div>
        <span className={`mt-1 size-2.5 shrink-0 rounded-full ${style.dot}`} aria-label={t(`manufacturing.state.${state}`)} />
      </div>
      <ul className="flex flex-col gap-0.5 text-[11px] text-muted-foreground">
        {props.devices.length === 0 && <li>{t("manufacturing.noDevices")}</li>}
        {props.devices.slice(0, 3).map((d) => (
          <li key={d.id} className="flex justify-between gap-2">
            <span className="truncate">{d.text}</span>
            {d.reading && <span className="shrink-0 tabular-nums text-foreground">{d.reading}</span>}
          </li>
        ))}
        {props.devices.length > 3 && <li>+{props.devices.length - 3}</li>}
      </ul>
      {editing && (
        <div className="mt-auto flex items-center justify-between border-t pt-1.5">
          <div className="flex">
            <button type="button" className="rounded p-1 hover:bg-muted disabled:opacity-30" disabled={props.first} onClick={() => props.onMove(-1)} aria-label={t("manufacturing.moveLeft")}>
              <ChevronLeft className="size-4" />
            </button>
            <button type="button" className="rounded p-1 hover:bg-muted disabled:opacity-30" disabled={props.last} onClick={() => props.onMove(1)} aria-label={t("manufacturing.moveRight")}>
              <ChevronRight className="size-4" />
            </button>
          </div>
          <div className="flex">
            {asset.teamOwned && (
              <button type="button" className="rounded p-1 hover:bg-muted" onClick={props.onEdit} aria-label={t("manufacturing.editAsset")}>
                <Pencil className="size-3.5" />
              </button>
            )}
            <button type="button" className="rounded p-1 text-red-600 hover:bg-muted" onClick={props.onRemove} aria-label={t("manufacturing.removeFromLine")}>
              <X className="size-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function BlockDetail({ asset, devices, live, onClose }: { asset: IndustryAsset; devices: ManufacturingSnapshot["devices"]; live: IndustryLive | undefined; onClose: () => void }) {
  return (
    <div className="rounded-lg border bg-card">
      <div className="flex items-center justify-between border-b px-3 py-2">
        <h2 className="truncate text-sm font-medium">{asset.name}</h2>
        <button type="button" onClick={onClose} aria-label={t("common.close")}>
          <X className="size-4" />
        </button>
      </div>
      <div className="flex flex-col gap-3 p-3 text-sm">
        {devices.length === 0 && <p className="text-xs text-muted-foreground">{t("manufacturing.noDevices")}</p>}
        {devices.map((d) => {
          const l = live?.[d.id];
          return (
            <div key={d.id} className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  {d.model.toUpperCase()} · {d.label}
                </span>
                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span className={`size-2 rounded-full ${STATE_STYLE[l?.state ?? "offline"].dot}`} />
                  {t(`manufacturing.state.${l?.state ?? "offline"}`)}
                </span>
              </div>
              <div className="text-[11px] text-muted-foreground">{l?.lastSeen ? t("manufacturing.lastSeen", { at: fmtDateTime(l.lastSeen) }) : t("manufacturing.neverSeen")}</div>
              {l && Object.keys(l.values).length > 0 && (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-xs">
                  {Object.entries(l.values).map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="truncate text-muted-foreground">{k}</dt>
                      <dd className="text-right tabular-nums">{fmtNumber(v, { maximumFractionDigits: 3 })}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AssetEditor(props: {
  org: string;
  team: string | undefined;
  data: ManufacturingSnapshot;
  asset: IndustryAsset | null;
  onClose: () => void;
  onSaved: () => void;
  onError: (e: unknown) => void;
}) {
  const { asset, data } = props;
  const [name, setName] = useState(asset?.name ?? "");
  const [type, setType] = useState(asset?.type ?? "robot");
  const [parentId, setParentId] = useState(asset?.parentId ?? "");
  const [deviceIds, setDeviceIds] = useState<string[]>(asset ? data.devices.filter((d) => d.assetId === asset.id && d.teamOwned).map((d) => d.id) : []);
  const [busy, setBusy] = useState(false);
  const teamDevices = data.devices.filter((d) => d.teamOwned);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const body = { name: name.trim(), type: type.trim() || null, parentId: parentId || null };
      const id = asset ? asset.id : (await manufacturingCall<{ id: string }>(props.org, props.team, "POST", "/assets", body)).id;
      if (asset) await manufacturingCall(props.org, props.team, "PATCH", `/assets/${id}`, body);
      await manufacturingCall(props.org, props.team, "PUT", `/assets/${id}/devices`, { deviceIds });
      props.onSaved();
    } catch (err) {
      props.onError(err);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!asset || !confirm(t("manufacturing.deleteAssetConfirm", { name: asset.name }))) return;
    try {
      await manufacturingCall(props.org, props.team, "DELETE", `/assets/${asset.id}`);
      props.onSaved();
    } catch (err) {
      props.onError(err);
    }
  }

  const input = "w-full rounded border bg-background px-2 py-1.5 text-sm";
  return (
    <form onSubmit={save} className="flex flex-col gap-3 rounded-lg border bg-card p-3">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium">{asset ? t("manufacturing.editAsset") : t("manufacturing.newAsset")}</h2>
        <button type="button" onClick={props.onClose} aria-label={t("common.close")}>
          <X className="size-4" />
        </button>
      </div>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("manufacturing.assetName")}
        <input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} className={input} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("manufacturing.assetType")}
        <input list="manufacturing-types" maxLength={60} value={type} onChange={(e) => setType(e.target.value)} className={input} />
        <datalist id="manufacturing-types">
          {BLOCK_TYPES.map((k) => (
            <option key={k} value={k}>
              {typeLabel(k)}
            </option>
          ))}
        </datalist>
      </label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        {t("manufacturing.parent")}
        <select value={parentId} onChange={(e) => setParentId(e.target.value)} className={input}>
          <option value="">{t("manufacturing.noParent")}</option>
          {data.assets
            .filter((a) => a.teamOwned && a.id !== asset?.id)
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
        </select>
      </label>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-xs text-muted-foreground">{t("manufacturing.devicesOnAsset")}</legend>
        {teamDevices.length === 0 && <p className="text-xs text-muted-foreground">{t("manufacturing.noTeamDevices")}</p>}
        <div className="flex max-h-48 flex-col gap-1 overflow-auto">
          {teamDevices.map((d) => {
            const elsewhere = d.assetId && d.assetId !== asset?.id ? data.assets.find((a) => a.id === d.assetId)?.name : null;
            return (
              <label key={d.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={deviceIds.includes(d.id)}
                  onChange={(e) => setDeviceIds((ids) => (e.target.checked ? [...ids, d.id] : ids.filter((x) => x !== d.id)))}
                />
                <span className="truncate">
                  {d.model.toUpperCase()} · {d.label}
                </span>
                {elsewhere && <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{t("manufacturing.onOther", { name: elsewhere })}</span>}
              </label>
            );
          })}
        </div>
      </fieldset>
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || !name.trim()}>
          {asset ? t("manufacturing.save") : t("manufacturing.create")}
        </Button>
        {asset && (
          <Button type="button" size="sm" variant="outline" className="ml-auto text-red-600" onClick={() => void remove()}>
            <Trash2 className="size-4" /> {t("manufacturing.deleteAsset")}
          </Button>
        )}
      </div>
    </form>
  );
}
