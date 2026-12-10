import { createAuthClient } from "better-auth/react";
import { organizationClient } from "better-auth/client/plugins";
import { API_URL } from "@/lib/host";

// Real Better Auth client (apps/api/src/lib/auth.ts is the server side) -- credentials:
// "include" so the session cookie round-trips cross-origin in dev (API on :3333, web on
// :3000); apps/api's cors() config (src/index.ts) is the matching server-side half.

export const authClient = createAuthClient({
  baseURL: API_URL,
  fetchOptions: { credentials: "include" },
  plugins: [organizationClient({ teams: { enabled: true } })],
});

export const { useSession, signIn, signOut } = authClient;
