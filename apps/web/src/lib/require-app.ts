import { notFound, redirect } from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import { APP_CATALOG, type AppSlug } from "@zc8/types";
import { meContextQuery } from "./me-context";

// beforeLoad guard for every private app route: signed in (else -> /login) AND allowed to open
// this app in this org/team per /api/me/context (else 404 -- same response as a nonexistent
// page, so it doesn't reveal which apps a tenant has). The access rule itself lives server-side
// in apps/api/src/access/apps.ts; this only reads its answer.
//
// Each app route calls this itself rather than relying on a parent guard, so a new app can't
// accidentally inherit "public" from the public org/team home routes above it.
type GuardArgs = {
  context: { queryClient: QueryClient };
  location: { href: string };
  params: { org: string; project?: string };
};

export async function requireApp({ context, location, params }: GuardArgs, app: AppSlug) {
  const me = await context.queryClient.ensureQueryData(meContextQuery);
  if (!me) throw redirect({ to: "/login", search: { redirect: location.href } });

  const org = me.orgs.find((o) => o.slug === params.org);
  const allowed =
    APP_CATALOG[app].scope === "org"
      ? org?.apps.includes(app)
      : org?.teams.some((t) => t.slug === params.project && t.apps.includes(app));
  if (!allowed) throw notFound();
  return me;
}
