import { describe, expect, test } from "bun:test";
import { digestHeader, parseChallenge } from "../src/cameras/digest";
import { modelMatches, parseKv, rtspUrl } from "../src/cameras/profiles";
import type { ModelVideo } from "../src/db/schema";

const vip1130: ModelVideo = { profile: "dahua", streams: [{ key: "main", subtype: 0 }, { key: "sub", subtype: 1 }], live: "sub", channels: 1, push: false, rtspPort: 554, httpPort: 80 };
const ep = { host: "10.0.0.5", rtspPort: 554, httpPort: 80, username: "admin", password: "p@ss:w/rd" };

describe("video profiles (D71)", () => {
  test("dahua RTSP: live = sub-stream, channel, escaped credentials", () => {
    expect(rtspUrl(vip1130, ep)).toBe("rtsp://admin:p%40ss%3Aw%2Frd@10.0.0.5:554/cam/realmonitor?channel=1&subtype=1");
    expect(rtspUrl(vip1130, ep, 4, "main")).toBe("rtsp://admin:p%40ss%3Aw%2Frd@10.0.0.5:554/cam/realmonitor?channel=4&subtype=0");
    expect(rtspUrl(vip1130, { ...ep, username: null, password: null, host: "fe80::1" })).toBe("rtsp://[fe80::1]:554/cam/realmonitor?channel=1&subtype=1");
  });
  test("the device API's key=value answers", () => {
    expect(parseKv("serialNumber=UOQJ0407904XF\r\ndeviceType=VIP-1130-B\r\ntable.Network.eth0.PhysicalAddress=44:3b:32:67:83:f6\n")).toEqual({
      serialNumber: "UOQJ0407904XF",
      deviceType: "VIP-1130-B",
      "Network.eth0.PhysicalAddress": "44:3b:32:67:83:f6",
    });
  });
  test("reported model vs catalog code", () => {
    expect(modelMatches("vip1130", "VIP-1130-B")).toBe(true);
    expect(modelMatches("vip1130", "VIP 1130 D")).toBe(true);
    expect(modelMatches("vip1020_g2", "VIP-1020-B-G2")).toBe(true);
    expect(modelMatches("vip1020_g2", "VIP-1020-B")).toBe(false);
    expect(modelMatches("vip1020_g2", "VIP-1130-B")).toBe(false);
  });
  test("digest: RFC 7616's MD5 example", () => {
    const ch = parseChallenge('Digest realm="http-auth@example.org", qop="auth, auth-int", algorithm=MD5, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS"');
    const h = digestHeader(ch, "GET", "/dir/index.html", "Mufasa", "Circle of Life", "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ", "00000001");
    expect(h).toContain('response="8ca523f5e9506fed4657c9700eebdbec"');
  });
});
