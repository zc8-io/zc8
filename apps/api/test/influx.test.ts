import { describe, expect, test } from "bun:test";
import { DATA_CLASSES, DATA_CLASS_CODES, INFLUX_DB_NAME, INFLUX_RETENTION, influxDbName } from "@zc8/types";
import { normalizeUrl, retentionLabel } from "../src/influx/client";

describe("InfluxDB 3 integration (D79 step 1)", () => {
  test("instance address: http(s)://host:port only", () => {
    expect(normalizeUrl("http://influxdb3-core:8181")).toBe("http://influxdb3-core:8181");
    expect(normalizeUrl(" https://influx.example.org/ ")).toBe("https://influx.example.org");
    expect(normalizeUrl("http://user:pw@host:8181")).toBeNull();
    expect(normalizeUrl("http://host:8181/api")).toBeNull();
    expect(normalizeUrl("ftp://host")).toBeNull();
    expect(normalizeUrl("host:8181")).toBeNull();
  });
  test("layout names and retention per class", () => {
    expect(influxDbName("iot", "main")).toBe("iot");
    expect(influxDbName("vehicle", "audit")).toBe("audit_vehicle");
    expect([...DATA_CLASS_CODES].sort() as string[]).toEqual(Object.keys(DATA_CLASSES).sort());
    for (const c of DATA_CLASS_CODES) {
      expect(DATA_CLASSES[c].audit).toBe("90d");
      expect(INFLUX_RETENTION.test(DATA_CLASSES[c].main)).toBe(true);
    }
    expect(DATA_CLASSES.iot.main).toBe("365d");
    expect(DATA_CLASSES.testbench.main).toBe("90d");
    expect(DATA_CLASSES.manufacturing.main).toBe("365d");
  });
  test("database names and retention input", () => {
    expect(INFLUX_DB_NAME.test("audit_iot")).toBe(true);
    expect(INFLUX_DB_NAME.test("bench-2")).toBe(true);
    expect(INFLUX_DB_NAME.test("_internal")).toBe(false);
    expect(INFLUX_DB_NAME.test("a b")).toBe(false);
    expect(INFLUX_RETENTION.test("90d")).toBe(true);
    expect(INFLUX_RETENTION.test("0d")).toBe(false);
    expect(INFLUX_RETENTION.test("1y")).toBe(false);
  });
  test("retention shown in days", () => {
    expect(retentionLabel(null)).toBeNull();
    expect(retentionLabel(604800000000000)).toBe("7d");
    expect(retentionLabel(90 * 86400e9)).toBe("90d");
    expect(retentionLabel(12 * 3600e9)).toBe("12h");
  });
});
