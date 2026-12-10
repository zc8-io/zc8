import { createFileRoute, Link } from "@tanstack/react-router";
import { t } from "@/i18n";

export const Route = createFileRoute("/$org/safety/")({
  component: SafetyPage,
});

function SafetyPage() {
  const { org } = Route.useParams();
  return (
    <main className="flex min-h-screen flex-col items-center justify-center p-8 gap-8">
      <div className="text-center">
        <h1 className="text-4xl font-bold mb-2">{t("safety.brand")}</h1>
        <p className="text-lg text-gray-600">
          {t("safety.indexIntro")}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 max-w-2xl w-full">
        <Link
          to="/$org/safety/work"
          params={{ org }}
          className="group rounded-xl border border-green-200 bg-green-50 p-6 transition-colors hover:bg-green-100"
        >
          <div className="text-3xl mb-2">🦺</div>
          <h2 className="text-xl font-semibold mb-1">{t("safety.tv.work")}</h2>
          <p className="text-gray-600 text-sm mb-4">
            {t("safety.workBlurb")}
          </p>
          <span className="inline-flex items-center gap-1 font-medium text-green-700">
            {t("common.edit")}
            <span className="transition-transform group-hover:translate-x-1">→</span>
          </span>
        </Link>

        <Link
          to="/$org/safety/visitors"
          params={{ org }}
          className="group rounded-xl border border-blue-200 bg-blue-50 p-6 transition-colors hover:bg-blue-100"
        >
          <div className="text-3xl mb-2">👥</div>
          <h2 className="text-xl font-semibold mb-1">{t("safety.tv.visitors")}</h2>
          <p className="text-gray-600 text-sm mb-4">
            {t("safety.visitorsBlurb")}
          </p>
          <span className="inline-flex items-center gap-1 font-medium text-blue-700">
            {t("common.edit")}
            <span className="transition-transform group-hover:translate-x-1">→</span>
          </span>
        </Link>
      </div>

      {/* Painéis da recepção (D76): páginas do app, que um quiosque mostra ou um link público compartilha */}
      <div className="flex flex-wrap justify-center gap-6 text-sm">
        <Link
          to="/$org/safety/panel/$system"
          params={{ org, system: "work" }}
          className="font-medium text-green-700 hover:underline"
        >
          {t("safety.tvWork")}
        </Link>
        <Link
          to="/$org/safety/panel/$system"
          params={{ org, system: "public" }}
          className="font-medium text-blue-700 hover:underline"
        >
          {t("safety.tvVisitors")}
        </Link>
      </div>
    </main>
  );
}
