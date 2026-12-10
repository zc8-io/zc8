import { PainelCruz } from "@/features/safety/PainelCruz";
import type { Painel, Sistema } from "@/lib/safety";
import { t } from "@/i18n";

// The Safety app's lobby panels (DECISIONS.md D76): the green cross of the month for the work
// committee ("work") or the floating population ("public"). The Safety app owns them; the same panel
// renders in the app (/{org}/safety/panel/{system}, session), on a kiosk (player token, a playlist item
// or screen content "safety/{system}") and behind a panel link (/s/{token}). Only the loader differs.
export type PanelSystem = "work" | "public";
export const PANEL_SYSTEMS: PanelSystem[] = ["work", "public"];

const LABELS = {
  work: () => ({ sistema: "trabalho" as Sistema, titulo: t("safety.panel.workTitle"), labelRed: t("safety.panel.workRed"), labelYellow: t("safety.panel.workYellow"), streakLabel: t("safety.panel.workStreak") }),
  public: () => ({ sistema: "publico" as Sistema, titulo: t("safety.panel.visitorsTitle"), labelRed: t("safety.panel.visitorsRed"), labelYellow: t("safety.panel.visitorsYellow"), streakLabel: t("safety.panel.visitorsStreak") }),
};

export const panelTitle = (system: PanelSystem) => LABELS[system]().titulo;

export function SafetyPanel({ system, load, ano, mes }: { system: PanelSystem; load?: (s: Sistema, ano: number, mes: number) => Promise<Painel>; ano?: number; mes?: number }) {
  const now = new Date();
  return <PainelCruz {...LABELS[system]()} ano={ano ?? now.getFullYear()} mes={mes ?? now.getMonth() + 1} {...(load ? { carregarPainel: load } : {})} />;
}

// What a kiosk editor calls an app page ("safety/work" -> "Safety: <work panel title>").
export const kioskPageLabel = (page: string) => {
  const s = pageSystem(page);
  return s ? `${t("apps.safety")}: ${panelTitle(s)}` : page;
};

// "safety/work" -> "work" (a kiosk page key, apps/api KIOSK_PAGES)
export const pageSystem = (page: string): PanelSystem | null => (page === "safety/work" ? "work" : page === "safety/public" ? "public" : null);
