import { useMemo, useState, type MouseEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarPlus, Check, ChevronLeft, ChevronRight, Repeat, X } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { addDays, ApiError, bCall, bookingsQuery, descendants, pathTo, startOfDay, type Booking, type Overview, type Place } from "@/lib/buildings";
import { fmtDate, fmtTime, t } from "@/i18n";
import { bookable, dateInput, parseDate, timeInput, useNow } from "./helpers";

// The room schedule (DECISIONS.md D42). Anyone who may open the app books a room whose mode is
// "open" (confirmed at once) or requests one in "approval" mode; the building's managers (manager
// teams with the "bookings" or "admin" role, and org admins) approve, book weekly and cancel.
const FIRST_HOUR = 7;
const LAST_HOUR = 23;
const SPAN = LAST_HOUR - FIRST_HOUR;
const input = "h-9 w-full rounded-md border bg-background px-3 text-sm";
const label = "mb-1 block text-xs font-medium text-muted-foreground";
const hm = (d: string | Date) => fmtTime(d, { hour: "2-digit", minute: "2-digit" });
type Draft = { spaceId?: string; start?: Date };

export function ScheduleTab({ org, ov, day, setDay, open }: { org: string; ov: Overview; day: Date; setDay: (d: Date) => void; open: (spaceId: string) => void }) {
  // where to look: a building, or a site (its outdoor spaces: a soccer field, a court)
  const buildings = ov.places.filter((s) => s.kind === "building" || (s.kind === "site" && descendants(ov.places, s.id).some((d) => d.kind === "area" && bookable(d))));
  const [building, setBuilding] = useState<string>(buildings[0]?.id ?? "");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [detail, setDetail] = useState<Booking | null>(null);
  const now = useNow();
  const { data: list } = useQuery(bookingsQuery(org, day, addDays(day, 1)));
  const sel = ov.places.find((s) => s.id === building);
  // a site lists only its outdoor spaces (its buildings have their own entry)
  const rooms = (building ? descendants(ov.places, building) : ov.places).filter((r) => bookable(r) && (sel?.kind !== "site" || r.kind === "area"));
  // Group by floor (rooms straight under the building go first).
  const groups = useMemo(() => {
    const out = new Map<string, { title: string; rooms: Place[] }>();
    for (const r of rooms) {
      const parent = ov.places.find((s) => s.id === r.parentId);
      const key = parent?.kind === "floor" ? parent.id : "_";
      if (!out.has(key))
        out.set(key, {
          title: parent?.kind === "floor" ? parent.name : "",
          rooms: [],
        });
      out.get(key)!.rooms.push(r);
    }
    return [...out.values()];
  }, [rooms, ov.places]);
  const isToday = startOfDay(new Date(now)).getTime() === day.getTime();
  const nowPct = ((now - day.getTime()) / 3_600_000 - FIRST_HOUR) / SPAN;

  const clickRow = (e: MouseEvent<HTMLDivElement>, spaceId: string) => {
    const r = e.currentTarget.getBoundingClientRect();
    const h = FIRST_HOUR + ((e.clientX - r.left) / r.width) * SPAN;
    const start = new Date(day.getTime() + Math.floor(h * 2) * 30 * 60_000);
    setDraft({ spaceId, start });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center rounded-md border bg-card">
          <button type="button" onClick={() => setDay(addDays(day, -1))} aria-label={t("buildings.sched.prevDay")} className="p-2 hover:bg-muted">
            <ChevronLeft className="size-4" />
          </button>
          <input
            type="date"
            value={dateInput(day)}
            onChange={(e) => parseDate(e.target.value) && setDay(parseDate(e.target.value)!)}
            className="h-9 bg-transparent px-1 text-sm"
            aria-label={t("buildings.sched.day")}
          />
          <button type="button" onClick={() => setDay(addDays(day, 1))} aria-label={t("buildings.sched.nextDay")} className="p-2 hover:bg-muted">
            <ChevronRight className="size-4" />
          </button>
        </div>
        {!isToday && (
          <button type="button" onClick={() => setDay(startOfDay(new Date()))} className="rounded-md border bg-card px-3 py-2 text-sm hover:bg-muted">
            {t("buildings.sched.today")}
          </button>
        )}
        <span className="text-sm font-medium capitalize">{fmtDate(day, { weekday: "long", day: "numeric", month: "long" })}</span>
        <span className="flex-1" />
        {buildings.length > 1 && (
          <select value={building} onChange={(e) => setBuilding(e.target.value)} className={`${input} w-auto`} aria-label={t("buildings.kind.building")}>
            {buildings.map((b) => (
              <option key={b.id} value={b.id}>
                {b.kind === "site" ? `${b.name} · ${t("buildings.kind.area")}` : b.name}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          onClick={() => setDraft({})}
          disabled={!rooms.length}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          <CalendarPlus className="size-4" /> {t("buildings.sched.book")}
        </button>
      </div>

      {!rooms.length ? (
        <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{t("buildings.sched.noRooms")}</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
          <div className="min-w-[760px]">
            <div className="flex border-b text-[11px] text-muted-foreground">
              <div className="w-40 shrink-0 px-3 py-1.5">{t("buildings.sched.room")}</div>
              <div className="relative h-7 flex-1">
                {Array.from({ length: SPAN }, (_, i) => (
                  <span key={i} className="absolute top-1.5 -translate-x-1/2 tabular-nums" style={{ left: `${(i / SPAN) * 100}%` }}>
                    {i > 0 ? `${FIRST_HOUR + i}h` : ""}
                  </span>
                ))}
              </div>
            </div>
            {groups.map((g) => (
              <div key={g.title || "_"}>
                {g.title && <div className="border-b bg-muted/40 px-3 py-1 text-xs font-semibold text-muted-foreground">{g.title}</div>}
                {g.rooms.map((r) => (
                  <div key={r.id} className="flex border-b last:border-0">
                    <button type="button" onClick={() => open(r.id)} className="w-40 shrink-0 truncate px-3 py-2 text-left text-sm hover:underline" title={r.name}>
                      {r.name}
                      <span className="block text-[11px] text-muted-foreground">
                        {[
                          r.capacity ? t("buildings.capacityN", { n: r.capacity }) : null,
                          r.booking === "approval" ? t("buildings.sched.modes.approval") : r.booking === "off" ? t("buildings.sched.modes.off") : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </button>
                    <div className="relative min-h-12 flex-1 cursor-copy" onClick={(e) => clickRow(e, r.id)} role="presentation">
                      {Array.from({ length: SPAN }, (_, i) => (
                        <span key={i} className="pointer-events-none absolute inset-y-0 border-l border-dashed border-border/60" style={{ left: `${(i / SPAN) * 100}%` }} />
                      ))}
                      {(list ?? [])
                        .filter((b) => b.spaceId === r.id)
                        .map((b) => {
                          const s = Math.max(0, (Date.parse(b.startsAt) - day.getTime()) / 3_600_000 - FIRST_HOUR) / SPAN;
                          const e = Math.min(SPAN, (Date.parse(b.endsAt) - day.getTime()) / 3_600_000 - FIRST_HOUR) / SPAN;
                          if (e <= 0 || s >= 1) return null;
                          return (
                            <button
                              key={b.id}
                              type="button"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                setDetail(b);
                              }}
                              title={`${b.title} · ${hm(b.startsAt)}–${hm(b.endsAt)}`}
                              className={`absolute inset-y-1 overflow-hidden rounded-md px-1.5 text-left text-xs leading-tight ${
                                b.status === "pending"
                                  ? "border border-dashed border-amber-500 bg-amber-100/70 text-amber-900 dark:bg-amber-500/15 dark:text-amber-200"
                                  : b.mine
                                    ? "bg-primary text-primary-foreground"
                                    : "bg-sky-600/85 text-white"
                              }`}
                              style={{
                                left: `${s * 100}%`,
                                width: `calc(${(e - s) * 100}% - 2px)`,
                              }}
                            >
                              <span className="block truncate font-medium">{b.title}</span>
                              <span className="block truncate opacity-80">
                                {hm(b.startsAt)}–{hm(b.endsAt)}
                              </span>
                            </button>
                          );
                        })}
                      {isToday && nowPct > 0 && nowPct < 1 && <span className="pointer-events-none absolute inset-y-0 w-0.5 bg-red-500" style={{ left: `${nowPct * 100}%` }} />}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {ov.manager.bookings && <Pending org={org} ov={ov} now={now} onOpen={setDetail} />}
        <Mine org={org} ov={ov} now={now} onOpen={setDetail} />
      </div>

      {draft && <BookingSheet org={org} ov={ov} draft={draft} onClose={() => setDraft(null)} />}
      {detail && <BookingDetail org={org} ov={ov} b={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

function roomLabel(ov: Overview, id: string) {
  const p = pathTo(ov.places, id);
  return {
    name: p.at(-1)?.name ?? "?",
    where: p
      .slice(0, -1)
      .map((x) => x.name)
      .join(" › "),
  };
}

function BookingRow({ ov, b, onOpen, actions }: { ov: Overview; b: Booking; onOpen: (b: Booking) => void; actions?: React.ReactNode }) {
  const r = roomLabel(ov, b.spaceId);
  return (
    <li className="flex items-center gap-3 border-b px-3 py-2 text-sm last:border-0">
      <button type="button" onClick={() => onOpen(b)} className="min-w-0 flex-1 text-left">
        <span className="flex items-center gap-1 truncate font-medium">
          {b.seriesId && <Repeat className="size-3.5 shrink-0 text-muted-foreground" />}
          {b.title}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          {r.name} ·{" "}
          {fmtDate(b.startsAt, {
            weekday: "short",
            day: "2-digit",
            month: "2-digit",
          })}{" "}
          {hm(b.startsAt)}–{hm(b.endsAt)}
          {b.by && ` · ${b.by}`}
        </span>
      </button>
      {b.status === "pending" && !actions && (
        <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] text-amber-800 dark:bg-amber-500/15 dark:text-amber-300">{t("buildings.sched.pending")}</span>
      )}
      {actions}
    </li>
  );
}

function useBookingActions(org: string) {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: ["buildings", org, "bookings"] });
  const decide = useMutation({
    mutationFn: (v: { b: Booking; status: "confirmed" | "rejected" }) => bCall(org, "PATCH", `/bookings/${v.b.id}${v.b.seriesId ? "?series=true" : ""}`, { status: v.status }),
    onSuccess: done,
  });
  const cancel = useMutation({
    mutationFn: (v: { b: Booking; series: boolean }) => bCall(org, "DELETE", `/bookings/${v.b.id}${v.series ? "?series=true" : ""}`),
    onSuccess: done,
  });
  return { decide, cancel };
}

function Pending({ org, ov, now, onOpen }: { org: string; ov: Overview; now: number; onOpen: (b: Booking) => void }) {
  const from = startOfDay(new Date(now));
  const { data } = useQuery(bookingsQuery(org, from, addDays(from, 62), { pending: true }));
  const { decide } = useBookingActions(org);
  // One row per weekly series (approving it approves every repeat).
  const rows = (data ?? []).filter((b, i, all) => b.canDecide && (!b.seriesId || all.findIndex((x) => x.seriesId === b.seriesId) === i));
  return (
    <section className="rounded-xl border bg-card shadow-xs">
      <h3 className="border-b px-3 py-2 text-sm font-semibold">
        {t("buildings.sched.waiting")} <span className="font-normal text-muted-foreground">({rows.length})</span>
      </h3>
      {decide.error && <p className="px-3 pt-2 text-sm text-destructive">{decide.error.message}</p>}
      <ul>
        {rows.map((b) => (
          <BookingRow
            key={b.id}
            ov={ov}
            b={b}
            onOpen={onOpen}
            actions={
              <span className="flex shrink-0 gap-1">
                <button
                  type="button"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ b, status: "confirmed" })}
                  title={t("buildings.sched.approve")}
                  aria-label={t("buildings.sched.approve")}
                  className="rounded-md border p-1.5 text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-500/10"
                >
                  <Check className="size-4" />
                </button>
                <button
                  type="button"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ b, status: "rejected" })}
                  title={t("buildings.sched.reject")}
                  aria-label={t("buildings.sched.reject")}
                  className="rounded-md border p-1.5 text-destructive hover:bg-destructive/10"
                >
                  <X className="size-4" />
                </button>
              </span>
            }
          />
        ))}
        {!rows.length && <li className="px-3 py-3 text-sm text-muted-foreground">{t("buildings.sched.noneWaiting")}</li>}
      </ul>
    </section>
  );
}

function Mine({ org, ov, now, onOpen }: { org: string; ov: Overview; now: number; onOpen: (b: Booking) => void }) {
  const from = startOfDay(new Date(now));
  const { data } = useQuery(bookingsQuery(org, from, addDays(from, 62), { mine: true }));
  const rows = (data ?? []).filter((b) => Date.parse(b.endsAt) > now).slice(0, 20);
  return (
    <section className="rounded-xl border bg-card shadow-xs">
      <h3 className="border-b px-3 py-2 text-sm font-semibold">{t("buildings.sched.mine")}</h3>
      <ul>
        {rows.map((b) => (
          <BookingRow key={b.id} ov={ov} b={b} onOpen={onOpen} />
        ))}
        {!rows.length && <li className="px-3 py-3 text-sm text-muted-foreground">{t("buildings.sched.noneMine")}</li>}
      </ul>
    </section>
  );
}

// The next days of one room, on the room's page.
export function RoomAgenda({ org, ov, room, list }: { org: string; ov: Overview; room: Place; list: Booking[] | undefined }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [detail, setDetail] = useState<Booking | null>(null);
  const now = useNow();
  if (!bookable(room) && !(list ?? []).length) return null;
  const upcoming = (list ?? []).filter((b) => Date.parse(b.endsAt) > now);
  const days = [...new Set(upcoming.map((b) => dateInput(new Date(b.startsAt))))];
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">{t("buildings.sched.agenda")}</h3>
        <span className="flex items-center gap-2 text-xs text-muted-foreground">
          {t(`buildings.sched.modeShort.${room.booking}`)}
          {bookable(room) && (
            <button type="button" onClick={() => setDraft({ spaceId: room.id })} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-sm text-foreground hover:bg-muted">
              <CalendarPlus className="size-3.5" /> {t("buildings.sched.bookThis")}
            </button>
          )}
        </span>
      </div>
      {upcoming.length ? (
        <div className="rounded-xl border bg-card shadow-xs">
          {days.map((d) => (
            <div key={d} className="border-b last:border-0">
              <div className="bg-muted/40 px-3 py-1 text-xs font-semibold capitalize text-muted-foreground">
                {fmtDate(parseDate(d)!, {
                  weekday: "long",
                  day: "numeric",
                  month: "short",
                })}
              </div>
              <ul>
                {upcoming
                  .filter((b) => dateInput(new Date(b.startsAt)) === d)
                  .map((b) => (
                    <BookingRow key={b.id} ov={ov} b={b} onOpen={setDetail} />
                  ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{t("buildings.sched.freeWeek")}</p>
      )}
      {draft && <BookingSheet org={org} ov={ov} draft={draft} onClose={() => setDraft(null)} />}
      {detail && <BookingDetail org={org} ov={ov} b={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

function BookingSheet({ org, ov, draft, onClose }: { org: string; ov: Overview; draft: Draft; onClose: () => void }) {
  const qc = useQueryClient();
  const rooms = ov.places.filter(bookable).sort((a, b) => roomLabel(ov, a.id).where.localeCompare(roomLabel(ov, b.id).where) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const [start] = useState(() => {
    if (draft.start) return draft.start;
    const d = new Date();
    d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
    return d;
  });
  const [f, setF] = useState({
    spaceId: draft.spaceId ?? rooms[0]?.id ?? "",
    title: "",
    notes: "",
    date: dateInput(start),
    from: timeInput(start),
    to: timeInput(new Date(start.getTime() + 60 * 60_000)),
    repeat: 0,
  });
  const room = ov.places.find((s) => s.id === f.spaceId);
  const mgr = !!room?.canManageBookings;
  const [conflicts, setConflicts] = useState<{ title: string; startsAt: string; endsAt: string }[]>([]);
  const save = useMutation({
    mutationFn: async () => {
      setConflicts([]);
      const startsAt = new Date(`${f.date}T${f.from}`),
        endsAt = new Date(`${f.date}T${f.to}`);
      try {
        return await bCall<{ status: string }>(org, "POST", "/bookings", {
          spaceId: f.spaceId,
          title: f.title,
          notes: f.notes || null,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          repeatWeeks: mgr && f.repeat ? f.repeat : undefined,
        });
      } catch (e) {
        // A 409 names the bookings in the way; list them under the form.
        if (e instanceof ApiError) setConflicts((e.body as { conflicts?: typeof conflicts } | null)?.conflicts ?? []);
        throw e;
      }
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["buildings", org, "bookings"] });
      onClose();
    },
  });
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("buildings.sched.book")}</SheetTitle>
          <SheetDescription>{room ? t(`buildings.sched.modeHelp.${mgr ? "manager" : room.booking}`) : ""}</SheetDescription>
        </SheetHeader>
        <form
          className="flex flex-col gap-3 p-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <label>
            <span className={label}>{t("buildings.sched.room")}</span>
            <select required value={f.spaceId} onChange={(e) => setF({ ...f, spaceId: e.target.value })} className={input}>
              {rooms.map((r) => {
                const l = roomLabel(ov, r.id);
                return (
                  <option key={r.id} value={r.id}>
                    {l.name} — {l.where}
                  </option>
                );
              })}
            </select>
          </label>
          <label>
            <span className={label}>{t("buildings.sched.what")}</span>
            <input required autoFocus maxLength={120} value={f.title} placeholder={t("buildings.sched.whatPlaceholder")} onChange={(e) => setF({ ...f, title: e.target.value })} className={input} />
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="col-span-3 sm:col-span-1">
              <span className={label}>{t("buildings.sched.day")}</span>
              <input required type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} className={input} />
            </label>
            <label>
              <span className={label}>{t("buildings.sched.from")}</span>
              <input required type="time" step={900} value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} className={input} />
            </label>
            <label>
              <span className={label}>{t("buildings.sched.to")}</span>
              <input required type="time" step={900} value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} className={input} />
            </label>
          </div>
          {mgr && (
            <label>
              <span className={label}>{t("buildings.sched.repeat")}</span>
              <select value={f.repeat} onChange={(e) => setF({ ...f, repeat: Number(e.target.value) })} className={input}>
                <option value={0}>{t("buildings.sched.once")}</option>
                {[3, 7, 11, 15, 19, 29].map((n) => (
                  <option key={n} value={n}>
                    {t("buildings.sched.weeksN", { n: n + 1 })}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            <span className={label}>{t("buildings.sched.notes")}</span>
            <textarea rows={3} maxLength={2000} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} className="w-full rounded-md border bg-background px-3 py-2 text-sm" />
          </label>
          {save.error && <p className="text-sm text-destructive">{save.error.message}</p>}
          {conflicts.length > 0 && (
            <ul className="rounded-md border border-destructive/40 p-2 text-xs">
              {conflicts.map((c, i) => (
                <li key={i}>
                  {c.title} · {fmtDate(c.startsAt, { day: "2-digit", month: "2-digit" })} {hm(c.startsAt)}–{hm(c.endsAt)}
                </li>
              ))}
            </ul>
          )}
          <div className="mt-1 flex justify-end">
            <button type="submit" disabled={save.isPending || !f.spaceId} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
              {mgr || room?.booking === "open" ? t("buildings.sched.confirm") : t("buildings.sched.request")}
            </button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}

function BookingDetail({ org, ov, b, onClose }: { org: string; ov: Overview; b: Booking; onClose: () => void }) {
  const { decide, cancel } = useBookingActions(org);
  const r = roomLabel(ov, b.spaceId);
  const err = decide.error ?? cancel.error;
  const close = <T,>(p: Promise<T>) => void p.then(onClose, () => {});
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{b.title}</SheetTitle>
          <SheetDescription>
            {r.name} · {r.where}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-3 p-4 text-sm">
          <p className="capitalize">
            {fmtDate(b.startsAt, {
              weekday: "long",
              day: "numeric",
              month: "long",
            })}
            , {hm(b.startsAt)}–{hm(b.endsAt)}
          </p>
          <p className="flex flex-wrap gap-2">
            <span
              className={`rounded-full px-2 py-0.5 text-xs ${b.status === "pending" ? "bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300" : "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300"}`}
            >
              {t(`buildings.sched.${b.status}`)}
            </span>
            {b.seriesId && (
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs">
                <Repeat className="size-3" /> {t("buildings.sched.weekly")}
              </span>
            )}
          </p>
          {b.by && <p className="text-muted-foreground">{t("buildings.sched.bookedBy", { name: b.by })}</p>}
          {b.notes && <p className="whitespace-pre-wrap rounded-md bg-muted/50 p-2">{b.notes}</p>}
          {err && <p className="text-destructive">{err.message}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            {b.canDecide && (
              <>
                <button type="button" onClick={() => close(decide.mutateAsync({ b, status: "confirmed" }))} className="rounded-md bg-primary px-3 py-2 font-medium text-primary-foreground">
                  {b.seriesId ? t("buildings.sched.approveSeries") : t("buildings.sched.approve")}
                </button>
                <button type="button" onClick={() => close(decide.mutateAsync({ b, status: "rejected" }))} className="rounded-md border px-3 py-2 hover:bg-muted">
                  {t("buildings.sched.reject")}
                </button>
              </>
            )}
            {b.canCancel && (
              <button
                type="button"
                onClick={() => confirm(t("buildings.sched.confirmCancel")) && close(cancel.mutateAsync({ b, series: false }))}
                className="rounded-md px-3 py-2 text-destructive hover:bg-destructive/10"
              >
                {t("buildings.sched.cancel")}
              </button>
            )}
            {b.canCancel && b.seriesId && (
              <button
                type="button"
                onClick={() => confirm(t("buildings.sched.confirmCancelSeries")) && close(cancel.mutateAsync({ b, series: true }))}
                className="rounded-md px-3 py-2 text-destructive hover:bg-destructive/10"
              >
                {t("buildings.sched.cancelSeries")}
              </button>
            )}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
