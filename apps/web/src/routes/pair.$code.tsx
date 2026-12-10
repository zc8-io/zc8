import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { MonitorSmartphone } from "lucide-react";
import { meContextQuery } from "@/lib/me-context";
import { t } from "@/i18n";

// What a player's pairing QR opens on a phone (DECISIONS.md D49): signed in, straight to Displays
// with the code filled in -- the org's Displays app when there's one, a choice when there are several.
export const Route = createFileRoute("/pair/$code")({
  beforeLoad: async ({ context, location, params }) => {
    const me = await context.queryClient.ensureQueryData(meContextQuery);
    if (!me) throw redirect({ to: "/login", search: { redirect: location.href } });
    const orgs = me.orgs.filter((o) => o.apps.includes("kiosk"));
    if (orgs.length === 1) throw redirect({ to: "/$org/kiosk", params: { org: orgs[0]!.slug }, search: { pair: params.code } });
    return { orgs };
  },
  component: function PairRoute() {
    const { code } = Route.useParams();
    const { orgs } = Route.useRouteContext();
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 p-6">
        <h1 className="flex items-center gap-2 text-xl font-bold">
          <MonitorSmartphone className="size-6 text-primary" /> {t("kiosk.pair.title")}
        </h1>
        <p className="font-mono text-3xl tracking-widest">{`${code.slice(0, 3)} ${code.slice(3)}`}</p>
        {orgs.length ? (
          <>
            <p className="text-sm text-muted-foreground">{t("kiosk.pair.pickOrg")}</p>
            <ul className="space-y-2">
              {orgs.map((o) => (
                <li key={o.slug}>
                  <Link to="/$org/kiosk" params={{ org: o.slug }} search={{ pair: code }} className="block rounded-lg border px-4 py-3 hover:bg-muted">
                    {o.name}
                  </Link>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{t("kiosk.pair.noOrg")}</p>
        )}
      </main>
    );
  },
});
