import { useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { t } from "@/i18n";

// Org admin > Sign-in & keys (DECISIONS.md D61; apps/api/src/routes/admin-login.ts): the org's own
// Microsoft Entra ID / Google / OIDC sign-in, which methods stay on, and the keys the org brings
// for itself (Google Maps). Secrets go up once and never come back.

type Kind = "microsoft" | "google" | "oidc";
type Provider = {
  providerId: string;
  kind: Kind;
  issuer: string;
  domain: string;
  domainVerified: boolean;
  clientId: string;
  callbackUrl: string;
  txt: { domain: string; name: string; value: string }[];
};
type Policy = { password: boolean; requireSso: boolean; autoJoin: boolean };
type LoginData = { policy: Policy; callbackBase: string; providers: Provider[]; loginUrl: string; isPlatformAdmin: boolean };
type OrgSetting = { key: string; group: string; kind: string; own: boolean; value: string | null; inherited: boolean };

const loginQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-login", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/admin/login`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as LoginData;
    },
  });

const keysQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-keys", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/admin/settings`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as { settings: OrgSetting[] };
    },
  });

const input = "rounded border bg-background px-2 py-1.5 text-sm";
const kindLabel = (k: Kind) => (k === "microsoft" ? t("signin.microsoft") : k === "google" ? t("signin.google") : t("signin.oidc"));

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

// A section that can't load says so (an API without these routes answers 404) instead of vanishing.
function LoadFailed({ title, error }: { title: string; error: unknown }) {
  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <h2 className="font-semibold">{title}</h2>
      <p className="mt-2 rounded bg-destructive/10 px-3 py-2 text-sm text-destructive">
        {t("signin.loadFailed", { error: error instanceof Error ? error.message : String(error) })}
      </p>
    </section>
  );
}

export function LoginTab({ org }: { org: string }) {
  return (
    <div className="flex flex-col gap-4">
      <SignInSection org={org} />
      <OrgKeysSection org={org} />
    </div>
  );
}

function SignInSection({ org }: { org: string }) {
  const { data, error: loadError } = useQuery(loginQuery(org));
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [draft, setPolicy] = useState<Policy | null>(null);
  const policy = draft ?? data?.policy ?? null;
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["org-login", org] }),
  });
  if (loadError) return <LoadFailed title={t("signin.title")} error={loadError} />;
  if (!data || !policy) return null;
  const base = `/api/orgs/${org}/admin/login`;

  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <h2 className="font-semibold">{t("signin.title")}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t("signin.help", { org })}</p>
      {error && <div className="mb-3 rounded bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

      <h3 className="mb-2 text-sm font-medium">{t("signin.policy")}</h3>
      <div className="mb-4 flex flex-col gap-2 text-sm">
        {(
          [
            ["password", t("signin.password"), t("signin.passwordHelp")],
            ["requireSso", t("signin.requireSso", { org }), t("signin.requireSsoHelp")],
            ["autoJoin", t("signin.autoJoin"), t("signin.autoJoinHelp")],
          ] as const
        ).map(([k, label, help]) => (
          <label key={k} className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={policy[k]} onChange={(e) => setPolicy({ ...policy, [k]: e.target.checked })} />
            <span>
              {label}
              <span className="block text-xs text-muted-foreground">{help}</span>
            </span>
          </label>
        ))}
        <div>
          <Button size="sm" disabled={run.isPending} onClick={() => run.mutate(() => adminCall("PUT", `${base}/policy`, policy))}>
            {t("signin.save")}
          </Button>
        </div>
      </div>

      <h3 className="mb-2 text-sm font-medium">{t("signin.providers")}</h3>
      {data.providers.length === 0 && <p className="mb-3 text-sm text-muted-foreground">{t("signin.none")}</p>}
      <ul className="mb-4 divide-y rounded border">
        {data.providers.map((p) => (
          <ProviderRow key={p.providerId} p={p} org={org} isPlatformAdmin={data.isPlatformAdmin} run={(fn) => run.mutate(fn)} busy={run.isPending} />
        ))}
      </ul>

      <AddProvider org={org} callbackBase={data.callbackBase} onAdd={(body) => run.mutate(() => adminCall("POST", `${base}/providers`, body))} busy={run.isPending} />

      <p className="mt-3 text-xs text-muted-foreground">
        {t("signin.loginLink")}: <span className="font-mono">{`${window.location.origin}/login?org=${org}`}</span>
        <Copy text={`${window.location.origin}/login?org=${org}`} />
      </p>
    </section>
  );
}

function ProviderRow({ p, org, isPlatformAdmin, run, busy }: { p: Provider; org: string; isPlatformAdmin: boolean; run: (fn: () => Promise<unknown>) => void; busy: boolean }) {
  const [editing, setEditing] = useState(false);
  const [clientId, setClientId] = useState(p.clientId);
  const [secret, setSecret] = useState("");
  const [domain, setDomain] = useState(p.domain);
  const base = `/api/orgs/${org}/admin/login/providers/${p.providerId}`;
  return (
    <li className="p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          {kindLabel(p.kind)} <span className="font-mono text-xs text-muted-foreground">{p.providerId}</span>
          {p.domainVerified ? (
            <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs text-emerald-700 dark:text-emerald-300">{t("signin.verified")}</span>
          ) : (
            <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-300">{t("signin.unverified")}</span>
          )}
        </span>
        <span className="flex gap-1">
          {!p.domainVerified && (
            <Button size="xs" disabled={busy} onClick={() => run(() => adminCall("POST", `${base}/verify`, {}))}>
              {t("signin.verify")}
            </Button>
          )}
          {!p.domainVerified && isPlatformAdmin && (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => run(() => adminCall("POST", `${base}/verify`, { force: true }))}>
              {t("signin.force")}
            </Button>
          )}
          <Button size="xs" variant="outline" onClick={() => setEditing((v) => !v)}>
            {t("common.edit")}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => confirm(t("signin.removeConfirm", { id: p.providerId })) && run(() => adminCall("DELETE", base))}>
            {t("common.remove")}
          </Button>
        </span>
      </div>
      <div className="mt-1 text-xs text-muted-foreground">
        {p.issuer} · {p.domain} · {t("signin.clientId")}: <span className="font-mono">{p.clientId}</span>
      </div>
      <div className="mt-1 text-xs">
        {t("signin.callback")}: <span className="font-mono">{p.callbackUrl}</span>
        <Copy text={p.callbackUrl} />
      </div>
      {!p.domainVerified && (
        <div className="mt-2 rounded bg-muted/50 p-2 text-xs">
          <p className="mb-1">{t("signin.verifyHelp")}</p>
          <table className="font-mono">
            <tbody>
              {p.txt.map((r) => (
                <tr key={r.domain}>
                  <td className="pr-3 text-muted-foreground">TXT</td>
                  <td className="pr-3">
                    {r.name}
                    <Copy text={r.name} />
                  </td>
                  <td>
                    {r.value}
                    <Copy text={r.value} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <form
          className="mt-2 grid gap-2 sm:grid-cols-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => adminCall("PATCH", base, { clientId, domain, ...(secret ? { clientSecret: secret } : {}) }));
            setSecret("");
            setEditing(false);
          }}
        >
          <input className={input} value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder={t("signin.clientId")} />
          <input className={input} type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={t("signin.newSecret")} />
          <input className={input} value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={t("signin.domains")} />
          <div className="sm:col-span-3">
            <Button size="sm" type="submit" disabled={busy}>
              {t("common.save")}
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}

function AddProvider({ org, callbackBase, onAdd, busy }: { org: string; callbackBase: string; onAdd: (body: Record<string, string>) => void; busy: boolean }) {
  const [kind, setKind] = useState<Kind>("microsoft");
  const [tenantId, setTenantId] = useState("");
  const [issuer, setIssuer] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [domain, setDomain] = useState("");
  const steps = kind === "microsoft" ? t("signin.stepsMicrosoft") : kind === "google" ? t("signin.stepsGoogle") : t("signin.stepsOidc");
  return (
    <form
      className="rounded border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onAdd({ kind, clientId, clientSecret, domain, ...(kind === "microsoft" ? { tenantId } : {}), ...(kind === "oidc" ? { issuer } : {}) });
        setClientSecret("");
      }}
    >
      <h3 className="mb-2 text-sm font-medium">{t("signin.add")}</h3>
      <p className="mb-2 text-xs text-muted-foreground">{steps}</p>
      <p className="mb-3 text-xs">
        {t("signin.callback")}: <span className="font-mono">{`${callbackBase}${org}-${kind}`}</span>
        <Copy text={`${callbackBase}${org}-${kind}`} />
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs">
          {t("signin.kind")}
          <select className={input} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="microsoft">{t("signin.microsoft")}</option>
            <option value="google">{t("signin.google")}</option>
            <option value="oidc">{t("signin.oidc")}</option>
          </select>
        </label>
        {kind === "microsoft" && (
          <label className="flex flex-col gap-1 text-xs">
            {t("signin.tenantId")}
            <input required className={input} value={tenantId} onChange={(e) => setTenantId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" />
          </label>
        )}
        {kind === "oidc" && (
          <label className="flex flex-col gap-1 text-xs">
            {t("signin.issuer")}
            <input required className={input} value={issuer} onChange={(e) => setIssuer(e.target.value)} placeholder="https://idp.example.edu" />
          </label>
        )}
        <label className="flex flex-col gap-1 text-xs">
          {t("signin.clientId")}
          <input required className={input} value={clientId} onChange={(e) => setClientId(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          {t("signin.clientSecret")}
          <input required type="password" autoComplete="new-password" className={input} value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs">
          {t("signin.domains")}
          <input required className={input} value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="example.edu" />
        </label>
      </div>
      <Button className="mt-3" size="sm" type="submit" disabled={busy}>
        {t("common.add")}
      </Button>
    </form>
  );
}

function OrgKeysSection({ org }: { org: string }) {
  const { data, error: loadError } = useQuery(keysQuery(org));
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<string, string | null>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const save = useMutation({
    // A secret field typed into and emptied again means "keep"; only Clear (null) removes it.
    mutationFn: () => adminCall("PUT", `/api/orgs/${org}/admin/settings`, { values: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== "")) }),
    onMutate: () => setMsg(null),
    onSuccess: () => {
      setValues({});
      setMsg(t("orgKeys.saved"));
      void queryClient.invalidateQueries({ queryKey: ["org-keys", org] });
      void queryClient.invalidateQueries({ queryKey: ["runtime-config"] });
    },
    onError: (e) => setMsg(e instanceof Error ? e.message : String(e)),
  });
  if (loadError) return <LoadFailed title={t("orgKeys.title")} error={loadError} />;
  if (!data) return null;
  const label = (k: string) => (k === "maps.googleApiKey" ? t("orgKeys.googleApiKey") : k === "maps.googleMapId" ? t("orgKeys.googleMapId") : k);
  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <h2 className="font-semibold">{t("orgKeys.title")}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t("orgKeys.help")}</p>
      <div className="flex flex-col gap-3">
        {data.settings.map((s) => {
          const status = s.own ? t("orgKeys.set") : s.inherited ? t("orgKeys.inherited") : t("orgKeys.unset");
          const pending = s.key in values;
          return (
            <label key={s.key} className="flex flex-col gap-1 text-sm">
              <span>
                {label(s.key)} <span className="text-xs text-muted-foreground">({status})</span>
              </span>
              <span className="flex gap-2">
                <input
                  className={`${input} flex-1`}
                  type={s.kind === "secret" ? "password" : "text"}
                  autoComplete="off"
                  placeholder={s.kind === "secret" && s.own ? t("settings.keep") : ""}
                  value={pending ? (values[s.key] ?? "") : s.kind === "secret" ? "" : (s.value ?? "")}
                  onChange={(e) => setValues({ ...values, [s.key]: e.target.value })}
                />
                {s.own && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => setValues({ ...values, [s.key]: null })}>
                    {t("orgKeys.clear")}
                  </Button>
                )}
              </span>
            </label>
          );
        })}
        <div className="flex items-center gap-3">
          <Button size="sm" disabled={save.isPending || Object.keys(values).length === 0} onClick={() => save.mutate()}>
            {t("orgKeys.save")}
          </Button>
          {msg && <span className="text-xs text-muted-foreground">{msg}</span>}
        </div>
      </div>
    </section>
  );
}
