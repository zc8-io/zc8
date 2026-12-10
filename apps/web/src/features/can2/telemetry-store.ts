import { getNatsConnection } from "@/lib/nats";
import { isTelemetryRecord, ValueKind } from "./types";

// The full decoded telemetry stream (all origins/devices/messages/signals),
// as everything downstream of NATS Core sees it -- this is a NATS Core
// subscribe (like src/app/chart.tsx already does for the raw stream), not a
// JetStream pull consumer: services/input/nats republishes every decoded
// signal to JetStream via js.Publish(), which live NATS Core subscribers on
// the same subject also receive in real time, so the browser doesn't need
// its own JetStream client just to watch the live feed.
const TELEMETRY_SUBJECT =
  import.meta.env.VITE_NATS_TELEMETRY_SUBJECT ?? "zc2x.js.telemetry.>";

// Bounds memory/render cost per signal -- enough points for a short
// sparkline of recent trend, not an unbounded, ever-growing history.
const MAX_HISTORY_PER_SIGNAL = 60;

// Persists which CAN messages/signals have ever been observed, across page
// reloads -- see the "catalog" section below for why.
const CATALOG_STORAGE_KEY = "zc2x:can2:catalog:v1";

export type Point = { t: number; v: number };

export type SignalState = {
  sensorType: string;
  kind: ValueKind;
  latest: Point;
  history: Point[];
};

// One CAN message's live signal values for one device, keyed by sensor_type.
// undefined (as opposed to an empty Map) specifically means "this device has
// never sent this message at all yet" -- see MessageGroupCard, which still
// renders a full card in that case (using the catalog's known signal list),
// just with every row showing a placeholder instead of a value.
export type MessageSnapshot = Map<string, SignalState> | undefined;

export type DeviceSummary = {
  // Compound (deviceId, origin) identity -- see deviceKey below. This, not
  // deviceId alone, is what selection/subscription/storage code should key
  // on: RSU relays OBU's packet bytes unmodified (RFC-0001), so an
  // RSU-relayed record's device_id is OBU's, never RSU's own -- deviceId
  // alone can't distinguish "OBU direct WiFi" from "OBU via RSU's XBee
  // relay", which is exactly the distinction origin carries.
  key: string;
  deviceId: string;
  assetId?: string;
  origin: string;
};
export type DeviceList = DeviceSummary[];

// The relay path (which NATS Core subject a record's source packet arrived
// on -- OBU's direct WiFi link vs RSU's XBee relay) is a separate axis from
// device identity, not a sub-property of it: the same physical device_id
// legitimately shows up via both origins whenever both links are up (see
// services/input/nats/internal/signals.go's TelemetryRecord doc). Keying by
// this compound instead of deviceId alone is what makes both paths
// separately selectable in the UI.
export function deviceKey(deviceId: string, origin: string): string {
  return `${deviceId} ${origin}`;
}

// The catalog is deliberately *not* the live per-device data: it's "every
// CAN message and signal this browser has ever seen, from any device,
// across any past session" -- the thing the message-picker menu lists, and
// what lets a newly-checked message render its full row structure
// immediately (see MessageGroupCard) instead of only growing rows in as
// values happen to arrive live. It has no knowledge of the DBC itself
// (deriving it from services/input/nats/internal/candb would need a new
// backend endpoint, out of scope for this page); it just remembers what it
// has directly observed, persisted to localStorage so a second session
// isn't starting from zero. Naturally upgradable later: once historical
// data is queryable (this file's whole reason for shaping data this way --
// see the module doc), a `SELECT DISTINCT can_message_id, can_message_name,
// sensor_type FROM telemetry` against InfluxDB3 populates this same shape
// instantly instead of waiting on live traffic.
export type CatalogMessage = {
  canMessageId: number;
  canMessageName: string;
  sensorTypes: string[]; // sorted
};
export type Catalog = Map<string, CatalogMessage>; // keyed by can_message_name

export type ConnectionStatus = "connecting" | "connected" | "error";

// Last timestamp_ms a record with each origin ("obu"/"rsu") was seen,
// across every device -- this is a link-liveness signal (is OBU's direct
// WiFi path or RSU's XBee-relay path currently delivering anything at all),
// not a per-device one, so it's tracked independently of DeviceSummary/
// deviceKey. Whether that's "online" is a judgment call the store doesn't
// make itself (it would need a ticking clock to notice staleness with no
// new messages arriving to trigger a recompute) -- see hooks.ts's
// useLinkStatus, which pairs this with useNow.
export type OriginLastSeen = Map<string, number>;

type Listener = () => void;

const EMPTY_CATALOG: Catalog = new Map();
const EMPTY_DEVICE_LIST: DeviceList = [];
const EMPTY_ORIGIN_LAST_SEEN: OriginLastSeen = new Map();

function topicKey(devKey: string, canMessageName: string): string {
  return `${devKey}\u0000${canMessageName}`;
}
function splitTopicKey(key: string): [string, string] {
  const i = key.indexOf("\u0000");
  return [key.slice(0, i), key.slice(i + 1)];
}

// A module-level singleton, not React state: the NATS subscription and its
// accumulated data must survive individual component mount/unmount (e.g.
// React StrictMode's deliberate double-invoke in dev, or navigating away
// and back), and useSyncExternalStore is exactly the hook designed to
// subscribe React to state that lives outside it.
//
// Subscriptions are topic-scoped (one topic per (deviceId, canMessageName)
// pair, plus separate topics for the device list and the catalog) rather
// than one subscription for the entire snapshot: a value update for one CAN
// message now only re-renders the one card showing it, not the whole
// dashboard. This is the main lever for "render faster" -- the previous
// version handed every component the same whole-tree Map, so any update
// anywhere re-rendered everything.
class TelemetryStore {
  private devices = new Map<
    string,
    { summary: DeviceSummary; messages: Map<string, Map<string, SignalState>> }
  >();

  private deviceListSnapshot: DeviceList = EMPTY_DEVICE_LIST;
  private deviceListListeners = new Set<Listener>();

  private catalog = new Map<string, { canMessageId: number; sensorTypes: Set<string> }>();
  private catalogSnapshot: Catalog = EMPTY_CATALOG;
  private catalogListeners = new Set<Listener>();

  private messageListeners = new Map<string, Set<Listener>>();
  private messageSnapshots = new Map<string, MessageSnapshot>();

  private originLastSeen: OriginLastSeen = new Map();
  private originLastSeenSnapshot: OriginLastSeen = EMPTY_ORIGIN_LAST_SEEN;
  private originLastSeenListeners = new Set<Listener>();

  private status: ConnectionStatus = "connecting";
  private statusListeners = new Set<Listener>();

  private started = false;
  private framePending = false;
  private pendingTopics = new Set<string>();
  private pendingDeviceList = false;
  private pendingCatalog = false;
  private pendingOriginLastSeen = false;

  constructor() {
    this.loadCatalogFromStorage();
  }

  // --- catalog ---
  subscribeCatalog = (listener: Listener): (() => void) => {
    this.catalogListeners.add(listener);
    this.ensureStarted();
    return () => this.catalogListeners.delete(listener);
  };
  getCatalogSnapshot = (): Catalog => this.catalogSnapshot;
  getServerCatalogSnapshot = (): Catalog => EMPTY_CATALOG;

  // --- device list ---
  subscribeDeviceList = (listener: Listener): (() => void) => {
    this.deviceListListeners.add(listener);
    this.ensureStarted();
    return () => this.deviceListListeners.delete(listener);
  };
  getDeviceListSnapshot = (): DeviceList => this.deviceListSnapshot;
  getServerDeviceListSnapshot = (): DeviceList => EMPTY_DEVICE_LIST;

  // --- per (device, message) signal state ---
  subscribeMessage = (devKey: string, canMessageName: string, listener: Listener): (() => void) => {
    const key = topicKey(devKey, canMessageName);
    let set = this.messageListeners.get(key);
    if (!set) {
      set = new Set();
      this.messageListeners.set(key, set);
    }
    set.add(listener);
    this.ensureStarted();
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.messageListeners.delete(key);
    };
  };
  getMessageSnapshot = (devKey: string, canMessageName: string): MessageSnapshot =>
    this.messageSnapshots.get(topicKey(devKey, canMessageName));

  // --- per-origin link liveness (OBU direct / RSU relay) ---
  subscribeOriginLastSeen = (listener: Listener): (() => void) => {
    this.originLastSeenListeners.add(listener);
    this.ensureStarted();
    return () => this.originLastSeenListeners.delete(listener);
  };
  getOriginLastSeenSnapshot = (): OriginLastSeen => this.originLastSeenSnapshot;
  getServerOriginLastSeenSnapshot = (): OriginLastSeen => EMPTY_ORIGIN_LAST_SEEN;

  // --- connection status ---
  subscribeStatus = (listener: Listener): (() => void) => {
    this.statusListeners.add(listener);
    this.ensureStarted();
    return () => this.statusListeners.delete(listener);
  };
  getStatus = (): ConnectionStatus => this.status;
  getServerStatus = (): ConnectionStatus => "connecting";

  private setStatus(status: ConnectionStatus) {
    if (this.status === status) return;
    this.status = status;
    this.statusListeners.forEach((l) => l());
  }

  private loadCatalogFromStorage() {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(CATALOG_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Array<{ id: number; name: string; sensors: string[] }>;
      for (const m of parsed) {
        this.catalog.set(m.name, { canMessageId: m.id, sensorTypes: new Set(m.sensors) });
      }
      this.catalogSnapshot = this.buildCatalogSnapshot();
    } catch {
      // Corrupt or old-shape cache -- ignore and rebuild from live traffic.
    }
  }

  private saveCatalogToStorage() {
    if (typeof window === "undefined") return;
    const data = Array.from(this.catalog.entries()).map(([name, m]) => ({
      id: m.canMessageId,
      name,
      sensors: Array.from(m.sensorTypes),
    }));
    try {
      window.localStorage.setItem(CATALOG_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Storage full/unavailable/private-mode -- best effort only.
    }
  }

  private buildCatalogSnapshot(): Catalog {
    const snap: Catalog = new Map();
    for (const [name, m] of this.catalog) {
      snap.set(name, {
        canMessageId: m.canMessageId,
        canMessageName: name,
        sensorTypes: Array.from(m.sensorTypes).sort(),
      });
    }
    return snap;
  }

  private ensureStarted() {
    if (this.started) return;
    this.started = true;
    this.connect();
  }

  private async connect() {
    try {
      const nc = await getNatsConnection();
      // getNatsConnection's own error handling logs and swallows connect
      // failures rather than throwing (see src/lib/nats.ts), so a failed
      // connection surfaces here as a null/undefined return, not a thrown
      // error -- check for it rather than relying on a catch below.
      if (!nc) {
        this.setStatus("error");
        return;
      }
      this.setStatus("connected");
      nc.subscribe(TELEMETRY_SUBJECT, {
        callback: (err, msg) => {
          if (err) {
            this.setStatus("error");
            return;
          }
          this.handleMessage(msg.data);
        },
      });
    } catch {
      this.setStatus("error");
    }
  }

  private handleMessage(data: Uint8Array) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(data));
    } catch {
      return; // malformed frame -- drop silently, matches other consumers' best-effort handling
    }
    if (!isTelemetryRecord(parsed)) return;

    const key = deviceKey(parsed.device_id, parsed.origin);
    let device = this.devices.get(key);
    if (!device) {
      device = {
        summary: { key, deviceId: parsed.device_id, assetId: parsed.asset_id, origin: parsed.origin },
        messages: new Map(),
      };
      this.devices.set(key, device);
      this.pendingDeviceList = true;
    } else if (parsed.asset_id && device.summary.assetId !== parsed.asset_id) {
      device.summary = { ...device.summary, assetId: parsed.asset_id };
      this.pendingDeviceList = true;
    }

    this.originLastSeen.set(parsed.origin, parsed.timestamp_ms);
    this.pendingOriginLastSeen = true;

    let catEntry = this.catalog.get(parsed.can_message_name);
    if (!catEntry) {
      catEntry = { canMessageId: parsed.can_message_id, sensorTypes: new Set() };
      this.catalog.set(parsed.can_message_name, catEntry);
      this.pendingCatalog = true;
    }
    if (!catEntry.sensorTypes.has(parsed.sensor_type)) {
      catEntry.sensorTypes.add(parsed.sensor_type);
      this.pendingCatalog = true;
    }

    let group = device.messages.get(parsed.can_message_name);
    if (!group) {
      group = new Map();
      device.messages.set(parsed.can_message_name, group);
    }
    const point: Point = { t: parsed.timestamp_ms, v: parsed.value };
    const existing = group.get(parsed.sensor_type);
    const history = existing
      ? [...existing.history, point].slice(-MAX_HISTORY_PER_SIGNAL)
      : [point];
    group.set(parsed.sensor_type, {
      sensorType: parsed.sensor_type,
      kind: parsed.value_kind,
      latest: point,
      history,
    });

    this.pendingTopics.add(topicKey(key, parsed.can_message_name));
    this.scheduleFlush();
  }

  // Coalesces bursts of incoming messages (some CAN signals publish at up
  // to 100Hz -- see docs/architecture/zc2x-can2.dbc's GenMsgCycleTime
  // attributes) into at most one flush per animation frame, instead of one
  // React update per message.
  private scheduleFlush() {
    if (this.framePending) return;
    this.framePending = true;
    requestAnimationFrame(() => {
      this.framePending = false;
      this.flush();
    });
  }

  private flush() {
    if (this.pendingDeviceList) {
      this.pendingDeviceList = false;
      this.deviceListSnapshot = Array.from(this.devices.values()).map((d) => d.summary);
      this.deviceListListeners.forEach((l) => l());
    }
    if (this.pendingCatalog) {
      this.pendingCatalog = false;
      this.catalogSnapshot = this.buildCatalogSnapshot();
      this.saveCatalogToStorage();
      this.catalogListeners.forEach((l) => l());
    }
    if (this.pendingTopics.size > 0) {
      const topics = this.pendingTopics;
      this.pendingTopics = new Set();
      for (const key of topics) {
        const [devKey, canMessageName] = splitTopicKey(key);
        const group = this.devices.get(devKey)?.messages.get(canMessageName);
        this.messageSnapshots.set(key, group ? new Map(group) : undefined);
        this.messageListeners.get(key)?.forEach((l) => l());
      }
    }
    if (this.pendingOriginLastSeen) {
      this.pendingOriginLastSeen = false;
      this.originLastSeenSnapshot = new Map(this.originLastSeen);
      this.originLastSeenListeners.forEach((l) => l());
    }
  }
}

export const telemetryStore = new TelemetryStore();
