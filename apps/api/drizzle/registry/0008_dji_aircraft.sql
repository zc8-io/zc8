-- D54: DJI aircraft telemetry (packages/go-parse/devices/dji, record.ST) and the Matrice 4T model.
INSERT INTO "public"."sensor_types" ("code", "unit", "value_type", "description") VALUES
  ('drone_height', 'm', 'float', 'Aircraft absolute height (DJI height)'),
  ('drone_elevation', 'm', 'float', 'Aircraft height above the takeoff point (DJI elevation)'),
  ('heading', '°', 'float', 'Yaw / heading'),
  ('pitch', '°', 'float', 'Pitch'),
  ('roll', '°', 'float', 'Roll'),
  ('horizontal_speed', 'm/s', 'float', 'Horizontal speed'),
  ('vertical_speed', 'm/s', 'float', 'Vertical speed'),
  ('home_distance', 'm', 'float', 'Distance from the home point'),
  ('flight_mode', NULL, 'int', 'DJI mode_code: 0 standby, 3 manual, 4 takeoff, 5 wayline, 9 return home, 10 landing, 14 not connected'),
  ('gps_satellites', NULL, 'int', 'Satellites in use'),
  ('remain_flight_time', 's', 'float', 'Remaining flight time estimate'),
  ('gimbal_pitch', '°', 'float', 'Main gimbal pitch'),
  ('gimbal_yaw', '°', 'float', 'Main gimbal yaw')
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_vendors" ("code", "name") VALUES ('dji', 'DJI') ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description")
  SELECT v."id", 'dji_m4t', 'DJI Matrice 4T', 'ip', 'end_device', 'Aircraft telemetry through DJI Pilot 2 (Cloud API) -- Drones app, D54'
  FROM "public"."device_vendors" v WHERE v."code" = 'dji'
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
-- A fresh database has no sensor types yet (older ones came from existing sensors, 0004): create the
-- ones this model uses first; no-op where they exist.
INSERT INTO "public"."sensor_types" ("code") VALUES ('latitude'), ('longitude'), ('drone_height'), ('drone_elevation'), ('heading'), ('pitch'), ('roll'), ('horizontal_speed'), ('vertical_speed'), ('home_distance'), ('flight_mode'), ('gps_satellites'), ('battery_level'), ('remain_flight_time'), ('wind_speed'), ('gimbal_pitch'), ('gimbal_yaw')
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_model_sensors" ("device_model_id", "sensor_type")
  SELECT m."id", t.code FROM "public"."device_models" m
  CROSS JOIN (VALUES ('latitude'), ('longitude'), ('drone_height'), ('drone_elevation'), ('heading'), ('pitch'), ('roll'),
    ('horizontal_speed'), ('vertical_speed'), ('home_distance'), ('flight_mode'), ('gps_satellites'), ('battery_level'),
    ('remain_flight_time'), ('wind_speed'), ('gimbal_pitch'), ('gimbal_yaw')) AS t(code)
  WHERE m."code" = 'dji_m4t'
ON CONFLICT DO NOTHING;
