// Which host this SPA is served from (apps/docs/src/content/docs/engineering/decisions.md D17).
//   platform host (zc8.io, zc8.example.com, localhost, ... -- VITE_PLATFORM_HOSTS): the API is at
//     VITE_API_URL, as always.
//   white-label host (a verified org domain, e.g. iot.example.com): the edge serves /api on that same
//     host, so the API is this origin -- first-party cookies, no cross-site requests -- and `/`
//     opens the host's org (routes/index.tsx).
const PLATFORM_HOSTS: string[] = (import.meta.env.VITE_PLATFORM_HOSTS ?? "zc8.io,zc8.example.com,localhost,127.0.0.1")
  .split(",")
  .map((h: string) => h.trim().toLowerCase())
  .filter(Boolean);

export function isPlatformHost(hostname: string = typeof window === "undefined" ? "localhost" : window.location.hostname): boolean {
  const host = hostname.toLowerCase();
  return PLATFORM_HOSTS.some((p) => host === p || host.endsWith(`.${p}`));
}

// Empty (the default build): the API is always this origin -- the edge (infra/edge/Caddyfile)
// serves /api next to the web on every host, so one image works on any domain, a Raspberry Pi's
// LAN address, or behind a k8s ingress (DECISIONS.md D48). Set VITE_API_URL only for local dev
// (web on :3000, API on :3333) or a deployment whose API lives on another host.
const CONFIGURED_API_URL: string = import.meta.env.VITE_API_URL ?? "";

export const API_URL: string = CONFIGURED_API_URL && isPlatformHost() ? CONFIGURED_API_URL : typeof window === "undefined" ? "" : window.location.origin;
