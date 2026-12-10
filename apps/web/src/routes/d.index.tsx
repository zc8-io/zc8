import { createFileRoute } from "@tanstack/react-router";
import { PlayerPage } from "@/features/kiosk/PlayerPage";
import { t } from "@/i18n";

// /d -- a player's first screen, or the pairing code (features/kiosk/PlayerPage.tsx).
export const Route = createFileRoute("/d/")({
  component: () => <PlayerPage />,
  head: () => ({ meta: [{ title: `zc8 · ${t("player.title")}` }] }),
});
