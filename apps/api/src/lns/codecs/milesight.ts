// Milesight UC100 / UC300 downlinks, ported byte-for-byte from Milesight's reference encoders
// (github.com/Milesight-IoT/SensorDecoders uc-series/uc100/uc100-encoder.js and
// uc300/uc300-encoder.js). Milesight devices take downlinks on fPort 85 and accept several commands
// concatenated in one frame. test/codecs.test.ts pins every frame to the reference output.
import { type Codec, type Param, type SettingsCodec, CodecError, i16le, num, u16le, u32le } from "./types";

const yes = (code: number) => () => [0xff, code, 0xff];
const reboot = { name: "reboot", label: "Reboot", params: [], encode: yes(0x10) };

// ---- UC100 (RS485 Modbus controller) ----
export const UC100_REGISTER_TYPES = [
  "COIL", "DISCRETE", "INPUT_AB", "INPUT_BA",
  "INPUT_INT32_ABCD", "INPUT_INT32_BADC", "INPUT_INT32_CDAB", "INPUT_INT32_DCBA", "INPUT_INT32_AB", "INPUT_INT32_CD",
  "INPUT_FLOAT_ABCD", "INPUT_FLOAT_BADC", "INPUT_FLOAT_CDAB", "INPUT_FLOAT_DCBA",
  "HOLD_INT16_AB", "HOLD_INT16_BA",
  "HOLD_INT32_ABCD", "HOLD_INT32_BADC", "HOLD_INT32_CDAB", "HOLD_INT32_DCBA", "HOLD_INT32_AB", "HOLD_INT32_CD",
  "HOLD_FLOAT_ABCD", "HOLD_FLOAT_BADC", "HOLD_FLOAT_CDAB", "HOLD_FLOAT_DCBA",
] as const;

const channelItem: Param[] = [
  { name: "channel_id", label: "Channel", type: "number", min: 1, max: 32 },
  { name: "slave_id", label: "Slave id", type: "number", min: 0, max: 255 },
  { name: "register_address", label: "Register address", type: "number", min: 0, max: 65535 },
  { name: "register_type", label: "Register type", type: "enum", options: UC100_REGISTER_TYPES.map((l, i) => ({ value: i, label: l })) },
  { name: "quantity", label: "Quantity", type: "number", min: 1, max: 16, default: 1 },
  { name: "sign", label: "Sign", type: "enum", options: [{ value: 0, label: "unsigned" }, { value: 1, label: "signed" }], default: 0 },
];

type Channel = { channel_id: number; slave_id: number; register_address: number; register_type: number; quantity: number; sign: number };

export function uc100Channel(c: Record<string, unknown>): number[] {
  const id = num(c, "channel_id", 1, 32);
  const slave = num(c, "slave_id", 0, 255);
  const addr = num(c, "register_address", 0, 65535);
  const type = num(c, "register_type", 0, 25);
  const qty = num(c, "quantity", 1, 16);
  const sign = num(c, "sign", 0, 1);
  return [0xff, 0xef, 0x01, id, slave, ...u16le(addr), type, (sign << 4) | (qty & 0x0f)];
}
export const uc100RemoveChannel = (id: number) => [0xff, 0xef, 0x00, id];
export const reportInterval = (s: number) => [0xff, 0x03, ...u16le(s)];

const uc100Settings: SettingsCodec = {
  fields: [
    { name: "report_interval", label: "Report interval", type: "number", min: 60, max: 64800, unit: "s" },
    { name: "modbus_channels", label: "Modbus channels", type: "list", item: channelItem, maxItems: 32, key: "channel_id" },
  ],
  validate(doc) {
    const d = doc as { report_interval?: unknown; modbus_channels?: unknown };
    try {
      if (d.report_interval !== undefined) num(d as Record<string, unknown>, "report_interval", 60, 64800);
      const chans = (d.modbus_channels ?? []) as Record<string, unknown>[];
      if (!Array.isArray(chans) || chans.length > 32) return "modbus_channels: up to 32";
      const ids = new Set<number>();
      for (const c of chans) {
        uc100Channel(c);
        if (ids.has(c.channel_id as number)) return `channel ${c.channel_id} appears twice`;
        ids.add(c.channel_id as number);
      }
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  },
  diff(applied, desired) {
    const out: { label: string; bytes: number[] }[] = [];
    const a = (applied ?? {}) as { report_interval?: number; modbus_channels?: Channel[] };
    const d = desired as { report_interval?: number; modbus_channels?: Channel[] };
    if (d.report_interval !== undefined && d.report_interval !== a.report_interval) out.push({ label: `report interval ${d.report_interval}s`, bytes: reportInterval(d.report_interval) });
    const before = new Map((a.modbus_channels ?? []).map((c) => [c.channel_id, c]));
    const after = new Map((d.modbus_channels ?? []).map((c) => [c.channel_id, c]));
    // With nothing applied yet we can't know what the device holds: write every channel.
    for (const [id, c] of after) {
      const prev = before.get(id);
      if (!prev || JSON.stringify(uc100Channel(prev)) !== JSON.stringify(uc100Channel(c))) out.push({ label: `channel ${id}`, bytes: uc100Channel(c) });
    }
    for (const id of before.keys()) if (!after.has(id)) out.push({ label: `remove channel ${id}`, bytes: uc100RemoveChannel(id) });
    return out;
  },
};

export const uc100: Codec = {
  model: "uc100",
  fPort: 85,
  actions: [
    reboot,
    { name: "report_interval", label: "Set report interval", params: [{ name: "seconds", label: "Interval", type: "number", min: 60, max: 64800, unit: "s", default: 600 }], encode: (p) => reportInterval(num(p, "seconds", 60, 64800)) },
    { name: "clear_history", label: "Clear stored history", params: [], encode: () => [0xff, 0x27, 0x01] },
  ],
  settings: uc100Settings,
};

// ---- UC300 (I/O controller) ----
const onOff = [{ value: 0, label: "off" }, { value: 1, label: "on" }];
export const uc300Output = (gpio: number, status: number) => [gpio === 1 ? 0x07 : 0x08, status, 0xff];
export const uc300OutputPulse = (gpio: number, status: number, ms: number) => [0xff, 0x93, gpio, status, ...u32le(ms)];
export const collectionInterval = (s: number) => [0xff, 0x02, ...u16le(s)];
export const uc300TimeZone = (tenths: number) => [0xff, 0x17, ...i16le(tenths)];

export const uc300: Codec = {
  model: "uc300",
  fPort: 85,
  actions: [
    reboot,
    { name: "report_status", label: "Report status now", params: [], encode: yes(0x94) },
    { name: "sync_time", label: "Sync time", params: [], encode: yes(0x4a) },
    ...[1, 2].map((g) => ({
      name: `gpio_output_${g}`,
      label: `Output ${g}`,
      params: [{ name: "status", label: "State", type: "enum" as const, options: onOff }],
      encode: (p: Record<string, unknown>) => uc300Output(g, num(p, "status", 0, 1)),
    })),
    ...[1, 2].map((g) => ({
      name: `gpio_output_${g}_pulse`,
      label: `Output ${g} for a duration`,
      params: [
        { name: "status", label: "State", type: "enum" as const, options: onOff },
        { name: "duration_ms", label: "Duration", type: "number" as const, min: 100, max: 86_400_000, unit: "ms", default: 1000 },
      ],
      encode: (p: Record<string, unknown>) => uc300OutputPulse(g, num(p, "status", 0, 1), num(p, "duration_ms", 100, 86_400_000)),
    })),
  ],
  settings: {
    fields: [
      { name: "collection_interval", label: "Collection interval", type: "number", min: 10, max: 64800, unit: "s" },
      { name: "report_interval", label: "Report interval", type: "number", min: 60, max: 64800, unit: "s" },
      { name: "time_zone", label: "Time zone (tenths of an hour, UTC-3 = -30)", type: "number", min: -120, max: 140 },
    ],
    validate(doc) {
      const d = doc as Record<string, unknown>;
      try {
        if (d.collection_interval !== undefined) num(d, "collection_interval", 10, 64800);
        if (d.report_interval !== undefined) num(d, "report_interval", 60, 64800);
        if (d.time_zone !== undefined) num(d, "time_zone", -120, 140);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    },
    diff(applied, desired) {
      const a = (applied ?? {}) as Record<string, number>;
      const d = desired as Record<string, number>;
      const out: { label: string; bytes: number[] }[] = [];
      if (d.collection_interval !== undefined && d.collection_interval !== a.collection_interval) out.push({ label: `collection interval ${d.collection_interval}s`, bytes: collectionInterval(d.collection_interval) });
      if (d.report_interval !== undefined && d.report_interval !== a.report_interval) out.push({ label: `report interval ${d.report_interval}s`, bytes: reportInterval(d.report_interval) });
      if (d.time_zone !== undefined && d.time_zone !== a.time_zone) out.push({ label: `time zone ${d.time_zone}`, bytes: uc300TimeZone(d.time_zone) });
      return out;
    },
  },
};

export { CodecError };
