-- Why a sensor is inactive (allow = false), when zc8 switched it off itself: 'never_reported' = its
-- device reports but never this type. Such sensors switch back on by themselves when a reading of
-- their type arrives (src/registry/activation.ts); a sensor someone switched off (reason null) stays off.
ALTER TABLE "public"."sensors" ADD COLUMN IF NOT EXISTS "inactive_reason" text;
