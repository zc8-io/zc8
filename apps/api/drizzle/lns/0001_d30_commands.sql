CREATE TABLE "lns"."command_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"registry_device_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"steps" jsonb NOT NULL,
	"step" integer DEFAULT 0 NOT NULL,
	"cycles" integer DEFAULT 0 NOT NULL,
	"repeat" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"config_version" integer,
	"source" text DEFAULT 'manual' NOT NULL,
	"schedule_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lns"."command_schedules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"registry_device_id" uuid,
	"device_group_id" uuid,
	"label" text NOT NULL,
	"cron" text NOT NULL,
	"action" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "lns"."device_configs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"registry_device_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"desired" jsonb NOT NULL,
	"desired_version" integer DEFAULT 1 NOT NULL,
	"applied" jsonb,
	"applied_version" integer,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_configs_device_kind" UNIQUE("registry_device_id","kind")
);
--> statement-breakpoint
CREATE TABLE "lns"."uplinks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"lns_device_id" uuid NOT NULL,
	"dev_eui" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"f_cnt" integer,
	"f_port" integer,
	"dr" integer,
	"sensor_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"payload_b64" text
);
--> statement-breakpoint
CREATE TABLE "lns"."model_capabilities" (
	"device_model" text PRIMARY KEY NOT NULL,
	"downlink_f_port" integer,
	"max_payload" integer DEFAULT 51 NOT NULL,
	"measurement_frame" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lns"."command_templates" ADD COLUMN "transport" text DEFAULT 'lorawan' NOT NULL;--> statement-breakpoint
ALTER TABLE "lns"."command_templates" ADD COLUMN "args" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD COLUMN "last_dr" integer;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD COLUMN "last_f_cnt" integer;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD COLUMN "last_rssi" integer;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD COLUMN "last_snr" real;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD COLUMN "battery_level" real;--> statement-breakpoint
ALTER TABLE "lns"."devices" ADD COLUMN "margin" integer;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD COLUMN "job_id" uuid;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD COLUMN "job_step" integer;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD COLUMN "acked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_url" text;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_username" text;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_password_enc" text;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "mqtt_topic" text DEFAULT 'application/+/device/+/event/+' NOT NULL;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "forward_uplinks" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "lns"."servers" ADD COLUMN "events_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "lns"."command_jobs" ADD CONSTRAINT "command_jobs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."command_jobs" ADD CONSTRAINT "command_jobs_registry_device_id_devices_id_fk" FOREIGN KEY ("registry_device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."command_jobs" ADD CONSTRAINT "command_jobs_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."command_schedules" ADD CONSTRAINT "command_schedules_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."command_schedules" ADD CONSTRAINT "command_schedules_registry_device_id_devices_id_fk" FOREIGN KEY ("registry_device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."command_schedules" ADD CONSTRAINT "command_schedules_device_group_id_device_groups_id_fk" FOREIGN KEY ("device_group_id") REFERENCES "public"."device_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."command_schedules" ADD CONSTRAINT "command_schedules_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."device_configs" ADD CONSTRAINT "device_configs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."device_configs" ADD CONSTRAINT "device_configs_registry_device_id_devices_id_fk" FOREIGN KEY ("registry_device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."device_configs" ADD CONSTRAINT "device_configs_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."uplinks" ADD CONSTRAINT "uplinks_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."uplinks" ADD CONSTRAINT "uplinks_server_id_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "lns"."servers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lns"."uplinks" ADD CONSTRAINT "uplinks_lns_device_id_devices_id_fk" FOREIGN KEY ("lns_device_id") REFERENCES "lns"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "command_jobs_status_idx" ON "lns"."command_jobs" USING btree ("status","registry_device_id");--> statement-breakpoint
CREATE INDEX "lns_uplinks_device_idx" ON "lns"."uplinks" USING btree ("lns_device_id","received_at");--> statement-breakpoint
ALTER TABLE "lns"."downlinks" ADD CONSTRAINT "downlinks_job_id_command_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "lns"."command_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lns_downlinks_queue_idx" ON "lns"."downlinks" USING btree ("queue_item_id");--> statement-breakpoint
-- Downlink ports (Milesight: fPort 85; the IMT valve: 100). ks3000_lora's measurement frame stays
-- NULL until it is entered from Kron's manual (DECISIONS.md D33) -- never guessed.
INSERT INTO "lns"."model_capabilities" ("device_model", "downlink_f_port", "max_payload") VALUES
  ('lnv3_svc', 100, 51), ('uc100', 85, 51), ('uc300', 85, 51), ('ks3000_lora', NULL, 51)
ON CONFLICT DO NOTHING;
