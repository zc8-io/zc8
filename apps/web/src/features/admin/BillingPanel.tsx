import { useState } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { fmtDate, fmtNumber, t } from "@/i18n";

// Billing actions on the Plano tab (apps/docs/src/content/docs/engineering/decisions.md D16; apps/api/src/routes/billing.ts).
// With no payment provider enabled (today: Stripe is dormant until its keys are set) this only
// shows the current plan; with Stripe on, owners/admins can subscribe to a self-service plan
// (Checkout) and manage payment methods/invoices (Customer Portal). The org is the customer.

type Billing = {
  orgId: string;
  providers: string[];
  current: { plan: string; status: string; provider: string; periodEnd: string | null; cancelAtPeriodEnd: boolean | null } | null;
  plans: { code: string; name: string; priceMonthlyCents: number | null; selfService: boolean; purchasable: boolean }[];
};

const billingQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-billing", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/billing`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as Billing;
    },
  });

// Prices are in BRL; formatted for the UI language.
const brl = (cents: number) => fmtNumber(cents / 100, { style: "currency", currency: "BRL" });

async function stripeRedirect(path: "upgrade" | "billing-portal", body: Record<string, unknown>) {
  const res = await apiFetch(`${API_URL}/api/auth/subscription/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, customerType: "organization", disableRedirect: true }),
  });
  const data = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
  if (!res.ok || !data.url) throw new Error(data.message ?? `${res.status}`);
  window.location.href = data.url;
}

export function BillingPanel({ org }: { org: string }) {
  const { data } = useQuery(billingQuery(org));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!data) return null;
  const here = `${window.location.origin}/${org}/admin`;
  const go = (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    fn().catch((e) => {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    });
  };
  const stripeOn = data.providers.includes("stripe");

  return (
    <div className="mt-4 border-t pt-4 text-sm">
      {data.current && (
        <p className="mb-2">
          {t("billing.subscription")}: <strong>{data.current.plan}</strong> · {data.current.status}
          {data.current.provider !== "manual" && ` · ${data.current.provider}`}
          {data.current.periodEnd && ` · ${t(data.current.cancelAtPeriodEnd ? "billing.endsOn" : "billing.renewsOn", { date: fmtDate(data.current.periodEnd) })}`}
        </p>
      )}
      {error && <p className="mb-2 text-destructive">{error}</p>}
      {stripeOn ? (
        <div className="flex flex-wrap gap-2">
          {data.plans
            .filter((p) => p.purchasable && p.code !== data.current?.plan)
            .map((p) => (
              <Button key={p.code} size="sm" disabled={busy} onClick={() => go(() => stripeRedirect("upgrade", { plan: p.code, referenceId: data.orgId, successUrl: here, cancelUrl: here }))}>
                {t("billing.subscribe", { plan: p.name })}
                {p.priceMonthlyCents != null && ` · ${brl(p.priceMonthlyCents)}${t("billing.perMonth")}`}
              </Button>
            ))}
          {data.current?.provider === "stripe" && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => go(() => stripeRedirect("billing-portal", { referenceId: data.orgId, returnUrl: here }))}>
              {t("billing.manage")}
            </Button>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t("billing.managedByPlatform")}</p>
      )}
    </div>
  );
}
