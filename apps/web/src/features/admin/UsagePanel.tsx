import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { fmtNumber, t } from "@/i18n";

// D91 pay as you go: this month's usage against the plan's allowances, and how much the org allows spending beyond
// them (org setting usage.overageBudgetCents; 0 = stop at the allowance). apps/api/src/billing/usage.ts.
type Usage = { month: string; plan: string; used: Record<string, number>; allowance: Record<string, number>; prices: Record<string, number>; charged: string[]; overageBudgetCents: number };

export const metricUnit = (m: string) => (m.endsWith("_bytes") ? "GB" : t("usage.minutes"));
export const toUnit = (m: string, n: number) => (m.endsWith("_bytes") ? n / 1e9 : n);
export const fromUnit = (m: string, n: number) => (m.endsWith("_bytes") ? Math.round(n * 1e9) : Math.round(n));
const brl = (cents: number) => fmtNumber(cents / 100, { style: "currency", currency: "BRL" });

export function UsagePanel({ org }: { org: string }) {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["org-usage", org], queryFn: async () => (await (await apiFetch(`${API_URL}/api/orgs/${org}/admin/usage`)).json()) as Usage });
  const [budget, setBudget] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (data) setBudget(String(data.overageBudgetCents / 100));
  }, [data]);
  if (!data) return null;
  let overage = 0;
  return (
    <div className="mt-6 space-y-3">
      <h3 className="font-semibold">{t("usage.title", { month: data.month.slice(0, 7) })}</h3>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 font-normal">{t("usage.metric")}</th>
            <th className="py-1 font-normal">{t("admin.planTab.used")}</th>
            <th className="py-1 font-normal">{t("usage.included")}</th>
            <th className="py-1 font-normal">{t("usage.beyond")}</th>
          </tr>
        </thead>
        <tbody>
          {data.charged.map((m) => {
            const used = data.used[m] ?? 0;
            const inc = data.allowance[m];
            const price = data.prices[m];
            if (inc !== undefined && price) overage += (Math.max(0, used - inc) / (m.endsWith("_bytes") ? 1e9 : 1)) * price;
            const u = metricUnit(m);
            return (
              <tr key={m} className="border-t">
                <td className="py-1.5">{t(`analysis.metric.${m.replace(".", "_") as "lake_scan_bytes"}`)}</td>
                <td className="py-1.5 tabular-nums">
                  {fmtNumber(toUnit(m, used), { maximumFractionDigits: 3 })} {u}
                </td>
                <td className="py-1.5 tabular-nums">{inc === undefined ? t("admin.planTab.unlimited") : `${fmtNumber(toUnit(m, inc), { maximumFractionDigits: 3 })} ${u}`}</td>
                <td className="py-1.5 tabular-nums">{price ? `${brl(price)} / ${u}` : t("usage.notSold")}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="text-sm">{t("usage.overageSoFar", { amount: brl(overage) })}</p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const cents = Math.max(0, Math.round(Number(budget.replace(",", ".")) * 100) || 0);
          void adminCall("PUT", `/api/orgs/${org}/admin/settings`, { values: { "usage.overageBudgetCents": String(cents) } }).then(() => {
            setSaved(true);
            void qc.invalidateQueries({ queryKey: ["org-usage", org] });
          });
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("usage.budget")}
          <input value={budget} onChange={(e) => (setBudget(e.target.value), setSaved(false))} inputMode="decimal" className="w-40 rounded border bg-background px-2 py-1.5 text-sm text-foreground" />
        </label>
        <Button size="sm" type="submit">
          {saved ? t("settings.saved") : t("settings.save")}
        </Button>
        <span className="text-xs text-muted-foreground">{t("usage.budgetHelp")}</span>
      </form>
    </div>
  );
}

// Platform console: what each plan includes per month and charges beyond it.
type PlanRow = { code: string; name: string; usageAllowance: Record<string, number> | null; usagePrices: Record<string, number> | null };
const CHARGED = ["lake.scan_bytes", "lake.download_bytes", "video.minutes"];

export function PlanUsageAdmin({ plans }: { plans: PlanRow[] }) {
  const qc = useQueryClient();
  return (
    <div className="space-y-3">
      <p className="max-w-3xl text-sm text-muted-foreground">{t("usage.platformHelp")}</p>
      {plans.map((p) => (
        <PlanUsageRow key={p.code} plan={p} onSaved={() => void qc.invalidateQueries()} />
      ))}
    </div>
  );
}

function PlanUsageRow({ plan, onSaved }: { plan: PlanRow; onSaved: () => void }) {
  const init = (rec: Record<string, number> | null, conv: (m: string, n: number) => number) => Object.fromEntries(CHARGED.map((m) => [m, rec?.[m] !== undefined ? String(conv(m, rec[m]!)) : ""]));
  const [allow, setAllow] = useState(() => init(plan.usageAllowance, toUnit));
  const [price, setPrice] = useState(() => init(plan.usagePrices, (_m, n) => n / 100));
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <form
      className="rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        const num = (v: string) => (v.trim() === "" ? undefined : Number(v.replace(",", ".")));
        const usageAllowance: Record<string, number> = {};
        const usagePrices: Record<string, number> = {};
        for (const m of CHARGED) {
          const a = num(allow[m]!), p = num(price[m]!);
          if (a !== undefined && Number.isFinite(a)) usageAllowance[m] = fromUnit(m, a);
          if (p !== undefined && Number.isFinite(p)) usagePrices[m] = Math.round(p * 100);
        }
        adminCall("PATCH", `/api/platform/plans/${plan.code}`, { usageAllowance, usagePrices })
          .then(() => (setMsg(t("settings.saved")), onSaved()))
          .catch((err) => setMsg(String(err.message ?? err)));
      }}
    >
      <div className="mb-2 font-medium">
        {plan.name} <span className="font-mono text-xs text-muted-foreground">{plan.code}</span>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {CHARGED.map((m) => (
          <div key={m} className="space-y-1 text-xs text-muted-foreground">
            <div className="font-medium text-foreground">{t(`analysis.metric.${m.replace(".", "_") as "lake_scan_bytes"}`)}</div>
            <label className="flex items-center gap-1">
              <input value={allow[m]} onChange={(e) => setAllow({ ...allow, [m]: e.target.value })} placeholder={t("admin.planTab.unlimited")} inputMode="decimal" className="w-24 rounded border bg-background px-2 py-1 text-sm text-foreground" />
              {metricUnit(m)} {t("usage.perMonth")}
            </label>
            <label className="flex items-center gap-1">
              <input value={price[m]} onChange={(e) => setPrice({ ...price, [m]: e.target.value })} placeholder="—" inputMode="decimal" className="w-24 rounded border bg-background px-2 py-1 text-sm text-foreground" />
              BRL / {metricUnit(m)} {t("usage.beyondShort")}
            </label>
          </div>
        ))}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" type="submit">
          {t("settings.save")}
        </Button>
        {msg && <span className="text-xs text-muted-foreground">{msg}</span>}
      </div>
    </form>
  );
}
