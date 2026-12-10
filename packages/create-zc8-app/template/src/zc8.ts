// @zc8/sdk -- zc8's data from any JavaScript app (browser, Node 18+, Bun, Deno). One file, no dependencies.
// Licensed under the Apache License, Version 2.0. "zc8" is a trademark of the zc8 project (TRADEMARKS.md).
//
//   Browser app:  createClient({ url: "https://zc8.example.com", publishableKey: "zpk1_..." })
//                 a publishable key is public (it ships in your bundle): it can only read the devices its key
//                 lists, from the origins it lists; the SDK trades it for 15-minute tokens and renews them.
//   Server:       createClient({ url, secretKey: "zk1_..." })   -- never in a browser
//
// Live readings use Server-Sent Events over fetch (works with headers, in browsers and Node).

export type Zc8Options = {
  url: string; // your zc8 address, e.g. https://zc8.example.com
  publishableKey?: string; // zpk1_... (browser apps)
  secretKey?: string; // zk1_... (servers, scripts, notebooks)
  fetch?: typeof fetch;
};

export type Device = { id: string; model: string; kind: string; enabled: boolean; devEui: string | null; gatewayId: string | null; serial: string | null; assetId: string | null; sensorTypes: string[] };
export type Latest = Record<string, { value: number | boolean | null; t: number }>;
export type Bucket = { t: number; min: number; avg: number; max: number; n: number };
export type Series = { device: string; from: number; to: number; bucketSec: number; series: Record<string, Bucket[]> };
export type Reading = { device: string; sensorType: string; value: number; t: number };
export type SqlResult = { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean; bytesScanned: number; ms: number };
export type SensorType = { code: string; unit: string | null; kind: string; valueType: string | null; personal: boolean };
export type VideoStream = { id: string; name: string; kind: string; location: string | null; deviceId: string | null; assetId: string | null };
export type PlayLinks = { stream: string; whep: string; hls: string | null; rtsp: string | null; srt: string | null; iceServers: unknown[]; expiresAt: number };

export class Zc8Error extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "Zc8Error";
  }
}

const ms = (d: Date | number | string | undefined) => (d === undefined ? undefined : typeof d === "number" ? d : new Date(d).getTime());

export class Zc8 {
  private base: string;
  private f: typeof fetch;
  private token: { value: string; until: number } | null = null;

  constructor(private opts: Zc8Options) {
    if (!opts.url) throw new Error("zc8: url is required");
    if (!opts.publishableKey && !opts.secretKey) throw new Error("zc8: a publishableKey (browser) or a secretKey (server) is required");
    this.base = opts.url.replace(/\/+$/, "");
    this.f = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  // The bearer for the next call: the secret key, or a fresh 15-minute token for a publishable key.
  private async bearer(force = false): Promise<string> {
    if (this.opts.secretKey) return this.opts.secretKey;
    if (!force && this.token && this.token.until > Date.now() + 60_000) return this.token.value;
    const r = await this.f(`${this.base}/api/v1/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: this.opts.publishableKey }) });
    const j = (await r.json().catch(() => ({}))) as { token?: string; expiresAt?: number; error?: string };
    if (!r.ok || !j.token) throw new Zc8Error(j.error ?? `token exchange failed (${r.status})`, r.status);
    this.token = { value: j.token, until: j.expiresAt ?? Date.now() + 15 * 60_000 };
    return j.token;
  }

  private async call(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
    const r = await this.f(`${this.base}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${await this.bearer()}` } });
    if (r.status === 401 && retry && this.opts.publishableKey) {
      this.token = null;
      return this.call(path, init, false);
    }
    if (!r.ok) {
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      throw new Zc8Error(j.error ?? `${r.status} ${r.statusText}`, r.status);
    }
    return r;
  }
  private async json<T>(path: string, init?: RequestInit): Promise<T> {
    return (await (await this.call(path, init)).json()) as T;
  }

  /** The devices this key may read, with their sensor types. */
  async devices(): Promise<Device[]> {
    return (await this.json<{ devices: Device[] }>("/api/v1/devices")).devices;
  }

  /** Every sensor type with its SI unit and kind -- what a value means (units are never sent with readings). */
  async sensorTypes(): Promise<SensorType[]> {
    return (await this.json<{ sensorTypes: SensorType[] }>("/api/v1/sensor-types")).sensorTypes;
  }

  /** Newest value of each sensor type of a device (all of them, or `types`). */
  async latest(deviceId: string, types?: string[]): Promise<Latest> {
    const q = types?.length ? `?types=${encodeURIComponent(types.join(","))}` : "";
    return (await this.json<{ values: Latest }>(`/api/v1/devices/${deviceId}/latest${q}`)).values;
  }

  /** History as min/avg/max buckets (a window of up to 92 days, about `points` buckets). */
  async series(deviceId: string, o: { types: string[]; from?: Date | number | string; to?: Date | number | string; points?: number }): Promise<Series> {
    const q = new URLSearchParams({ types: o.types.join(",") });
    const from = ms(o.from), to = ms(o.to);
    if (from !== undefined) q.set("from", String(from));
    if (to !== undefined) q.set("to", String(to));
    if (o.points) q.set("points", String(o.points));
    return this.json<Series>(`/api/v1/devices/${deviceId}/series?${q}`);
  }

  /** Every reading of these devices as it arrives. Returns a function that stops the stream; reconnects by itself. */
  live(deviceIds: string[], onReading: (r: Reading) => void, onError?: (e: unknown) => void): () => void {
    let stopped = false;
    let ctrl: AbortController | null = null;
    const run = async () => {
      let delay = 1000;
      while (!stopped) {
        ctrl = new AbortController();
        try {
          const r = await this.call(`/api/v1/stream?devices=${encodeURIComponent(deviceIds.join(","))}`, { signal: ctrl.signal, headers: { accept: "text/event-stream" } });
          delay = 1000;
          const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += value;
            let i: number;
            while ((i = buf.indexOf("\n\n")) >= 0) {
              const event = buf.slice(0, i);
              buf = buf.slice(i + 2);
              for (const line of event.split("\n")) if (line.startsWith("data: ")) {
                try {
                  onReading(JSON.parse(line.slice(6)) as Reading);
                } catch {
                  /* not a reading */
                }
              }
            }
          }
        } catch (e) {
          if (stopped) return;
          onError?.(e);
        }
        if (stopped) return;
        await new Promise((res) => setTimeout(res, delay));
        delay = Math.min(delay * 2, 30_000);
      }
    };
    void run();
    return () => {
      stopped = true;
      ctrl?.abort();
    };
  }

  /** SQL over the org's data lake (secret key with the `lake` scope): one SELECT over readings, devices, ... */
  async sql(query: string): Promise<SqlResult> {
    return this.json<SqlResult>("/api/v1/lake/sql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql: query }) });
  }

  /** The whole result of a query as a file (csv or parquet). */
  async download(query: string, format: "csv" | "parquet" = "parquet"): Promise<Blob> {
    return (await this.call("/api/v1/lake/sql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql: query, format }) })).blob();
  }

  /** The org's video streams (secret key with the `video` scope). */
  async streams(): Promise<VideoStream[]> {
    return (await this.json<{ streams: VideoStream[] }>("/api/v1/streams")).streams;
  }

  /** 10-minute play links for one stream: WebRTC (WHEP) and HLS for browsers, RTSP / SRT for Python and AI. */
  async play(streamId: string): Promise<PlayLinks> {
    return this.json<PlayLinks>(`/api/v1/streams/${streamId}/play`);
  }
}

export const createClient = (opts: Zc8Options) => new Zc8(opts);
