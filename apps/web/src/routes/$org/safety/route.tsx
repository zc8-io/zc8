import { createFileRoute, Outlet } from "@tanstack/react-router";
import { requireApp } from "@/lib/require-app";
import { validateTeamSearch } from "@/lib/team-search";
import { t } from "@/i18n";

// Private: data entry/management for the Safety app (index, work, visitors, report/$sistema are all
// edit/admin views; panel/$system is the lobby panel page (D76), which a kiosk shows with its player
// token and a panel link (/s/{token}) shares -- there are no anonymous pages any more).
export const Route = createFileRoute("/$org/safety")({
  validateSearch: validateTeamSearch,
  beforeLoad: (ctx) => requireApp(ctx, "safety"),
  component: SafetyLayout,
  head: () => ({
    meta: [
      { title: `${t("apps.safety")} | zc8` },
      {
        name: "description",
        content: t("safety.brandSubtitle"),
      },
    ],
  }),
});

function SafetyLayout() {
  return (
    <div className="flex h-screen flex-col">
      {/* Cabeçalho fixo com a identidade da Segurança do Trabalho, que
          organiza e coleta os dados que abastecem os painéis de segurança. */}
      <header className="flex items-center gap-3 border-b border-gray-200 bg-white px-6 py-3">
        <img
          src="/seguranca-do-trabalho.jpg"
          alt={t("apps.safety")}
          className="h-12 w-auto"
        />
        <div className="leading-tight">
          <p className="text-sm font-semibold text-gray-800">
            {t("safety.brand")}
          </p>
          <p className="text-xs text-gray-500">
            {t("safety.brandSubtitle")}
          </p>
        </div>
      </header>
      <div className="flex-1 overflow-auto">
        <Outlet />
      </div>
    </div>
  );
}
