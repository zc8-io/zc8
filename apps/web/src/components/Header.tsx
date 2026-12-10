import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { meContextQuery } from "@/lib/me-context";
import { LogIn, LogOut } from "lucide-react";
import { authClient, useSession } from "@/lib/auth-client";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { ModeToggle } from "@/components/mode-toggle";
import { LocaleToggle } from "@/components/locale-toggle";
import { NotificationsBell } from "@/components/NotificationsBell";
import { brandLogo, type Brand } from "@/lib/public-content";
import { t } from "@/i18n";

const ZC8_SITES = ["https://zc8.io", "https://zc8.org"] as const;

interface Props {
  // Present on every page nested under an org -- clicking the org name goes to that org's own
  // white-labeled home (/$org), not back to zc8's root. Omitted on the root landing page itself
  // (there's no org context yet, so just the brand).
  org?: { slug: string; name: string };
  // The org's white-label branding (enterprise plan): replaces "zc8" with its logo/name.
  brand?: Brand;
}

// Shared top bar: "zc8" always links to / (the platform root); the org name (when present)
// links to /$org (that org's own public home) instead -- so from anywhere inside an org,
// "home" means that org's white-labeled page, not zc8's generic landing page. Sign-in/out
// lives here too since it's the one thing every page under an org -- public or private --
// should be able to reach.
export function Header({ org, brand }: Props) {
  const logo = brandLogo(brand ?? null);
  const { data: session } = useSession();
  const { data: me } = useQuery({ ...meContextQuery, enabled: !!session });
  const myOrgs = me?.orgs ?? [];

  // Multi-org switch (Better Auth "active organization"): set it, then go to that org's home.
  async function switchOrg(slug: string) {
    const target = myOrgs.find((o) => o.slug === slug);
    if (!target) return;
    await authClient.organization.setActive({ organizationId: target.id });
    window.location.href = `/${slug}`;
  }

  return (
    <div className="flex items-center justify-between gap-4 border-b bg-card/60 px-4 py-2 text-sm">
      <nav className="flex items-center gap-2 font-medium">
        <SidebarTrigger />
        {/* White label (D41): the brand replaces zc8's name/logo; the organization keeps its own name. */}
        {brand && org ? (
          <Link to="/$org" params={{ org: org.slug }} className="flex items-center gap-2 hover:underline">
            {logo && <img src={logo} alt="" className="h-6 max-w-32 object-contain" />}
            {(!logo || brand.name) && <span>{brand.name ?? "zc8"}</span>}
          </Link>
        ) : (
          <Link to="/" className="hover:underline">
            zc8
          </Link>
        )}
        {org && (
          <>
            <span className="text-muted-foreground">/</span>
            <Link to="/$org" params={{ org: org.slug }} className="hover:underline">
              {org.name}
            </Link>
          </>
        )}
      </nav>
      <div className="flex items-center gap-2">
        {/* zc8's own sites, only on zc8's look: a white-labeled org shows its brand, not ours (D41). */}
        {!brand && (
          <span className="hidden items-center gap-3 text-muted-foreground md:flex">
            {ZC8_SITES.map((href) => (
              <a key={href} href={href} target="_blank" rel="noopener" className="hover:text-foreground hover:underline">
                {new URL(href).host}
              </a>
            ))}
          </span>
        )}
        <LocaleToggle />
        <ModeToggle />
        {session && <NotificationsBell />}
        {session ? (
          <div className="flex items-center gap-2 text-muted-foreground">
            {myOrgs.length > 1 && (
              <select
                aria-label={t("nav.switchOrg")}
                value={org?.slug ?? ""}
                onChange={(e) => void switchOrg(e.target.value)}
                className="rounded border bg-background px-2 py-1 text-sm"
              >
                {!org && <option value="">{t("nav.orgPlaceholder")}</option>}
                {myOrgs.map((o) => (
                  <option key={o.slug} value={o.slug}>{o.name}</option>
                ))}
              </select>
            )}
            <span className="hidden sm:inline">{session.user.email}</span>
            <button
              type="button"
              onClick={() => authClient.signOut().then(() => window.location.reload())}
              className="flex items-center gap-1 rounded px-2 py-1 hover:bg-muted"
            >
              <LogOut className="size-4" /> {t("auth.signOut")}
            </button>
          </div>
        ) : (
          <Link
            to="/login"
            search={{ redirect: typeof window !== "undefined" ? window.location.href : undefined }}
            className="flex items-center gap-1 rounded px-2 py-1 hover:bg-muted"
          >
            <LogIn className="size-4" /> {t("auth.signIn")}
          </Link>
        )}
      </div>
    </div>
  );
}
