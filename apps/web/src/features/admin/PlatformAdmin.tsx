import { PlanUsageAdmin } from "./UsagePanel";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { adminCall, platformOrgsQuery } from "@/lib/admin-api";
import { TvAgentsTab } from "./TvAgentsAdmin";
import { InfluxInstancesTab } from "./InfluxAdmin";
import { SitesTab } from "./SitesAdmin";
import { PlatformHealth } from "./PlatformHealth";
import { CatalogAdmin } from "./CatalogAdmin";
import { OrgRequestsAdmin } from "./OrgRequestsAdmin";
import { PlatformSettings } from "./PlatformSettings";
import { t } from "@/i18n";

// Platform operators (user.role "admin"): organization requests, every tenant (create + invite its
// owner, change plan), and the device model catalog. apps/api/src/routes/platform.ts.
//
// Only platform-wide things live here. The catalog is the list of *supported hardware* (vendors,
// models = decoder routing keys) shared by every org; an org's own devices are managed in that
// org's Devices app (/{org}/devices), never from this console.
const TABS = { requests: t("platform.requests"), orgs: t("platform.orgs"), catalog: t("catalog.title"), video: t("admin.tabs.video"), influx: t("influx.title"), sites: t("admin.tabs.sites"), health: t("health.title"), usage: t("usage.platformTitle"), settings: t("platform.settings") } as const;
type Tab = keyof typeof TABS;
export function PlatformAdmin({ initialTab }: { initialTab?: string } = {}) {
  const { data } = useSuspenseQuery(platformOrgsQuery);
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", slug: "", ownerEmail: "", plan: "free" });
  const [tab, setTab] = useState<Tab>(initialTab && initialTab in TABS ? (initialTab as Tab) : "requests");

  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: platformOrgsQuery.queryKey }),
  });
  const input = "rounded border bg-background px-2 py-1.5 text-sm";

  return (
    <main className="mx-auto max-w-5xl p-6 md:p-8">
      <h1 className="text-xl font-bold">{t("platform.title")}</h1>
      <p className="mb-5 text-sm text-muted-foreground">{t("platform.orgCount", { n: data.orgs.length })}</p>

      <div className="mb-6 flex flex-wrap gap-1 border-b" role="tablist">
        {(Object.keys(TABS) as Tab[]).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            role="tab"
            aria-selected={tab === k}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
              tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {TABS[k]}
          </button>
        ))}
      </div>
      {error && <div className="mb-4 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

      {tab === "requests" && <OrgRequestsAdmin plans={data.plans} />}
      {tab === "settings" && <PlatformSettings />}
      {tab === "usage" && <PlanUsageAdmin plans={data.plans as unknown as Parameters<typeof PlanUsageAdmin>[0]["plans"]} />}

      {tab === "orgs" && (
      <>
      <section className="mb-6 rounded-xl border bg-card p-4 shadow-xs">
        <h2 className="mb-3 font-semibold">{t("platform.newOrg")}</h2>
        <form
          className="grid gap-2 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            const body = { name: form.name, plan: form.plan, ...(form.slug ? { slug: form.slug } : {}), ...(form.ownerEmail ? { ownerEmail: form.ownerEmail } : {}) };
            run.mutate(() => adminCall("POST", "/api/platform/orgs", body), {
              onSuccess: () => setForm({ name: "", slug: "", ownerEmail: "", plan: "free" }),
            });
          }}
        >
          <input required placeholder={t("platform.orgNamePlaceholder")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={input} />
          <input placeholder={t("platform.slugPlaceholder")} value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value })} className={input} />
          <input type="email" placeholder={t("platform.ownerEmail")} value={form.ownerEmail} onChange={(e) => setForm({ ...form, ownerEmail: e.target.value })} className={input} />
          <div className="flex gap-2">
            <select value={form.plan} onChange={(e) => setForm({ ...form, plan: e.target.value })} className={`${input} flex-1`} aria-label={t("admin.plan")}>
              {data.plans.map((p) => (
                <option key={p.code} value={p.code}>{p.name}</option>
              ))}
            </select>
            <Button type="submit" size="sm" disabled={run.isPending}>{t("common.create")}</Button>
          </div>
        </form>
      </section>

      <section className="rounded-xl border bg-card p-4 shadow-xs">
        <h2 className="mb-3 font-semibold">{t("platform.orgs")}</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-muted-foreground">
                <th className="py-1 font-normal">{t("platform.org")}</th>
                <th className="py-1 font-normal">{t("admin.tabs.members")}</th>
                <th className="py-1 font-normal">{t("admin.tabs.teams")}</th>
                <th className="py-1 font-normal" title={t("platform.devicesColHelp")}>{t("devices.tabs.devices")}</th>
                <th className="py-1 font-normal">{t("admin.plan")}</th>
              </tr>
            </thead>
            <tbody>
              {data.orgs.map((o) => (
                <tr key={o.id} className="border-t">
                  <td className="py-2">
                    <Link to="/$org/admin" params={{ org: o.slug }} className="font-medium hover:underline">{o.name}</Link>
                    <div className="text-xs text-muted-foreground">
                      /{o.slug} ·{" "}
                      <Link to="/$org/admin" params={{ org: o.slug }} search={{ tab: "site" }} className="hover:text-foreground hover:underline">
                        {t("site.brandingLink")}
                      </Link>
                    </div>
                  </td>
                  <td className="py-2 tabular-nums">{o.members}</td>
                  <td className="py-2 tabular-nums">{o.teams}</td>
                  <td className="py-2 tabular-nums">{o.devices}</td>
                  <td className="py-2">
                    <select
                      value={o.plan ?? ""}
                      disabled={run.isPending}
                      aria-label={t("platform.planOf", { name: o.name })}
                      onChange={(e) => run.mutate(() => adminCall("PUT", `/api/platform/orgs/${o.id}/plan`, { plan: e.target.value }))}
                      className={input}
                    >
                      {!o.plan && <option value="">—</option>}
                      {data.plans.map((p) => (
                        <option key={p.code} value={p.code}>{p.name}</option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      </>
      )}

      {tab === "catalog" && <CatalogAdmin />}
      {tab === "video" && <TvAgentsTab base="/api/platform/tv/agents" platform />}
      {tab === "influx" && <InfluxInstancesTab base="/api/platform/influx/instances" platform />}
      {tab === "sites" && <SitesTab base="/api/platform/sites" platform />}
      {tab === "health" && <PlatformHealth />}
    </main>
  );
}
