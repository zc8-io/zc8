// Video device protocol families (D71). A catalog model's `video.profile` names one; this file is the code
// for it. Every path and field here was read from a real device, never guessed:
//   dahua  Intelbras (and Dahua, whose firmware Intelbras ships): RTSP /cam/realmonitor?channel={1..}&subtype=
//          {0 main, 1 sub}; device API /cgi-bin/magicBox.cgi + configManager.cgi (HTTP digest). Checked on an
//          Intelbras VIP-1130-B, firmware 2.680.00IB009.0.R (2026-12-02).
import type { ModelVideo } from "../db/schema";
import { digestGet } from "./digest";

export type Endpoint = { host: string; rtspPort: number; httpPort: number; username: string | null; password: string | null };

const enc = encodeURIComponent;
const hostPart = (h: string) => (h.includes(":") && !h.startsWith("[") ? `[${h}]` : h); // IPv6

// The RTSP URL the gateway pulls for one channel and stream (credentials included: stored encrypted only).
export function rtspUrl(v: ModelVideo, e: Endpoint, channel = 1, stream: "main" | "sub" = v.live): string {
  const s = v.streams.find((x) => x.key === stream) ?? v.streams[0]!;
  const cred = e.username ? `${enc(e.username)}${e.password ? `:${enc(e.password)}` : ""}@` : "";
  switch (v.profile) {
    case "dahua":
      return `rtsp://${cred}${hostPart(e.host)}:${e.rtspPort}/cam/realmonitor?channel=${channel}&subtype=${s.subtype}`;
  }
}

// key=value lines (Dahua's CGI answers) -> object; "table.X.Y=v" keeps "X.Y".
export function parseKv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i).trim().replace(/^table\./, "")] = line.slice(i + 1).trim();
  }
  return out;
}

export type DeviceInfo = { model?: string; vendor?: string; serial?: string; mac?: string; firmware?: string; channels?: number; subStream?: boolean };
export class ProbeError extends Error {
  constructor(
    message: string,
    readonly code: "unreachable" | "auth" | "unsupported",
  ) {
    super(message);
  }
}

// What the device says about itself (read-only requests).
export async function probe(profile: ModelVideo["profile"], e: Endpoint): Promise<DeviceInfo> {
  switch (profile) {
    case "dahua": {
      const base = `http://${hostPart(e.host)}:${e.httpPort}/cgi-bin/`;
      const get = async (q: string) => {
        let res: Response;
        try {
          res = await digestGet(base + q, e.username ?? "", e.password ?? "");
        } catch {
          throw new ProbeError(`no answer from ${e.host}:${e.httpPort}`, "unreachable");
        }
        if (res.status === 401) throw new ProbeError("the device refused the username/password", "auth");
        if (!res.ok) return null;
        return parseKv(await res.text());
      };
      const sys = await get("magicBox.cgi?action=getSystemInfo");
      if (!sys) throw new ProbeError("the device doesn't answer the Intelbras/Dahua device API", "unsupported");
      const [sw, vendor, net, enc] = await Promise.all([get("magicBox.cgi?action=getSoftwareVersion"), get("magicBox.cgi?action=getVendor"), get("configManager.cgi?action=getConfig&name=Network"), get("configManager.cgi?action=getConfig&name=Encode")]);
      // a camera can have its sub-stream switched off (a VIP-1230-D-G3 shipped that way): RTSP subtype=1 is then a 404
      const sub = enc?.["Encode[0].ExtraFormat[0].VideoEnable"];
      const iface = net?.["Network.DefaultInterface"] ?? "eth0";
      return {
        model: sys.deviceType,
        vendor: vendor?.Vendor,
        serial: sys.serialNumber,
        mac: net?.[`Network.${iface}.PhysicalAddress`],
        firmware: sw?.version,
        // cameras report 0 or 1 here; recorders their number of video inputs
        channels: sys.cameraNum ? Number(sys.cameraNum) || undefined : undefined,
        subStream: sub === undefined ? undefined : sub === "true",
      };
    }
  }
}

// "VIP-1130-B" / "VIP 1130 B" -> "vip1130": does the device's own model name match the catalog code?
// (housing letters B/D and the generation suffix aside -- the code keeps the generation, e.g. vip1020_g2).
export function modelMatches(code: string, reported: string | undefined): boolean {
  if (!reported) return true;
  const norm = reported.toLowerCase().replace(/[\s-]+/g, "");
  const [base, gen] = code.split("_");
  return norm.startsWith(base!) && (!gen || norm.includes(gen));
}
