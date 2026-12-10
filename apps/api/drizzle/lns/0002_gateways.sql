CREATE TABLE "lns"."gateways" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"tenant_id" text,
	"gateway_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"lat" real,
	"lng" real,
	"altitude" real,
	"state" text DEFAULT 'never_seen' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_uplink_at" timestamp with time zone,
	"stats_interval_sec" integer,
	"offline_notified_at" timestamp with time zone,
	"registry_device_id" uuid,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lns_gateways_server_gateway_id" UNIQUE("server_id","gateway_id")
);
--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "lns"."device_profiles" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "lns"."uplinks" ADD COLUMN "rx" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lns"."gateways" ADD CONSTRAINT "gateways_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."gateways" ADD CONSTRAINT "gateways_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "lns"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."gateways" ADD CONSTRAINT "gateways_registry_device_id_devices_id_fk" FOREIGN KEY ("registry_device_id") REFERENCES "public"."devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lns_gateways_registry_idx" ON "lns"."gateways" USING btree ("registry_device_id");