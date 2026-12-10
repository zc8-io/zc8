import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { authClient } from "@/lib/auth-client";
import { API_URL } from "@/lib/host";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";

// Login (DECISIONS.md D61). Each org decides how its people sign in: on zc8.example.com/imt the page
// shows IMT's methods (e.g. Microsoft Entra ID), on zc8.io/fsaelive fsaelive's (e.g. Google), on a
// white-label domain its org's. The org comes from ?org=, else the first segment of ?redirect=,
// else the host's org. Without one: email + password, plus "sign in with your organization"
// (the email's domain finds the org's provider). New accounts come from /signup (D16).
export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>): { redirect?: string; org?: string; done?: 1 } => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
    org: typeof search.org === "string" ? search.org : undefined,
    done: search.done === 1 || search.done === "1" ? 1 : undefined,
  }),
  component: LoginPage,
});

type Methods = { org: { slug: string; name: string }; password: boolean; providers: { providerId: string; kind: "microsoft" | "google" | "oidc" }[] };

const RESERVED = new Set(["login", "signup", "start", "admin", "d", "s", "lab", "w", "v", "docs", "dji", "pair", "public", "accept-invitation"]);

function orgFromRedirect(redirect?: string): string | undefined {
  if (!redirect) return undefined;
  try {
    const seg = new URL(redirect, window.location.origin).pathname.split("/").filter(Boolean)[0];
    return seg && !RESERVED.has(seg) ? seg : undefined;
  } catch {
    return undefined;
  }
}

// Where to land after signing in: the redirect if it is on this site, else the org's apps.
function landing(redirect: string | undefined, org: string | undefined, hasOrgs: boolean) {
  if (redirect) {
    try {
      const u = new URL(redirect, window.location.origin);
      if (u.origin === window.location.origin) return u.pathname + u.search + u.hash;
    } catch {
      /* fall through */
    }
  }
  if (org) return `/${org}/apps`;
  return hasOrgs ? "/" : "/start";
}

async function activate(org: string | undefined) {
  const { data: orgs } = await authClient.organization.list();
  const pick = (org && orgs?.find((o) => o.slug === org)) || orgs?.[0];
  if (pick) await authClient.organization.setActive({ organizationId: pick.id });
  return Boolean(orgs && orgs.length > 0);
}

const providerName = (k: string) => (k === "microsoft" ? "Microsoft" : k === "google" ? "Google" : t("signin.oidc"));

function LoginPage() {
  const { redirect, org: orgParam, done } = Route.useSearch();
  const [org, setOrg] = useState<string | undefined>(orgParam ?? orgFromRedirect(redirect));
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [ssoEmail, setSsoEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // A white-label host knows its org.
  useEffect(() => {
    if (org) return;
    void fetch(`${API_URL}/api/public/hosts/${encodeURIComponent(window.location.hostname)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { org?: string } | null) => d?.org && setOrg(d.org))
      .catch(() => undefined);
  }, [org]);

  const { data: orgMethods } = useQuery({
    queryKey: ["login-methods", org],
    enabled: Boolean(org),
    queryFn: async () => {
      const r = await fetch(`${API_URL}/api/public/orgs/${encodeURIComponent(org!)}/login`);
      return r.ok ? ((await r.json()) as Methods) : null;
    },
  });
  const methods = org ? (orgMethods ?? null) : null;

  // Back from the org's provider: the session exists now -- open the org and go on.
  useEffect(() => {
    if (!done) return;
    void (async () => {
      const hasOrgs = await activate(org);
      window.location.assign(landing(redirect, org, hasOrgs));
    })();
  }, [done, org, redirect]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const { error: signInError } = await authClient.signIn.email({ email, password });
    if (signInError) {
      setError(signInError.message ?? t("auth.signInFailed"));
      setPending(false);
      return;
    }
    const hasOrgs = await activate(org);
    window.location.assign(landing(redirect, org, hasOrgs));
  }

  async function sso(body: { providerId?: string; email?: string }) {
    setPending(true);
    setError(null);
    const back = new URL("/login", window.location.origin);
    back.searchParams.set("done", "1");
    if (org) back.searchParams.set("org", org);
    if (redirect) back.searchParams.set("redirect", redirect);
    try {
      const res = await fetch(`${API_URL}/api/auth/sign-in/sso`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, callbackURL: back.toString(), errorCallbackURL: new URL(`/login${org ? `?org=${org}` : ""}`, window.location.origin).toString() }),
      });
      const d = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
      if (!res.ok || !d.url) throw new Error(d.message ?? t("auth.signInFailed"));
      window.location.assign(d.url);
    } catch (err) {
      setError((err as Error).message);
      setPending(false);
    }
  }

  if (done) return <main className="flex min-h-screen items-center justify-center p-8 text-sm text-muted-foreground">{t("auth.signingIn")}</main>;

  const passwordOn = !methods || methods.password || showPassword;
  const inputCls = "rounded border bg-background px-3 py-2";

  return (
    <main className="flex min-h-screen items-center justify-center p-8">
      <div className="flex w-full max-w-sm flex-col gap-4 rounded-xl border bg-card p-6 shadow-xs">
        <h1 className="text-xl font-bold">
          {t("auth.signIn")}
          {methods && <span className="block text-sm font-normal text-muted-foreground">{methods.org.name}</span>}
        </h1>

        {methods && methods.providers.length > 0 && (
          <div className="flex flex-col gap-2">
            {methods.providers.map((p) => (
              <Button key={p.providerId} type="button" variant="outline" disabled={pending} onClick={() => void sso({ providerId: p.providerId })}>
                {t("auth.withProvider", { name: providerName(p.kind) })}
              </Button>
            ))}
          </div>
        )}

        {passwordOn && (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            {methods && methods.providers.length > 0 && <p className="text-center text-xs text-muted-foreground">{t("auth.orContinue")}</p>}
            <label className="flex flex-col gap-1 text-sm">
              {t("auth.email")}
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className={inputCls} autoComplete="email" />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              {t("auth.password")}
              <input type="password" required value={password} onChange={(e) => setPassword(e.target.value)} className={inputCls} autoComplete="current-password" />
            </label>
            <Button type="submit" disabled={pending}>
              {pending ? t("auth.signingIn") : t("auth.signIn")}
            </Button>
          </form>
        )}
        {methods && !passwordOn && (
          <button type="button" className="text-center text-xs text-muted-foreground underline" onClick={() => setShowPassword(true)}>
            {t("auth.password")}
          </button>
        )}

        {!methods && (
          <form
            className="flex flex-col gap-2 border-t pt-4"
            onSubmit={(e) => {
              e.preventDefault();
              void sso({ email: ssoEmail });
            }}
          >
            <span className="text-sm font-medium">{t("auth.ssoEmail")}</span>
            <span className="text-xs text-muted-foreground">{t("auth.ssoEmailHelp")}</span>
            <div className="flex gap-2">
              <input type="email" required value={ssoEmail} onChange={(e) => setSsoEmail(e.target.value)} className={`${inputCls} flex-1 text-sm`} autoComplete="email" />
              <Button type="submit" variant="outline" disabled={pending}>
                {t("auth.continue")}
              </Button>
            </div>
          </form>
        )}

        {error && <p className="text-sm text-destructive">{error}</p>}
        <p className="text-center text-sm text-muted-foreground">
          {t("auth.newHere")}{" "}
          <Link to="/signup" className="underline">
            {t("auth.createAccount")}
          </Link>
        </p>
      </div>
    </main>
  );
}
