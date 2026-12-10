import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Check, Copy, KeyRound, Monitor, Plus, Search, Trash2, Users } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { bCall, computerQuery, pathTo, pcState, softwareSearchQuery, type Booking, type Computer, type Live, type Overview, type PcState, type SearchResult, type Place } from "@/lib/buildings";
import { fmtDateTime, t } from "@/i18n";
import { PC_DOT, roomNow } from "./helpers";

// "Where can I use MATLAB?" (DECISIONS.md D42): the software search, each room's PCs, and one PC's
// details. A PC's "in use" comes from the agent (tools/pc-agent); without one it's unknown.
const input = "h-9 w-full rounded-md border bg-background px-3 text-sm";
const label = "mb-1 block text-xs font-medium text-muted-foreground";
export function SoftwareSearch({ org, ov, live, q, setQ, open }: { org: string; ov: Overview; live: Live | undefined; q: string; setQ: (q: string) => void; open: (spaceId: string) => void }) {
  const [text, setText] = useState(q);
  useEffect(() => {
    const h = setTimeout(() => text !== q && setQ(text), 250);
    return () => clearTimeout(h);
  }, [text, q, setQ]);
  const { data, isFetching } = useQuery(softwareSearchQuery(org, q));
  const results = data?.results ?? [];
  return (
    <div className="flex flex-col gap-4">
      <label className="relative block">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t("buildings.sw.placeholder")}
          aria-label={t("buildings.sw.search")}
          className="h-12 w-full rounded-xl border bg-card pr-4 pl-11 text-base shadow-xs"
        />
      </label>
      {q.trim().length < 2 ? (
        <p className="text-sm text-muted-foreground">{t("buildings.sw.hint")}</p>
      ) : !results.length ? (
        <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">{isFetching ? "…" : t("buildings.sw.noResults", { q })}</p>
      ) : (
        results.map((r) => <Result key={r.name} r={r} ov={ov} live={live} open={open} />)
      )}
    </div>
  );
}

function Result({ r, ov, live, open }: { r: SearchResult; ov: Overview; live: Live | undefined; open: (id: string) => void }) {
  const rooms = r.rooms
    .map((room) => {
      const free = room.computers.filter((c) => pcState(c) === "free").length;
      return {
        ...room,
        free,
        now: roomNow(ov, live, room.spaceId, room.booking),
      };
    })
    // Rooms with a free PC and no class now first, then free rooms, then the most free PCs.
    .sort((a, b) => Number(!(a.free > 0 && !a.now.busy)) - Number(!(b.free > 0 && !b.now.busy)) || Number(a.now.busy) - Number(b.now.busy) || b.free - a.free);
  return (
    <section className="rounded-xl border bg-card shadow-xs">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b px-4 py-3">
        <h3 className="font-semibold">{r.name}</h3>
        <span className="text-xs text-muted-foreground">
          {t(r.rooms.length === 1 ? "buildings.sw.pcsInRoom" : "buildings.sw.pcsInRooms", { pcs: r.pcs, rooms: r.rooms.length })}
          {r.versions.length > 0 && ` · ${r.versions.slice(0, 4).join(", ")}`}
        </span>
      </header>
      <ul>
        {rooms.map((room) => {
          const path = pathTo(ov.places, room.spaceId);
          return (
            <li key={room.spaceId} className="flex flex-col gap-2 border-b px-4 py-3 last:border-0 sm:flex-row sm:items-center">
              <button type="button" onClick={() => open(room.spaceId)} className="min-w-0 flex-1 text-left">
                <span className="block truncate font-medium hover:underline">{path.at(-1)?.name ?? "?"}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {path
                    .slice(0, -1)
                    .map((p) => p.name)
                    .join(" › ")}
                </span>
              </button>
              <span className={`inline-flex items-center gap-1 text-xs ${room.now.busy ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"}`}>
                {room.booking ? <CalendarClock className="size-3.5" /> : <Users className="size-3.5" />} {room.now.text}
              </span>
              <span
                className="flex flex-wrap items-center gap-1 sm:w-56 sm:justify-end"
                title={t("buildings.sw.freeOf", {
                  free: room.free,
                  n: room.computers.length,
                })}
              >
                {room.computers.slice(0, 24).map((c) => (
                  <span key={c.id} title={`${c.name}: ${t(`buildings.pc.state.${pcState(c)}`)}`} className={`size-2.5 rounded-full ${PC_DOT[pcState(c)]}`} />
                ))}
                <span className="ml-1 text-xs tabular-nums text-muted-foreground">
                  {t("buildings.sw.freeOf", {
                    free: room.free,
                    n: room.computers.length,
                  })}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// The PCs of one room, on the room's page.
export function RoomComputers({ org, ov, room, computers, booking, live }: { org: string; ov: Overview; room: Place; computers: Computer[]; booking: Booking | undefined; live: Live | undefined }) {
  const [open, setOpen] = useState<string | "new" | null>(null);
  const mine = computers.filter((c) => c.spaceId === room.id).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!mine.length && !room.canEdit) return null;
  const count = (s: PcState) => mine.filter((c) => pcState(c) === s).length;
  const now = roomNow(ov, live, room.id, booking ? { title: booking.title, endsAt: booking.endsAt } : null);
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          {t("buildings.pc.title")} <span className="font-normal normal-case">({mine.length})</span>
        </h3>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          {mine.length > 0 && (
            <span>
              {t("buildings.pc.summary", {
                free: count("free"),
                inUse: count("inUse"),
                unknown: count("offline") + count("unknown"),
              })}
            </span>
          )}
          <span className={now.busy ? "text-amber-600 dark:text-amber-400" : ""}>{now.text}</span>
          {room.canEdit && (
            <button type="button" onClick={() => setOpen("new")} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-sm text-foreground hover:bg-muted">
              <Plus className="size-3.5" /> {t("buildings.pc.add")}
            </button>
          )}
        </div>
      </div>
      {mine.length ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-6">
          {mine.map((c) => {
            const s = pcState(c);
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => setOpen(c.id)}
                className="flex items-center gap-2 rounded-lg border bg-card px-3 py-2 text-left shadow-xs hover:border-primary/40 hover:bg-accent/40"
              >
                <Monitor className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{c.name}</span>
                  <span className="flex items-center gap-1 text-xs text-muted-foreground">
                    <span className={`size-2 rounded-full ${PC_DOT[s]}`} /> {t(`buildings.pc.state.${s}`)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">{t("buildings.pc.none")}</p>
      )}
      {open && <ComputerSheet org={org} room={room} id={open === "new" ? null : open} others={mine.filter((c) => c.id !== open)} onClose={() => setOpen(null)} />}
    </div>
  );
}

const toLines = (rows: { name: string; version: string | null }[]) => rows.map((r) => (r.version ? `${r.name} ; ${r.version}` : r.name)).join("\n");
const fromLines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, version] = l.split(/\s*;\s*/, 2);
      return {
        name: name!.slice(0, 200),
        version: version?.slice(0, 80) || null,
      };
    });

// One PC: details, software (typed by hand + what the agent reports), agent token.
function ComputerSheet({ org, room, id, others, onClose }: { org: string; room: Place; id: string | null; others: Computer[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [cid, setCid] = useState(id);
  const { data: c } = useQuery({
    ...computerQuery(org, cid ?? ""),
    enabled: !!cid,
  });
  const editable = cid ? !!c?.canEdit : room.canEdit;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["buildings", org, "computers"] });
    if (cid)
      void qc.invalidateQueries({
        queryKey: ["buildings", org, "computer", cid],
      });
    void qc.invalidateQueries({ queryKey: ["buildings", org, "software"] });
  };
  const [f, setF] = useState<{
    name: string;
    hostname: string;
    os: string;
    notes: string;
  } | null>(null);
  const form = f ?? {
    name: c?.name ?? "",
    hostname: c?.hostname ?? "",
    os: c?.os ?? "",
    notes: c?.notes ?? "",
  };
  const [sw, setSw] = useState<string | null>(null);
  const manual = c?.software.filter((s) => s.source === "manual") ?? [];
  const agentSw = c?.software.filter((s) => s.source === "agent") ?? [];
  const [copyAll, setCopyAll] = useState(false);
  const [filter, setFilter] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const save = useMutation({
    mutationFn: async () => {
      const body = {
        name: form.name,
        hostname: form.hostname || null,
        os: form.os || null,
        notes: form.notes || null,
      };
      let theId = cid;
      if (!theId)
        theId = (
          await bCall<{ id: string }>(org, "POST", "/computers", {
            spaceId: room.id,
            ...body,
          })
        ).id;
      else if (f) await bCall(org, "PATCH", `/computers/${theId}`, body);
      if (sw !== null || copyAll)
        await bCall(org, "PUT", `/computers/${theId}/software`, {
          items: fromLines(sw ?? toLines(manual)),
          copyTo: copyAll ? others.map((o) => o.id) : undefined,
        });
      return theId;
    },
    onSuccess: (theId) => {
      setCid(theId);
      setF(null);
      setSw(null);
      setCopyAll(false);
      refresh();
    },
  });
  const del = useMutation({
    mutationFn: () => bCall(org, "DELETE", `/computers/${cid}`),
    onSuccess: () => (refresh(), onClose()),
  });
  const issue = useMutation({
    mutationFn: () => bCall<{ token: string }>(org, "POST", `/computers/${cid}/token`),
    onSuccess: (r) => (setToken(r.token), refresh()),
  });
  const revoke = useMutation({
    mutationFn: () => bCall(org, "DELETE", `/computers/${cid}/token`),
    onSuccess: () => (setToken(null), refresh()),
  });
  const err = save.error ?? del.error ?? issue.error ?? revoke.error;
  const shown = (c?.software ?? []).filter((s) => !filter || s.name.toLowerCase().includes(filter.toLowerCase()));

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>{cid ? (c?.name ?? "…") : t("buildings.pc.new")}</SheetTitle>
          <SheetDescription>
            {room.name}
            {c && ` · ${t(`buildings.pc.state.${pcState(c)}`)}${c.seenAt ? ` · ${t("buildings.pc.seen", { when: fmtDateTime(c.seenAt) })}` : ""}`}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 p-4">
          {editable ? (
            <form
              id="pc-form"
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                save.mutate();
              }}
            >
              <div className="grid grid-cols-2 gap-3">
                <label>
                  <span className={label}>{t("buildings.pc.name")}</span>
                  <input required maxLength={80} value={form.name} placeholder="PC 07" onChange={(e) => setF({ ...form, name: e.target.value })} className={input} />
                </label>
                <label>
                  <span className={label}>{t("buildings.pc.hostname")}</span>
                  <input maxLength={120} value={form.hostname} onChange={(e) => setF({ ...form, hostname: e.target.value })} className={input} />
                </label>
              </div>
              <label>
                <span className={label}>{t("buildings.pc.os")}</span>
                <input maxLength={120} value={form.os} placeholder="Windows 11" onChange={(e) => setF({ ...form, os: e.target.value })} className={input} />
              </label>
              <label>
                <span className={label}>{t("buildings.pc.notes")}</span>
                <input maxLength={2000} value={form.notes} onChange={(e) => setF({ ...form, notes: e.target.value })} className={input} />
              </label>
              <label>
                <span className={label}>{t("buildings.pc.manualSoftware")}</span>
                <textarea
                  rows={6}
                  value={sw ?? toLines(manual)}
                  onChange={(e) => setSw(e.target.value)}
                  placeholder={"MATLAB ; R2024a\nAutoCAD ; 2025\nPython"}
                  className="w-full rounded-md border bg-background px-3 py-2 font-mono text-xs"
                />
                <span className="mt-1 block text-xs text-muted-foreground">{t("buildings.pc.manualHelp")}</span>
              </label>
              {others.length > 0 && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={copyAll} onChange={(e) => setCopyAll(e.target.checked)} /> {t("buildings.pc.copyToRoom", { n: others.length })}
                </label>
              )}
            </form>
          ) : (
            c && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                {c.hostname && (
                  <>
                    <dt className="text-muted-foreground">{t("buildings.pc.hostname")}</dt>
                    <dd>{c.hostname}</dd>
                  </>
                )}
                {c.os && (
                  <>
                    <dt className="text-muted-foreground">{t("buildings.pc.os")}</dt>
                    <dd>{c.os}</dd>
                  </>
                )}
                {c.notes && (
                  <>
                    <dt className="text-muted-foreground">{t("buildings.pc.notes")}</dt>
                    <dd>{c.notes}</dd>
                  </>
                )}
              </dl>
            )
          )}

          {c && (c.software.length > 0 || !editable) && (
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <h4 className="text-sm font-semibold">{t("buildings.pc.softwareN", { n: c.software.length })}</h4>
                {c.software.length > 8 && (
                  <input
                    type="search"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder={t("buildings.pc.filter")}
                    className="h-8 w-40 rounded-md border bg-background px-2 text-sm"
                  />
                )}
              </div>
              <ul className="max-h-72 overflow-y-auto rounded-md border text-sm">
                {shown.map((s) => (
                  <li key={s.name} className="flex items-center gap-2 border-b px-3 py-1.5 last:border-0">
                    <span className="min-w-0 flex-1 truncate">{s.name}</span>
                    {s.version && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{s.version}</span>}
                    {s.source === "agent" && <span className="shrink-0 rounded bg-muted px-1.5 text-[10px] uppercase text-muted-foreground">{t("buildings.pc.agentTag")}</span>}
                  </li>
                ))}
                {!shown.length && <li className="px-3 py-2 text-muted-foreground">{t("buildings.pc.noSoftware")}</li>}
              </ul>
              {editable && agentSw.length > 0 && <p className="mt-1 text-xs text-muted-foreground">{t("buildings.pc.agentOwns", { n: agentSw.length })}</p>}
            </div>
          )}

          {editable && cid && c && (
            <div className="rounded-lg border p-3">
              <h4 className="mb-1 flex items-center gap-1.5 text-sm font-semibold">
                <KeyRound className="size-4" /> {t("buildings.pc.agent")}
              </h4>
              <p className="mb-2 text-xs text-muted-foreground">{c.agent ? t("buildings.pc.agentOn") : t("buildings.pc.agentHelp")}</p>
              {token && (
                <div className="mb-2 flex items-center gap-2 rounded-md bg-muted p-2">
                  <code className="min-w-0 flex-1 truncate text-xs">{token}</code>
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard.writeText(token).then(() => setCopied(true))}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border bg-card px-2 py-1 text-xs"
                  >
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} {copied ? t("buildings.pc.copied") : t("buildings.pc.copy")}
                  </button>
                </div>
              )}
              {token && <p className="mb-2 text-xs text-amber-700 dark:text-amber-400">{t("buildings.pc.tokenOnce")}</p>}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={issue.isPending}
                  onClick={() => (!c.agent || confirm(t("buildings.pc.reissue"))) && issue.mutate()}
                  className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
                >
                  {c.agent ? t("buildings.pc.newToken") : t("buildings.pc.issue")}
                </button>
                {c.agent && (
                  <button type="button" disabled={revoke.isPending} onClick={() => revoke.mutate()} className="rounded-md px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10">
                    {t("buildings.pc.revoke")}
                  </button>
                )}
              </div>
            </div>
          )}

          {err && <p className="text-sm text-destructive">{err.message}</p>}
          {editable && (
            <div className="flex items-center justify-between gap-2">
              {cid ? (
                <button
                  type="button"
                  disabled={del.isPending}
                  onClick={() => confirm(t("buildings.pc.confirmDelete", { name: c?.name ?? "" })) && del.mutate()}
                  className="inline-flex items-center gap-1 rounded-md px-3 py-2 text-sm text-destructive hover:bg-destructive/10"
                >
                  <Trash2 className="size-4" /> {t("common.delete")}
                </button>
              ) : (
                <span />
              )}
              <button type="submit" form="pc-form" disabled={save.isPending} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
                {save.isSuccess && !f && sw === null ? t("buildings.pc.saved") : t("common.save")}
              </button>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
