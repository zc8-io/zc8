import { queryOptions } from "@tanstack/react-query";
import { notFound } from "@tanstack/react-router";
import { API_URL } from "@/lib/host";

// Public, unauthenticated content (apps/api/src/routes/public.ts) for the root landing page
// and each org/team's own public page -- a new org or team's page is a Postgres row there,
// never a new route file here.

export type PublicPage = {
  tagline: string;
  body: string;
  heroImageUrl: string | null;
  websiteUrl: string | null; // the org's/team's own site (its independent website)
  links: { label: string; url: string }[];
} | null;

// White-label branding (enterprise plan): shown instead of zc8's name/logo on the org's pages.
// logoUrl is an API path -- prefix it with API_URL (brandLogo below).
export type Brand = { name: string | null; logoUrl: string | null } | null;
export const brandLogo = (b: Brand) => (b?.logoUrl ? `${API_URL}${b.logoUrl}` : null);

export const publicOrgsQuery = queryOptions({
  queryKey: ["public-orgs"],
  queryFn: async (): Promise<{ orgs: { slug: string; name: string }[] }> => {
    const res = await fetch(`${API_URL}/api/public/orgs`);
    if (!res.ok) throw new Error(`/api/public/orgs responded ${res.status}`);
    return res.json();
  },
});

export const publicOrgPageQuery = (org: string) =>
  queryOptions({
    queryKey: ["public-org-page", org],
    queryFn: async (): Promise<{
      org: { slug: string; name: string };
      brand: Brand;
      page: PublicPage;
      teams: { slug: string; name: string; modules: string[] }[];
    }> => {
      const res = await fetch(`${API_URL}/api/public/pages/${org}`);
      // Unknown org -> the route's notFound, not an error screen. This replaced the hardcoded
      // KNOWN_ORGS allowlist: whether an org exists is now just whether its row exists.
      if (res.status === 404) throw notFound();
      if (!res.ok) throw new Error(`/api/public/pages/${org} responded ${res.status}`);
      return res.json();
    },
  });

export const publicTeamPageQuery = (org: string, team: string) =>
  queryOptions({
    queryKey: ["public-team-page", org, team],
    queryFn: async (): Promise<{
      org: { slug: string; name: string };
      brand: Brand;
      team: { slug: string; name: string; modules: string[] };
      page: PublicPage;
    }> => {
      const res = await fetch(`${API_URL}/api/public/pages/${org}/${team}`);
      if (res.status === 404) throw notFound();
      if (!res.ok) throw new Error(`/api/public/pages/${org}/${team} responded ${res.status}`);
      return res.json();
    },
  });
