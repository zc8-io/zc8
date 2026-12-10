import { createFileRoute } from "@tanstack/react-router";
import { FlaskConical, LoaderCircle } from "lucide-react";
import { LiveBadge, RigView } from "@/features/weblab/RigView";
import { publicBase, useRigLive } from "@/lib/weblab";
import { t } from "@/i18n";

// Public watch link of a WebLab rig (DECISIONS.md D36): anyone with /lab/{token} watches it live --
// no sign-in, no names, no control.
export const Route = createFileRoute("/lab/$token")({
  component: PublicRig,
  head: () => ({ meta: [{ title: "zc8 · WebLab" }, { name: "robots", content: "noindex" }] }),
});

function PublicRig() {
  const { token } = Route.useParams();
  const live = useRigLive(/^[0-9a-f]{48}$/.test(token) ? publicBase(token) : null);
  return (
    <main className="mx-auto grid w-full max-w-[1400px] gap-4 p-4 sm:p-6">
      <header className="flex flex-wrap items-center gap-3">
        <FlaskConical className="size-5 text-muted-foreground" aria-hidden />
        <h1 className="text-lg font-semibold">{live.state?.rig.name ?? t("apps.weblab")}</h1>
        {live.state && <LiveBadge live={live.live} sim={live.state.rig.driver === "sim"} />}
        <span className="ml-auto text-xs text-muted-foreground">{t("weblab.publicNote")}</span>
      </header>
      {live.error ? (
        <p className="text-sm text-muted-foreground">{t("weblab.publicGone")}</p>
      ) : !live.state ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" /> {t("weblab.loading")}
        </p>
      ) : (
        <>
          {live.state.rig.description && <p className="max-w-3xl text-sm text-muted-foreground">{live.state.rig.description}</p>}
          <RigView s={live.state} live={live.live} last={live.last} frames={live.frames} serverNow={live.serverNow} actions={null} cameraPlayUrl={`${publicBase(token)}/camera/play`} />
        </>
      )}
    </main>
  );
}
