import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MapPin, Plus, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  CATEGORIES,
  PIN_HEX,
  PRIORITIES,
  REQUEST_STATUSES,
  facilitiesOverviewQuery,
  fCall,
  queueQuery,
  requestsQuery,
  type Overview,
  type Priority,
  type ServiceRequest,
  type Sla,
} from "@/lib/facilities";
import { fmtDateTime, fmtNumber, t } from "@/i18n";
import { RequestForm } from "./RequestForm";
import { RequestSheet, StatusBadge, WorkOrderCard } from "./RequestSheet";
import { CATEGORY_ICON, PRIORITY_TONE, field, fmtHours, input, inputBase, label } from "./ui";

export type FacilitiesTab = "requests" | "work" | "settings";
export type FacilitiesSearch = { tab?: FacilitiesTab; request?: string; new?: boolean; lat?: number; lng?: number };

// Facilities (DECISIONS.md D44): report a problem, follow it, and -- for the facilities team and its
// technicians -- triage it, dispatch work orders, do the work and close the loop with the requester.
export function FacilitiesApp({ org, team, search }: { org: string; team?: string; search: FacilitiesSearch }) {
  const navigate = useNavigate();
  const ov = useQuery(facilitiesOverviewQuery(org, team));
  const tab = search.tab ?? "requests";
  const setSearch = (patch: Partial<FacilitiesSearch>) =>
    void navigate({ to: "/$org/facilities", params: { org }, search: (s: Record<string, unknown>) => ({ ...s, ...patch }) as never, replace: true });

  if (ov.isError) return <main className="p-6 text-sm text-destructive">{(ov.error as Error).message}</main>;
  if (!ov.data) return <main className="p-6 text-sm text-muted-foreground">{t("facilities.loading")}</main>;
  const o = ov.data;
  const tabs: FacilitiesTab[] = ["requests", ...(o.me.technician || o.me.manager ? (["work"] as const) : []), ...(o.me.manager ? (["settings"] as const) : [])];

  return (
    <main className="mx-auto flex w-full max-w-7xl flex-col gap-4 p-4 md:p-6">
      <header className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-bold tracking-tight">{t("apps.facilities")}</h1>
          <p className="text-sm text-muted-foreground">{o.team ? t("facilities.teamView", { team: o.team.slug }) : t("facilities.lead")}</p>
        </div>
        {tabs.length > 1 && (
          <nav className="flex rounded-lg border bg-card p-0.5 text-sm" aria-label={t("apps.facilities")}>
            {tabs.map((k) => (
              <button key={k} type="button" aria-current={tab === k ? "page" : undefined} onClick={() => setSearch({ tab: k === "requests" ? undefined : k })} className="rounded-md px-3 py-1.5 font-medium text-muted-foreground aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground">
                {t(`facilities.tabs.${k}`)}
                {k === "work" && o.kpis.myWorkOrders > 0 && <span className="ml-1.5 rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground">{o.kpis.myWorkOrders}</span>}
              </button>
            ))}
          </nav>
        )}
        <Button onClick={() => setSearch({ new: true })}>
          <Plus className="size-4" /> {t("facilities.report")}
        </Button>
      </header>

      <Kpis o={o} />

      {tab === "requests" && <Requests org={org} team={team} o={o} onOpen={(id) => setSearch({ request: id })} />}
      {tab === "work" && (o.me.technician || o.me.manager) && <Queue org={org} team={team} o={o} onOpen={(id) => setSearch({ request: id })} />}
      {tab === "settings" && o.me.manager && <SettingsPanel org={org} team={team} o={o} />}

      {search.request && <RequestSheet org={org} team={team} ov={o} id={search.request} onClose={() => setSearch({ request: undefined })} />}
      {search.new && (
        <RequestForm
          org={org}
          team={team}
          at={search.lat !== undefined && search.lng !== undefined ? { lat: search.lat, lng: search.lng } : undefined}
          onClose={() => setSearch({ new: undefined, lat: undefined, lng: undefined })}
          onCreated={(id) => setSearch({ new: undefined, lat: undefined, lng: undefined, request: id })}
        />
      )}
    </main>
  );
}

function Kpis({ o }: { o: Overview }) {
  const k = o.kpis;
  const cards: { label: string; value: string; tone?: string }[] = [
    { label: t("facilities.kpi.open"), value: fmtNumber(k.open), tone: k.open ? "text-red-600" : undefined },
    { label: t("facilities.kpi.inProgress"), value: fmtNumber(o.counts.in_progress + o.counts.on_hold), tone: "text-yellow-600" },
    { label: t("facilities.kpi.overdue"), value: fmtNumber(k.overdue), tone: k.overdue ? "text-red-600" : undefined },
    { label: t("facilities.kpi.resolved30d"), value: fmtNumber(k.resolved30d), tone: "text-emerald-600" },
    { label: t("facilities.kpi.avgResolve"), value: k.avgResolveHours30d === null ? "—" : fmtHours(k.avgResolveHours30d) },
    { label: t("facilities.kpi.slaMet"), value: k.slaMet30d === null ? "—" : `${Math.round(k.slaMet30d * 100)}%` },
    { label: t("facilities.kpi.rating"), value: k.avgRating30d === null ? "—" : `${fmtNumber(k.avgRating30d, { maximumFractionDigits: 1 })} ★` },
  ];
  if (o.me.technician || o.me.manager) cards.splice(3, 0, { label: t("facilities.kpi.unassigned"), value: fmtNumber(k.unassigned), tone: k.unassigned ? "text-orange-600" : undefined });
  return (
    <section className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
      {cards.map((c) => (
        <div key={c.label} className="rounded-xl border bg-card px-3 py-2">
          <div className="text-[11px] text-muted-foreground">{c.label}</div>
          <div className={`text-xl font-semibold tabular-nums ${c.tone ?? ""}`}>{c.value}</div>
        </div>
      ))}
    </section>
  );
}

function Requests({ org, team, o, onOpen }: { org: string; team?: string; o: Overview; onOpen: (id: string) => void }) {
  const [status, setStatus] = useState("open");
  const [mine, setMine] = useState(false);
  const [q, setQ] = useState("");
  const [applied, setApplied] = useState("");
  const [category, setCategory] = useState("");
  const [priority, setPriority] = useState("");
  const list = useQuery(requestsQuery(org, team, { status, mine, q: applied || undefined, category: category || undefined, priority: priority || undefined }));
  const rows = list.data ?? [];
  const chips: { key: string; n?: number }[] = [
    { key: "open", n: o.kpis.open },
    ...REQUEST_STATUSES.map((s) => ({ key: s, n: o.counts[s] })),
    { key: "all" },
  ];
  return (
    <>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("facilities.f.status")}>
        {chips.map((c) => (
          <button key={c.key} type="button" aria-pressed={status === c.key} onClick={() => setStatus(c.key)} className="rounded-full border px-3 py-1 text-xs aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground">
            {c.key === "open" ? t("facilities.f.open") : c.key === "all" ? t("facilities.f.all") : t(`facilities.status.${c.key as ServiceRequest["status"]}`)}
            {c.n !== undefined && <span className="ml-1 opacity-70 tabular-nums">{c.n}</span>}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <form
          className="relative min-w-[14rem] flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            setApplied(q.trim());
          }}
        >
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <input className={`${input} pl-8`} value={q} onChange={(e) => setQ(e.target.value)} onBlur={() => setApplied(q.trim())} placeholder={t("facilities.f.search")} aria-label={t("facilities.f.search")} />
        </form>
        <select className={`${inputBase} w-auto`} value={category} onChange={(e) => setCategory(e.target.value)} aria-label={t("facilities.triage.category")}>
          <option value="">{t("facilities.f.anyCategory")}</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {t(`facilities.category.${c}`)}
            </option>
          ))}
        </select>
        <select className={`${inputBase} w-auto`} value={priority} onChange={(e) => setPriority(e.target.value)} aria-label={t("facilities.triage.priority")}>
          <option value="">{t("facilities.f.anyPriority")}</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {t(`facilities.priority.${p}`)}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1.5 text-sm">
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> {t("facilities.f.mine")}
        </label>
      </div>

      {list.isError && <p className="text-sm text-destructive">{(list.error as Error).message}</p>}
      {list.data && !rows.length && <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">{t("facilities.empty")}</p>}
      {rows.length > 0 && (
        <ul className="divide-y rounded-xl border bg-card">
          {rows.map((r) => {
            const Icon = CATEGORY_ICON[r.category];
            return (
              <li key={r.id}>
                <button type="button" onClick={() => onOpen(r.id)} className="flex w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-accent/50">
                  <span className="mt-1 size-3 shrink-0 rounded-full border border-white shadow" style={{ background: r.pin ? PIN_HEX[r.pin] : "var(--muted-foreground)" }} title={r.pin ? t(`facilities.pin.${r.pin}`) : undefined} />
                  <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2">
                      <span className="truncate font-medium">{r.title}</span>
                      <StatusBadge s={r.status} />
                      {r.overdue && <span className="text-xs font-medium text-red-600">{t("facilities.overdue")}</span>}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      <span className="font-mono">{r.code}</span> · {[r.assetName, r.locationText].filter(Boolean).join(" · ") || (r.lat !== null ? t("facilities.onMap") : "—")}
                      {r.requester && ` · ${r.requester}`}
                    </span>
                  </span>
                  <span className="shrink-0 text-right text-xs">
                    <span className={`block ${PRIORITY_TONE[r.priority]}`}>{t(`facilities.priority.${r.priority}`)}</span>
                    <span className="block text-muted-foreground">{fmtDateTime(r.createdAt)}</span>
                    {r.lat !== null && <MapPin className="ml-auto mt-0.5 size-3 text-muted-foreground" />}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

function Queue({ org, team, o, onOpen }: { org: string; team?: string; o: Overview; onOpen: (id: string) => void }) {
  const queryClient = useQueryClient();
  const [mine, setMine] = useState(!o.me.manager);
  const [status, setStatus] = useState("active");
  const q = useQuery(queueQuery(org, team, mine, status));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await queryClient.invalidateQueries({ queryKey: ["facilities", org] });
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const rows = q.data ?? [];
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-lg border bg-card p-0.5 text-sm">
          {[true, false].map((m) => (
            <button key={String(m)} type="button" aria-pressed={mine === m} onClick={() => setMine(m)} className="rounded-md px-3 py-1 text-muted-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground">
              {m ? t("facilities.queue.mine") : t("facilities.queue.all")}
            </button>
          ))}
        </div>
        <select className={`${inputBase} w-auto`} value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t("facilities.f.status")}>
          {["active", "open", "assigned", "in_progress", "on_hold", "done", "cancelled", "all"].map((s) => (
            <option key={s} value={s}>
              {s === "active" ? t("facilities.queue.active") : s === "all" ? t("facilities.f.all") : t(`facilities.woStatus.${s as "open"}`)}
            </option>
          ))}
        </select>
        <p className="text-xs text-muted-foreground">{t("facilities.queue.help")}</p>
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      {q.isError && <p className="text-sm text-destructive">{(q.error as Error).message}</p>}
      {q.data && !rows.length && <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">{t("facilities.queue.empty")}</p>}
      <div className="grid gap-2 md:grid-cols-2">
        {rows.map((w) => {
          const Icon = CATEGORY_ICON[w.request.category];
          return (
            <WorkOrderCard
              key={w.id}
              org={org}
              team={team}
              w={w}
              ov={o}
              run={run}
              busy={busy}
              header={
                <button type="button" onClick={() => onOpen(w.requestId)} className="flex items-center gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground">
                  <Icon className="size-3.5" />
                  <span className="font-mono">{w.request.code}</span>
                  <span className="truncate">· {[w.request.assetName, w.request.locationText].filter(Boolean).join(" · ") || w.request.title}</span>
                </button>
              }
            />
          );
        })}
      </div>
    </>
  );
}

function SettingsPanel({ org, team, o }: { org: string; team?: string; o: Overview }) {
  const queryClient = useQueryClient();
  const s = o.settings;
  const [hours, setHours] = useState(String(s.resolvedVisibleHours));
  const [reqPrefix, setReqPrefix] = useState(s.requestPrefix);
  const [woPrefix, setWoPrefix] = useState(s.workOrderPrefix);
  const [sla, setSla] = useState<Sla>(s.sla);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const setSlaVal = (p: Priority, k: "respond" | "resolve", v: string) => setSla({ ...sla, [p]: { ...sla[p], [k]: Number(v) } });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      await fCall(org, team, "PUT", "/settings", { resolvedVisibleHours: Math.round(Number(hours)), requestPrefix: reqPrefix, workOrderPrefix: woPrefix, sla });
      await queryClient.invalidateQueries({ queryKey: ["facilities", org] });
      setMsg(t("facilities.saved"));
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="grid max-w-2xl gap-5 rounded-xl border bg-card p-4">
      <section className="grid gap-2">
        <h2 className="font-semibold">{t("facilities.settings.map")}</h2>
        <label className={field}>
          <span className={label}>{t("facilities.settings.greenHours")}</span>
          <div className="flex items-center gap-2">
            <input className={`${inputBase} w-28`} type="number" min={0} max={2160} step={1} value={hours} onChange={(e) => setHours(e.target.value)} />
            <span className="text-sm text-muted-foreground">{t("facilities.settings.hours")}</span>
          </div>
          <span className="text-xs text-muted-foreground">{t("facilities.settings.greenHelp")}</span>
        </label>
        <div className="flex gap-4 text-xs">
          {(["red", "yellow", "green"] as const).map((c) => (
            <span key={c} className="inline-flex items-center gap-1.5">
              <span className="size-3 rounded-full" style={{ background: PIN_HEX[c] }} /> {t(`facilities.pin.${c}`)}
            </span>
          ))}
        </div>
      </section>
      <section className="grid gap-2">
        <h2 className="font-semibold">{t("facilities.settings.sla")}</h2>
        <p className="text-xs text-muted-foreground">{t("facilities.settings.slaHelp")}</p>
        <table className="text-sm">
          <thead>
            <tr className="text-left text-xs text-muted-foreground">
              <th className="py-1 font-normal">{t("facilities.triage.priority")}</th>
              <th className="py-1 font-normal">{t("facilities.settings.respond")}</th>
              <th className="py-1 font-normal">{t("facilities.settings.resolve")}</th>
            </tr>
          </thead>
          <tbody>
            {(["urgent", "high", "medium", "low"] as const).map((p) => (
              <tr key={p}>
                <td className={`py-1 ${PRIORITY_TONE[p]}`}>{t(`facilities.priority.${p}`)}</td>
                <td className="py-1 pr-2">
                  <input className={`${inputBase} w-24`} type="number" min={0.25} step={0.25} value={sla[p].respond} onChange={(e) => setSlaVal(p, "respond", e.target.value)} aria-label={`${p} ${t("facilities.settings.respond")}`} />
                </td>
                <td className="py-1">
                  <input className={`${inputBase} w-24`} type="number" min={0.25} step={0.25} value={sla[p].resolve} onChange={(e) => setSlaVal(p, "resolve", e.target.value)} aria-label={`${p} ${t("facilities.settings.resolve")}`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="grid gap-2 sm:grid-cols-2">
        <label className={field}>
          <span className={label}>{t("facilities.settings.requestPrefix")}</span>
          <input className={input} value={reqPrefix} maxLength={12} onChange={(e) => setReqPrefix(e.target.value)} />
        </label>
        <label className={field}>
          <span className={label}>{t("facilities.settings.workOrderPrefix")}</span>
          <input className={input} value={woPrefix} maxLength={12} onChange={(e) => setWoPrefix(e.target.value)} />
        </label>
      </section>
      <p className="text-xs text-muted-foreground">{t("facilities.settings.whoHelp")}</p>
      <div className="flex items-center justify-end gap-3">
        {msg && <span className="text-sm text-muted-foreground">{msg}</span>}
        <Button type="submit" disabled={busy}>
          {t("common.save")}
        </Button>
      </div>
    </form>
  );
}
