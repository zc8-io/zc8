-- D89: sensor types whose readings describe people (presence, occupancy, counting, bed radar, location): the lake
-- keeps them raw for at most 1 year. Set from the decoders' vocabulary on every migrate (src/registry/vocabulary.ts).
ALTER TABLE "public"."sensor_types" ADD COLUMN IF NOT EXISTS "personal" boolean DEFAULT false NOT NULL;
