import { useEffect, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { DashboardView, type DashboardLoaders } from "@/features/kiosk/DashboardView";
import { obterPainelShare, type Sistema } from "@/lib/safety";
import { connectShareFeed, fetchShare, fetchShareSeries, type SharedDashboard, type SharedPanel } from "@/lib/shares";
import { SafetyPanel } from "@/features/safety/SafetyPanel";
import { t } from "@/i18n";

// Public share link (DECISIONS.md D10/D11): anyone with zc8.io/s/{token} sees that one public
// dashboard -- or (D76) that one Safety lobby panel -- no login, no navigation. Series widgets update live over NATS (pub.{dashboard}.{widget},
// pushed by the parser) when the API offers a feed, else refresh every minute.
export const Route = createFileRoute("/s/$token")({
  component: SharedDashboardPage,
  head: () => ({ meta: [{ title: "zc8 · dashboard" }, { name: "robots", content: "noindex" }] }),
});

type Feed = Awaited<ReturnType<typeof connectShareFeed>>;

function SharedDashboardPage() {
  const { token } = Route.useParams();
  const [share, setShare] = useState<SharedDashboard | SharedPanel | null | undefined>(undefined);
  const [feed, setFeed] = useState<Feed>(null);

  useEffect(() => {
    let cancelled = false;
    let opened: Feed = null;
    fetchShare(token)
      .then(async (s) => {
        if (cancelled) return;
        setShare(s);
        if (!s || s.kind !== "dashboard") return;
        opened = await connectShareFeed(token, s).catch(() => null);
        if (cancelled) return void opened?.close();
        setFeed(opened);
      })
      .catch(() => !cancelled && setShare(null));
    return () => {
      cancelled = true;
      void opened?.close();
    };
  }, [token]);

  const loaders = useMemo<DashboardLoaders>(
    () => ({
      series: (i) => fetchShareSeries(token, i),
      ...(feed ? { subscribe: (i: number, cb: Parameters<NonNullable<DashboardLoaders["subscribe"]>>[1]) => feed.subscribe(i, cb) } : {}),
    }),
    [token, feed],
  );

  if (share === undefined) return <Shell>{t("common.loading")}</Shell>;
  if (share === null) return <Shell>{t("share.invalid")}</Shell>;
  if (share.kind === "safety")
    return (
      <div className="h-screen w-screen overflow-hidden">
        <SafetyPanel system={share.system} load={(s: Sistema, ano: number, mes: number) => obterPainelShare(token, s, ano, mes)} />
      </div>
    );
  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#0b1220] text-white">
      <header className="flex items-center justify-between px-4 py-2 text-sm text-white/70">
        <span className="font-semibold text-white">{share.title}</span>
        <span>
          {share.org.name}
          {feed && <span className="ml-2 rounded bg-emerald-500/20 px-1.5 py-0.5 text-xs text-emerald-300">{t("share.live")}</span>}
        </span>
      </header>
      <div className="min-h-0 flex-1">
        <DashboardView widgets={share.spec.widgets} size={share.spec.size} loaders={loaders} />
      </div>
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="flex h-screen items-center justify-center bg-[#0b1220] text-xl text-white/80">{children}</div>;
}
