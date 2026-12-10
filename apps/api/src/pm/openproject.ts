// OpenProject API v3 client (DECISIONS.md D63): HAL+JSON under {baseUrl}/api/v3, authenticated by
// a user's API token (Basic, user "apikey" -- OpenProject's documented form). What zc8 can see and
// do is that user's rights in OpenProject; give it a dedicated account with the projects it needs.
import type { LinkKind } from "../db/pm/schema";

export type OpConn = { baseUrl: string; token: string };
type Link = { href?: string | null; title?: string };
type Hal = { _links?: Record<string, Link | Link[] | undefined>; _embedded?: { elements?: unknown[] }; total?: number; count?: number } & Record<string, unknown>;

export class OpError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const root = (baseUrl: string) => baseUrl.replace(/\/+$/, "").replace(/\/api\/v3$/, "");

export async function op<T = Hal>(c: OpConn, path: string, init: { method?: string; body?: unknown; query?: Record<string, string> } = {}): Promise<T> {
  const url = new URL(`${root(c.baseUrl)}/api/v3${path}`);
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Basic ${Buffer.from(`apikey:${c.token}`).toString("base64")}`,
        Accept: "application/hal+json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new OpError(`OpenProject unreachable at ${url.host}: ${(err as Error).message}`);
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON (a proxy's error page) */
  }
  if (!res.ok) {
    const msg = (data as { message?: string } | null)?.message ?? (text.slice(0, 160) || res.statusText);
    throw new OpError(`OpenProject ${res.status} on ${init.method ?? "GET"} ${path.split("?")[0]}: ${msg}`, res.status);
  }
  return data as T;
}

// Every element of a collection, page by page (OpenProject's offset is the page number, from 1).
export async function opAll(c: OpConn, path: string, query: Record<string, string> = {}, max = 20_000): Promise<Hal[]> {
  const out: Hal[] = [];
  for (let page = 1; out.length < max; page++) {
    const r = await op(c, path, { query: { ...query, pageSize: "100", offset: String(page) } });
    const els = (r._embedded?.elements ?? []) as Hal[];
    out.push(...els);
    if (!els.length || out.length >= (r.total ?? 0)) break;
  }
  return out;
}

const link = (h: Hal, name: string) => h._links?.[name] as Link | undefined;
export const linkTitle = (h: Hal, name: string) => link(h, name)?.title ?? null;
export const linkId = (h: Hal, name: string) => {
  const m = /\/(\d+)$/.exec(link(h, name)?.href ?? "");
  return m ? Number(m[1]) : null;
};
export const linkHref = (h: Hal, name: string) => link(h, name)?.href ?? null;

// Long text fields come as { format, raw, html }; plain ones as strings.
export const rawText = (v: unknown): string => (typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { raw?: unknown }).raw === "string" ? (v as { raw: string }).raw : "");

// zc8 links written in a work package: "zc8:device:{uuid}" (asset / sensor / space / item too).
const LINK_RE = /zc8:(device|asset|sensor|space|item):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
export function linksIn(...texts: string[]): { kind: LinkKind; id: string }[] {
  const seen = new Map<string, { kind: LinkKind; id: string }>();
  for (const t of texts)
    for (const m of t.matchAll(LINK_RE)) {
      // A Smart Buildings place is an asset (buildings.place_details.asset_id).
      const kind = (m[1]!.toLowerCase() === "space" ? "asset" : m[1]!.toLowerCase()) as LinkKind;
      seen.set(`${kind}:${m[2]!.toLowerCase()}`, { kind, id: m[2]!.toLowerCase() });
    }
  return [...seen.values()];
}
export const linkToken = (kind: LinkKind, id: string) => `zc8:${kind}:${id.toLowerCase()}`;

export const wpUrl = (baseUrl: string, id: number) => `${root(baseUrl)}/work_packages/${id}`;
