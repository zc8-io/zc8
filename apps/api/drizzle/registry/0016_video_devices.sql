-- D71: cameras and recorders (DVR/NVR) are devices. A recorder's channels are child devices; each model
-- describes its video (src/cameras/profiles.ts has the protocol code).
ALTER TABLE "public"."devices" ADD COLUMN IF NOT EXISTS "parent_device_id" uuid;
--> statement-breakpoint
ALTER TABLE "public"."devices" ADD COLUMN IF NOT EXISTS "channel" integer;
--> statement-breakpoint
ALTER TABLE "public"."devices" ADD CONSTRAINT "devices_parent_same_org_fk" FOREIGN KEY ("organization_id", "parent_device_id") REFERENCES "public"."devices"("organization_id", "id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "public"."devices" ADD CONSTRAINT "devices_channel_check" CHECK ("channel" IS NULL OR ("parent_device_id" IS NOT NULL AND "channel" BETWEEN 1 AND 256));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "devices_parent_channel_key" ON "public"."devices" ("parent_device_id", "channel") WHERE "parent_device_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "devices_parent_idx" ON "public"."devices" ("parent_device_id");
--> statement-breakpoint
ALTER TABLE "public"."device_models" ADD COLUMN IF NOT EXISTS "video" jsonb;
--> statement-breakpoint
-- Intelbras VIP 1130 (bullet "B" / dome "D" share firmware; first generation, no G suffix). Read from a
-- real unit on 2026-12-02 (VIP-1130-B, firmware 2.680.00IB009.0.R build 2020-10-28): main H.264 Main
-- 1280x960 30 fps 4 Mbit/s, sub H.264 High 704x480 30 fps 1 Mbit/s; RTSP 554, HTTP 80 (digest);
-- no RTMP push; events VideoMotion, BlindDetect.
INSERT INTO "public"."device_vendors" ("code", "name") VALUES ('intelbras', 'Intelbras') ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description", "video")
SELECT v."id", 'vip1130', 'Intelbras VIP 1130', 'ip', 'camera', 'IP camera, 1.3 MP (1280x960), H.264 main + sub stream, PoE -- pulled over RTSP by a video gateway',
  '{"profile":"dahua","streams":[{"key":"main","subtype":0,"note":"1280x960 H.264"},{"key":"sub","subtype":1,"note":"704x480 H.264"}],"live":"sub","channels":1,"push":false,"rtspPort":554,"httpPort":80,"events":["VideoMotion","BlindDetect"]}'::jsonb
FROM "public"."device_vendors" v WHERE v."code" = 'intelbras'
ON CONFLICT ("code") DO NOTHING;
