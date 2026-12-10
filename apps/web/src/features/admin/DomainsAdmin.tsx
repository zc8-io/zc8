import { useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { fmtDateTime, t } from "@/i18n";

// Custom (white-label) domains (apps/docs/src/content/docs/engineering/decisions.md D17; apps/api/src/routes/domains.ts):
// add a hostname, publish the TXT record shown, point the host at the platform edge, verify. A
// verified host serves the same paths as zc8.io and opens this org's home at `/`.

type Domain = {
  id: string;
  hostname: string;
  isPrimary: boolean;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  txt: { name: string; value: string } | null;
};
type DomainsData = { domains: Domain[]; limit: number; target: string };

const domainsQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-domains", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/domains`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as DomainsData;
    },
  });

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="ml-1 rounded border px-1 text-[10px] text-muted-foreground hover:bg-muted"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? t("common.copied") : t("common.copy")}
    </button>
  );
}

export function DomainsTab({ org }: { org: string }) {
  const { data } = useQuery(domainsQuery(org));
  const queryClient = useQueryClient();
  const [hostname, setHostname] = useState("");
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["org-domains", org] }),
  });
  if (!data) return null;
  const atLimit = data.limit >= 0 && data.domains.length >= data.limit;
  const input = "rounded border bg-background px-2 py-1.5 text-sm";

  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <h2 className="font-semibold">{t("domains.title")}</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        {t("domains.help", { org })}
        {data.limit === 0 && ` ${t("domains.notInPlan")}`}
      </p>
      {error && <div className="mb-3 rounded bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

      {data.limit !== 0 && (
        <form
          className="mb-4 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run.mutate(() => adminCall("POST", `/api/orgs/${org}/domains`, { hostname }), { onSuccess: () => setHostname("") });
          }}
        >
          <input required value={hostname} onChange={(e) => setHostname(e.target.value)} placeholder={t("domains.placeholder")} className={`${input} flex-1`} disabled={atLimit} />
          <Button type="submit" size="sm" disabled={run.isPending || atLimit}>{t("common.add")}</Button>
        </form>
      )}
      {atLimit && data.limit > 0 && <p className="mb-3 text-xs text-muted-foreground">{t("domains.limit", { n: data.limit })}</p>}

      <ul className="divide-y">
        {data.domains.map((d) => (
          <li key={d.id} className="py-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                {d.hostname}
                {d.verifiedAt ? (
                  <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs text-emerald-700 dark:text-emerald-300">{t("domains.verified")}</span>
                ) : (
                  <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-300">{t("domains.awaitingDns")}</span>
                )}
                {d.isPrimary && <span className="ml-2 rounded bg-sky-500/15 px-1.5 py-0.5 text-xs text-sky-700 dark:text-sky-300">{t("domains.primary")}</span>}
              </span>
              <span className="flex gap-1">
                {!d.verifiedAt && (
                  <Button size="xs" disabled={run.isPending} onClick={() => run.mutate(() => adminCall("POST", `/api/orgs/${org}/domains/${d.id}/verify`).catch(() => undefined))}>
                    {t("domains.verify")}
                  </Button>
                )}
                {d.verifiedAt && !d.isPrimary && (
                  <Button size="xs" variant="outline" disabled={run.isPending} onClick={() => run.mutate(() => adminCall("PATCH", `/api/orgs/${org}/domains/${d.id}`, { isPrimary: true }))}>
                    {t("domains.makePrimary")}
                  </Button>
                )}
                <Button size="xs" variant="ghost" disabled={run.isPending} onClick={() => confirm(t("domains.removeConfirm", { host: d.hostname })) && run.mutate(() => adminCall("DELETE", `/api/orgs/${org}/domains/${d.id}`))}>
                  {t("common.remove")}
                </Button>
              </span>
            </div>
            {!d.verifiedAt && d.txt && (
              <div className="mt-2 rounded bg-muted/50 p-2 text-xs">
                <p className="mb-1">{t("domains.createIn", { zone: d.hostname.split(".").slice(1).join(".") })}</p>
                <table className="font-mono">
                  <tbody>
                    <tr>
                      <td className="pr-3 text-muted-foreground">TXT</td>
                      <td className="pr-3">{d.txt.name}<Copy text={d.txt.name} /></td>
                      <td>{d.txt.value}<Copy text={d.txt.value} /></td>
                    </tr>
                    <tr>
                      <td className="pr-3 text-muted-foreground">CNAME</td>
                      <td className="pr-3">{d.hostname}<Copy text={d.hostname} /></td>
                      <td>{data.target}<Copy text={data.target} /></td>
                    </tr>
                  </tbody>
                </table>
                {d.lastCheckError && (
                  <p className="mt-1 text-destructive">
                    {t("domains.lastCheck")}{d.lastCheckedAt ? ` (${fmtDateTime(d.lastCheckedAt)})` : ""}: {d.lastCheckError}
                  </p>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
