// ChirpStack v4 API client over gRPC-web (DECISIONS.md D30). gRPC-web is plain HTTP POST, so it
// works through ChirpStack's usual reverse proxy (the same endpoint its web UI uses), from Bun,
// Docker and Kubernetes alike -- no HTTP/2 gRPC channel to keep alive. Messages are the official
// protobuf classes (@chirpstack/chirpstack-api); this file only does the framing.
//
// Frame: 1 byte flags (0 = data, 0x80 = trailers) + 4 bytes big-endian length + payload.
import * as app from "@chirpstack/chirpstack-api/api/application_pb";
import * as dev from "@chirpstack/chirpstack-api/api/device_pb";
import * as dp from "@chirpstack/chirpstack-api/api/device_profile_pb";
import * as tenant from "@chirpstack/chirpstack-api/api/tenant_pb";
import * as gw from "@chirpstack/chirpstack-api/api/gateway_pb";
import * as common from "@chirpstack/chirpstack-api/common/common_pb";
import { Timestamp } from "google-protobuf/google/protobuf/timestamp_pb";

type Msg = { serializeBinary(): Uint8Array };
type Decoder<T> = { deserializeBinary(b: Uint8Array): T };

export class ChirpStackError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

export class ChirpStack {
  constructor(
    private baseUrl: string,
    private apiKey: string,
  ) {}

  private async call<T>(service: string, method: string, req: Msg, out: Decoder<T>): Promise<T> {
    const body = req.serializeBinary();
    const frame = new Uint8Array(5 + body.length);
    new DataView(frame.buffer).setUint32(1, body.length);
    frame.set(body, 5);
    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/${service}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/grpc-web+proto", "X-Grpc-Web": "1", Authorization: `Bearer ${this.apiKey}` },
      body: frame,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new ChirpStackError(`ChirpStack HTTP ${res.status}`, -1);
    const buf = new Uint8Array(await res.arrayBuffer());
    let status = Number(res.headers.get("grpc-status") ?? NaN);
    let message = decodeURIComponent(res.headers.get("grpc-message") ?? "");
    let data: Uint8Array | null = null;
    for (let i = 0; i + 5 <= buf.length; ) {
      const flags = buf[i]!;
      const len = new DataView(buf.buffer, buf.byteOffset + i + 1, 4).getUint32(0);
      const payload = buf.subarray(i + 5, i + 5 + len);
      if (flags & 0x80) {
        for (const line of new TextDecoder().decode(payload).split("\r\n")) {
          const [k, ...v] = line.split(":");
          if (k?.trim().toLowerCase() === "grpc-status") status = Number(v.join(":").trim());
          if (k?.trim().toLowerCase() === "grpc-message") message = decodeURIComponent(v.join(":").trim());
        }
      } else data = payload;
      i += 5 + len;
    }
    if (Number.isFinite(status) && status !== 0) throw new ChirpStackError(message || `gRPC status ${status}`, status);
    return out.deserializeBinary(data ?? new Uint8Array());
  }

  // ---- tenants ----
  async listTenants() {
    const r = await this.call("api.TenantService", "List", w(new tenant.ListTenantsRequest(), (r) => r.setLimit(100)), tenant.ListTenantsResponse);
    return r.getResultList().map((x) => ({ id: x.getId(), name: x.getName() }));
  }

  // ---- applications ----
  async listApplications(tenantId: string) {
    const out: { id: string; name: string; description: string }[] = [];
    for (let offset = 0; ; offset += 100) {
      const r = await this.call("api.ApplicationService", "List", w(new app.ListApplicationsRequest(), (r) => (r.setTenantId(tenantId), r.setLimit(100), r.setOffset(offset))), app.ListApplicationsResponse);
      out.push(...r.getResultList().map((x) => ({ id: x.getId(), name: x.getName(), description: x.getDescription() })));
      if (out.length >= r.getTotalCount() || !r.getResultList().length) return out;
    }
  }
  // The application's MQTT client certificate (ChirpStack's per-application credential for its
  // own broker: CN = application id, only that application's topics; D53). Issues a new one each call.
  async generateMqttCertificate(applicationId: string) {
    const r = await this.call(
      "api.ApplicationService",
      "GenerateMqttIntegrationClientCertificate",
      w(new app.GenerateMqttIntegrationClientCertificateRequest(), (x) => x.setApplicationId(applicationId)),
      app.GenerateMqttIntegrationClientCertificateResponse,
    );
    const exp = r.getExpiresAt();
    return { tlsCert: r.getTlsCert(), tlsKey: r.getTlsKey(), caCert: r.getCaCert(), expiresAt: exp ? new Date(exp.getSeconds() * 1000) : null };
  }
  async createApplication(tenantId: string, name: string, description: string) {
    const a = w(new app.Application(), (x) => (x.setTenantId(tenantId), x.setName(name), x.setDescription(description)));
    return (await this.call("api.ApplicationService", "Create", w(new app.CreateApplicationRequest(), (r) => r.setApplication(a)), app.CreateApplicationResponse)).getId();
  }

  // ---- device profiles ----
  async listDeviceProfiles(tenantId: string) {
    const out: { id: string; name: string; region: string; macVersion: string; regParamsRevision: string; supportsOtaa: boolean }[] = [];
    for (let offset = 0; ; offset += 100) {
      const r = await this.call("api.DeviceProfileService", "List", w(new dp.ListDeviceProfilesRequest(), (r) => (r.setTenantId(tenantId), r.setLimit(100), r.setOffset(offset))), dp.ListDeviceProfilesResponse);
      out.push(
        ...r.getResultList().map((x) => ({
          id: x.getId(),
          name: x.getName(),
          region: enumName(common.Region, x.getRegion()),
          macVersion: enumName(common.MacVersion, x.getMacVersion()),
          regParamsRevision: enumName(common.RegParamsRevision, x.getRegParamsRevision()),
          supportsOtaa: x.getSupportsOtaa(),
        })),
      );
      if (out.length >= r.getTotalCount() || !r.getResultList().length) return out;
    }
  }
  async createDeviceProfile(tenantId: string, p: { name: string; region: string; macVersion: string; regParamsRevision: string; supportsOtaa: boolean; uplinkInterval: number; supportsClassC?: boolean }) {
    const prof = w(new dp.DeviceProfile(), (x) => {
      x.setTenantId(tenantId);
      x.setName(p.name);
      x.setRegion(enumValue(common.Region, p.region));
      x.setMacVersion(enumValue(common.MacVersion, p.macVersion));
      x.setRegParamsRevision(enumValue(common.RegParamsRevision, p.regParamsRevision));
      x.setSupportsOtaa(p.supportsOtaa);
      x.setSupportsClassC(!!p.supportsClassC);
      x.setUplinkInterval(p.uplinkInterval);
      x.setAdrAlgorithmId("default");
      x.setFlushQueueOnActivate(true);
    });
    return (await this.call("api.DeviceProfileService", "Create", w(new dp.CreateDeviceProfileRequest(), (r) => r.setDeviceProfile(prof)), dp.CreateDeviceProfileResponse)).getId();
  }

  // ---- devices ----
  async listDevices(applicationId: string) {
    const out: { devEui: string; name: string; description: string; deviceProfileId: string; lastSeenAt: Date | null; isDisabled: boolean }[] = [];
    for (let offset = 0; ; offset += 100) {
      const r = await this.call("api.DeviceService", "List", w(new dev.ListDevicesRequest(), (r) => (r.setApplicationId(applicationId), r.setLimit(100), r.setOffset(offset))), dev.ListDevicesResponse);
      out.push(
        ...r.getResultList().map((x) => ({
          devEui: x.getDevEui().toLowerCase(),
          name: x.getName(),
          description: x.getDescription(),
          deviceProfileId: x.getDeviceProfileId(),
          lastSeenAt: x.hasLastSeenAt() ? x.getLastSeenAt()!.toDate() : null,
          isDisabled: false,
        })),
      );
      if (out.length >= r.getTotalCount() || !r.getResultList().length) return out;
    }
  }
  // ---- gateways (D37) ----
  async listGateways(tenantId: string) {
    const out: { tenantId: string; gatewayId: string; name: string; description: string; lat: number | null; lng: number | null; altitude: number | null; lastSeenAt: Date | null; state: "online" | "offline" | "never_seen" }[] = [];
    const STATE = { 0: "never_seen", 1: "online", 2: "offline" } as const;
    for (let offset = 0; ; offset += 100) {
      const r = await this.call("api.GatewayService", "List", w(new gw.ListGatewaysRequest(), (r) => (r.setTenantId(tenantId), r.setLimit(100), r.setOffset(offset))), gw.ListGatewaysResponse);
      out.push(
        ...r.getResultList().map((x) => {
          const loc = x.getLocation();
          const hasLoc = !!loc && (loc.getLatitude() !== 0 || loc.getLongitude() !== 0);
          return {
            tenantId: x.getTenantId(),
            gatewayId: x.getGatewayId().toLowerCase(),
            name: x.getName(),
            description: x.getDescription(),
            lat: hasLoc ? loc!.getLatitude() : null,
            lng: hasLoc ? loc!.getLongitude() : null,
            altitude: hasLoc ? loc!.getAltitude() : null,
            lastSeenAt: x.hasLastSeenAt() ? x.getLastSeenAt()!.toDate() : null,
            state: STATE[x.getState() as 0 | 1 | 2] ?? "never_seen",
          };
        }),
      );
      if (out.length >= r.getTotalCount() || !r.getResultList().length) return out;
    }
  }

  async createGateway(g: { tenantId: string; gatewayId: string; name: string; description: string; lat?: number | null; lng?: number | null; altitude?: number | null; statsInterval: number }) {
    const gateway = w(new gw.Gateway(), (x) => {
      x.setTenantId(g.tenantId);
      x.setGatewayId(g.gatewayId);
      x.setName(g.name);
      x.setDescription(g.description);
      x.setStatsInterval(g.statsInterval);
      if (g.lat != null && g.lng != null) x.setLocation(w(new common.Location(), (l) => (l.setLatitude(g.lat!), l.setLongitude(g.lng!), l.setAltitude(g.altitude ?? 0))));
    });
    await this.call("api.GatewayService", "Create", w(new gw.CreateGatewayRequest(), (r) => r.setGateway(gateway)), emptyDecoder);
  }

  // Packets received/transmitted per hour (or day) over [start, end].
  async gatewayMetrics(gatewayId: string, start: Date, end: Date, aggregation: "HOUR" | "DAY") {
    const ts = (d: Date) => w(new Timestamp(), (t) => t.fromDate(d));
    const r = await this.call(
      "api.GatewayService",
      "GetMetrics",
      w(new gw.GetGatewayMetricsRequest(), (r) => (r.setGatewayId(gatewayId), r.setStart(ts(start)), r.setEnd(ts(end)), r.setAggregation(common.Aggregation[aggregation]))),
      gw.GetGatewayMetricsResponse,
    );
    const metric = (m: common.Metric | undefined) => ({
      t: (m?.getTimestampsList() ?? []).map((x) => x.toDate().getTime()),
      series: (m?.getDatasetsList() ?? []).map((d) => ({ label: d.getLabel(), data: d.getDataList() })),
    });
    return { rx: metric(r.getRxPackets()), tx: metric(r.getTxPackets()), rxPerDr: metric(r.getRxPacketsPerDr()), rxPerFreq: metric(r.getRxPacketsPerFreq()) };
  }

  async createDevice(d: { devEui: string; name: string; description: string; applicationId: string; deviceProfileId: string; appKey?: string }) {
    const device = w(new dev.Device(), (x) => (x.setDevEui(d.devEui), x.setName(d.name), x.setDescription(d.description), x.setApplicationId(d.applicationId), x.setDeviceProfileId(d.deviceProfileId)));
    await this.call("api.DeviceService", "Create", w(new dev.CreateDeviceRequest(), (r) => r.setDevice(device)), emptyDecoder);
    if (d.appKey) {
      // LoRaWAN 1.0.x OTAA: the AppKey goes in the nwk_key field (ChirpStack convention).
      const appKey = d.appKey;
      const keys = w(new dev.DeviceKeys(), (x) => (x.setDevEui(d.devEui), x.setNwkKey(appKey), x.setAppKey(appKey)));
      await this.call("api.DeviceService", "CreateKeys", w(new dev.CreateDeviceKeysRequest(), (r) => r.setDeviceKeys(keys)), emptyDecoder);
    }
  }
  async enqueue(devEui: string, fPort: number, payload: Uint8Array, confirmed: boolean) {
    const item = w(new dev.DeviceQueueItem(), (x) => (x.setDevEui(devEui), x.setFPort(fPort), x.setData(payload), x.setConfirmed(confirmed)));
    return (await this.call("api.DeviceService", "Enqueue", w(new dev.EnqueueDeviceQueueItemRequest(), (r) => r.setQueueItem(item)), dev.EnqueueDeviceQueueItemResponse)).getId();
  }
  async queue(devEui: string) {
    const r = await this.call("api.DeviceService", "GetQueue", w(new dev.GetDeviceQueueItemsRequest(), (r) => r.setDevEui(devEui)), dev.GetDeviceQueueItemsResponse);
    return r.getResultList().map((x) => ({ id: x.getId(), isPending: x.getIsPending(), fCnt: x.getFCntDown() }));
  }
}

const emptyDecoder = { deserializeBinary: () => ({}) };
// The generated setters return void: build a message, then return it.
function w<T>(o: T, set: (o: T) => void): T {
  set(o);
  return o;
}
const enumName = (e: object, v: number) => Object.entries(e).find(([, x]) => x === v)?.[0] ?? String(v);
function enumValue(e: object, name: string): never {
  const v = (e as Record<string, number>)[name];
  if (v === undefined) throw new ChirpStackError(`unknown value ${name}`, 3);
  return v as never;
}
