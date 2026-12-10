// White-label hostname rules and DNS TXT ownership check (apps/docs/src/content/docs/engineering/decisions.md D17).
//
// An org proves it controls a hostname by publishing
//     _zc8-verify.{hostname}   TXT   "zc8-verify={token}"
// and pointing the hostname itself (CNAME/A) at the platform edge. Only verified hostnames get a
// certificate: the edge asks GET /api/domains/tls-ask?domain=... before on-demand issuance.
import { Resolver } from "node:dns/promises";
import { randomBytes } from "node:crypto";

const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// The platform's own hosts (and anything under them) are never an org's white-label domain.
export const platformHosts = () =>
  (process.env.PLATFORM_HOSTS ?? "zc8.io,zc8.example.com,localhost")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

export function normalizeHostname(input: string): string {
  return input.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/:].*$/, "").replace(/\.$/, "");
}

// Why a hostname can't be registered, or null.
export function hostnameProblem(hostname: string): string | null {
  if (!HOSTNAME.test(hostname)) return "not a valid hostname (e.g. iot.example.edu.br)";
  if (platformHosts().some((p) => hostname === p || hostname.endsWith(`.${p}`))) return "platform hostnames can't be registered";
  return null;
}

export const newVerificationToken = () => randomBytes(16).toString("hex");
export const txtName = (hostname: string) => `_zc8-verify.${hostname}`;
export const txtValue = (token: string) => `zc8-verify=${token}`;

type ResolveTxt = (name: string) => Promise<string[][]>;

function defaultResolver(): ResolveTxt {
  const r = new Resolver({ timeout: 5000, tries: 2 });
  // Public resolvers by default: a fresh record is visible without waiting for a local cache.
  const servers = (process.env.DNS_RESOLVERS ?? "1.1.1.1,8.8.8.8").split(",").map((s) => s.trim()).filter(Boolean);
  if (servers.length) r.setServers(servers);
  return (name) => r.resolveTxt(name);
}

export type VerifyResult = { ok: true } | { ok: false; error: string };

// TXT records may be split into several strings; they're joined per record, as DNS intends.
export async function verifyDomainTxt(hostname: string, token: string, resolveTxt: ResolveTxt = defaultResolver()): Promise<VerifyResult> {
  let records: string[][];
  try {
    records = await resolveTxt(txtName(hostname));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return { ok: false, error: `no TXT record at ${txtName(hostname)} yet` };
    return { ok: false, error: `DNS lookup failed (${code ?? (err as Error).message})` };
  }
  const want = txtValue(token);
  if (records.some((chunks) => chunks.join("").trim() === want)) return { ok: true };
  return { ok: false, error: `TXT record at ${txtName(hostname)} doesn't contain ${want}` };
}
