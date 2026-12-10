import { Elysia } from "elysia";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { setting } from "../settings/store";
import { subjectToken } from "@zc8/types";
import { auth } from "../lib/auth";
import { PUBLIC_URL, natsWsUrl } from "../lib/public-url";

// Browser NATS connect (apps/docs/src/content/docs/engineering/nats-design.md §4, §5), now backed by the real Better Auth
// session (src/lib/auth.ts) -- the userId/org query-param stand-in this route started with is
// gone; see apps/docs/src/content/docs/engineering/nats-changes.md for that gap's original write-up.
//
// NATS_JWT_ISSUER is deliberately its own env var, not APP_URL (Better Auth's baseURL): the
// issuer claim below has to match services/nats-auth's hardcoded stub issuer
// ("https://app.zc8.test", internal/identity.go) regardless of this API's real address, and
// conflating the two earlier in this build broke local Better Auth cookies (baseURL's protocol
// drives Better Auth's own secure-cookie heuristic -- see src/lib/auth.ts).
//
// The signing key is the same Ed25519 keypair services/nats-auth's BETTER_AUTH_PUBKEY verifies
// against (infra/nats-auth-dev/ba-dev.{pub,priv}.pem) -- a committed, clearly-marked local-dev
// fixture, not real Better Auth's own key management. See apps/docs/src/content/docs/engineering/nats-changes.md.
// Both are settings since D61 (the PEM / creds text itself; NATS_BROWSER_SIGNING_KEY and
// NATS_SENTINEL_CREDS, still read as file paths, are the fallback).
const signingPem = () => setting("nats.browserSigningKey") ?? "";
const sentinelText = () => setting("nats.sentinelCreds") ?? "";
// With PUBLIC_URL, the issuer is the platform's own address (nats-auth: BETTER_AUTH_ISSUER = the same).
const NATS_JWT_ISSUER = process.env.NATS_JWT_ISSUER || PUBLIC_URL || "https://app.zc8.test";

function base64url(input: Buffer): string {
  return input.toString("base64url");
}

// The signing key's public JWK and its key id: the RFC 7638 thumbprint (sha256 over the
// canonical {crv,kty,x}), so the kid changes exactly when the key does. services/nats-auth picks
// the verification key by this kid from the JWKS below (apps/docs/src/content/docs/engineering/decisions.md D12) -- a key
// rotation is "publish both keys, switch signing", with no nats-auth redeploy.
function signingKey() {
  const privateKey = createPrivateKey(signingPem());
  const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as { crv: string; kty: string; x: string };
  const kid = createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })).digest("base64url");
  return { privateKey, jwk, kid };
}

function signNatsJWT(userId: string, org: string): string {
  const { privateKey, kid } = signingKey();
  const header = base64url(Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid })));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64url(
    Buffer.from(
      JSON.stringify({
        iss: NATS_JWT_ISSUER,
        aud: "nats",
        sub: userId,
        activeOrganizationId: org,
        iat: now,
        exp: now + 900, // ≤15min per apps/docs/src/content/docs/engineering/nats-design.md §4
      }),
    ),
  );
  const signingInput = `${header}.${payload}`;
  const signature = sign(null, Buffer.from(signingInput), privateKey);
  return `${signingInput}.${base64url(signature)}`;
}

export const natsRoutes = new Elysia()
  // Verification key for services/nats-auth's resolveMember (and, eventually, any other
  // EdDSA JWT consumer) -- apps/docs/src/content/docs/engineering/nats-design.md §4: "The callout verifies it against
  // GET /api/.well-known/jwks.json".
  .get(
    "/api/.well-known/jwks.json",
    ({ set }) => {
      if (!signingPem()) {
        set.status = 503;
        return { error: "NATS browser signing key not configured (NATS_BROWSER_SIGNING_KEY)" };
      }
      const { jwk, kid } = signingKey();
      set.headers["cache-control"] = "public, max-age=300";
      return { keys: [{ ...jwk, alg: "EdDSA", use: "sig", kid }] };
    },
    { detail: { summary: "JWKS for browser-issued NATS JWTs", tags: ["nats"] } },
  )
  // apps/docs/src/content/docs/engineering/nats-design.md §4: returns { sentinelJwt, token, wsUrl }. Returns sentinelCreds (the
  // full sentinel.creds file content: JWT + nkey seed), not a bare sentinelJwt -- nats.ws's
  // credsAuthenticator needs both to sign the server's nonce challenge locally, the same way
  // every Go service's nats.UserCredentials(path) already does; the sentinel has zero
  // permissions on its own ("allowed nothing" per §4), so its seed isn't sensitive to hand to
  // the browser. See apps/docs/src/content/docs/engineering/nats-changes.md.
  //
  // userId/org come from the real session now: sub = session.user.id, activeOrganizationId =
  // session.session.activeOrganizationId (set by Better Auth's organization plugin via its own
  // setActiveOrganization endpoint -- apps/web calls that on login/org-switch).
  .get(
    "/api/nats/connect",
    async ({ request, set }) => {
      if (!signingPem() || !sentinelText()) {
        set.status = 503;
        return { error: "NATS browser connect not configured" };
      }
      const authSession = await auth.api.getSession({ headers: request.headers });
      if (!authSession) {
        set.status = 401;
        return { error: "not authenticated" };
      }
      if (!authSession.session.activeOrganizationId) {
        set.status = 409;
        return { error: "no active organization on this session" };
      }
      const sentinelCreds = sentinelText();
      // Subject tokens, not dashed uuids: sub/org end up in rt.{org}.… permissions (subjectToken).
      const token = signNatsJWT(subjectToken(authSession.user.id), subjectToken(authSession.session.activeOrganizationId));
      return { sentinelCreds, token, wsUrl: natsWsUrl() };
    },
    { detail: { summary: "Issue a short-lived NATS JWT + sentinel creds for the browser", tags: ["nats"] } },
  );
