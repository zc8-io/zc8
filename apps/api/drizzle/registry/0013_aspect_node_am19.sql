-- Aspect Midia's Node-AM19 gets its decoder (packages/go-parse/devices/aspect: IMT's wire format,
-- its own field meanings). The vendor code follows the Go package name: aspect.
UPDATE "public"."device_vendors" SET "code" = 'aspect' WHERE "code" = 'aspect_midia';
--> statement-breakpoint
UPDATE "public"."device_models" SET "description" = 'Aspect Midia LoRaWAN smart light node: PIR motion count, LDR illuminance, lamp battery, DHT11 temperature/humidity, board voltage'
  WHERE "code" = 'node_am19';
--> statement-breakpoint
INSERT INTO "public"."sensor_types" ("code", "unit", "value_type", "description")
  VALUES ('motion_count', NULL, 'int', 'Cumulative count of motion detections (never reset; a period''s activity is the difference)')
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
-- A fresh database has no sensor types yet (older ones came from existing sensors, 0004): create the
-- ones this model uses first; no-op where they exist.
INSERT INTO "public"."sensor_types" ("code") VALUES ('motion_count'), ('illuminance'), ('battery_voltage'), ('air_temp'), ('air_rh'), ('board_voltage')
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_model_sensors" ("device_model_id", "sensor_type")
  SELECT m."id", t.code FROM "public"."device_models" m
  CROSS JOIN (VALUES ('motion_count'), ('illuminance'), ('battery_voltage'), ('air_temp'), ('air_rh'), ('board_voltage')) AS t(code)
  WHERE m."code" = 'node_am19'
ON CONFLICT DO NOTHING;
