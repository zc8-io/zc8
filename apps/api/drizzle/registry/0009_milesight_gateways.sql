-- D55: Milesight's LoRaWAN gateways in the catalog (kind gateway: registered by Gateway ID, D37), so the
-- New device form offers them under Milesight instead of only "Generic LoRaWAN gateway".
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description")
  SELECT v."id", 'ug63', 'Milesight UG63', 'lorawan', 'gateway', 'Indoor LoRaWAN gateway (Semtech packet forwarder or Basics Station)'
  FROM "public"."device_vendors" v WHERE v."code" = 'milesight'
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description")
  SELECT v."id", 'ug65', 'Milesight UG65', 'lorawan', 'gateway', 'Semi-industrial LoRaWAN gateway (Semtech packet forwarder or Basics Station)'
  FROM "public"."device_vendors" v WHERE v."code" = 'milesight'
ON CONFLICT ("code") DO NOTHING;
