// zctv-agent releases for remote updates (DECISIONS.md D77). The manifest (services/zctv-agent/release.sh:
// { version, files: { "linux/amd64": { url, sha256 }, ... } }) lives wherever the platform admin hosts it --
// Settings "media.agentManifestUrl"; file urls are relative to it. apps/api reads it (cached 5 min), sends an
// agent the entry for its platform, and proxies the download so the agent only ever talks to its own API.
import { setting } from "../settings/store";

export type Manifest = { version: string; files: Record<string, { url: string; sha256: string }> };

let cache: { at: number; url: string; m: Manifest | null } | null = null;

export async function agentManifest(): Promise<Manifest | null> {
  const url = setting("media.agentManifestUrl");
  if (!url) return null;
  // a good manifest is kept 5 min, a failure only 30 s (a fixed URL or server shows up quickly)
  if (cache && cache.url === url && Date.now() - cache.at < (cache.m ? 5 * 60_000 : 30_000)) return cache.m;
  let m: Manifest | null = null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const j = (await res.json()) as Manifest;
    const valid =
      res.ok &&
      /^\d+\.\d+\.\d+$/.test(j?.version ?? "") &&
      j.files &&
      Object.entries(j.files).every(([p, f]) => /^[a-z0-9]+\/[a-z0-9]+$/.test(p) && typeof f?.url === "string" && /^[0-9a-f]{64}$/.test(f?.sha256 ?? ""));
    m = valid ? j : null;
    if (!valid) console.warn("[zctv] agent manifest is not valid:", url);
  } catch (err) {
    console.warn("[zctv] agent manifest unreachable:", (err as Error).message);
  }
  cache = { at: Date.now(), url, m };
  return m;
}

// "linux/amd64" <-> "linux-amd64" (a path segment)
export const platformSlug = (p: string) => p.replace("/", "-");

// The release file for one platform, absolute URL.
export async function releaseFile(platform: string) {
  const m = await agentManifest();
  const f = m?.files[platform];
  if (!m || !f) return null;
  return { version: m.version, sha256: f.sha256, url: new URL(f.url, setting("media.agentManifestUrl")!).toString() };
}
