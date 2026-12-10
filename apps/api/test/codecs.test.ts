// Downlink codecs (DECISIONS.md D33). Expected frames are derived from Milesight's reference
// encoders (Milesight-IoT/SensorDecoders uc-series/uc100/uc100-encoder.js, uc300/uc300-encoder.js):
// field order, little-endian u16/u32, sign<<4 | quantity, as those functions write them.
import { describe, expect, test } from "bun:test";
import { collectionInterval, reportInterval, uc100, uc100Channel, uc100RemoveChannel, uc300, uc300Output, uc300OutputPulse, uc300TimeZone } from "../src/lns/codecs/milesight";
import { encodeMeasurementPage, planRotation } from "../src/lns/codecs";
import { pack } from "../src/lns/codecs/types";

const hex = (a: number[]) => Buffer.from(a).toString("hex");

describe("milesight frames", () => {
  test("uc100", () => {
    // channel 3, slave 17, register 0x1234, HOLD_FLOAT_ABCD (22), quantity 2, signed
    expect(hex(uc100Channel({ channel_id: 3, slave_id: 17, register_address: 0x1234, register_type: 22, quantity: 2, sign: 1 }))).toBe("ffef01031134121612");
    expect(hex(uc100RemoveChannel(5))).toBe("ffef0005");
    expect(hex(reportInterval(600))).toBe("ff035802");
    expect(hex(uc100.actions.find((a) => a.name === "reboot")!.encode({}))).toBe("ff10ff");
  });
  test("uc300", () => {
    expect(hex(uc300Output(1, 1))).toBe("0701ff");
    expect(hex(uc300Output(2, 0))).toBe("0800ff");
    expect(hex(uc300OutputPulse(2, 1, 90000))).toBe("ff930201905f0100");
    expect(hex(collectionInterval(300))).toBe("ff022c01");
    expect(hex(uc300TimeZone(-30))).toBe("ff17e2ff");
    expect(hex(uc300.actions.find((a) => a.name === "report_status")!.encode({}))).toBe("ff94ff");
    expect(hex(uc300.actions.find((a) => a.name === "sync_time")!.encode({}))).toBe("ff4aff");
  });
  test("parameters are validated", () => {
    expect(() => uc100Channel({ channel_id: 33, slave_id: 1, register_address: 1, register_type: 1, quantity: 1, sign: 0 })).toThrow();
    expect(() => uc300.actions.find((a) => a.name === "gpio_output_1")!.encode({ status: 2 })).toThrow();
  });
});

describe("settings diff", () => {
  const ch = (id: number, addr: number) => ({ channel_id: id, slave_id: 1, register_address: addr, register_type: 14, quantity: 1, sign: 0 });
  test("first apply writes everything, later only changes", () => {
    const desired = { report_interval: 300, modbus_channels: [ch(1, 10), ch(2, 20)] };
    expect(uc100.settings!.diff(null, desired).map((c) => c.label)).toEqual(["report interval 300s", "channel 1", "channel 2"]);
    const next = { report_interval: 300, modbus_channels: [ch(1, 11), ch(3, 30)] };
    expect(uc100.settings!.diff(desired, next).map((c) => c.label)).toEqual(["channel 1", "channel 3", "remove channel 2"]);
    expect(uc100.settings!.diff(next, next)).toEqual([]);
  });
  test("validation", () => {
    expect(uc100.settings!.validate({ modbus_channels: [ch(1, 1), ch(1, 2)] })).toContain("twice");
    expect(uc100.settings!.validate({ report_interval: 600, modbus_channels: [ch(1, 1)] })).toBeNull();
  });
  test("packing fits the downlink limit", () => {
    const chunks = Array.from({ length: 7 }, (_, i) => ({ label: `c${i}`, bytes: uc100Channel(ch(i + 1, i)) }));
    const frames = pack(chunks, 51);
    expect(frames.map((f) => f.bytes.length)).toEqual([45, 18]);
  });
});

describe("measurement rotation", () => {
  test("pages carry the pinned measurements", () => {
    const pages = planRotation(["energy_a_plus", "power_p_total"], ["a", "b", "c", "d", "e"], 4);
    expect(pages).toEqual([
      ["energy_a_plus", "power_p_total", "a", "b"],
      ["energy_a_plus", "power_p_total", "c", "d"],
      ["energy_a_plus", "power_p_total", "e"],
    ]);
    expect(() => planRotation(["a", "b", "c"], ["d"], 2)).toThrow();
  });
  test("frame encoding uses the decoder ids", () => {
    const frame = { fPort: 10, prefixHex: "A0", countByte: true, suffixHex: "", maxIds: 10 };
    expect(hex(encodeMeasurementPage(frame, { power_p_total: 0x10, energy_a_plus: 0x2e }, ["power_p_total", "energy_a_plus"]))).toBe("a002102e");
    expect(() => encodeMeasurementPage(frame, {}, ["nope"])).toThrow();
  });
});
