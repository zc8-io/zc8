-- D56: a server-level MQTT connection (ThingPark's external broker, ChirpStack with a password)
-- records its state like each application's certificate connection does, for the SRE app.
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_seen_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_conn_error" text;
