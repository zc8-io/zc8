import { useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, HeartPulse, RefreshCw } from "lucide-react";
import { API_URL, apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useNow } from "@/features/can2/use-now";
import { fmtDateTime, t, type MessageKey } from "@/i18n";

// SRE (DECISIONS.md D56): what is up, down, failing or waiting -- this org's connections, and for
// platform admins the services themselves. apps/api computes every check (src/routes/sre.ts) and
// sends message keys; this page only translates, groups and colours them.

type State = "ok" | "warn" | "error" | "off";
type Check = { id: string; group: string; subject: string | null; what: string; state: State; detail: { k: string; v?: Record<string, string | number> }; at: number | null; link?: string };
type Platform =
  | { configured: false; self: Check[] }
  | { configured: true; self: Check[]; error: string }
  | { configured: true; self: Check[]; targets: { job: string; instance: string; up: boolean; version: string | null }[]; consumers: { stream: string; consumer: string; pending: number }[] };
type Report = { at: number; checks: Check[]; platform: Platform | null };

const GROUPS = ["network", "gateways", "devices", "outputs", "chargers", "video", "players", "sites", "drones", "commands", "automation"] as const;
const RANK: Record<State, number> = { error: 0, warn: 1, ok: 2, off: 3 };
const DOT: Record<State, string> = { ok: "bg-emerald-500", warn: "bg-amber-500", error: "bg-destructive", off: "bg-muted-foreground/40" };
const TEXT: Record<State, string> = { ok: "text-emerald-700 dark:text-emerald-400", warn: "text-amber-700 dark:text-amber-400", error: "text-destructive", off: "text-muted-foreground" };
// Consumers this far behind are worth a look (the parser drains thousands per second).
const LAG_WARN = 1000;

function ago(at: number | null, now: number) {
  if (at === null) return "—";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 90) return t("sre.ago.s", { n: s });
  if (s < 90 * 60) return t("sre.ago.m", { n: Math.round(s / 60) });
  if (s < 36 * 3600) return t("sre.ago.h", { n: Math.round(s / 3600) });
  return t("sre.ago.d", { n: Math.round(s / 86400) });
}

const detailText = (d: Check["detail"]) => (d.k === "raw" ? String(d.v?.text ?? "") : t(`sre.detail.${d.k}` as MessageKey, d.v));

function Pill({ state, n }: { state: State; n: number }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm", TEXT[state])}>
      <span className={cn("size-2 rounded-full", DOT[state])} />
      {t(`sre.state.${state}`)} · {n}
    </span>
  );
}

function Row({ c, org, now }: { c: Check; org: string; now: number }) {
  const what = t(`sre.what.${c.what}` as MessageKey);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-t px-3 py-2 text-sm first:border-t-0">
      <span className={cn("size-2.5 shrink-0 rounded-full", DOT[c.state])} title={t(`sre.state.${c.state}`)} />
      <span className="min-w-0 flex-1">
        <span className="font-medium">{c.subject ?? what}</span>
        {c.subject && <span className="text-muted-foreground"> · {what}</span>}
        <span className={cn("block text-xs break-words", TEXT[c.state])}>{detailText(c.detail)}</span>
      </span>
      <span className="text-xs text-muted-foreground tabular-nums" title={c.at ? fmtDateTime(c.at) : undefined}>
        {ago(c.at, now)}
      </span>
      {c.link && (
        <Link to={c.link as "/"} params={{ org }} className="text-xs text-primary hover:underline">
          {t("sre.open")}
        </Link>
      )}
    </li>
  );
}

// Which blocks this viewer closed (per browser): an accordion that survives reloads.
const CLOSED_KEY = "zc8.sre.closed";
function readClosed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(CLOSED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}
function useClosed(id: string): [boolean, () => void] {
  const [closed, setClosed] = useState(() => readClosed().has(id));
  const toggle = () =>
    setClosed((c) => {
      const all = readClosed();
      if (c) all.delete(id);
      else all.add(id);
      try {
        localStorage.setItem(CLOSED_KEY, JSON.stringify([...all]));
      } catch {
        // per-browser convenience only
      }
      return !c;
    });
  return [closed, toggle];
}

function Block({ id, title, worst, count, children }: { id: string; title: string; worst: State; count?: number; children: ReactNode }) {
  const [closed, toggle] = useClosed(id);
  return (
    <section className="rounded-xl border bg-card shadow-xs">
      <button type="button" onClick={toggle} aria-expanded={!closed} className={cn("flex w-full items-center gap-2 px-3 py-2 text-left font-semibold", !closed && "border-b")}>
        <span className={cn("size-2.5 rounded-full", DOT[worst])} />
        {title}
        {count !== undefined && <span className="text-xs font-normal text-muted-foreground">{count}</span>}
        <ChevronDown className={cn("ml-auto size-4 text-muted-foreground transition-transform", closed && "-rotate-90")} />
      </button>
      {!closed && children}
    </section>
  );
}

function Section({ id, title, checks, org, now }: { id: string; title: string; checks: Check[]; org: string; now: number }) {
  if (!checks.length) return null;
  const worst = checks.reduce<State>((w, c) => (RANK[c.state] < RANK[w] ? c.state : w), "off");
  return (
    <Block id={id} title={title} worst={worst} count={checks.length}>
      <ul>
        {checks.map((c) => (
          <Row key={c.id} c={c} org={org} now={now} />
        ))}
      </ul>
    </Block>
  );
}

function PlatformPart({ p, org, now }: { p: Platform; org: string; now: number }) {
  return (
    <div className="space-y-3">
      <Section id="services" title={t("sre.group.services")} checks={p.self} org={org} now={now} />
      {!p.configured && <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{t("health.notConfigured")}</p>}
      {p.configured && "error" in p && <p className="text-sm text-destructive">{p.error}</p>}
      {p.configured && "targets" in p && (
        <div className="grid gap-3 xl:grid-cols-2">
          <Block id="targets" title={t("sre.targets")} worst={p.targets.some((x) => !x.up) ? "error" : "ok"} count={p.targets.length}>
            <ul>
              {p.targets.map((x) => (
                <li key={`${x.job}-${x.instance}`} className="flex items-center gap-3 border-t px-3 py-1.5 text-sm first:border-t-0">
                  <span className={cn("size-2.5 rounded-full", x.up ? DOT.ok : DOT.error)} />
                  <span className="flex-1 font-medium">{x.job}</span>
                  <span className="text-xs text-muted-foreground">{x.instance}</span>
                  <span className="w-20 text-right text-xs text-muted-foreground">{x.version ?? "—"}</span>
                  <span className={cn("w-12 text-right text-xs", x.up ? TEXT.ok : TEXT.error)}>{x.up ? t("health.up") : t("health.downOne")}</span>
                </li>
              ))}
            </ul>
          </Block>
          <Block id="backlog" title={t("sre.backlog")} worst={p.consumers.some((c) => c.pending > LAG_WARN) ? "warn" : "ok"} count={p.consumers.length}>
            {!p.consumers.length && <p className="px-3 py-2 text-sm text-muted-foreground">{t("health.noData")}</p>}
            <ul>
              {p.consumers.map((c) => (
                <li key={`${c.stream}-${c.consumer}`} className="flex items-center gap-3 border-t px-3 py-1.5 text-sm first:border-t-0">
                  <span className={cn("size-2.5 rounded-full", c.pending > LAG_WARN ? DOT.warn : DOT.ok)} />
                  <span className="flex-1 font-medium">{c.consumer}</span>
                  <span className="text-xs text-muted-foreground">{c.stream}</span>
                  <span className="w-24 text-right tabular-nums">{c.pending}</span>
                </li>
              ))}
            </ul>
            <p className="border-t px-3 py-2 text-xs text-muted-foreground">{t("sre.backlogHint")}</p>
          </Block>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        {t("sre.chartsHint")}{" "}
        <Link to="/admin" search={{ tab: "health" }} className="text-primary hover:underline">
          {t("sre.chartsLink")}
        </Link>
      </p>
    </div>
  );
}

export function SreApp({ org }: { org: string }) {
  const [problems, setProblems] = useState(true);
  const now = useNow(15_000);
  const q = useQuery({
    queryKey: ["sre", org],
    refetchInterval: 30_000,
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/sre`);
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
      return (await res.json()) as Report;
    },
  });
  const d = q.data;
  const all = d ? [...(d.platform?.self ?? []), ...d.checks] : [];
  const count = (s: State) => all.filter((c) => c.state === s).length;
  const shown = (d?.checks ?? []).filter((c) => !problems || c.state === "error" || c.state === "warn").sort((a, b) => RANK[a.state] - RANK[b.state]);
  return (
    <div className="mx-auto w-full max-w-[110rem] space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <HeartPulse className="size-5 text-rose-600" />
        <h1 className="text-xl font-semibold">{t("apps.sre")}</h1>
        {d && (
          <div className="flex flex-wrap gap-2">
            <Pill state="error" n={count("error")} />
            <Pill state="warn" n={count("warn")} />
            <Pill state="ok" n={count("ok")} />
          </div>
        )}
        <div className="ml-auto flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" checked={problems} onChange={(e) => setProblems(e.target.checked)} />
            {t("sre.problemsOnly")}
          </label>
          {d && <span className="text-xs text-muted-foreground">{fmtDateTime(d.at)}</span>}
          <button type="button" onClick={() => void q.refetch()} className="rounded-md border p-1.5 hover:bg-muted" title={t("sre.refresh")}>
            <RefreshCw className={cn("size-4", q.isFetching && "animate-spin")} />
          </button>
        </div>
      </div>
      {!d && <p className="text-sm text-muted-foreground">{q.error ? (q.error as Error).message : t("common.loading")}</p>}
      {d && (
        <>
          {problems && !shown.length && <p className="rounded-xl border border-dashed p-6 text-sm text-emerald-700 dark:text-emerald-400">{t("sre.allGood")}</p>}
          <div className="grid gap-3 xl:grid-cols-2">
            {GROUPS.map((g) => (
              <Section key={g} id={g} title={t(`sre.group.${g}`)} checks={shown.filter((c) => c.group === g)} org={org} now={now} />
            ))}
          </div>
          {d.platform && (
            <div className="space-y-2 pt-2">
              <h2 className="text-lg font-semibold">{t("sre.platform")}</h2>
              <p className="text-xs text-muted-foreground">{t("sre.platformHint")}</p>
              <PlatformPart p={d.platform} org={org} now={now} />
            </div>
          )}
        </>
      )}
    </div>
  );
}
