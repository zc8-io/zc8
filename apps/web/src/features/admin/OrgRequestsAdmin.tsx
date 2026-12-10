import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { adminCall, platformOrgsQuery } from "@/lib/admin-api";
import { platformOrgRequestsQuery, segmentLabel, type OrgRequestStatus } from "@/lib/org-requests";
import { fmtDateTime, t } from "@/i18n";

// Platform console: the self-service organization request queue (DECISIONS.md D16). Approving
// creates the org (requester = owner) on the chosen plan; rejecting records an optional reason.
// Both email the requester. apps/api/src/routes/org-requests.ts.
export function OrgRequestsAdmin({ plans }: { plans: { code: string; name: string }[] }) {
  const [status, setStatus] = useState<OrgRequestStatus | "all">("pending");
  const { data = [] } = useQuery(platformOrgRequestsQuery(status));
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<Record<string, string>>({});
  const [note, setNote] = useState<Record<string, string>>({});

  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["org-requests"] });
      queryClient.invalidateQueries({ queryKey: platformOrgsQuery.queryKey });
    },
  });
  const input = "rounded border bg-background px-2 py-1 text-sm";

  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="font-semibold">{t("platform.requests")}</h2>
        <select value={status} onChange={(e) => setStatus(e.target.value as OrgRequestStatus | "all")} className={input} aria-label={t("platform.filter")}>
          <option value="pending">{t("orgRequests.status.pending")}</option>
          <option value="approved">{t("orgRequests.status.approved")}</option>
          <option value="rejected">{t("orgRequests.status.rejected")}</option>
          <option value="cancelled">{t("orgRequests.status.cancelled")}</option>
          <option value="all">{t("common.all")}</option>
        </select>
      </div>
      {error && <div className="mb-3 rounded bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
      {data.length === 0 && <p className="text-sm text-muted-foreground">{t("platform.noRequests")}</p>}
      <ul className="divide-y">
        {data.map((r) => (
          <li key={r.id} className="py-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span>
                <span className="font-medium">{r.name}</span>{" "}
                <span className="text-xs text-muted-foreground">/{r.slug} · {segmentLabel(r.segment)}</span>
              </span>
              <span className="text-xs text-muted-foreground">{fmtDateTime(r.createdAt)}</span>
            </div>
            <div className="text-xs text-muted-foreground">
              {r.requester.name} &lt;{r.requester.email}&gt;{!r.requester.emailVerified && ` · ${t("platform.emailUnverified")}`}
            </div>
            {r.message && <p className="mt-1 whitespace-pre-wrap rounded bg-muted/50 p-2 text-xs">{r.message}</p>}
            {r.status === "pending" ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <select value={plan[r.id] ?? "free"} onChange={(e) => setPlan({ ...plan, [r.id]: e.target.value })} className={input} aria-label={t("admin.plan")}>
                  {plans.map((p) => (
                    <option key={p.code} value={p.code}>{p.name}</option>
                  ))}
                </select>
                <input placeholder={t("platform.note")} value={note[r.id] ?? ""} onChange={(e) => setNote({ ...note, [r.id]: e.target.value })} className={`${input} min-w-48 flex-1`} />
                <Button
                  size="sm"
                  disabled={run.isPending}
                  onClick={() => run.mutate(() => adminCall("POST", `/api/platform/org-requests/${r.id}/approve`, { plan: plan[r.id] ?? "free", ...(note[r.id] ? { note: note[r.id] } : {}) }))}
                >
                  {t("platform.approve")}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={run.isPending}
                  onClick={() => confirm(t("platform.rejectConfirm", { name: r.name })) && run.mutate(() => adminCall("POST", `/api/platform/org-requests/${r.id}/reject`, note[r.id] ? { note: note[r.id] } : {}))}
                >
                  {t("common.decline")}
                </Button>
              </div>
            ) : (
              <div className="mt-1 text-xs text-muted-foreground">
                {t(`orgRequests.status.${r.status}`)}
                {r.decidedAt && ` · ${fmtDateTime(r.decidedAt)}`}
                {r.decisionNote && ` — “${r.decisionNote}”`}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
