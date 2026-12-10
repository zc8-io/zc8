import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";

// Create an account (DECISIONS.md D16). An account alone grants nothing: the user then joins an
// org by invitation, or requests a new one at /start (approved by a platform admin). Better Auth
// sends a verification link; verifying signs the user in and lands on /start.
export const Route = createFileRoute("/signup")({
  component: SignupPage,
  head: () => ({ meta: [{ title: `${t("auth.createAccount")} | zc8` }] }),
});

function SignupPage() {
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [sent, setSent] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const { error: err } = await authClient.signUp.email({
      name: form.name,
      email: form.email,
      password: form.password,
      callbackURL: `${window.location.origin}/start`,
    });
    setPending(false);
    if (err) return setError(err.message ?? t("auth.signUpFailed"));
    setSent(true);
  }

  const input = "rounded border bg-background px-3 py-2";
  return (
    <main className="flex min-h-screen items-center justify-center p-8">
      {sent ? (
        <div className="flex w-full max-w-sm flex-col gap-3 rounded-xl border bg-card p-6 shadow-xs">
          <h1 className="text-xl font-bold">{t("auth.confirmEmail")}</h1>
          <p className="text-sm text-muted-foreground">
            {t("auth.linkSentTo")} <strong>{form.email}</strong>. {t("auth.afterConfirmSignup")}
          </p>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="flex w-full max-w-sm flex-col gap-4 rounded-xl border bg-card p-6 shadow-xs">
          <h1 className="text-xl font-bold">{t("auth.createAccount")}</h1>
          <label className="flex flex-col gap-1 text-sm">
            {t("auth.name")}
            <input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={input} autoComplete="name" />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("auth.email")}
            <input type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className={input} autoComplete="email" />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t("auth.password")}
            <input
              type="password"
              required
              minLength={8}
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
              className={input}
              autoComplete="new-password"
            />
          </label>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button type="submit" disabled={pending}>{pending ? t("auth.creating") : t("auth.createAccount")}</Button>
          <p className="text-center text-sm text-muted-foreground">
            {t("auth.haveAccount")} <Link to="/login" search={{ redirect: undefined }} className="underline">{t("auth.signIn")}</Link>
          </p>
        </form>
      )}
    </main>
  );
}
