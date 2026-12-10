import { useState, type ReactNode } from "react";
import type { LinkProps } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import { Search } from "lucide-react";
import { LinkTile, Notice, StaticTile, TileSection } from "@/components/home/Tiles";
import { t } from "@/i18n";

// The app launcher used by /{org}/apps and /{org}/{team}/apps: sections of app tiles with one
// search box over all of them (there are many apps; the sidebar only links to these pages).
export type GridApp = {
  key: string;
  icon: LucideIcon;
  title: string;
  subtitle?: string;
  // absent = listed, not linked (the viewer can't open it)
  link?: LinkProps;
};

export type GridSection = { title: string; apps: GridApp[]; empty?: ReactNode };

export function AppGrid({ sections }: { sections: GridSection[] }) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLocaleLowerCase();
  const match = (a: GridApp) => !needle || `${a.title} ${a.subtitle ?? ""}`.toLocaleLowerCase().includes(needle);
  const total = sections.reduce((n, s) => n + s.apps.length, 0);
  const shown = sections.map((s) => ({ ...s, apps: s.apps.filter(match) }));
  const hits = shown.reduce((n, s) => n + s.apps.length, 0);
  return (
    <div className="flex flex-col gap-8">
      {total > 6 && (
        <label className="relative block">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("home.searchApps")}
            aria-label={t("home.searchApps")}
            className="h-10 w-full rounded-xl border bg-card pr-3 pl-9 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </label>
      )}
      {shown.map((s) =>
        needle && s.apps.length === 0 ? null : (
          <TileSection key={s.title} title={s.title} count={s.apps.length} empty={s.apps.length === 0 ? (s.empty ?? <Notice>{t("home.noApps")}</Notice>) : undefined}>
            {s.apps.map((a) =>
              a.link ? (
                <LinkTile key={a.key} icon={a.icon} title={a.title} subtitle={a.subtitle} {...a.link} />
              ) : (
                <StaticTile key={a.key} icon={a.icon} title={a.title} subtitle={a.subtitle} />
              ),
            )}
          </TileSection>
        ),
      )}
      {needle && hits === 0 && <Notice>{t("home.noAppMatch", { q })}</Notice>}
    </div>
  );
}

// The page header shared by the org/team homes and their apps/teams pages.
export function PageHeader({ back, logo, title, children }: { back?: ReactNode; logo?: string | null; title: string; children?: ReactNode }) {
  return (
    <header className="rounded-2xl border bg-card p-6 shadow-xs">
      {back}
      {logo && <img src={logo} alt="" className={`${back ? "mt-3 " : ""}h-12 max-w-48 object-contain`} />}
      <h1 className={`${back ? "mt-2 " : ""}text-2xl font-bold tracking-tight md:text-3xl`}>{title}</h1>
      {children}
    </header>
  );
}
