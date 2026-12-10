-- D71: what a video device reports through its gateway's agent (packages/go-parse/devices/intelbras):
-- reachable (zc8's own RTSP check), video_motion and video_blind (the camera's own events).
INSERT INTO "public"."sensor_types" ("code") VALUES ('reachable'), ('video_motion'), ('video_blind')
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_model_sensors" ("device_model_id", "sensor_type")
  SELECT m."id", t.code FROM "public"."device_models" m
  CROSS JOIN (VALUES ('reachable'), ('video_motion'), ('video_blind')) AS t(code)
  WHERE m."code" = 'vip1130'
ON CONFLICT DO NOTHING;
