// Device downlink codecs (DECISIONS.md D33): per device model, what the platform can send and how
// it becomes bytes. The browser only ever names an action and its typed parameters -- bytes are
// built here, validated, and covered by tests against the vendor's own reference encoders.

export type Param =
  | { name: string; label: string; type: "number"; min: number; max: number; unit?: string; default?: number }
  | { name: string; label: string; type: "enum"; options: { value: number; label: string }[]; default?: number };

export type Action = {
  name: string;
  label: string;
  params: Param[];
  encode: (p: Record<string, unknown>) => number[];
  // Sensor types the next uplink must carry for the action to count as applied (optional).
  expect?: (p: Record<string, unknown>) => string[] | undefined;
};

// A settings document the device should hold (e.g. UC100 report interval + Modbus channels): the
// engine sends only what changed between the last applied version and the desired one.
export type SettingsCodec = {
  // JSON-schema-ish description for the UI editor.
  fields: SettingsField[];
  validate: (doc: unknown) => string | null;
  diff: (applied: Record<string, unknown> | null, desired: Record<string, unknown>) => { label: string; bytes: number[] }[];
};

export type SettingsField =
  | { name: string; label: string; type: "number"; min: number; max: number; unit?: string }
  | { name: string; label: string; type: "list"; item: Param[]; maxItems: number; key: string };

export type Codec = {
  model: string;
  fPort: number;
  actions: Action[];
  settings?: SettingsCodec;
  // Measurement id per sensor_type, for models with a selectable measurement set (KS3000).
  measurementIds?: Record<string, number>;
};

export class CodecError extends Error {}

export function num(p: Record<string, unknown>, name: string, min: number, max: number): number {
  const v = p[name];
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new CodecError(`${name} must be an integer in [${min}, ${max}]`);
  return v;
}
export const u16le = (v: number) => [v & 0xff, (v >> 8) & 0xff];
export const i16le = (v: number) => u16le(v < 0 ? v + 0x10000 : v);
export const u32le = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
export const toB64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
export const hexBytes = (hex: string) => {
  const clean = hex.replace(/\s+/g, "");
  if (!/^([0-9a-fA-F]{2})*$/.test(clean)) throw new CodecError(`not hex: ${hex}`);
  return [...Buffer.from(clean, "hex")];
};

// Concatenate commands into as few downlinks as fit maxPayload each (vendors that accept several
// commands per frame, like Milesight). A single command larger than maxPayload is an error.
export function pack(chunks: { label: string; bytes: number[] }[], maxPayload: number): { label: string; bytes: number[] }[] {
  const out: { label: string; bytes: number[] }[] = [];
  for (const c of chunks) {
    if (c.bytes.length > maxPayload) throw new CodecError(`${c.label}: ${c.bytes.length} bytes exceeds the ${maxPayload}-byte downlink limit`);
    const last = out.at(-1);
    if (last && last.bytes.length + c.bytes.length <= maxPayload) {
      last.bytes = [...last.bytes, ...c.bytes];
      last.label = `${last.label}, ${c.label}`;
    } else out.push({ label: c.label, bytes: [...c.bytes] });
  }
  return out;
}
