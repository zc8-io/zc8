-- D86: a sensor type's unit is part of its definition (packages/go-parse record.Units, synced by
-- src/registry/vocabulary.ts on every migrate): kind = how to read a value without a unit (quantity, ratio,
-- count, bool, enum, raw, index, id); unit_verified = the unit was checked in the decoder; unit_note = why not,
-- or what to check. Units are never stored with readings (InfluxDB) -- the UI reads them from here.
ALTER TABLE "public"."sensor_types" ADD COLUMN IF NOT EXISTS "kind" text;
--> statement-breakpoint
ALTER TABLE "public"."sensor_types" ADD COLUMN IF NOT EXISTS "unit_verified" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."sensor_types" ADD COLUMN IF NOT EXISTS "unit_note" text;
