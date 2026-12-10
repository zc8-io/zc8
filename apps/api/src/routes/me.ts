import { Elysia } from "elysia";
import { auth } from "../lib/auth";
import { getMeContext } from "../access/apps";

// What the signed-in user can see: their orgs (with role), the org-scoped apps they may open,
// and their teams (all of the org's teams for an owner/admin) with each team's apps. Drives
// apps/web's sidebar and requireApp guard. Access rule: src/access/apps.ts.
export const meRoutes = new Elysia().get(
  "/api/me/context",
  async ({ request, set }) => {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      set.status = 401;
      return { error: "not signed in" };
    }
    const ctx = await getMeContext(session.user.id);
    if (!ctx) {
      set.status = 401;
      return { error: "unknown user" };
    }
    return ctx;
  },
  { detail: { summary: "Orgs, teams and apps the signed-in user can access", tags: ["me"] } },
);
