import { Link } from "@tanstack/react-router";
import { ExternalLink, Globe } from "lucide-react";
import { instanceUi } from "@/lib/apps";
import { APP_CATALOG, isAppSlug } from "@zc8/types";
import type { PublicPage } from "@/lib/public-content";
import { t } from "@/i18n";

// The org's/team's own websites: zc8's landing page is the platform side of an org; its
// independent site (and social pages, docs...) are linked from here, never embedded.
export function SiteLinks({ page }: { page: PublicPage }) {
  if (!page || (!page.websiteUrl && !page.links?.length)) return null;
  const host = (u: string) => {
    try {
      return new URL(u).host.replace(/^www\./, "");
    } catch {
      return u;
    }
  };
  return (
    <div className="mt-4 flex flex-wrap gap-2">
      {page.websiteUrl && (
        <a href={page.websiteUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          <Globe className="size-4" /> {host(page.websiteUrl)}
        </a>
      )}
      {page.links?.map((l) => (
        <a key={l.url} href={l.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded-lg border bg-background px-3 py-1.5 text-sm hover:bg-muted">
          {l.label} <ExternalLink className="size-3.5 text-muted-foreground" />
        </a>
      ))}
    </div>
  );
}

// Page body: plain text with paragraphs (line breaks kept).
export function PageBody({ page }: { page: PublicPage }) {
  if (!page) return null;
  return (
    <>
      {page.tagline && <p className="mt-2 font-medium text-foreground/80">{page.tagline}</p>}
      {page.body && <p className="mt-2 whitespace-pre-line text-muted-foreground">{page.body}</p>}
    </>
  );
}

// An org at a glance: one card per team with the icons of the apps it uses -- teams are what an
// org is made of, apps are what each team does.
export function TeamCards({ org, teams, signedIn }: { org: string; teams: { slug: string; name: string; modules: string[] }[]; signedIn: boolean }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {teams.map((tm) => {
        const icons = tm.modules
          .filter(isAppSlug)
          .map((a) => ({ a, ui: instanceUi({ app: a, scope: APP_CATALOG[a].scope }) }))
          .filter((x): x is { a: (typeof x)["a"]; ui: NonNullable<(typeof x)["ui"]> } => !!x.ui)
          .filter((x, i, all) => all.findIndex((y) => y.ui.to === x.ui.to) === i);
        return (
          <Link
            key={tm.slug}
            to={signedIn ? "/$org/$project/apps" : "/$org/$project"}
            params={{ org, project: tm.slug }}
            className="group flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs transition-colors hover:border-primary/40 hover:bg-accent/40"
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="truncate font-medium">{tm.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{t("home.teamAppCount", { n: icons.length })}</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {icons.length ? (
                icons.map(({ a, ui }) => (
                  <span key={a} title={ui.label} className="flex size-7 items-center justify-center rounded-md bg-accent text-accent-foreground">
                    <ui.icon className="size-4" />
                  </span>
                ))
              ) : (
                <span className="text-xs text-muted-foreground">{t("home.noTeamApps")}</span>
              )}
            </div>
          </Link>
        );
      })}
    </div>
  );
}

export function Stat({ n, label }: { n: number; label: string }) {
  return (
    <div className="rounded-xl border bg-card px-4 py-3 shadow-xs">
      <div className="text-2xl font-semibold tabular-nums">{n}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  );
}
