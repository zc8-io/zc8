-- Catalog names (2026-11-24). The Matrice 4T's code drops the vendor prefix and follows the
-- MODEL_SUBMODEL convention, so its variants (Matrice 4E, 4TD...) become matrice4_e, matrice4_td.
-- devices.device_model follows by ON UPDATE CASCADE; drones.* follow in drones/0004.
UPDATE "public"."device_models" SET "code" = 'matrice4_t' WHERE "code" = 'dji_m4t';
--> statement-breakpoint
UPDATE "public"."device_vendors" SET "name" = 'IMT' WHERE "code" = 'imt';
--> statement-breakpoint
-- Aspect Midia's LoRaWAN node; its decoder (close to IMT's lnv3_*) comes later.
INSERT INTO "public"."device_vendors" ("code", "name") VALUES ('aspect_midia', 'Aspect Midia') ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description")
  SELECT v."id", 'node_am19', 'Node-AM19', 'lorawan', 'end_device', 'Aspect Midia LoRaWAN node (decoder not available yet)'
  FROM "public"."device_vendors" v WHERE v."code" = 'aspect_midia'
ON CONFLICT ("code") DO NOTHING;
