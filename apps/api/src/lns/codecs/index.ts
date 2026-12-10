// Codec registry + the measurement-rotation planner (DECISIONS.md D33).
import type { MeasurementFrame } from "../../db/lns/schema";
import ks3000Ids from "./ks3000-ids.json";
import { uc100, uc300 } from "./milesight";
import { type Codec, CodecError, hexBytes } from "./types";

// Kron KS3000 (LoRa): which measurements each uplink carries is selected by downlink. Its ids are
// the decoder's own (ks3000-ids.json, kept in sync by packages/go-parse/devices/kron/
// ks3000_ids_test.go); the selection frame itself is model data (lns.model_capabilities
// .measurement_frame) entered from Kron's manual.
const ks3000: Codec = { model: "ks3000_lora", fPort: 0, actions: [], measurementIds: ks3000Ids as Record<string, number> };

const CODECS = new Map<string, Codec>([uc100, uc300, ks3000].map((c) => [c.model, c]));
export const codecFor = (model: string) => CODECS.get(model);

// Split the wanted measurements into pages of at most maxIds, every page carrying all pinned ones.
export function planRotation(pinned: string[], rotating: string[], maxIds: number): string[][] {
  const pin = [...new Set(pinned)];
  const rot = [...new Set(rotating)].filter((s) => !pin.includes(s));
  if (pin.length > maxIds) throw new CodecError(`${pin.length} pinned measurements exceed the device's ${maxIds} per uplink`);
  if (!rot.length) return [pin];
  const room = maxIds - pin.length;
  if (room === 0) throw new CodecError("no room left for rotating measurements: unpin some");
  const pages: string[][] = [];
  for (let i = 0; i < rot.length; i += room) pages.push([...pin, ...rot.slice(i, i + room)]);
  return pages;
}

export function encodeMeasurementPage(frame: MeasurementFrame, ids: Record<string, number>, sensorTypes: string[]): number[] {
  if (sensorTypes.length > frame.maxIds) throw new CodecError(`page has ${sensorTypes.length} measurements, the frame takes ${frame.maxIds}`);
  const bytes = sensorTypes.map((s) => {
    const id = ids[s];
    if (id === undefined) throw new CodecError(`${s} is not a measurement this model reports`);
    return id;
  });
  return [...hexBytes(frame.prefixHex), ...(frame.countByte ? [bytes.length] : []), ...bytes, ...hexBytes(frame.suffixHex)];
}

export { CodecError };
