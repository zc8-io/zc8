import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { accessQuery, bCall, type AccessCfg, type Overview } from "@/lib/buildings";
import { t } from "@/i18n";

// Who uses and who runs Smart Buildings (DECISIONS.md D42), for org owners/admins:
//   audience  "teams" = the teams that use the app (Administration > Teams); "org" = every member,
//             students included, without a team of their own
//   managers  teams whose members run it: "admin" (places, plans, devices, computers, schedule) or
//             "bookings" (the schedule only), for the whole org or one building
const input = "h-9 w-full rounded-md border bg-background px-3 text-sm";

export function AccessSheet({ org, ov, onClose }: { org: string; ov: Overview; onClose: () => void }) {
  const { data, error } = useQuery(accessQuery(org));
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>{t("buildings.access.title")}</SheetTitle>
          <SheetDescription>{t("buildings.access.lead")}</SheetDescription>
        </SheetHeader>
        {error && <p className="p-4 text-sm text-destructive">{error.message}</p>}
        {data && <Form org={org} ov={ov} initial={data} onClose={onClose} />}
      </SheetContent>
    </Sheet>
  );
}

function Form({ org, ov, initial, onClose }: { org: string; ov: Overview; initial: AccessCfg; onClose: () => void }) {
  const qc = useQueryClient();
  const [audience, setAudience] = useState(initial.audience);
  const [rows, setRows] = useState(initial.managers);
  const buildings = ov.places.filter((s) => s.kind === "building");
  const save = useMutation({
    mutationFn: () =>
      bCall(org, "PUT", "/access", {
        audience,
        managers: rows.filter((r) => r.teamId),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["buildings", org] });
      void qc.invalidateQueries({ queryKey: ["me-context"] });
      onClose();
    },
  });
  const set = (i: number, patch: Partial<AccessCfg["managers"][number]>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <form
      className="flex flex-col gap-5 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">{t("buildings.access.who")}</legend>
        {(["org", "teams"] as const).map((a) => (
          <label key={a} className={`flex cursor-pointer gap-3 rounded-lg border p-3 ${audience === a ? "border-primary bg-primary/5" : "hover:bg-muted/50"}`}>
            <input type="radio" name="audience" checked={audience === a} onChange={() => setAudience(a)} className="mt-1" />
            <span>
              <span className="block text-sm font-medium">{t(`buildings.access.audience.${a}`)}</span>
              <span className="block text-xs text-muted-foreground">{t(`buildings.access.audienceHelp.${a}`)}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">{t("buildings.access.managers")}</legend>
        <p className="text-xs text-muted-foreground">{t("buildings.access.managersHelp")}</p>
        {rows.map((r, i) => (
          <div key={i} className="grid grid-cols-[1fr_auto] gap-2 rounded-lg border p-2 sm:grid-cols-[1fr_8rem_1fr_auto]">
            <select required value={r.teamId} onChange={(e) => set(i, { teamId: e.target.value })} className={input} aria-label={t("buildings.team")}>
              <option value="" disabled>
                {t("buildings.access.pickTeam")}
              </option>
              {ov.teams.map((tm) => (
                <option key={tm.id} value={tm.id}>
                  {tm.name}
                </option>
              ))}
            </select>
            <button type="button" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={t("common.remove")} className="row-span-1 rounded-md border px-2 hover:bg-muted sm:order-last">
              <Trash2 className="size-4" />
            </button>
            <select value={r.role} onChange={(e) => set(i, { role: e.target.value as "admin" | "bookings" })} className={input} aria-label={t("buildings.access.role")}>
              <option value="admin">{t("buildings.access.roles.admin")}</option>
              <option value="bookings">{t("buildings.access.roles.bookings")}</option>
            </select>
            <select value={r.scopeId ?? ""} onChange={(e) => set(i, { scopeId: e.target.value || null })} className={input} aria-label={t("buildings.access.scope")}>
              <option value="">{t("buildings.access.everywhere")}</option>
              {buildings.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
        ))}
        <button
          type="button"
          onClick={() => setRows([...rows, { teamId: "", role: "admin", scopeId: null }])}
          className="inline-flex w-fit items-center gap-1 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
        >
          <Plus className="size-4" /> {t("buildings.access.addTeam")}
        </button>
        <ul className="mt-1 list-disc pl-5 text-xs text-muted-foreground">
          <li>{t("buildings.access.roleHelp.admin")}</li>
          <li>{t("buildings.access.roleHelp.bookings")}</li>
          <li>{t("buildings.access.example")}</li>
        </ul>
      </fieldset>

      {save.error && <p className="text-sm text-destructive">{save.error.message}</p>}
      <div className="flex justify-end">
        <button type="submit" disabled={save.isPending} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {t("common.save")}
        </button>
      </div>
    </form>
  );
}
