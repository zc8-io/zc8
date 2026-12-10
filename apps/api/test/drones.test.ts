// DJI WPML route files (DECISIONS.md D54): generation and learning an aircraft's codes from a KMZ.
import { describe, expect, test } from "bun:test";
import { strFromU8, unzipSync } from "fflate";
import { kmz, learnCodes, templateKml, waylinesWpml } from "../src/drones/wpml";

const route = {
  name: "Campus survey",
  heightM: 60,
  speedMs: 8,
  finish: "goHome" as const,
  waypoints: [
    { lat: -23.6485, lng: -46.5732 },
    { lat: -23.6489, lng: -46.5725, height: 80, actions: [{ type: "gimbal" as const, pitch: -45 }, { type: "photo" as const }] },
  ],
};
const codes = { droneEnum: 67, droneSubEnum: 1, payloadEnum: 53, payloadPosition: 0 }; // M30T, documented

describe("wpml", () => {
  test("template and waylines carry the route", () => {
    const tpl = templateKml(route, codes, "zc8", 0);
    expect(tpl).toContain("<wpml:templateType>waypoint</wpml:templateType>");
    expect(tpl).toContain("<wpml:heightMode>relativeToStartPoint</wpml:heightMode>");
    expect(tpl).toContain("<coordinates>-46.5725,-23.6489</coordinates>");
    expect(tpl).toContain("<wpml:useGlobalHeight>0</wpml:useGlobalHeight>");
    const wl = waylinesWpml(route, codes);
    expect(wl).toContain("<wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>");
    expect(wl).toContain("<wpml:executeHeight>80</wpml:executeHeight>");
    expect(wl).toContain("<wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>");
    expect(wl).toContain("<wpml:gimbalPitchRotateAngle>-45</wpml:gimbalPitchRotateAngle>");
    expect(wl).toContain("<wpml:finishAction>goHome</wpml:finishAction>");
  });
  test("KMZ round trip: files and learned codes", () => {
    const file = kmz(route, codes, "zc8");
    const files = unzipSync(file);
    expect(Object.keys(files).sort()).toEqual(["wpmz/template.kml", "wpmz/waylines.wpml"]);
    expect(strFromU8(files["wpmz/waylines.wpml"]!)).toContain("<wpml:droneEnumValue>67</wpml:droneEnumValue>");
    expect(learnCodes(file)).toEqual(codes);
  });
  test("learning rejects files that aren't routes", () => {
    expect(() => learnCodes(new Uint8Array([1, 2, 3]))).toThrow();
  });
});

import { droneKey, payloadKey, signLink, verifyLink } from "../src/routes/dji-pilot";
import { videoSources } from "../src/drones/live";

describe("Pilot 2 route library", () => {
  test("product keys", () => {
    expect(droneKey({ droneEnum: 67, droneSubEnum: 1 })).toBe("0-67-1");
    expect(payloadKey({ payloadEnum: 53 })).toBe("1-53-0");
    expect(payloadKey({ payloadEnum: null })).toBeNull();
  });
  test("signed download links expire and bind the route", () => {
    const id = "01a20ed9-66b7-721c-83d9-0ba46a55e6c1";
    const exp = Math.floor(Date.now() / 1000) + 60;
    const sig = signLink(id, exp);
    expect(verifyLink(id, exp, sig)).toBe(true);
    expect(verifyLink("01a20ed9-66b7-721c-83d9-0ba46a55e6c2", exp, sig)).toBe(false);
    expect(verifyLink(id, exp + 1, sig)).toBe(false);
    expect(verifyLink(id, exp, sig, (exp + 1) * 1000)).toBe(false);
  });
  test("video sources from live_capacity, only the aircraft's", () => {
    const cap = {
      device_list: [
        { sn: "1581F8HGX1234AC", camera_list: [{ camera_index: "99-0-0", video_list: [{ video_index: "normal-0", video_type: "normal", switchable_video_types: ["wide", "zoom", "ir"] }] }] },
        { sn: "5YSZL12345RC", camera_list: [{ camera_index: "165-0-7", video_list: [{ video_index: "normal-0" }] }] },
      ],
    };
    expect(videoSources(cap, "1581f8hgx1234ac")).toEqual([{ videoId: "1581F8HGX1234AC/99-0-0/normal-0", camera: "99-0-0", type: "normal", switchable: ["wide", "zoom", "ir"] }]);
    expect(videoSources(null, "X")).toEqual([]);
  });
});
