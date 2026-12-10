import { createFileRoute } from "@tanstack/react-router";
import { PlayerPage } from "@/features/kiosk/PlayerPage";
import { t } from "@/i18n";

// /d/{screen} -- one screen of a player (its UUIDv7), opened by the display agent on its monitor (D49).
export const Route = createFileRoute("/d/$screen")({
  component: function ScreenRoute() {
    const { screen } = Route.useParams();
    return <PlayerPage screen={screen} />;
  },
  head: () => ({ meta: [{ title: `zc8 · ${t("player.title")}` }] }),
});
