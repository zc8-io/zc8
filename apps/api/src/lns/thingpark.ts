// ThingPark (Actility) client -- Community (community.thingpark.io) and Enterprise (SaaS or
// self-hosted) expose the same APIs (DECISIONS.md D53):
//   token     POST {base}/users-auth/protocol/openid-connect/token   OAuth2 client credentials of a
//             ThingPark *service account* (never a person's login); tokens last ~5 minutes
//   devices   OSS / ThingPark Wireless API: GET {base}/thingpark/wireless/rest/subscriptions/mine/devices
//             (paginated: pageIndex, `more`); legacy DX Core: GET {base}/thingpark/dx/core/latest/api/devices
//   gateways  DX Core: GET {base}/thingpark/dx/core/latest/api/baseStations
// Field names are read tolerantly (several spellings) until verified against a real account; probe()
// reports what each endpoint actually returns (status, item count, field names) so the mapping can be
// pinned down from data, not guessed. Read-only: nothing here creates, changes or deletes anything.

export class ThingParkError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type TpDevice = {
  devEui: string;
  name: string;
  profile: string | null; // model.ID, e.g. msight_ws101_au915-22dBm_1.0.3a_A
  profileName: string | null; // model.commercialName
  lastSeenAt: Date | null;
  rssi: number | null;
  snr: number | null;
  battery: number | null;
};
// gatewayId: the gateway EUI (second half of lrrUUID "0016C0-C0BA1FFFFE007566"), which links it to
// zc8's registry gateways; lrrId/lrrUUID: ThingPark's own identifiers.
export type TpBaseStation = {
  gatewayId: string;
  lrrId: string | null;
  lrrUUID: string | null;
  name: string;
  model: string | null;
  rfRegion: string | null;
  lat: number | null;
  lng: number | null;
  state: "online" | "offline" | "never_seen";
  lastSeenAt: Date | null;
};
export type TpDeviceProfile = { id: string; name: string };
export type ProbeResult = { name: string; path: string; status: number | null; count: number | null; fields: string[]; error?: string };

const tokens = new Map<string, { token: string; until: number }>();
const profileCache = new Map<string, { list: TpDeviceProfile[]; until: number }>();
const WIRELESS = "/thingpark/wireless/rest";
const DX = "/thingpark/dx/core/latest/api";

export const THINGPARK_COMMUNITY = "https://community.thingpark.io";

const str = (...vs: unknown[]) => vs.find((v): v is string => typeof v === "string" && v.length > 0) ?? null;
const num = (...vs: unknown[]) => {
  for (const v of vs) {
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n === "number" && Number.isFinite(n)) return n;
  }
  return null;
};
const date = (...vs: unknown[]) => {
  for (const v of vs) {
    if (v == null || v === "") continue;
    const d = typeof v === "number" ? new Date(v) : new Date(String(v));
    if (!Number.isNaN(d.getTime())) return d;
  }
  return null;
};
// A list response: an array, or the first array property ({ briefs: [...] }, { content: [...] }, ...).
const itemsOf = (body: unknown): Record<string, unknown>[] => {
  if (Array.isArray(body)) return body as Record<string, unknown>[];
  if (body && typeof body === "object") for (const v of Object.values(body)) if (Array.isArray(v)) return v as Record<string, unknown>[];
  return [];
};

export class ThingPark {
  constructor(
    readonly base: string,
    readonly clientId: string,
    private readonly clientSecret: string,
  ) {
    this.base = base.replace(/\/$/, "");
  }

  async token(): Promise<string> {
    const key = `${this.base}|${this.clientId}`;
    const hit = tokens.get(key);
    if (hit && hit.until > Date.now()) return hit.token;
    const res = await fetch(`${this.base}/users-auth/protocol/openid-connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.clientId, client_secret: this.clientSecret }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: string; error_description?: string } | null;
    if (!res.ok || !body?.access_token) {
      throw new ThingParkError(`sign-in failed (${res.status}): ${body?.error_description ?? body?.error ?? "no token"} -- check the service account's client id and secret`, res.status === 400 || res.status === 401 ? 401 : 502);
    }
    tokens.set(key, { token: body.access_token, until: Date.now() + Math.max(30, (body.expires_in ?? 300) - 30) * 1000 });
    return body.access_token;
  }

  async get(path: string): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`${this.base}${path}`, { headers: { authorization: `Bearer ${await this.token()}`, accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  private async getOk(path: string) {
    const r = await this.get(path);
    if (r.status >= 400) {
      const msg = (r.body as { message?: string } | null)?.message;
      throw new ThingParkError(`GET ${path}: ${r.status}${msg ? ` ${msg}` : ""}`, r.status === 401 || r.status === 403 ? 403 : 502);
    }
    return r.body;
  }

  // Every page of a Wireless API collection (pageIndex from 1; `more: true` = another page).
  private async pages(path: string, max = 50) {
    const out: Record<string, unknown>[] = [];
    for (let page = 1; page <= max; page++) {
      const body = await this.getOk(`${path}${path.includes("?") ? "&" : "?"}pageIndex=${page}`);
      out.push(...itemsOf(body));
      if (!(body && typeof body === "object" && (body as { more?: boolean }).more)) break;
    }
    return out;
  }

  // Devices (Wireless API; field names verified on ThingPark Community 2026-11-24: EUI, name,
  // model{ID, commercialName}, lastUpTimestamp, lastRSSI, lastSNR, lastBatLevel).
  async listDevices(): Promise<TpDevice[]> {
    let raw: Record<string, unknown>[];
    try {
      raw = await this.pages(`${WIRELESS}/subscriptions/mine/devices`);
    } catch (err) {
      // Older platforms: the DX Core API (same token).
      if (!(err instanceof ThingParkError) || err.status === 403) throw err;
      raw = itemsOf(await this.getOk(`${DX}/devices`));
    }
    return raw
      .map((d) => {
        const eui = str(d.EUI, d.devEUI, d.DevEUI, d.eui, d.devEui);
        const model = d.model as { ID?: string; id?: string; commercialName?: string; name?: string } | undefined;
        return eui
          ? {
              devEui: eui.toLowerCase(),
              name: str(d.name, d.label) ?? eui.toLowerCase(),
              profile: str(model?.ID, model?.id, d.deviceProfileId, d.modelId),
              profileName: str(model?.commercialName, model?.name),
              lastSeenAt: date(d.lastUpTimestamp, d.lastUplinkTime, d.lastSeen),
              rssi: num(d.lastRSSI),
              snr: num(d.lastSNR),
              battery: num(d.lastBatLevel),
            }
          : null;
      })
      .filter((d): d is TpDevice => !!d);
  }

  // Base stations (DX Core; verified 2026-11-24: id = LRR id, uuid = "0016C0-<gateway EUI>",
  // baseStationProfileId, rfRegion{id}, statistics{connectionState CNX|NEVERCNX|..., lastUplink...}).
  async listBaseStations(): Promise<TpBaseStation[]> {
    const raw = itemsOf(await this.getOk(`${DX}/baseStations`));
    return raw
      .map((b) => {
        const uuid = str(b.uuid, b.lrrUUID);
        const lrrId = str(b.id, b.lrrID, b.lrrId);
        const eui = uuid?.includes("-") ? uuid.split("-").pop()! : (uuid ?? lrrId);
        if (!eui) return null;
        const st = (b.statistics ?? {}) as Record<string, unknown>;
        const cnx = String(st.connectionState ?? b.connectionState ?? "").toUpperCase();
        const state: TpBaseStation["state"] = cnx === "CNX" || cnx === "CONNECTED" ? "online" : cnx === "NEVERCNX" || cnx === "" ? "never_seen" : "offline";
        const loc = (b.location ?? st.location ?? {}) as Record<string, unknown>;
        return {
          gatewayId: eui.toLowerCase(),
          lrrId,
          lrrUUID: uuid,
          name: str(b.name) ?? eui,
          model: str(b.baseStationProfileId, (b.model as { ID?: string } | undefined)?.ID),
          rfRegion: str((b.rfRegion as { id?: string; ID?: string } | undefined)?.id, (b.rfRegion as { ID?: string } | undefined)?.ID, st.rfRegionId),
          lat: num(b.geoLatitude, loc.lat, loc.latitude),
          lng: num(b.geoLongitude, loc.lon, loc.lng, loc.longitude),
          state,
          lastSeenAt: date(st.lastUplinkTime, st.lastActivityTime, st.lastConnectionTime, b.lastActivityTime),
        };
      })
      .filter((b): b is TpBaseStation => !!b);
  }

  // ── Catalog and provisioning (D53 step 5; requests as in ThingPark's control-plane tutorials) ──
  // Device profiles: a few thousand on a shared platform -- read once an hour, searched in memory.
  async deviceProfiles(): Promise<TpDeviceProfile[]> {
    const key = `${this.base}|${this.clientId}`;
    const hit = profileCache.get(key);
    if (hit && hit.until > Date.now()) return hit.list;
    const raw = await this.pages(`${WIRELESS}/subscriptions/mine/deviceProfiles?connectivity=LORAWAN`, 200);
    const list = raw.map((p) => ({ id: str(p.ID, p.id) ?? "", name: str(p.commercialName, p.name) ?? str(p.ID) ?? "" })).filter((p) => p.id);
    profileCache.set(key, { list, until: Date.now() + 3600_000 });
    return list;
  }
  async connections(): Promise<{ id: string; name: string }[]> {
    return (await this.pages(`${WIRELESS}/subscriptions/mine/appServers`)).map((a) => ({ id: str(a.ID, a.id) ?? "", name: str(a.name, a.ID) ?? "" })).filter((a) => a.id);
  }
  async baseStationModels(): Promise<{ id: string; name: string }[]> {
    return itemsOf(await this.getOk(`${WIRELESS}/partners/mine/bsProfiles`)).map((m) => ({ id: str(m.ID, m.id) ?? "", name: str(m.commercialName, m.name, m.ID) ?? "" })).filter((m) => m.id);
  }
  async rfRegions(): Promise<{ id: string; name: string }[]> {
    // RF regions carry provID (e.g. AU915_First8channels.508) and commercialName (verified 2026-11-24).
    return itemsOf(await this.getOk(`${WIRELESS}/partners/mine/rfRegions`))
      .map((r) => ({ id: str(r.provID, r.ID, r.id) ?? "", name: str(r.commercialName, r.name, r.provID) ?? "" }))
      .filter((r) => r.id);
  }

  private async post(path: string, body: unknown) {
    const res = await fetch(`${this.base}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${await this.token()}`, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status >= 400) {
      const b = (await res.json().catch(() => null)) as { message?: string; code?: string } | null;
      throw new ThingParkError(`POST ${path.split("?")[0]}: ${res.status}${b?.message ? ` ${b.message}` : ""}`, res.status === 401 || res.status === 403 ? 403 : res.status === 409 ? 409 : 400);
    }
    return res.headers.get("location");
  }

  // An OTAA device (Wireless API). appServers = the connections that receive its uplinks.
  async createDevice(d: { devEui: string; name: string; profileId: string; appKey: string; appEui?: string; connectionIds?: string[] }) {
    return this.post(`${WIRELESS}/subscriptions/mine/devices?networkSubscriptionsHandlingMode=BASIC`, {
      connectivity: "LORAWAN",
      activation: "OTAA",
      EUI: d.devEui.toUpperCase(),
      ...(d.appEui ? { appEUI: d.appEui.toUpperCase() } : {}),
      appKey: d.appKey.toUpperCase(),
      model: { ID: d.profileId },
      name: d.name,
      networkSubscription: { nwGeolocalization: false, prAllowed: false },
      ...(d.connectionIds?.length ? { appServers: d.connectionIds.map((ID) => ({ ID })) } : {}),
    });
  }

  // A base station (Wireless API, partner scope). lrrUUID: "<OUI>-<id>" -- for Basics Station
  // gateways ThingPark uses "0016C0-<gateway EUI>" (as the UG63 created in its UI shows).
  async createBaseStation(b: { lrrUUID: string; name: string; modelId: string; rfRegionId?: string }) {
    return this.post(`${WIRELESS}/partners/mine/bss`, {
      lrrUUID: b.lrrUUID.toUpperCase(),
      model: { ID: b.modelId },
      name: b.name,
      ...(b.rfRegionId ? { rfRegion: { ID: b.rfRegionId } } : {}),
    });
  }

  // What the account answers, endpoint by endpoint: for verifying the integration on a real
  // account. Field names only (no values) besides counts.
  async probe(): Promise<{ token: boolean; tokenError?: string; endpoints: ProbeResult[] }> {
    try {
      await this.token();
    } catch (err) {
      return { token: false, tokenError: (err as Error).message, endpoints: [] };
    }
    const targets: [string, string][] = [
      ["Devices (Wireless API)", `${WIRELESS}/subscriptions/mine/devices?pageIndex=1`],
      ["Devices (DX Core)", `${DX}/devices`],
      ["Base stations (DX Core)", `${DX}/baseStations`],
      ["Connections (DX Core)", `${DX}/connections`],
      ["Device profiles (DX Core)", `${DX}/deviceProfiles`],
      ["Application servers (Wireless API)", `${WIRELESS}/subscriptions/mine/appServers?pageIndex=1`],
    ];
    const endpoints = await Promise.all(
      targets.map(async ([name, path]): Promise<ProbeResult> => {
        try {
          const r = await this.get(path);
          const items = itemsOf(r.body);
          const fields = items[0] ? Object.keys(items[0]).sort() : r.body && typeof r.body === "object" ? Object.keys(r.body).sort() : [];
          return { name, path, status: r.status, count: r.status < 400 ? items.length : null, fields };
        } catch (err) {
          return { name, path, status: null, count: null, fields: [], error: (err as Error).message };
        }
      }),
    );
    return { token: true, endpoints };
  }
}
