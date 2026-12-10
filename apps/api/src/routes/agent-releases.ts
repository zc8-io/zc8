// Native agents' releases and installs (DECISIONS.md D97). Agents that run as OS services (kiozc-agent; pc-agent
// next) update themselves from the signed zc8 releases (sites.releases, uploaded by platform admins from
// tools/zc-release): the agent verifies the envelope with the keys it carries, so these routes only find and
// relay -- they are public (releases and binaries aren't secret, and nothing here is trusted by the agent).
//
//   GET /api/agents/release?agent=&platform=os/arch&channel=stable|beta
//        -> the newest release on that channel with that agent for that platform:
//           { version, envelope, sha256, path }   (404: none)
//   GET /api/agents/download/:version/:agent/:platform   the binary (platform as os-arch), proxied from its URL in
//        the release (absolute, e.g. a GitHub release asset, or relative to agents.releaseBaseUrl) and checked
//        against the release's SHA-256 before it is served
//   GET /api/install/:agent.sh | :agent.ps1      first install: detects the OS/arch, downloads the newest stable
//        binary, checks its SHA-256, runs `{agent} install --api {PUBLIC_URL}`. Then the agent updates itself.
import { Elysia, t } from "elysia";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { releases } from "../db/sites/schema";
import { compareVersions } from "../sites/releases";
import { setting } from "../settings/store";
import { appUrl } from "../lib/public-url";

// Agents installed natively (an install script each); the others run in containers and update with their site.
export const NATIVE_AGENTS = ["kiozc-agent"] as const;
const PLATFORM = /^[a-z0-9]+\/[a-z0-9]+$/;

export async function newestAgentRelease(agent: string, platform: string, channel: "stable" | "beta") {
  // beta players take stable releases too (whichever is newer)
  const rows = await db
    .select()
    .from(releases)
    .where(and(eq(releases.withdrawn, false), ...(channel === "stable" ? [eq(releases.channel, "stable")] : [])));
  const withIt = rows.filter((r) => r.body.binaries?.[agent]?.[platform]).sort((a, b) => compareVersions(b.version, a.version));
  const r = withIt[0];
  if (!r) return null;
  const file = r.body.binaries![agent]![platform]!;
  return { version: r.version, envelope: { manifest: r.manifest, sig: r.sig, key: r.keyId }, sha256: file.sha256, url: file.url, path: `/api/agents/download/${r.version}/${agent}/${platform.replace("/", "-")}` };
}

// a small cache: a fleet updating at once downloads each file from the host once
const files = new Map<string, { at: number; bytes: Uint8Array }>();

export const agentReleaseRoutes = new Elysia()
  .get(
    "/api/agents/release",
    async ({ query, set }) => {
      if (!PLATFORM.test(query.platform)) return ((set.status = 400), { error: "platform: os/arch" });
      const r = await newestAgentRelease(query.agent, query.platform, query.channel === "beta" ? "beta" : "stable");
      if (!r) return ((set.status = 404), { error: "no release with this agent for this platform" });
      return { version: r.version, envelope: r.envelope, sha256: r.sha256, path: r.path };
    },
    {
      query: t.Object({ agent: t.String({ pattern: "^[a-z0-9][a-z0-9_-]*$", maxLength: 40 }), platform: t.String({ maxLength: 40 }), channel: t.Optional(t.String({ maxLength: 10 })) }),
      detail: { summary: "The newest signed release of a native agent for a platform (D97)", tags: ["agents"] },
    },
  )
  .get(
    "/api/agents/download/:version/:agent/:platform",
    async ({ params, set }) => {
      const platform = params.platform.replace("-", "/");
      const [r] = await db.select().from(releases).where(and(eq(releases.version, params.version), eq(releases.withdrawn, false)));
      const f = r?.body.binaries?.[params.agent]?.[platform];
      const base = setting("agents.releaseBaseUrl");
      if (!r || !f) return ((set.status = 404), { error: "no such release file" });
      // a file URL is absolute (e.g. a GitHub release asset) or relative to agents.releaseBaseUrl
      const absolute = /^https?:\/\//.test(f.url);
      if (!absolute && !base) return ((set.status = 503), { error: "agents.releaseBaseUrl isn't set: nowhere to download agents from" });
      const key = `${params.version}/${params.agent}/${platform}`;
      let hit = files.get(key);
      if (!hit || Date.now() - hit.at > 3_600_000) {
        const src = absolute ? new URL(f.url) : new URL(f.url, base!.endsWith("/") ? base! : base + "/");
        const res = await fetch(src, { signal: AbortSignal.timeout(5 * 60_000) });
        if (!res.ok) return ((set.status = 502), { error: `release host: HTTP ${res.status}` });
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (createHash("sha256").update(bytes).digest("hex") !== f.sha256) return ((set.status = 502), { error: "the hosted file doesn't match the release's SHA-256" });
        for (const [k, v] of files) if (Date.now() - v.at > 3_600_000) files.delete(k);
        hit = { at: Date.now(), bytes };
        files.set(key, hit);
      }
      set.headers["content-type"] = "application/octet-stream";
      set.headers["x-content-sha256"] = f.sha256;
      return new Response(new Blob([hit.bytes as Uint8Array<ArrayBuffer>]));
    },
    { params: t.Object({ version: t.String({ maxLength: 40 }), agent: t.String({ pattern: "^[a-z0-9][a-z0-9_-]*$", maxLength: 40 }), platform: t.String({ pattern: "^[a-z0-9]+-[a-z0-9]+$", maxLength: 40 }) }), detail: { summary: "A native agent's release binary (D97)", tags: ["agents"] } },
  )
  .get(
    "/api/install/:file",
    async ({ params, set }) => {
      const m = /^([a-z0-9-]+)\.(sh|ps1)$/.exec(params.file);
      if (!m || !(NATIVE_AGENTS as readonly string[]).includes(m[1]!)) return ((set.status = 404), { error: "no install script for that" });
      set.headers["content-type"] = "text/plain; charset=utf-8";
      set.headers["cache-control"] = "no-store";
      return m[2] === "sh" ? shScript(m[1]!, appUrl().replace(/\/$/, "")) : ps1Script(m[1]!, appUrl().replace(/\/$/, ""));
    },
    { params: t.Object({ file: t.String({ maxLength: 60 }) }), detail: { summary: "First-install script for a native agent (D97)", tags: ["agents"] } },
  );

const shQ = (s: string) => `'${s.replaceAll("'", `'"'"'`)}'`;

export function shScript(agent: string, api: string) {
  return `#!/bin/sh
# ${agent}: first install from ${api} (zc8, D97). Afterwards the agent updates itself from signed releases.
# Run as the user the agent runs for (not root).   curl -fsSL ${api}/api/install/${agent}.sh | sh
set -eu
API=${shQ(api)}
AGENT=${shQ(agent)}
case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "unsupported OS: $(uname -s)" >&2; exit 1 ;; esac
case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; armv7l|armv6l|arm) arch=arm ;; *) echo "unsupported CPU: $(uname -m)" >&2; exit 1 ;; esac
rel=$(curl -fsSL "$API/api/agents/release?agent=$AGENT&platform=$os/$arch") || { echo "no $AGENT release for $os/$arch on $API" >&2; exit 1; }
path=$(printf '%s' "$rel" | sed -n 's/.*"path":"\\([^"]*\\)".*/\\1/p')
sum=$(printf '%s' "$rel" | sed -n 's/.*"sha256":"\\([0-9a-f]*\\)".*/\\1/p')
ver=$(printf '%s' "$rel" | sed -n 's/.*"version":"\\([^"]*\\)".*/\\1/p')
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$API$path" -o "$tmp/$AGENT"
if command -v sha256sum >/dev/null; then got=$(sha256sum "$tmp/$AGENT" | cut -d' ' -f1); else got=$(shasum -a 256 "$tmp/$AGENT" | cut -d' ' -f1); fi
[ "$got" = "$sum" ] || { echo "checksum mismatch: refusing to install" >&2; exit 1; }
chmod +x "$tmp/$AGENT"
echo "$AGENT $ver ($os/$arch): installing"
"$tmp/$AGENT" install --api "$API" "$@"
`;
}

const psQ = (s: string) => `'${s.replaceAll("'", "''")}'`;

export function ps1Script(agent: string, api: string) {
  return `# ${agent}: first install from ${api} (zc8, D97). Afterwards the agent updates itself from signed releases.
# Run as the user the agent runs for:   irm ${api}/api/install/${agent}.ps1 | iex
$ErrorActionPreference = 'Stop'
$Api = ${psQ(api)}
$Agent = ${psQ(agent)}
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
$rel = Invoke-RestMethod "$Api/api/agents/release?agent=$Agent&platform=windows/$arch"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("$Agent-" + [guid]::NewGuid() + '.exe')
Invoke-WebRequest -UseBasicParsing ($Api + $rel.path) -OutFile $tmp
$got = (Get-FileHash -Algorithm SHA256 $tmp).Hash.ToLower()
if ($got -ne $rel.sha256) { Remove-Item $tmp; throw 'checksum mismatch: refusing to install' }
Write-Host "$Agent $($rel.version) (windows/$arch): installing"
& $tmp install --api $Api
Remove-Item $tmp -ErrorAction SilentlyContinue
`;
}
