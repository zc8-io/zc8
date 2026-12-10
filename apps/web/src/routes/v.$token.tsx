import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Cctv, LoaderCircle } from "lucide-react";
import { WebRtcFeed } from "@/features/tvs/WebRtcFeed";
import { API_URL } from "@/lib/api";
import { fmtDateTime, t } from "@/i18n";

// A camera's share link (DECISIONS.md D66): anyone with /v/{token} watches that one camera live --
// no sign-in, view only, until the link expires or is revoked. WebRTC first, LL-HLS as fallback.
export const Route = createFileRoute("/v/$token")({
  component: SharedCamera,
  head: () => ({ meta: [{ title: "zc8 · Live" }, { name: "robots", content: "noindex" }] }),
});

type Shared = { name: string; location: string | null; org: string; expiresAt: string | null };

function SharedCamera() {
  const { token } = Route.useParams();
  const valid = /^[0-9a-f]{48}$/.test(token);
  const base = `${API_URL}/api/public/camera-shares/${token}`;
  const q = useQuery({
    queryKey: ["camera-share", token],
    enabled: valid,
    retry: false,
    queryFn: async () => {
      const res = await fetch(base);
      if (!res.ok) throw new Error(String(res.status));
      return (await res.json()) as Shared;
    },
  });
  return (
    <main className="flex min-h-dvh flex-col bg-black text-white">
      <header className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm">
        <Cctv className="size-4 text-white/70" aria-hidden />
        <span className="font-semibold">{q.data?.name ?? t("tvs.share.liveTitle")}</span>
        {q.data && <span className="rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-bold">LIVE</span>}
        {q.data?.location && <span className="text-white/60">· {q.data.location}</span>}
        <span className="ml-auto text-xs text-white/50">
          {q.data ? `${q.data.org}${q.data.expiresAt ? ` · ${t("tvs.share.until", { at: fmtDateTime(q.data.expiresAt) })}` : ""}` : ""}
        </span>
      </header>
      <div className="relative min-h-0 flex-1">
        {!valid || q.isError ? (
          <p className="flex h-full items-center justify-center p-6 text-center text-sm text-white/70">{t("tvs.share.gone")}</p>
        ) : q.isPending ? (
          <p className="flex h-full items-center justify-center gap-2 text-sm text-white/70">
            <LoaderCircle className="size-4 animate-spin" /> {t("tvs.connecting")}
          </p>
        ) : (
          <div className="absolute inset-0">
            <WebRtcFeed play={`${base}/play`} name={q.data.name} />
          </div>
        )}
      </div>
    </main>
  );
}
