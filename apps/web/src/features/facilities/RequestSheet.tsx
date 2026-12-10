import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, Clock, MapPin, Star, Trash2, User } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import {
  CATEGORIES,
  OPEN_STATUSES,
  PIN_HEX,
  PRIORITIES,
  REOPEN_DAYS,
  fCall,
  photoQuery,
  requestQuery,
  uploadPhoto,
  type Overview,
  type Photo,
  type RequestAction,
  type RequestDetail,
  type ServiceRequest,
  type WorkOrder,
  type WorkOrderAction,
} from "@/lib/facilities";
import { fmtDateTime, t } from "@/i18n";
import { CATEGORY_ICON, PRIORITY_TONE, STATUS_TONE, WO_TONE, area, field, fromLocalInput, input, inputBase, label, toLocalInput } from "./ui";

type Run = (fn: () => Promise<unknown>) => Promise<boolean>;

// One service request: what/where, triage, photos, its work orders (each with what its technician can
// do now), the requester's confirmation, comments and the full history.
export function RequestSheet({ org, team, ov, id, onClose }: { org: string; team?: string; ov: Overview; id: string; onClose: () => void }) {
  const queryClient = useQueryClient();
  const q = useQuery(requestQuery(org, team, id));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run: Run = async (fn) => {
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

  const d = q.data;
  const r = d?.request;
  const Icon = r ? CATEGORY_ICON[r.category] : null;
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-x-hidden overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader>
          <SheetTitle className="flex items-start gap-2">
            {Icon && <Icon className="mt-0.5 size-5 shrink-0 text-muted-foreground" />}
            <span className="min-w-0">{r ? r.title : t("facilities.loading")}</span>
          </SheetTitle>
          {r && (
            <SheetDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-mono">{r.code}</span>
              <StatusBadge s={r.status} />
              <span className={PRIORITY_TONE[r.priority]}>{t(`facilities.priority.${r.priority}`)}</span>
              <span>· {t(`facilities.category.${r.category}`)}</span>
              {r.overdue && <span className="font-medium text-red-600">· {t("facilities.overdue")}</span>}
            </SheetDescription>
          )}
        </SheetHeader>
        {q.isError && <p className="px-4 text-sm text-destructive">{(q.error as Error).message}</p>}
        {d && r && (
          <div className="grid gap-5 px-4 pb-8">
            {error && <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
            <About org={org} r={r} />
            {ov.me.manager && OPEN_STATUSES.includes(r.status) && <Triage org={org} team={team} r={r} run={run} busy={busy} />}
            <Photos org={org} team={team} d={d} ov={ov} run={run} />
            <WorkOrders org={org} team={team} d={d} ov={ov} run={run} busy={busy} />
            <RequestActions org={org} team={team} r={r} ov={ov} run={run} busy={busy} />
            <History d={d} />
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

export function StatusBadge({ s }: { s: ServiceRequest["status"] }) {
  return <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_TONE[s]}`}>{t(`facilities.status.${s}`)}</span>;
}

function About({ org, r }: { org: string; r: ServiceRequest }) {
  return (
    <section className="grid gap-2 text-sm">
      {r.description && <p className="whitespace-pre-wrap">{r.description}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">{t("facilities.where")}</dt>
        <dd className="flex flex-wrap items-center gap-1">
          {r.pin && <span className="size-2.5 rounded-full" style={{ background: PIN_HEX[r.pin] }} />}
          {[r.assetName, r.locationText].filter(Boolean).join(" · ") || "—"}
          {r.lat !== null && (
            <Link to="/$org/maps" params={{ org }} className="inline-flex items-center gap-0.5 text-primary underline">
              <MapPin className="size-3" /> {t("facilities.onMap")}
            </Link>
          )}
        </dd>
        <dt className="text-muted-foreground">{t("facilities.reported")}</dt>
        <dd>
          {fmtDateTime(r.createdAt)}
          {r.requester && ` · ${r.requester}`}
        </dd>
        {r.respondBy && (
          <>
            <dt className="text-muted-foreground">{t("facilities.respondBy")}</dt>
            <dd className={r.responseOverdue ? "font-medium text-red-600" : ""}>{r.respondedAt ? `${t("facilities.respondedAt")} ${fmtDateTime(r.respondedAt)}` : fmtDateTime(r.respondBy)}</dd>
          </>
        )}
        {r.resolveBy && (
          <>
            <dt className="text-muted-foreground">{t("facilities.resolveBy")}</dt>
            <dd className={r.overdue ? "font-medium text-red-600" : ""}>{fmtDateTime(r.resolveBy)}</dd>
          </>
        )}
        {r.resolvedAt && (
          <>
            <dt className="text-muted-foreground">{t("facilities.resolvedAt")}</dt>
            <dd>{fmtDateTime(r.resolvedAt)}</dd>
          </>
        )}
        {r.rating !== null && (
          <>
            <dt className="text-muted-foreground">{t("facilities.rating")}</dt>
            <dd>
              {"★".repeat(r.rating)}
              {"☆".repeat(5 - r.rating)}
              {r.feedback && ` · ${r.feedback}`}
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

function Triage({ org, team, r, run, busy }: { org: string; team?: string; r: ServiceRequest; run: Run; busy: boolean }) {
  const [priority, setPriority] = useState(r.priority);
  const [category, setCategory] = useState(r.category);
  const changed = priority !== r.priority || category !== r.category;
  return (
    <section className="grid gap-2 rounded-lg border p-3">
      <h3 className="text-sm font-semibold">{t("facilities.triage.title")}</h3>
      <div className="grid grid-cols-2 gap-2">
        <label className={field}>
          <span className={label}>{t("facilities.triage.priority")}</span>
          <select className={input} value={priority} onChange={(e) => setPriority(e.target.value as typeof priority)}>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {t(`facilities.priority.${p}`)}
              </option>
            ))}
          </select>
        </label>
        <label className={field}>
          <span className={label}>{t("facilities.triage.category")}</span>
          <select className={input} value={category} onChange={(e) => setCategory(e.target.value as typeof category)}>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {t(`facilities.category.${c}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{t("facilities.triage.help")}</p>
        <Button size="sm" disabled={busy || (!changed && !!r.respondedAt)} onClick={() => void run(() => fCall(org, team, "PATCH", `/requests/${r.id}`, { priority, category }))}>
          {r.respondedAt ? t("common.save") : t("facilities.triage.accept")}
        </Button>
      </div>
    </section>
  );
}

function Photos({ org, team, d, ov, run }: { org: string; team?: string; d: RequestDetail; ov: Overview; run: Run }) {
  const r = d.request;
  const staff = ov.me.manager || ov.me.technician;
  const canAdd = staff || (r.mine && OPEN_STATUSES.includes(r.status));
  const [stage, setStage] = useState<Photo["stage"]>(staff ? "before" : "report");
  if (!d.photos.length && !canAdd) return null;
  return (
    <section className="grid gap-2">
      <h3 className="text-sm font-semibold">{t("facilities.photos.title")}</h3>
      {d.photos.length > 0 && (
        <div className="grid grid-cols-3 gap-2">
          {d.photos.map((p) => (
            <figure key={p.id} className="group relative overflow-hidden rounded-lg border bg-muted">
              <PhotoImg url={p.url} alt={t(`facilities.photos.${p.stage}`)} />
              <figcaption className="absolute inset-x-0 bottom-0 bg-black/55 px-1.5 py-0.5 text-[10px] text-white">{t(`facilities.photos.${p.stage}`)}</figcaption>
              {p.canDelete && (
                <button
                  type="button"
                  aria-label={t("common.remove")}
                  onClick={() => confirm(t("facilities.photos.removeConfirm")) && void run(() => fCall(org, team, "DELETE", `/photos/${p.id}`))}
                  className="absolute right-1 top-1 rounded-full bg-black/60 p-1 text-white opacity-0 transition group-hover:opacity-100 focus:opacity-100"
                >
                  <Trash2 className="size-3" />
                </button>
              )}
            </figure>
          ))}
        </div>
      )}
      {canAdd && (
        <div className="flex flex-wrap items-center gap-2">
          {staff && (
            <select className={`${inputBase} w-auto`} value={stage} onChange={(e) => setStage(e.target.value as Photo["stage"])} aria-label={t("facilities.photos.stage")}>
              {(["report", "before", "after"] as const).map((s) => (
                <option key={s} value={s}>
                  {t(`facilities.photos.${s}`)}
                </option>
              ))}
            </select>
          )}
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm hover:bg-accent">
            <Camera className="size-4" /> {t("facilities.photos.add")}
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              capture="environment"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void run(() => uploadPhoto(org, team, r.id, f, staff ? stage : "report"));
              }}
            />
          </label>
        </div>
      )}
    </section>
  );
}

function PhotoImg({ url, alt }: { url: string; alt: string }) {
  const q = useQuery(photoQuery(url));
  if (!q.data) return <div className="aspect-square w-full animate-pulse bg-muted" />;
  return (
    <a href={q.data} target="_blank" rel="noreferrer">
      <img src={q.data} alt={alt} className="aspect-square w-full object-cover" />
    </a>
  );
}

function WorkOrders({ org, team, d, ov, run, busy }: { org: string; team?: string; d: RequestDetail; ov: Overview; run: Run; busy: boolean }) {
  const r = d.request;
  const [adding, setAdding] = useState(false);
  const canAdd = ov.me.manager && OPEN_STATUSES.includes(r.status);
  if (!d.workOrders.length && !canAdd) return null;
  return (
    <section className="grid gap-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">{t("facilities.wo.title")}</h3>
        {canAdd && !adding && (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            {t("facilities.wo.new")}
          </Button>
        )}
      </div>
      {adding && <NewWorkOrder org={org} team={team} r={r} ov={ov} run={run} busy={busy} onDone={() => setAdding(false)} />}
      {d.workOrders.map((w) => (
        <WorkOrderCard key={w.id} org={org} team={team} w={w} ov={ov} run={run} busy={busy} />
      ))}
    </section>
  );
}

function NewWorkOrder({ org, team, r, ov, run, busy, onDone }: { org: string; team?: string; r: ServiceRequest; ov: Overview; run: Run; busy: boolean; onDone: () => void }) {
  const [title, setTitle] = useState(r.title);
  const [instructions, setInstructions] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [dueAt, setDueAt] = useState(toLocalInput(r.resolveBy));
  const [scheduledFor, setScheduledFor] = useState("");
  return (
    <form
      className="grid gap-2 rounded-lg border bg-muted/30 p-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => fCall(org, team, "POST", `/requests/${r.id}/work-orders`, { title, instructions, assigneeId: assigneeId || null, dueAt: fromLocalInput(dueAt), scheduledFor: fromLocalInput(scheduledFor) }))) onDone();
      }}
    >
      <label className={field}>
        <span className={label}>{t("facilities.wo.titleField")}</span>
        <input className={input} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className={field}>
        <span className={label}>{t("facilities.wo.instructions")}</span>
        <textarea className={area} value={instructions} maxLength={5000} onChange={(e) => setInstructions(e.target.value)} placeholder={t("facilities.wo.instructionsPlaceholder")} />
      </label>
      <div className="grid gap-2 sm:grid-cols-3">
        <label className={field}>
          <span className={label}>{t("facilities.wo.assignee")}</span>
          <select className={input} value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
            <option value="">{t("facilities.wo.unassigned")}</option>
            {ov.technicians.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label className={field}>
          <span className={label}>{t("facilities.wo.scheduled")}</span>
          <input type="datetime-local" className={input} value={scheduledFor} onChange={(e) => setScheduledFor(e.target.value)} />
        </label>
        <label className={field}>
          <span className={label}>{t("facilities.wo.due")}</span>
          <input type="datetime-local" className={input} value={dueAt} onChange={(e) => setDueAt(e.target.value)} />
        </label>
      </div>
      {!ov.technicians.length && <p className="text-xs text-amber-700 dark:text-amber-300">{t("facilities.wo.noTechnicians")}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onDone}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || !title.trim()}>
          {t("facilities.wo.create")}
        </Button>
      </div>
    </form>
  );
}

// What a work order offers the viewer now (the API enforces the same: workflow.ts workOrderAction).
function woActions(w: WorkOrder, ov: Overview): WorkOrderAction[] {
  if (w.status === "done" || w.status === "cancelled") return [];
  const doer = ov.me.manager || w.mine;
  const tech = ov.me.technician || ov.me.manager;
  const out: WorkOrderAction[] = [];
  if (!w.assigneeId && tech) out.push("claim");
  if (w.status !== "in_progress" && w.status !== "on_hold" && (doer || (!w.assigneeId && tech))) out.push("start");
  if (w.status === "on_hold" && doer) out.push("resume");
  if (w.status !== "on_hold" && doer) out.push("hold");
  if (doer) out.push("complete");
  if (ov.me.manager) out.push("cancel");
  return out;
}

export function WorkOrderCard({ org, team, w, ov, run, busy, header }: { org: string; team?: string; w: WorkOrder; ov: Overview; run: Run; busy: boolean; header?: React.ReactNode }) {
  const [mode, setMode] = useState<"hold" | "complete" | null>(null);
  const [note, setNote] = useState("");
  const [resolution, setResolution] = useState("");
  const [cause, setCause] = useState("");
  const [labor, setLabor] = useState("");
  const [parts, setParts] = useState("");
  const [after, setAfter] = useState<File | null>(null);
  const acts = woActions(w, ov);
  const act = (action: WorkOrderAction, extra: Record<string, unknown> = {}) => run(() => fCall(org, team, "POST", `/work-orders/${w.id}/actions`, { action, ...extra }));

  return (
    <article className="grid gap-2 rounded-lg border p-3 text-sm">
      {header}
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-muted-foreground">{w.code}</span>
        <span className="min-w-0 flex-1 font-medium">{w.title}</span>
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${WO_TONE[w.status]}`}>{t(`facilities.woStatus.${w.status}`)}</span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <User className="size-3" /> {w.assignee ?? t("facilities.wo.unassigned")}
        </span>
        <span className={PRIORITY_TONE[w.priority]}>{t(`facilities.priority.${w.priority}`)}</span>
        {w.scheduledFor && <span>{t("facilities.wo.scheduled")}: {fmtDateTime(w.scheduledFor)}</span>}
        {w.dueAt && (
          <span className={`inline-flex items-center gap-1 ${w.overdue ? "font-medium text-red-600" : ""}`}>
            <Clock className="size-3" /> {fmtDateTime(w.dueAt)}
          </span>
        )}
      </div>
      {w.instructions && <p className="whitespace-pre-wrap text-xs">{w.instructions}</p>}
      {w.status === "on_hold" && w.holdReason && <p className="rounded bg-orange-500/10 px-2 py-1 text-xs">{t("facilities.wo.onHoldBecause", { reason: w.holdReason })}</p>}
      {w.status === "done" && (
        <div className="grid gap-0.5 rounded bg-emerald-500/10 px-2 py-1 text-xs">
          <span>{w.resolution}</span>
          {w.cause && <span className="text-muted-foreground">{t("facilities.wo.cause")}: {w.cause}</span>}
          {(w.laborMinutes !== null || w.parts) && (
            <span className="text-muted-foreground">
              {w.laborMinutes !== null && `${t("facilities.wo.labor")}: ${w.laborMinutes} min`}
              {w.parts && ` · ${t("facilities.wo.parts")}: ${w.parts}`}
            </span>
          )}
          {w.completedAt && <span className="text-muted-foreground">{fmtDateTime(w.completedAt)}</span>}
        </div>
      )}
      {ov.me.manager && !["done", "cancelled"].includes(w.status) && (
        <label className="flex items-center gap-2 text-xs">
          <span className="text-muted-foreground">{t("facilities.wo.reassign")}</span>
          <select className={`${inputBase} h-8 w-auto`} value={w.assigneeId ?? ""} disabled={busy} onChange={(e) => void run(() => fCall(org, team, "PATCH", `/work-orders/${w.id}`, { assigneeId: e.target.value || null }))}>
            <option value="">{t("facilities.wo.unassigned")}</option>
            {ov.technicians.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {acts.length > 0 && !mode && (
        <div className="flex flex-wrap gap-1.5">
          {acts.map((a) => (
            <Button
              key={a}
              size="sm"
              variant={a === "complete" || a === "start" ? "default" : a === "cancel" ? "ghost" : "outline"}
              disabled={busy}
              onClick={() => {
                if (a === "hold" || a === "complete") setMode(a);
                else if (a !== "cancel" || confirm(t("facilities.wo.cancelConfirm"))) void act(a);
              }}
            >
              {t(`facilities.woAction.${a}`)}
            </Button>
          ))}
        </div>
      )}
      {mode === "hold" && (
        <form
          className="grid gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await act("hold", { note })) {
              setMode(null);
              setNote("");
            }
          }}
        >
          <input className={input} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("facilities.wo.holdPlaceholder")} autoFocus />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setMode(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={busy || !note.trim()}>
              {t("facilities.woAction.hold")}
            </Button>
          </div>
        </form>
      )}
      {mode === "complete" && (
        <form
          className="grid gap-2 rounded-lg bg-muted/40 p-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const ok = await run(async () => {
              if (after) await uploadPhoto(org, team, w.requestId, after, "after", w.id);
              await fCall(org, team, "POST", `/work-orders/${w.id}/actions`, { action: "complete", resolution, cause: cause || null, laborMinutes: labor ? Math.round(Number(labor)) : null, parts: parts || null });
            });
            if (ok) setMode(null);
          }}
        >
          <textarea className={area} value={resolution} onChange={(e) => setResolution(e.target.value)} placeholder={t("facilities.wo.resolutionPlaceholder")} autoFocus />
          <div className="grid gap-2 sm:grid-cols-2">
            <input className={input} value={cause} onChange={(e) => setCause(e.target.value)} placeholder={t("facilities.wo.causePlaceholder")} />
            <input className={input} type="number" min={0} step={5} value={labor} onChange={(e) => setLabor(e.target.value)} placeholder={t("facilities.wo.laborPlaceholder")} />
          </div>
          <input className={input} value={parts} onChange={(e) => setParts(e.target.value)} placeholder={t("facilities.wo.partsPlaceholder")} />
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <Camera className="size-4" /> {after ? after.name : t("facilities.wo.afterPhoto")}
            <input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" className="sr-only" onChange={(e) => setAfter(e.target.files?.[0] ?? null)} />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setMode(null)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={busy || !resolution.trim()}>
              {t("facilities.woAction.complete")}
            </Button>
          </div>
        </form>
      )}
    </article>
  );
}

function RequestActions({ org, team, r, ov, run, busy }: { org: string; team?: string; r: ServiceRequest; ov: Overview; run: Run; busy: boolean }) {
  const [comment, setComment] = useState("");
  const [mode, setMode] = useState<"resolve" | "reopen" | "duplicate" | "confirm" | null>(null);
  const [note, setNote] = useState("");
  const [dup, setDup] = useState("");
  const [rating, setRating] = useState(0);
  const mgr = ov.me.manager;
  const open = OPEN_STATUSES.includes(r.status);
  const done = r.status === "resolved" || r.status === "closed";
  const [openedAt] = useState(() => Date.now());
  const withinReopen = !!r.resolvedAt && openedAt - new Date(r.resolvedAt).getTime() <= REOPEN_DAYS * 86_400_000;
  const act = (action: RequestAction, extra: Record<string, unknown> = {}) => run(() => fCall(org, team, "POST", `/requests/${r.id}/actions`, { action, ...extra }));
  const reset = () => (setMode(null), setNote(""), setDup(""), setRating(0));

  async function markDuplicate() {
    const code = dup.trim().toUpperCase();
    await run(async () => {
      const list = await fCall<{ requests: ServiceRequest[] }>(org, team, "GET", `/requests?status=all&q=${encodeURIComponent(code)}`);
      const orig = list.requests.find((x) => x.code.toUpperCase() === code && x.id !== r.id);
      if (!orig) throw new Error(t("facilities.actions.duplicateNotFound"));
      await fCall(org, team, "POST", `/requests/${r.id}/actions`, { action: "duplicate", duplicateOf: orig.id, note: note || null });
    }).then((ok) => ok && reset());
  }

  return (
    <section className="grid gap-3">
      {r.status === "resolved" && r.mine && (
        <div className="grid gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3">
          <p className="text-sm font-medium">{t("facilities.actions.confirmAsk")}</p>
          {mode !== "confirm" && mode !== "reopen" && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setMode("confirm")}>
                {t("facilities.actions.confirm")}
              </Button>
              {withinReopen && (
                <Button size="sm" variant="outline" onClick={() => setMode("reopen")}>
                  {t("facilities.actions.reopen")}
                </Button>
              )}
            </div>
          )}
          {mode === "confirm" && (
            <form
              className="grid gap-2"
              onSubmit={async (e) => {
                e.preventDefault();
                if (await act("confirm", { rating: rating || null, feedback: note || null })) reset();
              }}
            >
              <div className="flex gap-1" role="radiogroup" aria-label={t("facilities.rating")}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <button key={n} type="button" role="radio" aria-checked={rating === n} aria-label={String(n)} onClick={() => setRating(n)}>
                    <Star className={`size-6 ${n <= rating ? "fill-amber-400 text-amber-400" : "text-muted-foreground"}`} />
                  </button>
                ))}
              </div>
              <input className={input} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("facilities.actions.feedbackPlaceholder")} />
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="outline" onClick={reset}>
                  {t("common.cancel")}
                </Button>
                <Button type="submit" size="sm" disabled={busy}>
                  {t("facilities.actions.confirm")}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}

      {mode === "resolve" || mode === "reopen" || mode === "duplicate" ? (
        <form
          className="grid gap-2 rounded-lg border p-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (mode === "duplicate") return void markDuplicate();
            if (await act(mode, { note })) reset();
          }}
        >
          <p className="text-sm font-medium">{t(`facilities.actions.${mode}`)}</p>
          {mode === "duplicate" && <input className={input} value={dup} onChange={(e) => setDup(e.target.value)} placeholder={t("facilities.actions.duplicatePlaceholder")} autoFocus />}
          <textarea className={area} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t(mode === "reopen" ? "facilities.actions.reopenPlaceholder" : mode === "resolve" ? "facilities.actions.resolvePlaceholder" : "facilities.actions.notePlaceholder")} autoFocus={mode !== "duplicate"} />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="outline" onClick={reset}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={busy || (mode === "duplicate" ? !dup.trim() : mode === "reopen" && !note.trim())}>
              {t(`facilities.actions.${mode}`)}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {mgr && open && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setMode("resolve")}>
              {t("facilities.actions.resolve")}
            </Button>
          )}
          {mgr && r.status === "resolved" && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void act("close")}>
              {t("facilities.actions.close")}
            </Button>
          )}
          {done && !(r.mine && r.status === "resolved") && (mgr || (r.mine && withinReopen)) && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setMode("reopen")}>
              {t("facilities.actions.reopen")}
            </Button>
          )}
          {mgr && open && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setMode("duplicate")}>
              {t("facilities.actions.duplicate")}
            </Button>
          )}
          {open && (mgr || (r.mine && r.status === "new")) && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => confirm(t("facilities.actions.cancelConfirm")) && void act("cancel")}>
              {t("facilities.actions.cancel")}
            </Button>
          )}
        </div>
      )}

      <form
        className="flex gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await act("comment", { note: comment })) setComment("");
        }}
      >
        <input className={input} value={comment} maxLength={5000} onChange={(e) => setComment(e.target.value)} placeholder={t("facilities.actions.commentPlaceholder")} aria-label={t("facilities.actions.comment")} />
        <Button type="submit" size="sm" variant="secondary" disabled={busy || !comment.trim()}>
          {t("facilities.actions.comment")}
        </Button>
      </form>
    </section>
  );
}

function eventText(e: RequestDetail["events"][number]): string {
  const key = `facilities.event.${e.kind}`;
  const known = t(key as never);
  const base = known === key ? e.kind : known;
  // Only the generic kinds need the new state spelled out ("Resolved → Resolved" says nothing).
  const st = e.to && (e.kind === "status" || e.kind === "wo_status") ? ` → ${e.kind === "wo_status" ? t(`facilities.woStatus.${e.to}` as never) : t(`facilities.status.${e.to}` as never)}` : "";
  return `${base}${st}`;
}

function History({ d }: { d: RequestDetail }) {
  return (
    <section className="grid gap-2">
      <h3 className="text-sm font-semibold">{t("facilities.history")}</h3>
      <ol className="grid gap-2 border-l pl-3 text-xs">
        {[...d.events].reverse().map((e) => (
          <li key={e.id} className="relative">
            <span className="absolute -left-[17px] top-1 size-2 rounded-full bg-muted-foreground/50" />
            <div className="flex flex-wrap gap-x-2">
              <span className="font-medium">{eventText(e)}</span>
              <span className="text-muted-foreground">
                {fmtDateTime(e.at)}
                {e.by && ` · ${e.by}`}
              </span>
            </div>
            {e.note && <p className="whitespace-pre-wrap text-muted-foreground">{e.kind === "photo" ? t(`facilities.photos.${e.note}` as never) : e.note}</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}
