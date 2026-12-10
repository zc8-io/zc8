-- D86: one unit per sensor type (sensor_types.unit): the per-model override is gone (it let one type mean two units).
ALTER TABLE "public"."device_model_sensors" DROP COLUMN IF EXISTS "unit";
