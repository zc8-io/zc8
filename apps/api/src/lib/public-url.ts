// One public address for the whole platform (DECISIONS.md D48): PUBLIC_URL, e.g.
// https://zc8.example.com. The edge (infra/edge, Caddy) serves the web at `/`, the API at `/api` and
// NATS WebSocket at `/nats` on that one origin, so every URL the API needs follows from it:
//   Better Auth baseURL (APP_URL)           = PUBLIC_URL
//   trusted browser origins (WEB_ORIGIN)    = PUBLIC_URL (+ verified white-label hosts, D17)
//   links in e-mails / TV player (WEB_URL)  = PUBLIC_URL
//   Secure cookies (AUTH_SECURE_COOKIES)    = PUBLIC_URL is https
//   browser/TV NATS (NATS_WS_URL)           = ws(s)://{host}/nats
// Each specific variable still wins when set (local dev: web on :3000, API on :3333, NATS on :4223).
// Going live on a real domain = DNS + PUBLIC_URL; nothing else changes.
import { setting } from "../settings/store";
const raw = (setting("public.url") ?? "").trim().replace(/\/$/, "");

export const PUBLIC_URL: string | null = raw || null;

export const publicWsUrl = (): string | null => {
  if (!PUBLIC_URL) return null;
  const u = new URL(PUBLIC_URL);
  return `${u.protocol === "https:" ? "wss" : "ws"}://${u.host}/nats`;
};

export const appUrl = () => process.env.APP_URL || PUBLIC_URL || "http://localhost:3333";
export const webUrl = () => (process.env.WEB_URL || PUBLIC_URL || process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
export const webOrigins = () => (process.env.WEB_ORIGIN || PUBLIC_URL || "http://localhost:3000").split(",").map((o) => o.trim()).filter(Boolean);
export const natsWsUrl = () => setting("nats.wsUrl") || publicWsUrl() || "ws://localhost:4223";
export const secureCookies = () => (process.env.AUTH_SECURE_COOKIES ? process.env.AUTH_SECURE_COOKIES !== "false" : PUBLIC_URL ? PUBLIC_URL.startsWith("https://") : true);
