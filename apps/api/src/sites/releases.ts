// Signed release manifests (D84; tools/zc-release). An envelope is { manifest, sig, key }: manifest = the
// exact signed bytes (base64 of the manifest JSON), sig = Ed25519 over those bytes (base64), key = the
// signer's public key (base64, 32 bytes). Accepted only when the key is one of sites.releaseKeys and the
// signature checks; the zc-agent checks the same signature again against the keys it carries, so neither
// this API nor its database can make a site run something unsigned.
import { setting } from "../settings/store";
import type { ReleaseBody, SiteChannel } from "../db/sites/schema";
import { b64, ed25519Verify } from "./crypto";

export type Envelope = { manifest: string; sig: string; key: string };

// The site protocol this API speaks, and the oldest it still serves (N-2). Older sites get updateNeeded.
export const SITE_PROTOCOL = 1;
export const SITE_PROTOCOL_MIN = Math.max(1, SITE_PROTOCOL - 2);

export function releaseKeys(): string[] {
  return (setting("sites.releaseKeys") ?? "")
    .split(/[\s,]+/)
    .map((k) => k.trim())
    .filter((k) => b64(k)?.length === 32);
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const DIGEST_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;

export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  if (!x || !y) return a.localeCompare(b);
  for (let i = 1; i <= 3; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d) return d;
  }
  if (x[4] && !y[4]) return -1; // 1.2.0-rc.1 < 1.2.0
  if (!x[4] && y[4]) return 1;
  return (x[4] ?? "").localeCompare(y[4] ?? "");
}

// Verify and parse an envelope. Returns the manifest or why it was refused.
export function openEnvelope(env: Envelope, keys = releaseKeys()): { body: ReleaseBody } | { error: string } {
  if (!keys.length) return { error: "no release keys are set (Settings › Sites › sites.releaseKeys)" };
  const key = b64(env.key);
  const sig = b64(env.sig);
  const bytes = b64(env.manifest);
  if (!key || key.length !== 32 || !sig || sig.length !== 64 || !bytes) return { error: "malformed envelope" };
  const keyB64 = Buffer.from(key).toString("base64");
  if (!keys.some((k) => Buffer.from(b64(k)!).toString("base64") === keyB64)) return { error: "signed with a key that isn't a release key" };
  if (!ed25519Verify(key, bytes, sig)) return { error: "bad signature" };
  let body: ReleaseBody;
  try {
    body = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return { error: "the manifest isn't JSON" };
  }
  const problem = checkBody(body);
  return problem ? { error: problem } : { body };
}

function checkBody(b: ReleaseBody): string | null {
  if (b?.schema !== 1) return "unknown manifest schema";
  if (!SEMVER.test(b.version ?? "")) return "version must be semver (1.2.3)";
  if (!(["stable", "beta"] as SiteChannel[]).includes(b.channel)) return "channel must be stable or beta";
  if (!Number.isInteger(b.protocol?.min) || !Number.isInteger(b.protocol?.max) || b.protocol.min > b.protocol.max) return "bad protocol range";
  if (typeof b.migrations !== "boolean") return "migrations must be true or false";
  if (!b.images || typeof b.images !== "object" || !Object.keys(b.images).length) return "no images";
  for (const [svc, ref] of Object.entries(b.images)) if (!/^[a-z0-9][a-z0-9_-]*$/.test(svc) || !DIGEST_REF.test(ref)) return `image ${svc} must be pinned by digest (name@sha256:...)`;
  for (const [agent, files] of Object.entries(b.binaries ?? {}))
    for (const [p, f] of Object.entries(files)) if (!/^[a-z0-9-]+$/.test(agent) || !/^[a-z0-9]+\/[a-z0-9]+$/.test(p) || typeof f?.url !== "string" || !/^[0-9a-f]{64}$/.test(f?.sha256 ?? "")) return `binary ${agent} ${p} is malformed`;
  return null;
}
