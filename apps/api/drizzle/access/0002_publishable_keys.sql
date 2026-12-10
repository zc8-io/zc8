-- D90: publishable keys for browser apps -- kind 'publishable' (token zpk1_{id}, no secret: it ships in the app's
-- bundle), read-only, limited to the listed origins (comma-separated, exact) and devices (null = every org device),
-- exchanged at POST /api/v1/token for a 15-minute token. Secret keys (zk1_) are unchanged.
ALTER TABLE "access"."api_keys" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'secret' NOT NULL;
--> statement-breakpoint
ALTER TABLE "access"."api_keys" ADD COLUMN IF NOT EXISTS "origins" text;
--> statement-breakpoint
ALTER TABLE "access"."api_keys" ADD COLUMN IF NOT EXISTS "device_ids" jsonb;
