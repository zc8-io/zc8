// Video gateways (DECISIONS.md D32, revised): tokens (same format the Go zctv-agent verifies),
// agent credentials, and which gateway carries a camera.
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { assign, newAgentToken, ONLINE_MS, parseAgentToken, pathFor, playToken, publishToken, sameHash, verifyToken, withoutCredentials } from "../src/tv/agents";

const CAM = "01a1e761-1a75-7981-8997-423528b5e4af";
const PATH = pathFor(CAM);
const KEY = randomBytes(32);
const T0 = 1_800_000_000_000;

describe("tokens", () => {
  test("a play token is valid for its path, its key and until it expires", () => {
    const tok = playToken(KEY, PATH, 60, T0);
    expect(PATH).toBe("cam/01a1e7611a7579818997423528b5e4af");
    expect(verifyToken(KEY, tok, PATH, "", T0 + 30_000)).toBe(true);
    expect(verifyToken(KEY, tok, PATH, "", T0 + 61_000)).toBe(false); // expired
    expect(verifyToken(KEY, tok, pathFor("01a1e761-1a75-7981-8997-423528b5e4b0"), "", T0 + 30_000)).toBe(false); // other camera
    expect(verifyToken(randomBytes(32), tok, PATH, "", T0 + 30_000)).toBe(false); // other gateway's key
    expect(verifyToken(KEY, tok.replace(/.$/, (c) => (c === "A" ? "B" : "A")), PATH, "", T0 + 30_000)).toBe(false); // tampered
  });
  test("play and publish tokens don't stand in for each other", () => {
    const pub = publishToken(KEY, "pub/test", 60, T0);
    expect(verifyToken(KEY, pub, "pub/test", "publish:", T0)).toBe(true);
    expect(verifyToken(KEY, pub, "pub/test", "", T0)).toBe(false);
    expect(verifyToken(KEY, playToken(KEY, "pub/test", 60, T0), "pub/test", "publish:", T0)).toBe(false);
  });
  test("agent tokens", () => {
    const id = "01a1eacb-430c-79d2-9030-e25aaaa04faa";
    const { token, hash } = newAgentToken(id);
    expect(token).toStartWith("ztv1_01a1eacb430c79d29030e25aaaa04faa_");
    const p = parseAgentToken(token)!;
    expect(p.agentId).toBe(id);
    expect(sameHash(p.secretHash, hash)).toBe(true);
    expect(parseAgentToken("zmg1_nothex_abc")).toBe(null);
    // the pre-D75 prefix is gone (D82)
    expect(parseAgentToken(token.replace(/^ztv1_/, "zmg1_"))).toBe(null);
    expect(sameHash(parseAgentToken(`${token.slice(0, -1)}x`)!.secretHash, hash)).toBe(false);
  });
  test("credentials are stripped from what the UI shows", () => {
    expect(withoutCredentials("rtsp://admin:s3cret@10.0.0.5:554/Streaming/101")).toBe("rtsp://10.0.0.5:554/Streaming/101");
  });
});

describe("assignment", () => {
  const ORG = "01a1d35c-d3c7-7000-bbe9-533699142eb1";
  const OTHER = "01a1d35c-d3c7-7000-bbe9-000000000000";
  const now = T0;
  const up = new Date(now - 10_000);
  const down = new Date(now - ONLINE_MS - 1);
  const gw = (id: string, organizationId: string | null, lastSeenAt: Date | null = up, enabled = true) => ({ id, organizationId, lastSeenAt, enabled });
  const cam = (id = CAM, agentId: string | null = null) => ({ id, organizationId: ORG, agentId });

  test("a pinned gateway wins while it's usable", () => {
    const all = [gw("a", ORG), gw("b", null)];
    expect(assign(cam(CAM, "b"), all, now)).toBe("b");
    expect(assign(cam(CAM, "c"), all, now)).toBe(null); // gone
    expect(assign(cam(CAM, "x"), [gw("x", OTHER)], now)).toBe(null); // another org's
    expect(assign(cam(CAM, "a"), [gw("a", ORG, up, false)], now)).toBe(null); // disabled
  });
  test("automatic: the org's own gateways first, then shared ones", () => {
    expect(assign(cam(), [gw("s", null), gw("o", ORG)], now)).toBe("o");
    expect(assign(cam(), [gw("s", null), gw("x", OTHER)], now)).toBe("s");
    expect(assign(cam(), [gw("x", OTHER)], now)).toBe(null);
  });
  test("automatic spreads cameras and fails over to gateways that are online", () => {
    const all = [gw("g1", ORG), gw("g2", ORG), gw("g3", ORG)];
    const ids = Array.from({ length: 60 }, (_, i) => `01a1e761-1a75-7981-8997-${String(i).padStart(12, "0")}`);
    const used = new Set(ids.map((id) => assign(cam(id), all, now)));
    expect(used.size).toBe(3);
    const failed = [gw("g1", ORG, down), gw("g2", ORG), gw("g3", ORG)];
    expect(ids.every((id) => assign(cam(id), failed, now) !== "g1")).toBe(true);
    // all offline: still assigned (they come back), stable
    const allDown = all.map((g) => ({ ...g, lastSeenAt: down }));
    expect(assign(cam(), allDown, now)).toBe(assign(cam(), allDown, now));
  });
  const many = Array.from({ length: 3000 }, (_, i) => `01a1e761-1a75-7981-8997-${String(i).padStart(12, "0")}`);
  test("adding a gateway moves only about its share of the cameras, all onto it", () => {
    const three = [gw("g1", ORG), gw("g2", ORG), gw("g3", ORG)];
    const four = [...three, gw("g4", ORG)];
    let moved = 0;
    for (const id of many) {
      const a = assign(cam(id), three, now);
      const b = assign(cam(id), four, now);
      if (a !== b) {
        moved++;
        expect(b).toBe("g4"); // never shuffled between the old ones
      }
    }
    expect(moved / many.length).toBeGreaterThan(0.2); // ideal 1/4
    expect(moved / many.length).toBeLessThan(0.3);
  });
  test("losing a gateway moves only its own cameras", () => {
    const three = [gw("g1", ORG), gw("g2", ORG), gw("g3", ORG)];
    const g2down = [gw("g1", ORG), gw("g2", ORG, down), gw("g3", ORG)];
    for (const id of many) {
      const a = assign(cam(id), three, now);
      if (a !== "g2") expect(assign(cam(id), g2down, now)).toBe(a);
    }
  });
  test("weights set each gateway's share", () => {
    const all = [{ ...gw("big", ORG), weight: 3 }, { ...gw("small", ORG), weight: 1 }];
    const big = many.filter((id) => assign(cam(id), all, now) === "big").length / many.length;
    expect(big).toBeGreaterThan(0.71); // ideal 0.75
    expect(big).toBeLessThan(0.79);
  });
});

import { checkMediamtxSettings } from "../src/tv/mediamtx-settings";
describe("MediaMTX settings from zc8 (D77)", () => {
  test("allowlisted keys and values only", () => {
    expect(checkMediamtxSettings({ logLevel: "debug", readTimeout: "20s", writeQueueSize: 1024, rtspTransports: ["tcp"], webrtcIPsFromInterfaces: false })).toEqual({
      ok: { logLevel: "debug", readTimeout: "20s", writeQueueSize: 1024, rtspTransports: ["tcp"], webrtcIPsFromInterfaces: false },
    });
    expect("error" in checkMediamtxSettings({ webrtcAddress: ":9999" })).toBe(true); // listeners stay in mediamtx.yml
    expect("error" in checkMediamtxSettings({ authMethod: "internal" })).toBe(true);
    expect("error" in checkMediamtxSettings({ readTimeout: "forever" })).toBe(true);
    expect("error" in checkMediamtxSettings({ writeQueueSize: 1 })).toBe(true);
  });
});
