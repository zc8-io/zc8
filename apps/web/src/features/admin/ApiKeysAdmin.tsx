import { useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { fmtDateTime, t } from "@/i18n";

// API keys for external platforms (DECISIONS.md D48; apps/api/src/routes/admin-api-keys.ts): what
// a BMS, a data lake or a customer's own app uses to read data, follow it live and send commands
// through /api/v1 -- without anyone's login. The token is shown once.
type Key = { id: string; name: string; kind?: string; scopes: string[]; prefix: string; createdAt: string; lastUsedAt: string | null; expiresAt: string | null; revokedAt: string | null };
type Data = { scopes: string[]; keys: Key[] };

const keysQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-api-keys", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/admin/api-keys`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as Data;
    },
  });

export function ApiKeysTab({ org }: { org: string }) {
  const { data } = useQuery(keysQuery(org));
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["read"]);
  const [days, setDays] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["org-api-keys", org] }),
  });
  const base = `/api/orgs/${org}/admin/api-keys`;

  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-sm text-muted-foreground">{t("apiKeys.help", { base: `${API_URL}/api/v1` })}</p>
      <form
        className="flex flex-wrap items-end gap-3 rounded-lg border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim() || !scopes.length) return;
          run.mutate(async () => {
            const r = (await adminCall("POST", base, { name: name.trim(), scopes, ...(days ? { expiresInDays: Number(days) } : {}) })) as { token: string };
            setCreated(r.token);
            setName("");
          });
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("apiKeys.name")}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder={t("apiKeys.namePlaceholder")} className="w-64 rounded border bg-background px-2 py-1.5 text-sm text-foreground" />
        </label>
        <fieldset className="flex gap-3 text-sm">
          {(data?.scopes ?? ["read", "stream", "commands", "lake", "video"]).map((s) => (
            <label key={s} className="flex items-center gap-1.5" title={t(`apiKeys.scope.${s as "read"}`)}>
              <input type="checkbox" checked={scopes.includes(s)} onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))} />
              {s}
            </label>
          ))}
        </fieldset>
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          {t("apiKeys.expires")}
          <input value={days} onChange={(e) => setDays(e.target.value.replace(/\D/g, ""))} placeholder={t("apiKeys.never")} className="w-28 rounded border bg-background px-2 py-1.5 text-sm text-foreground" />
        </label>
        <Button type="submit" size="sm" disabled={run.isPending || !name.trim() || !scopes.length}>
          {t("apiKeys.create")}
        </Button>
      </form>
      {created && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
          <p className="font-medium">{t("apiKeys.copyNow")}</p>
          <div className="mt-2 flex items-center gap-2">
            <code className="break-all rounded bg-background/80 px-2 py-1 text-xs text-foreground">{created}</code>
            <Button size="xs" variant="outline" onClick={() => void navigator.clipboard.writeText(created)}>
              {t("common.copy")}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setCreated(null)}>
              {t("apiKeys.done")}
            </Button>
          </div>
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-muted-foreground">
          <tr>
            <th className="py-1">{t("apiKeys.name")}</th>
            <th>{t("apiKeys.key")}</th>
            <th>{t("apiKeys.scopes")}</th>
            <th>{t("apiKeys.lastUsed")}</th>
            <th>{t("apiKeys.expires")}</th>
            <th />
          </tr>
        </thead>
        <tbody className="divide-y">
          {(data?.keys ?? []).filter((k) => k.kind !== "publishable").map((k) => (
            <tr key={k.id} className={k.revokedAt ? "text-muted-foreground line-through" : ""}>
              <td className="py-1.5">{k.name}</td>
              <td className="font-mono text-xs">{k.prefix}</td>
              <td>{k.scopes.join(", ")}</td>
              <td>{k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : "—"}</td>
              <td>{k.expiresAt ? fmtDateTime(k.expiresAt) : t("apiKeys.never")}</td>
              <td className="text-right">
                {!k.revokedAt && (
                  <Button size="xs" variant="outline" disabled={run.isPending} onClick={() => confirm(t("apiKeys.revokeConfirm", { name: k.name })) && run.mutate(() => adminCall("DELETE", `${base}/${k.id}`))}>
                    {t("apiKeys.revoke")}
                  </Button>
                )}
              </td>
            </tr>
          ))}
          {data && !data.keys.filter((k) => k.kind !== "publishable").length && (
            <tr>
              <td colSpan={6} className="py-6 text-center text-muted-foreground">
                {t("apiKeys.none")}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
