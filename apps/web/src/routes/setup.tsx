import { useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { API_URL } from "@/lib/host";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";

// First run (DECISIONS.md D61; apps/api/src/routes/setup.ts): the install has only DATABASE_URL and
// SECRETS_KEY; the API prints a setup code in its log, and this page turns it into the first
// platform admin. Everything else is then configured in /admin > Settings.
export const Route = createFileRoute("/setup")({ component: SetupPage });

function SetupPage() {
  const [needed, setNeeded] = useState<boolean | null>(null);
  const [form, setForm] = useState({ code: "", name: "", email: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    void fetch(`${API_URL}/api/setup`)
      .then((r) => r.json() as Promise<{ needed: boolean }>)
      .then((d) => setNeeded(d.needed))
      .catch(() => setNeeded(false));
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const res = await fetch(`${API_URL}/api/setup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) });
    const d = (await res.json().catch(() => ({}))) as { error?: string };
    setPending(false);
    if (!res.ok) return setError(d.error ?? `${res.status}`);
    setDone(true);
  }

  const input = "rounded border bg-background px-3 py-2";
  return (
    <main className="flex min-h-screen items-center justify-center p-8">
      <div className="flex w-full max-w-sm flex-col gap-4 rounded-xl border bg-card p-6 shadow-xs">
        <h1 className="text-xl font-bold">{t("setup.title")}</h1>
        {needed === false && !done && <p className="text-sm text-muted-foreground">{t("setup.notNeeded")}</p>}
        {done && (
          <p className="text-sm">
            {t("setup.done")}{" "}
            <Link to="/login" className="underline">{t("auth.signIn")}</Link>
          </p>
        )}
        {needed && !done && (
          <form onSubmit={submit} className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">{t("setup.help")}</p>
            <label className="flex flex-col gap-1 text-sm">
              {t("setup.code")}
              <input required className={`${input} font-mono uppercase`} value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} autoComplete="off" />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              {t("auth.name")}
              <input required className={input} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoComplete="name" />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              {t("auth.email")}
              <input required type="email" className={input} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} autoComplete="email" />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              {t("auth.password")}
              <input required type="password" minLength={12} className={input} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" />
            </label>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <Button type="submit" disabled={pending}>{t("setup.create")}</Button>
          </form>
        )}
      </div>
    </main>
  );
}
