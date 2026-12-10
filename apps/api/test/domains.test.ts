import { expect, test } from "bun:test";
import { hostnameProblem, normalizeHostname, verifyDomainTxt } from "../src/domains/verify";

test("hostname normalization and rules", () => {
  expect(normalizeHostname(" https://IoT.Example.com/demo/maps ")).toBe("iot.example.com");
  expect(normalizeHostname("iot.example.com.")).toBe("iot.example.com");
  expect(hostnameProblem("iot.example.com")).toBeNull();
  expect(hostnameProblem("zc8.io")).toMatch(/platform/);
  expect(hostnameProblem("demo.zc8.io")).toMatch(/platform/);
  expect(hostnameProblem("10.0.0.1")).toMatch(/valid/);
  expect(hostnameProblem("no_underscore.example.com")).toMatch(/valid/);
  expect(hostnameProblem("localhost")).toMatch(/valid|platform/);
});

test("TXT verification", async () => {
  const dns = (records: Record<string, string[][]>) => async (name: string) => {
    if (records[name]) return records[name]!;
    throw Object.assign(new Error("nope"), { code: "ENOTFOUND" });
  };
  const ok = dns({ "_zc8-verify.iot.example.com": [["v=spf1"], ["zc8-verify=", "abc123"]] }); // split chunks
  expect(await verifyDomainTxt("iot.example.com", "abc123", ok)).toEqual({ ok: true });
  const wrong = await verifyDomainTxt("iot.example.com", "zzz", ok);
  expect(wrong.ok).toBe(false);
  const missing = await verifyDomainTxt("other.example.com", "abc123", ok);
  expect(missing).toEqual({ ok: false, error: "no TXT record at _zc8-verify.other.example.com yet" });
});
