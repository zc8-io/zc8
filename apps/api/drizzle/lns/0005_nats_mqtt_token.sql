ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_token_sha256" text;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_token_created_at" timestamp with time zone;