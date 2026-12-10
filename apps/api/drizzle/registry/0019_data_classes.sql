-- D79: data classes. A reading's class (which InfluxDB databases it goes to) comes from, in order: the
-- device's own, its model's for that sensor type, its model's, else "iot". The parser stamps it.
ALTER TABLE "public"."device_models" ADD COLUMN "data_class" text;
--> statement-breakpoint
ALTER TABLE "public"."device_model_sensors" ADD COLUMN "data_class" text;
--> statement-breakpoint
ALTER TABLE "public"."devices" ADD COLUMN "data_class" text;
--> statement-breakpoint
-- The models whose kind is certain; everything else stays iot until someone classifies it in the catalog.
UPDATE "public"."device_models" SET "data_class" = 'ev' WHERE "code" IN ('evlunic_pro_m', 'evlunic_pro_s', 'terra_ac_w22');
--> statement-breakpoint
UPDATE "public"."device_models" SET "data_class" = 'weblab' WHERE "code" IN ('weblab_tank', 'weblab_stepper', 'weblab_thermal');
--> statement-breakpoint
UPDATE "public"."device_models" SET "data_class" = 'testbench' WHERE "code" = 'beckhoff_twincat';
