// Service token -- the credential for internal machine callers that have no user session: the
// Go MQTT input reading the registry, the maps proxy calling the timeseries API, scripts. One
// bearer token, SHA-256 at rest (SERVICE_TOKEN_HASH, falling back to the older
// REGISTRY_WRITE_TOKEN_HASH so existing deployments keep working), compared in constant time.
// A valid service token is *platform-wide* access (src/access/guard.ts) -- never hand it to a
// browser. Users authenticate with their Better Auth session instead.
import { createHash, timingSafeEqual } from "crypto";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

// Fails closed: unconfigured hash = no service token is ever valid.
export function verifyServiceToken(authorizationHeader: string | null | undefined): boolean {
  const expected = process.env.SERVICE_TOKEN_HASH ?? process.env.REGISTRY_WRITE_TOKEN_HASH;
  if (!expected) return false;
  if (!authorizationHeader?.startsWith("Bearer ")) return false;
  const provided = authorizationHeader.slice("Bearer ".length).trim();
  if (!provided) return false;

  const providedHash = Buffer.from(sha256Hex(provided), "hex");
  const expectedHash = Buffer.from(expected, "hex");
  // timingSafeEqual throws on mismatched lengths -- a malformed configured hash just fails.
  if (providedHash.length !== expectedHash.length) return false;
  return timingSafeEqual(providedHash, expectedHash);
}
