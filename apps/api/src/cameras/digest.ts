// HTTP Digest authentication (RFC 7616, MD5 / qop=auth) for camera and recorder device APIs (D71):
// fetch has none built in. One challenge round trip, then the authorized request.
import { createHash, randomBytes } from "node:crypto";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

export function parseChallenge(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /(\w+)=(?:"([^"]*)"|([^,\s]*))/g;
  for (const m of header.replace(/^Digest\s+/i, "").matchAll(re)) out[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? "";
  return out;
}

export function digestHeader(ch: Record<string, string>, method: string, uri: string, user: string, pass: string, cnonce = randomBytes(8).toString("hex"), nc = "00000001") {
  const ha1 = md5(`${user}:${ch.realm}:${pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = ch.qop?.split(",").map((s) => s.trim()).includes("auth") ? "auth" : undefined;
  const response = qop ? md5(`${ha1}:${ch.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${ch.nonce}:${ha2}`);
  const parts = [`username="${user}"`, `realm="${ch.realm}"`, `nonce="${ch.nonce}"`, `uri="${uri}"`, `response="${response}"`, `algorithm=MD5`];
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  if (ch.opaque) parts.push(`opaque="${ch.opaque}"`);
  return `Digest ${parts.join(", ")}`;
}

// GET with digest (or basic, if that is what the device asks for). Throws on network errors / timeouts.
export async function digestGet(url: string, user: string, pass: string, timeoutMs = 6000): Promise<Response> {
  const u = new URL(url);
  const first = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
  if (first.status !== 401) return first;
  await first.body?.cancel();
  const www = first.headers.get("www-authenticate") ?? "";
  const auth = /^basic/i.test(www) ? `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` : digestHeader(parseChallenge(www), "GET", u.pathname + u.search, user, pass);
  return fetch(url, { headers: { authorization: auth }, signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
}
