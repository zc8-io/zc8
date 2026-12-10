import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Plus, Printer, ScanLine, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ITEM_STATUSES, itemsQuery, locationPath, lookup, overviewQuery, type Item, type ItemFilter } from "@/lib/inventory";
import { fmtDate, t } from "@/i18n";
import { ItemForm, input } from "./ItemForm";
import { ItemSheet } from "./ItemSheet";
import { ReceiveDevice } from "./ReceiveDevice";
import { EquipmentTab } from "./Equipment";
import { PrintSheet } from "./Labels";
import { Locations, Settings } from "./Locations";
import { Scanner } from "./Scanner";
import { StatusBadge } from "./StatusBadge";
import { STATUS_TONE, cameraScanSupported } from "./ui";

export type InventoryTab = "items" | "equipment" | "locations" | "settings";

// Warehouse (DECISIONS.md D39): items with search/scan, status filters, item detail with actions and
// history, labels, the storeroom tree and the org's numbering.
export function InventoryApp({ org, orgName, team, tab, itemId }: { org: string; orgName: string; team?: string; tab: InventoryTab; itemId?: string }) {
  const navigate = useNavigate();
  const ov = useQuery(overviewQuery(org, team));
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState("");
  const [status, setStatus] = useState<string>("");
  const [teamFilter, setTeamFilter] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  const [form, setForm] = useState<{ item: Item | null } | null>(null);
  const [receiving, setReceiving] = useState(false); // D88: "Receive device" (the Devices form)
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [printing, setPrinting] = useState<Item[] | null>(null);

  const filter: ItemFilter = { q: applied || undefined, status: status === "overdue" ? undefined : status || undefined, overdue: status === "overdue", team: teamFilter || undefined };
  const items = useQuery({ ...itemsQuery(org, team, filter), enabled: tab === "items" });
  const locs = useMemo(() => new Map((ov.data?.locations ?? []).map((l) => [l.id, l])), [ov.data]);
  const categories = useMemo(() => [...new Set((items.data?.items ?? []).map((i) => i.category).filter((c): c is string => !!c))].sort(), [items.data]);

  const setSearch = (patch: { tab?: InventoryTab; item?: string }) =>
    void navigate({ to: "/$org/inventory", params: { org }, search: (s: Record<string, unknown>) => ({ ...s, ...patch, tab: (patch.tab ?? s.tab) === "items" ? undefined : (patch.tab ?? s.tab) }) as never, replace: !!patch.item || patch.item === undefined });
  const openItem = (id: string | undefined) => setSearch({ item: id });

  // A scanner (keyboard wedge) or the camera gives a code: one hit opens it, else it filters.
  async function resolve(code: string) {
    setScanMsg(null);
    const raw = code.trim();
    if (!raw) {
      setApplied("");
      return;
    }
    try {
      const hits = await lookup(org, raw);
      if (hits.length === 1) {
        openItem(hits[0]!.id);
        setQ("");
        setApplied("");
        return;
      }
      setQ(raw);
      setApplied(raw);
      if (hits.length === 0 && /\/w\/[0-9a-f]{32}/i.test(raw)) setScanMsg(t("inventory.scan.notHere"));
    } catch (err) {
      setScanMsg((err as Error).message);
    }
  }

  const printItems = (list: Item[]) => {
    setPrinting(list);
    // let the sheet render, then print; clear afterwards
    setTimeout(() => {
      window.print();
      setPrinting(null);
    }, 150);
  };

  if (ov.isError) return <main className="p-6 text-sm text-destructive">{(ov.error as Error).message}</main>;
  if (!ov.data) return <main className="p-6 text-sm text-muted-foreground">{t("inventory.loading")}</main>;
  const o = ov.data;
  const canCreate = o.orgAdmin || o.editTeams.length > 0;
  const total = ITEM_STATUSES.reduce((n, s) => n + o.counts[s], 0);
  const sliceName = o.slice ? o.teams.find((tm) => tm.id === o.slice)?.name : null;
  const list = items.data?.items ?? [];
  const allSelected = list.length > 0 && list.every((i) => selected.has(i.id));

  return (
    <main className="mx-auto flex w-full max-w-7xl flex-col gap-4 p-4 md:p-6">
      <header className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-bold tracking-tight">{t("apps.inventory")}</h1>
          <p className="text-sm text-muted-foreground">{sliceName ? t("inventory.sliceOf", { team: sliceName }) : t("inventory.lead")}</p>
        </div>
        <nav className="flex rounded-lg border bg-card p-0.5 text-sm" aria-label={t("apps.inventory")}>
          {(["items", "equipment", "locations", ...(o.orgAdmin ? (["settings"] as const) : [])] as InventoryTab[]).map((k) => (
            <button key={k} type="button" aria-current={tab === k ? "page" : undefined} onClick={() => setSearch({ tab: k })} className="rounded-md px-3 py-1.5 font-medium text-muted-foreground aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground">
              {t(`inventory.tabs.${k}`)}
            </button>
          ))}
        </nav>
      </header>

      {tab === "equipment" && <EquipmentTab org={org} ov={o} />}
      {tab === "locations" && <Locations org={org} ov={o} />}
      {tab === "settings" && o.orgAdmin && <Settings org={org} ov={o} />}

      {tab === "items" && (
        <>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("inventory.f.status")}>
            <Chip active={status === ""} onClick={() => setStatus("")} label={t("inventory.all")} n={total} />
            {ITEM_STATUSES.map((s) => (
              <Chip key={s} active={status === s} onClick={() => setStatus(status === s ? "" : s)} label={t(`inventory.status.${s}`)} n={o.counts[s]} tone={STATUS_TONE[s]} />
            ))}
            {o.overdue > 0 && <Chip active={status === "overdue"} onClick={() => setStatus(status === "overdue" ? "" : "overdue")} label={t("inventory.overdue")} n={o.overdue} tone="bg-red-500/15 text-red-700 dark:text-red-300" />}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <form
              className="relative min-w-[16rem] flex-1"
              onSubmit={(e) => {
                e.preventDefault();
                void resolve(q);
              }}
            >
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="search"
                className={`${input} h-10 pl-9`}
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  if (!e.target.value) setApplied("");
                }}
                placeholder={t("inventory.searchPh")}
                aria-label={t("inventory.searchPh")}
              />
            </form>
            {!o.slice && o.teams.length > 0 && (
              <select className="h-10 rounded-lg border bg-background px-2.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40" aria-label={t("inventory.f.team")} value={teamFilter} onChange={(e) => setTeamFilter(e.target.value)}>
                <option value="">{t("inventory.allTeams")}</option>
                <option value="org">{t("inventory.orgStock")}</option>
                {o.teams.map((tm) => (
                  <option key={tm.id} value={tm.id}>
                    {tm.name}
                  </option>
                ))}
              </select>
            )}
            {cameraScanSupported && (
              <Button variant="outline" className="h-10" onClick={() => setScanning(true)}>
                <ScanLine /> {t("inventory.scan.button")}
              </Button>
            )}
            {selected.size > 0 && (
              <Button variant="outline" className="h-10" onClick={() => printItems(list.filter((i) => selected.has(i.id)))}>
                <Printer /> {t("inventory.printN", { n: selected.size })}
              </Button>
            )}
            {canCreate && (
              <Button variant="outline" className="h-10" onClick={() => setReceiving(true)} title={t("inventory.receiveHelp")}>
                <Plus /> {t("inventory.receiveDevice")}
              </Button>
            )}
            {canCreate && (
              <Button className="h-10" onClick={() => setForm({ item: null })}>
                <Plus /> {t("inventory.newItem")}
              </Button>
            )}
          </div>
          {scanMsg && <p className="text-sm text-muted-foreground">{scanMsg}</p>}

          <div className="overflow-hidden rounded-2xl border bg-card shadow-xs">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="w-10 px-3 py-2">
                      <input
                        type="checkbox"
                        aria-label={t("inventory.selectAll")}
                        checked={allSelected}
                        onChange={() => setSelected(allSelected ? new Set() : new Set(list.map((i) => i.id)))}
                      />
                    </th>
                    <th className="px-3 py-2 font-medium">{t("inventory.f.code")}</th>
                    <th className="px-3 py-2 font-medium">{t("inventory.f.name")}</th>
                    <th className="hidden px-3 py-2 font-medium md:table-cell">{t("inventory.f.team")}</th>
                    <th className="hidden px-3 py-2 font-medium lg:table-cell">{t("inventory.f.location")}</th>
                    <th className="px-3 py-2 font-medium">{t("inventory.f.status")}</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((it) => (
                    <tr key={it.id} className="cursor-pointer border-b last:border-0 hover:bg-muted/40" onClick={() => openItem(it.id)}>
                      <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={t("inventory.select", { code: it.code ?? it.name })}
                          checked={selected.has(it.id)}
                          onChange={() =>
                            setSelected((s) => {
                              const n = new Set(s);
                              if (n.has(it.id)) n.delete(it.id);
                              else n.add(it.id);
                              return n;
                            })
                          }
                        />
                      </td>
                      <td className="px-3 py-2 font-mono text-xs whitespace-nowrap">{it.code ?? <i className="font-sans text-muted-foreground">{t("install.toBeLabeled")}</i>}</td>
                      <td className="px-3 py-2">
                        <div className="line-clamp-1 min-w-[12rem] font-medium">{it.name}</div>
                        <div className="line-clamp-1 text-xs text-muted-foreground">
                          {[it.category, [it.manufacturer, it.model].filter(Boolean).join(" "), it.serialNumber && `S/N ${it.serialNumber}`, it.device && `⚡ ${it.device.label}`].filter(Boolean).join(" · ")}
                        </div>
                      </td>
                      <td className="hidden px-3 py-2 whitespace-nowrap text-muted-foreground md:table-cell">{it.teamId ? (o.teams.find((tm) => tm.id === it.teamId)?.name ?? "—") : t("inventory.orgStock")}</td>
                      <td className="hidden px-3 py-2 text-muted-foreground lg:table-cell">
                        <div className="max-w-[18rem] truncate" title={locationPath(locs, it.locationId)}>
                          {locationPath(locs, it.locationId) || "—"}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        <StatusBadge status={it.status} overdue={it.overdue} />
                        {(it.holder || it.assetName) && (
                          <div className="mt-0.5 truncate text-xs text-muted-foreground">
                            {it.status === "installed" ? it.assetName : it.holder}
                            {it.dueAt && it.status !== "installed" ? ` · ${fmtDate(it.dueAt)}` : ""}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {items.isSuccess && list.length === 0 && <p className="p-8 text-center text-sm text-muted-foreground">{applied || status || teamFilter ? t("inventory.noMatch") : t("inventory.empty")}</p>}
            {items.isPending && <p className="p-8 text-center text-sm text-muted-foreground">{t("inventory.loading")}</p>}
            {list.length >= 500 && <p className="border-t p-2 text-center text-xs text-muted-foreground">{t("inventory.capped")}</p>}
          </div>
        </>
      )}

      {itemId && (
        <ItemSheet
          org={org}
          ov={o}
          id={itemId}
          onClose={() => openItem(undefined)}
          onEdit={(it) => setForm({ item: it })}
          onPrint={(it) => printItems([it])}
        />
      )}
      {receiving && (
        <ReceiveDevice
          org={org}
          ov={o}
          onClose={() => setReceiving(false)}
          onDone={(msg) => {
            setReceiving(false);
            setScanMsg(msg);
          }}
        />
      )}
      {form && (
        <ItemForm
          org={org}
          ov={o}
          item={form.item}
          categories={categories}
          onClose={() => setForm(null)}
          onSaved={(it) => {
            setForm(null);
            openItem(it.id);
          }}
        />
      )}
      {scanning && (
        <Scanner
          onClose={() => setScanning(false)}
          onCode={(code) => {
            setScanning(false);
            void resolve(code);
          }}
        />
      )}
      {printing && <PrintSheet items={printing} orgName={orgName} />}
    </main>
  );
}

function Chip({ active, onClick, label, n, tone }: { active: boolean; onClick: () => void; label: string; n: number; tone?: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className="inline-flex items-center gap-1.5 rounded-full border bg-card px-3 py-1 text-sm transition-colors hover:bg-muted aria-pressed:border-primary aria-pressed:ring-2 aria-pressed:ring-primary/20"
    >
      {label}
      <span className={`rounded-full px-1.5 text-xs font-medium tabular-nums ${tone ?? "bg-muted text-muted-foreground"}`}>{n}</span>
    </button>
  );
}
