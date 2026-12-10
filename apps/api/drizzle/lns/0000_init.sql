CREATE SCHEMA "lns";
--> statement-breakpoint
CREATE TABLE "lns"."command_templates" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"device_model" text NOT NULL,
	"name" text NOT NULL,
	"label" text NOT NULL,
	"f_port" integer NOT NULL,
	"payload_b64" text NOT NULL,
	"confirmed" boolean DEFAULT true NOT NULL,
	CONSTRAINT "command_templates_model_name" UNIQUE("device_model","name")
);
--> statement-breakpoint
CREATE TABLE "lns"."applications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lns_applications_server_external" UNIQUE("server_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "lns"."device_profiles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"region" text,
	"mac_version" text,
	"reg_params_revision" text,
	"supports_otaa" boolean,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lns_device_profiles_server_external" UNIQUE("server_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "lns"."devices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"device_profile_id" uuid,
	"dev_eui" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"is_disabled" boolean DEFAULT false NOT NULL,
	"last_seen_at" timestamp with time zone,
	"registry_device_id" uuid,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lns_devices_server_dev_eui" UNIQUE("server_id","dev_eui")
);
--> statement-breakpoint
CREATE TABLE "lns"."downlinks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"lns_device_id" uuid,
	"registry_device_id" uuid,
	"dev_eui" text NOT NULL,
	"command" text NOT NULL,
	"f_port" integer NOT NULL,
	"payload_b64" text NOT NULL,
	"confirmed" boolean NOT NULL,
	"queue_item_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"requested_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lns"."servers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text DEFAULT 'chirpstackv4' NOT NULL,
	"api_url" text NOT NULL,
	"api_key_enc" text NOT NULL,
	"tenant_id" text,
	"last_sync_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD CONSTRAINT "applications_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."applications" ADD CONSTRAINT "applications_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "lns"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."device_profiles" ADD CONSTRAINT "device_profiles_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."device_profiles" ADD CONSTRAINT "device_profiles_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "lns"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD CONSTRAINT "devices_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD CONSTRAINT "devices_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "lns"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD CONSTRAINT "devices_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "lns"."applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD CONSTRAINT "devices_device_profile_id_device_profiles_id_fk" FOREIGN KEY ("device_profile_id") REFERENCES "lns"."device_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD CONSTRAINT "devices_registry_device_id_devices_id_fk" FOREIGN KEY ("registry_device_id") REFERENCES "public"."devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD CONSTRAINT "downlinks_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD CONSTRAINT "downlinks_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "lns"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD CONSTRAINT "downlinks_lns_device_id_devices_id_fk" FOREIGN KEY ("lns_device_id") REFERENCES "lns"."devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD CONSTRAINT "downlinks_registry_device_id_devices_id_fk" FOREIGN KEY ("registry_device_id") REFERENCES "public"."devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD CONSTRAINT "downlinks_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD CONSTRAINT "servers_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lns_devices_registry_idx" ON "lns"."devices" USING btree ("registry_device_id");--> statement-breakpoint
CREATE INDEX "lns_downlinks_org_idx" ON "lns"."downlinks" USING btree ("organization_id","created_at");--> statement-breakpoint
-- The lnv3_svc irrigation valve (IMT): fPort 100, 0x0054 enables, 0x00A8 disables.
INSERT INTO "lns"."command_templates" ("device_model", "name", "label", "f_port", "payload_b64", "confirmed") VALUES
  ('lnv3_svc', 'enable', 'Open valve (enable)', 100, 'AFQ=', true),
  ('lnv3_svc', 'disable', 'Close valve (disable)', 100, 'AKg=', true)
ON CONFLICT DO NOTHING;
