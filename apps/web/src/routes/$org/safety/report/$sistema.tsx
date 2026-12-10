import { createFileRoute, notFound } from "@tanstack/react-router";

import { Relatorio } from "@/features/safety/Relatorio";
import type { Sistema } from "@/lib/safety";
import { t } from "@/i18n";

const TITULOS: Record<Sistema, string> = {
  trabalho: `${t("safety.report")} — ${t("safety.tv.work")}`,
  publico: `${t("safety.report")} — ${t("safety.tv.visitors")}`,
};

function isSistema(value: string): value is Sistema {
  return value === "trabalho" || value === "publico";
}

export const Route = createFileRoute("/$org/safety/report/$sistema")({
  validateSearch: (search: Record<string, unknown>) => ({
    ano: search.ano ? Number(search.ano) : undefined,
    mes: search.mes ? Number(search.mes) : undefined,
  }),
  beforeLoad: ({ params }) => {
    if (!isSistema(params.sistema)) throw notFound();
  },
  component: RelatorioPage,
  head: () => ({
    meta: [{ title: `${t("safety.report")} | zc8` }],
  }),
});

function RelatorioPage() {
  const { org, sistema } = Route.useParams();
  const { ano, mes } = Route.useSearch();
  const hoje = new Date();

  return (
    <Relatorio
      org={org}
      sistema={sistema as Sistema}
      titulo={TITULOS[sistema as Sistema]}
      anoInicial={ano ?? hoje.getFullYear()}
      mesInicial={mes ?? hoje.getMonth() + 1}
    />
  );
}
