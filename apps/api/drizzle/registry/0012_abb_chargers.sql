-- D60: ABB's EV chargers (OCPP 1.6J over IP), the first phase-1 hardware. Their readings are OCPP
-- MeterValues decoded into the meters' own sensor types (packages/go-parse/devices/ocpp).
INSERT INTO "public"."device_vendors" ("code", "name") VALUES ('abb', 'ABB') ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description")
  SELECT v."id", m.code, m.name, 'ip', 'end_device', m.description FROM "public"."device_vendors" v
  CROSS JOIN (VALUES
    ('terra_ac_w22', 'ABB Terra AC W22', 'EV charger, 22 kW AC wallbox, one Type 2 connector (OCPP 1.6J) -- xEV Charging app'),
    ('evlunic_pro_m', 'ABB EVLunic Pro M', 'EV charger, master of a local charging network with load management (OCPP 1.6J) -- xEV Charging app'),
    ('evlunic_pro_s', 'ABB EVLunic Pro S', 'EV charger, slave in an EVLunic Pro M network (OCPP 1.6J) -- xEV Charging app')
  ) AS m(code, name, description)
  WHERE v."code" = 'abb'
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
-- A fresh database has no sensor types yet (older ones came from existing sensors, 0004): create the
-- ones this model uses first; no-op where they exist.
INSERT INTO "public"."sensor_types" ("code") VALUES ('energy_a_plus'), ('power_p_total'), ('power_p1'), ('power_p2'), ('power_p3'), ('current_i1'), ('current_i2'), ('current_i3'), ('voltage_u1'), ('voltage_u2'), ('voltage_u3'), ('frequency'), ('battery_level')
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_model_sensors" ("device_model_id", "sensor_type")
  SELECT m."id", t.code FROM "public"."device_models" m
  CROSS JOIN (VALUES ('energy_a_plus'), ('power_p_total'), ('power_p1'), ('power_p2'), ('power_p3'), ('current_i1'), ('current_i2'), ('current_i3'),
    ('voltage_u1'), ('voltage_u2'), ('voltage_u3'), ('frequency'), ('battery_level')) AS t(code)
  WHERE m."code" IN ('terra_ac_w22', 'evlunic_pro_m', 'evlunic_pro_s')
ON CONFLICT DO NOTHING;
