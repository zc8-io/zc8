import { createFileRoute, Outlet } from "@tanstack/react-router";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { Sidebar } from "@/features/can2/components/Sidebar";
import { requireApp } from "@/lib/require-app";
import { t } from "@/i18n";

// Layout route for everything under /$org/telemetry (an org app since D43; was /$org/$project/telemetry)
// -- no <html>/<body> here, the root route (src/routes/__root.tsx, untouched by this file)
// already provides those via index.html. This just adds the page shell for this route.
//
// requireApp here (not at $org/$project/route.tsx) is deliberate: that parent and its own
// index route are the public pages the user asked for; telemetry/maps/reports/live are the
// private app, gated one level down instead.
export const Route = createFileRoute("/$org/telemetry")({
  beforeLoad: (ctx) => requireApp(ctx, "telemetry"),
  component: Can2Layout,
  head: () => ({
    meta: [
      { title: `${t("telemetry.title")} | zc8` },
      {
        name: "description",
        content: t("telemetry.subtitle"),
      },
    ],
  }),
});

function Can2Layout() {
  const { org } = Route.useParams();
  return (
    // h-dvh (not h-screen): stays correct on mobile browsers whose chrome
    // shows/hides on scroll, which changes the viewport height h-screen
    // freezes at load time. overflow-hidden here + overflow-y-auto on the
    // sidebar/main below is what makes them scroll independently instead of
    // the whole page scrolling as one unit -- without it, the flex row's
    // height would just grow with its tallest child (the cards grid) and
    // drag the sidebar down the page with it.
    <div className="flex h-dvh flex-col overflow-hidden">
      <div className="shrink-0">
        <WorkspaceTabs org={org} workspace="vehicle" current="telemetry" />
      </div>
      <header className="shrink-0 border-b border-border/50 p-6 pb-4">
        <h1 className="text-xl font-semibold">{t("telemetry.title")}</h1>
        <p className="text-sm text-muted-foreground">
          {t("telemetry.subtitle")}
        </p>
      </header>
      {/* min-h-0 overrides flex items' default min-height:auto, which would
          otherwise let this row grow taller than the viewport instead of
          being clipped to exactly the space left under the header. */}
      <div className="flex min-h-0 flex-1">
        <aside className="w-64 shrink-0 border-r border-border/50">
          <Sidebar />
        </aside>
        <main className="min-w-0 flex-1 overflow-y-auto p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
