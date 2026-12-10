import { useState } from "react";
import { DeviceInstallation } from "@/features/registry/Installations";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft, Check, Pencil, Printer, Wrench } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { assetsQuery, itemLink, itemQuery, locationPath, peopleQuery, sortedLocations, whCall, type Action, type Item, type Overview, locationIndex } from "@/lib/inventory";
import { fmtDate, fmtDateTime, t } from "@/i18n";
import { field, input, label } from "./ItemForm";
import { QrCode } from "./Labels";
import { StatusBadge } from "./StatusBadge";

// Which actions the item offers now (the API enforces the same rules: routes/inventory.ts applyAction).
function actionsFor(it: Item, me: string): Action[] {
  const ed = it.canEdit;
  const out: Action[] = [];
  switch (it.status) {
    case "in_stock":
      out.push("check_out", "move");
      if (ed) out.push("install", "maintenance", "lost", "retire");
      break;
    case "in_use":
      if (ed || it.holderUserId === me) out.push("return");
      out.push("move");
      if (ed) out.push("maintenance", "lost");
      break;
    case "installed":
    case "maintenance":
      out.push("return", "move");
      if (ed) out.push("lost", "retire");
      break;
    case "lost":
      if (ed) out.push("found", "retire");
      break;
    case "retired":
      break;
  }
  out.push("audit");
  return out;
}

export function ItemSheet({ org, ov, id, onClose, onEdit, onPrint }: { org: string; ov: Overview; id: string; onClose: () => void; onEdit: (it: Item) => void; onPrint: (it: Item) => void }) {
  const q = useQuery(itemQuery(org, id));
  const it = q.data?.item;
  const locs = locationIndex(ov);
  const [action, setAction] = useState<Action | null>(null);

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-x-hidden overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-lg">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            <span className="font-mono">{it ? (it.code ?? <i className="font-sans text-muted-foreground">{t("install.toBeLabeled")}</i>) : "…"}</span>
            {it && <StatusBadge status={it.status} overdue={it.overdue} />}
          </SheetTitle>
          <SheetDescription className="text-base text-foreground">{it?.name}</SheetDescription>
        </SheetHeader>
        {q.isError && <p className="mx-4 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">{(q.error as Error).message}</p>}
        {it && (
          <div className="grid gap-5 px-4 pb-6">
            <div className="flex items-start gap-4 rounded-xl border bg-card p-3">
              <QrCode value={itemLink(it.id)} className="size-28 shrink-0 rounded-md" title={t("inventory.item.qr")} />
              <div className="min-w-0 flex-1 text-sm">
                <p className="text-xs text-muted-foreground">{t("inventory.item.qrHint")}</p>
                <p className="mt-1 truncate font-mono text-xs" title={it.id}>
                  {it.id}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" onClick={() => onPrint(it)}>
                    <Printer /> {t("inventory.item.print")}
                  </Button>
                  {it.canEdit && (
                    <Button size="sm" variant="outline" onClick={() => onEdit(it)}>
                      <Pencil /> {t("inventory.item.edit")}
                    </Button>
                  )}
                </div>
              </div>
            </div>

            {(it.holder || it.status === "installed") && (
              <div className="rounded-xl border bg-accent/30 p-3 text-sm">
                {it.status === "installed" ? (
                  <span>{t("inventory.item.installedOn", { asset: it.assetName ?? "—" })}</span>
                ) : (
                  <span>
                    {t(it.status === "maintenance" ? "inventory.item.atShop" : "inventory.item.with", { who: it.holder ?? "—" })}
                    {it.dueAt && <span className={it.overdue ? "font-medium text-destructive" : "text-muted-foreground"}> · {t("inventory.item.due", { date: fmtDate(it.dueAt) })}</span>}
                  </span>
                )}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              {actionsFor(it, ov.me).map((a) => (
                <Button key={a} size="sm" variant={action === a ? "default" : a === "check_out" || a === "return" ? "secondary" : "outline"} onClick={() => setAction(action === a ? null : a)}>
                  {a === "check_out" || a === "return" ? <ArrowRightLeft /> : a === "maintenance" ? <Wrench /> : a === "audit" ? <Check /> : null}
                  {t(`inventory.action.${a}`)}
                </Button>
              ))}
            </div>
            {action && <ActionForm key={action} org={org} ov={ov} item={it} action={action} onDone={() => setAction(null)} />}

            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <Row k={t("inventory.f.team")} v={it.teamId ? (ov.teams.find((tm) => tm.id === it.teamId)?.name ?? "—") : t("inventory.orgStock")} />
              <Row k={t("inventory.f.location")} v={locationPath(locs, it.locationId) || "—"} />
              <Row k={t("inventory.f.category")} v={it.category} />
              <Row k={t("inventory.f.manufacturer")} v={[it.manufacturer, it.model].filter(Boolean).join(" · ") || null} />
              <Row k={t("inventory.f.serial")} v={it.serialNumber} mono />
              <Row k={t("inventory.f.rfid")} v={it.rfidEpc} mono />
              <Row k={t("inventory.f.device")} v={it.device ? `${it.device.label}${it.device.model ? ` · ${it.device.model}` : ""}` : null} mono />
              <Row k={t("inventory.f.acquired")} v={it.acquiredAt ? fmtDate(`${it.acquiredAt}T12:00:00`) : null} />
              <Row k={t("inventory.f.value")} v={it.value} />
              <Row k={t("inventory.f.notes")} v={it.notes} />
            </dl>

            {/* D86: a device's unit: where its device has been installed (install / return with the actions above) */}
            {it.device && <DeviceInstallation deviceId={it.device.id} canEdit={false} />}

            <section>
              <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">{t("inventory.item.history")}</h3>
              <ol className="grid gap-2 border-l pl-4">
                {q.data!.movements.map((m) => (
                  <li key={m.id} className="relative text-sm">
                    <span className="absolute top-1.5 -left-[21px] size-2.5 rounded-full border-2 border-background bg-primary" />
                    <div className="font-medium">
                      {t(`inventory.move.${m.kind}`)}
                      {m.holder && (m.kind === "check_out" || m.kind === "maintenance") ? ` → ${m.holder}` : ""}
                      {m.toLocationId && m.toLocationId !== m.fromLocationId && (m.kind === "move" || m.kind === "return" || m.kind === "audit" || m.kind === "created") ? ` → ${locationPath(locs, m.toLocationId)}` : ""}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {fmtDateTime(m.at)}
                      {m.by ? ` · ${m.by}` : ""}
                      {m.note ? ` · ${m.kind === "edit" ? t("inventory.item.changed", { fields: m.note }) : m.note}` : ""}
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

function Row({ k, v, mono }: { k: string; v: string | null | undefined; mono?: boolean }) {
  if (!v) return null;
  return (
    <>
      <dt className="text-muted-foreground">{k}</dt>
      <dd className={`min-w-0 break-words ${mono ? "font-mono text-xs leading-5" : ""}`}>{v}</dd>
    </>
  );
}

function ActionForm({ org, ov, item, action, onDone }: { org: string; ov: Overview; item: Item; action: Action; onDone: () => void }) {
  const qc = useQueryClient();
  const locs = locationIndex(ov);
  const usable = sortedLocations(
    ov.locations.filter((l) => l.teamId === null || l.teamId === item.teamId),
    locs,
  );
  const people = useQuery({ ...peopleQuery(org), enabled: action === "check_out" && item.canEdit });
  const assets = useQuery({ ...assetsQuery(org), enabled: action === "install" });
  const [who, setWho] = useState<string>(ov.me); // user id, or "" = a name
  const [name, setName] = useState("");
  const [due, setDue] = useState("");
  const [loc, setLoc] = useState<string>(item.locationId ?? "");
  const [asset, setAsset] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = { kind: action, note: note || null };
    if (action === "check_out") {
      if (item.canEdit) Object.assign(body, who ? { holderUserId: who } : { holderName: name });
      if (due) body.dueAt = new Date(`${due}T23:59:00`).toISOString();
    }
    if (action === "maintenance") {
      body.holderName = name || null;
      if (due) body.dueAt = new Date(`${due}T23:59:00`).toISOString();
    }
    if (action === "move" || action === "return" || action === "audit" || action === "found") body.locationId = loc || null;
    if (action === "install") body.assetId = asset || null;
    try {
      await whCall(org, "POST", `/items/${item.id}/actions`, body);
      await qc.invalidateQueries({ queryKey: ["inventory", org] });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const needsLoc = action === "move" || action === "return" || action === "audit" || action === "found";
  return (
    <form
      className="grid gap-3 rounded-xl border bg-muted/30 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void go();
      }}
    >
      <p className="text-sm text-muted-foreground">{t(`inventory.actionHint.${action}`)}</p>
      {action === "check_out" && item.canEdit && (
        <label className={field}>
          <span className={label}>{t("inventory.act.who")}</span>
          <select className={input} value={who} onChange={(e) => setWho(e.target.value)}>
            <option value={ov.me}>{t("inventory.act.me")}</option>
            {(people.data ?? []).filter((p) => p.id !== ov.me).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            <option value="">{t("inventory.act.someoneElse")}</option>
          </select>
        </label>
      )}
      {((action === "check_out" && item.canEdit && who === "") || action === "maintenance") && (
        <label className={field}>
          <span className={label}>{action === "maintenance" ? t("inventory.act.shop") : t("inventory.act.name")}</span>
          <input className={input} value={name} maxLength={200} onChange={(e) => setName(e.target.value)} required={action === "check_out"} />
        </label>
      )}
      {(action === "check_out" || action === "maintenance") && (
        <label className={field}>
          <span className={label}>{t("inventory.act.due")}</span>
          <input type="date" className={input} value={due} onChange={(e) => setDue(e.target.value)} />
        </label>
      )}
      {needsLoc && (
        <label className={field}>
          <span className={label}>{action === "audit" ? t("inventory.act.seenAt") : t("inventory.act.to")}</span>
          <select className={input} value={loc} onChange={(e) => setLoc(e.target.value)} required={action === "move"}>
            <option value="">—</option>
            {usable.map((l) => (
              <option key={l.id} value={l.id}>
                {locationPath(locs, l.id)}
              </option>
            ))}
          </select>
        </label>
      )}
      {action === "install" && (
        <label className={field}>
          <span className={label}>{t("inventory.act.asset")}</span>
          <select className={input} value={asset} onChange={(e) => setAsset(e.target.value)} required>
            <option value="">—</option>
            {(assets.data ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.type ? ` · ${a.type}` : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className={field}>
        <span className={label}>{t("inventory.act.note")}</span>
        <input className={input} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} />
      </label>
      {error && <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          {t("inventory.cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          {t(`inventory.action.${action}`)}
        </Button>
      </div>
    </form>
  );
}
