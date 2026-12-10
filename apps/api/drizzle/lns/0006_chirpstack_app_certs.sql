ALTER TABLE "lns"."applications" ADD COLUMN "mqtt_cert" text;--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD COLUMN "mqtt_key_enc" text;--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD COLUMN "mqtt_ca" text;--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD COLUMN "mqtt_cert_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD COLUMN "mqtt_cert_error" text;--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD COLUMN "mqtt_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD COLUMN "mqtt_conn_error" text;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_auth" text DEFAULT 'password' NOT NULL;