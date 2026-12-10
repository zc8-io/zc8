-- D71: Intelbras VIP 1230 (read from a VIP-1230-D-G3 on 2026-12-03): the same Dahua-family API, streams and
-- events as the VIP 1130. The housing letter (B bullet / D dome) and the G generation suffix are not separate
-- models (inventory only: device metadata.housing). Main stream as configured on that camera: 1280x960 H.264.
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description", "video")
SELECT v."id", 'vip1230', 'Intelbras VIP 1230', 'ip', 'camera', 'IP camera, 2 MP, H.264 main + sub stream, PoE -- pulled over RTSP by a video gateway',
  '{"profile":"dahua","streams":[{"key":"main","subtype":0,"note":"H.264, up to 1920x1080"},{"key":"sub","subtype":1,"note":"704x480 H.264"}],"live":"sub","channels":1,"push":false,"rtspPort":554,"httpPort":80,"events":["VideoMotion","BlindDetect"]}'::jsonb
FROM "public"."device_vendors" v WHERE v."code" = 'intelbras'
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_model_sensors" ("device_model_id", "sensor_type")
  SELECT m."id", t.code FROM "public"."device_models" m
  CROSS JOIN (VALUES ('reachable'), ('video_motion'), ('video_blind')) AS t(code)
  WHERE m."code" = 'vip1230'
ON CONFLICT DO NOTHING;
