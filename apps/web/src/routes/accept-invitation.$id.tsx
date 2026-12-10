import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { authClient, useSession } from "@/lib/auth-client";
import { t } from "@/i18n";

// Landing page for the link in invitation emails (apps/api/src/lib/auth.ts sendInvitationEmail).
// An invitee may not have an account yet, so this page offers sign-in *or* account creation, then
// shows the invitation and accepts it through Better Auth (which adds the org membership and, for
// a team invite, the team membership), makes that org active, and goes to its home.
export const Route = createFileRoute("/accept-invitation/$id")({
  component: AcceptInvitation,
  head: () => ({ meta: [{ title: `${t("invite.title")} | zc8` }] }),
});

const input = "rounded border bg-background px-3 py-2 text-sm";

function AcceptInvitation() {
  const { id } = Route.useParams();
  const { data: session, isPending } = useSession();

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-sm rounded-xl border bg-card p-6 shadow-xs">
        <h1 className="mb-4 text-xl font-bold">{t("invite.heading")}</h1>
        {isPending ? (
          <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
        ) : !session ? (
          <SignInOrUp />
        ) : !session.user.emailVerified ? (
          <VerifyEmail email={session.user.email} />
        ) : (
          <Invitation id={id} />
        )}
      </div>
    </main>
  );
}

function SignInOrUp() {
  const [mode, setMode] = useState<"in" | "up">("in");
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const { error: err } =
      mode === "in"
        ? await authClient.signIn.email({ email: form.email, password: form.password })
        : // The verification link returns here, signed in (apps/api emailVerification).
          await authClient.signUp.email({ name: form.name, email: form.email, password: form.password, callbackURL: window.location.href });
    setPending(false);
    if (err) setError(err.message ?? t("common.failed"));
    // On success useSession() updates and the parent renders <Invitation />.
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        {mode === "in" ? t("invite.signInToSee") : t("invite.signUpWithEmail")}
      </p>
      {mode === "up" && <input required placeholder={t("auth.yourName")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={input} autoComplete="name" />}
      <input type="email" required placeholder={t("auth.email")} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className={input} autoComplete="email" />
      <input
        type="password"
        required
        minLength={8}
        placeholder={t("auth.password")}
        value={form.password}
        onChange={(e) => setForm({ ...form, password: e.target.value })}
        className={input}
        autoComplete={mode === "in" ? "current-password" : "new-password"}
      />
      {error && <p className="text-sm text-destructive">{error}</p>}
      <Button type="submit" disabled={pending}>{mode === "in" ? t("auth.signIn") : t("auth.createAccount")}</Button>
      <button type="button" className="text-sm text-muted-foreground hover:underline" onClick={() => setMode(mode === "in" ? "up" : "in")}>
        {mode === "in" ? t("invite.noAccount") : t("invite.haveAccount")}
      </button>
    </form>
  );
}

// Better Auth only lets a verified email accept an invitation; the link (sent at sign-up) comes
// back to this same page.
function VerifyEmail({ email }: { email: string }) {
  const [sent, setSent] = useState(false);
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>
        {t("auth.linkSentTo")} <strong>{email}</strong>. {t("invite.afterConfirm")}
      </p>
      <Button
        variant="outline"
        disabled={sent}
        onClick={async () => {
          await authClient.sendVerificationEmail({ email, callbackURL: window.location.href });
          setSent(true);
        }}
      >
        {sent ? t("auth.linkResent") : t("auth.resendLink")}
      </Button>
      <button type="button" className="text-muted-foreground hover:underline" onClick={() => authClient.signOut().then(() => window.location.reload())}>
        {t("invite.otherAccount")}
      </button>
    </div>
  );
}

function Invitation({ id }: { id: string }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const invite = useQuery({
    queryKey: ["invitation", id],
    queryFn: async () => {
      const { data, error } = await authClient.organization.getInvitation({ query: { id } });
      if (error) throw new Error(error.message ?? t("invite.invalid"));
      return data;
    },
    retry: false,
  });

  if (invite.isPending) return <p className="text-sm text-muted-foreground">{t("invite.loading")}</p>;
  if (invite.isError || !invite.data)
    return (
      <p className="text-sm text-destructive">
        {invite.error?.message ?? t("invite.notFound")}. {t("invite.checkEmail")}
      </p>
    );
  const inv = invite.data;

  async function accept() {
    setPending(true);
    setError(null);
    const { error: err } = await authClient.organization.acceptInvitation({ invitationId: id });
    if (err) {
      setPending(false);
      setError(err.message ?? t("common.failed"));
      return;
    }
    await authClient.organization.setActive({ organizationId: inv.organizationId });
    window.location.href = `/${inv.organizationSlug}`;
  }

  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>
        <strong>{inv.inviterEmail}</strong> {t("invite.invitedYouTo")} <strong>{inv.organizationName}</strong> {t("invite.as")}{" "}
        <strong>{inv.role}</strong>.
      </p>
      {error && <p className="text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button onClick={accept} disabled={pending}>{t("common.accept")}</Button>
        <Button
          variant="outline"
          disabled={pending}
          onClick={async () => {
            await authClient.organization.rejectInvitation({ invitationId: id });
            window.location.href = "/";
          }}
        >
          {t("common.decline")}
        </Button>
      </div>
    </div>
  );
}
