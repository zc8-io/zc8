// Live video of DJI aircraft (DECISIONS.md D54, phase 2). The aircraft's camera is a security.cameras
// row of kind "drone" -- so it also shows in the Cameras app, and plays like an RTSP camera (WebRTC /
// HLS through a video gateway). DJI Pilot 2 pushes it: zc8 asks the DJI bridge (services/input/lns,
// over NATS dji.cmd.{aircraft}) to send live_start_push with an RTMP URL on the camera's gateway
// (rtmp://{gateway}/pub/{camera}?token={publish token}, src/media/gateways.ts pushInfo); the bridge
// records Pilot 2's answer in drones.aircraft.live_command.
import { aircraftLink } from "@zc8/types";
import { eq } from "drizzle-orm";
import { ownerDb } from "../db/client";
import { aircraft, type Aircraft, type LiveCapacity } from "../db/drones/schema";
import { streams } from "../db/tv/schema";
import { natsAvailable, natsConnection } from "../lib/nats";

export type VideoSource = { videoId: string; camera: string; type: string | null; switchable: string[] };

// The streams Pilot 2 offers for this aircraft: {sn}/{camera_index}/{video_index}.
export function videoSources(cap: LiveCapacity | null | undefined, aircraftSn: string | null): VideoSource[] {
  const out: VideoSource[] = [];
  for (const d of cap?.device_list ?? []) {
    if (aircraftSn && d.sn.toUpperCase() !== aircraftSn.toUpperCase()) continue;
    for (const c of d.camera_list ?? [])
      for (const v of c.video_list ?? []) out.push({ videoId: `${d.sn}/${c.camera_index}/${v.video_index}`, camera: c.camera_index, type: v.video_type ?? null, switchable: v.switchable_video_types ?? [] });
  }
  return out;
}

// The aircraft's camera, created on first use (cross-org owner pool: called with an aircraft the
// caller already resolved through its org).
export async function ensureCamera(a: Pick<Aircraft, "id" | "organizationId" | "teamId" | "name" | "cameraId"> & { model?: string }) {
  if (a.cameraId) {
    const [c] = await ownerDb.select({ id: streams.id }).from(streams).where(eq(streams.id, a.cameraId));
    if (c) return c.id;
  }
  const [c] = await ownerDb
    .insert(streams)
    .values({ organizationId: a.organizationId, teamId: a.teamId, name: a.name, location: a.model && aircraftLink(a.model) === "rtmp" ? "DJI Fly" : "DJI Pilot 2", kind: "drone", url: `drone:${a.id}`, enabled: true })
    .returning({ id: streams.id });
  await ownerDb.update(aircraft).set({ cameraId: c!.id }).where(eq(aircraft.id, a.id));
  return c!.id;
}

export const LIVE_METHODS = ["live_start_push", "live_stop_push", "live_set_quality", "live_lens_change"] as const;

// Hand one live command to the DJI bridge; its outcome lands in aircraft.live_command.
export async function sendLive(aircraftId: string, method: (typeof LIVE_METHODS)[number], videoId: string, data: Record<string, unknown>) {
  if (!natsAvailable()) throw new Error("NATS isn't configured on this server");
  const nc = await natsConnection();
  nc.publish(`dji.cmd.${aircraftId.replaceAll("-", "")}`, JSON.stringify({ method, videoId, data }));
}
