CREATE TABLE "commands" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"name" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"acked_at" timestamp with time zone,
	"created_by" uuid
);
--> statement-breakpoint
CREATE TABLE "device_credentials" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"secret_sha256" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "device_group_devices" (
	"device_group_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"assigned_by" uuid,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_group_devices_pkey" PRIMARY KEY("device_group_id","device_id")
);
--> statement-breakpoint
CREATE TABLE "device_group_sensor_types" (
	"device_group_id" uuid NOT NULL,
	"sensor_type" text NOT NULL,
	"visibility" text DEFAULT 'team' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_group_sensor_types_pkey" PRIMARY KEY("device_group_id","sensor_type")
);
--> statement-breakpoint
CREATE TABLE "device_groups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"visibility" text DEFAULT 'team' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_groups_team_slug_key" UNIQUE("team_id","slug")
);
--> statement-breakpoint
CREATE TABLE "device_model_sensors" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"device_model_id" uuid NOT NULL,
	"sensor_type" text NOT NULL,
	"unit" text,
	"value_type" text DEFAULT 'float' NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_model_sensors_key" UNIQUE("device_model_id","sensor_type")
);
--> statement-breakpoint
CREATE TABLE "device_models" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"vendor_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"device_type" text DEFAULT 'lorawan' NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_models_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "device_vendors" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_vendors_code_unique" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "assets" DROP CONSTRAINT "assets_asset_slug_unique";--> statement-breakpoint
ALTER TABLE "assets" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "device_buses" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "devices" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "modbus_channels" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "sensors" ALTER COLUMN "id" SET DEFAULT uuidv7();--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "asset_type" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "visibility" text DEFAULT 'org' NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "sensors" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
-- HAND-EDITED (not drizzle-kit output) from here to the next marker: backfill + catalog seed.
--
-- 1. Tenancy backfill. Every pre-existing registry row came from the single-tenant
--    registry (parse-mqtt-to-influxdb3's JSON files), i.e. IMT. Needs auth.organization slug
--    'imt' to exist (run scripts/seed-auth.ts before this migration on a database that already
--    has registry rows); an empty registry (fresh database) needs nothing.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "assets" UNION ALL SELECT 1 FROM "devices" UNION ALL SELECT 1 FROM "sensors")
     AND NOT EXISTS (SELECT 1 FROM "auth"."organization" WHERE "slug" = 'imt') THEN
    RAISE EXCEPTION 'registry has rows but org "imt" does not exist: run apps/api/scripts/seed-auth.ts first';
  END IF;
END $$;--> statement-breakpoint
UPDATE "assets" SET "organization_id" = (SELECT "id" FROM "auth"."organization" WHERE "slug" = 'imt') WHERE "organization_id" IS NULL;--> statement-breakpoint
UPDATE "devices" SET "organization_id" = (SELECT "id" FROM "auth"."organization" WHERE "slug" = 'imt') WHERE "organization_id" IS NULL;--> statement-breakpoint
UPDATE "sensors" s SET "organization_id" = d."organization_id" FROM "devices" d WHERE d."id" = s."device_id" AND s."organization_id" IS NULL;--> statement-breakpoint
ALTER TABLE "assets" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "sensors" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
-- 2. Device catalog seed -- one vendor per packages/go-parse/devices/<vendor>, one model per
--    decoder (lowercase merged model_submodel, the routing key). Must precede the
--    devices.device_model -> device_models.code FK below. Any model already on a device but
--    missing here lands under vendor "unknown" instead of failing the FK.
INSERT INTO "device_vendors" ("code", "name") VALUES
  ('milesight', 'Milesight'), ('khomp', 'Khomp'), ('kron', 'Kron'), ('imt', 'IMT')
ON CONFLICT ("code") DO NOTHING;--> statement-breakpoint
INSERT INTO "device_models" ("vendor_id", "code", "name", "device_type")
SELECT v."id", m."code", upper(m."code"), m."device_type"
FROM (VALUES
  ('milesight', 'am103', 'lorawan'), ('milesight', 'am308', 'lorawan'), ('milesight', 'at101', 'lorawan'),
  ('milesight', 'em300_di', 'lorawan'), ('milesight', 'em500_smtc', 'lorawan'), ('milesight', 'em500_swl', 'lorawan'),
  ('milesight', 'uc100', 'lorawan'), ('milesight', 'uc300', 'lorawan'), ('milesight', 'uc501', 'lorawan'),
  ('milesight', 'uc511', 'lorawan'), ('milesight', 'vs121', 'lorawan'), ('milesight', 'vs135', 'lorawan'),
  ('milesight', 'vs370', 'lorawan'), ('milesight', 'vs373', 'lorawan'), ('milesight', 'ws101', 'lorawan'),
  ('milesight', 'ws101_sos', 'lorawan'),
  ('khomp', 'dtl200', 'lorawan'), ('khomp', 'nit21li_emw104', 'lorawan'),
  ('kron', 'ks3000_lora', 'lorawan'), ('kron', 'ks3000_wifi', 'ip'),
  ('imt', 'lnv3_sm3dl', 'lorawan'), ('imt', 'lnv3_svc', 'lorawan')
) AS m("vendor", "code", "device_type")
JOIN "device_vendors" v ON v."code" = m."vendor"
ON CONFLICT ("code") DO NOTHING;--> statement-breakpoint
INSERT INTO "device_vendors" ("code", "name")
SELECT 'unknown', 'Unknown vendor'
WHERE EXISTS (SELECT 1 FROM "devices" d WHERE NOT EXISTS (SELECT 1 FROM "device_models" m WHERE m."code" = d."device_model"))
ON CONFLICT ("code") DO NOTHING;--> statement-breakpoint
INSERT INTO "device_models" ("vendor_id", "code", "name", "device_type")
SELECT DISTINCT (SELECT "id" FROM "device_vendors" WHERE "code" = 'unknown'), d."device_model", upper(d."device_model"), d."device_type"
FROM "devices" d
WHERE NOT EXISTS (SELECT 1 FROM "device_models" m WHERE m."code" = d."device_model")
ON CONFLICT ("code") DO NOTHING;--> statement-breakpoint
-- END HAND-EDITED.
ALTER TABLE "commands" ADD CONSTRAINT "commands_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_credentials" ADD CONSTRAINT "device_credentials_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_group_devices" ADD CONSTRAINT "device_group_devices_device_group_id_device_groups_id_fk" FOREIGN KEY ("device_group_id") REFERENCES "public"."device_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_group_devices" ADD CONSTRAINT "device_group_devices_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_group_devices" ADD CONSTRAINT "device_group_devices_assigned_by_user_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_group_sensor_types" ADD CONSTRAINT "device_group_sensor_types_device_group_id_device_groups_id_fk" FOREIGN KEY ("device_group_id") REFERENCES "public"."device_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_groups" ADD CONSTRAINT "device_groups_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_groups" ADD CONSTRAINT "device_groups_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_groups" ADD CONSTRAINT "device_groups_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_model_sensors" ADD CONSTRAINT "device_model_sensors_device_model_id_device_models_id_fk" FOREIGN KEY ("device_model_id") REFERENCES "public"."device_models"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "device_models" ADD CONSTRAINT "device_models_vendor_id_device_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."device_vendors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "commands_device_idx" ON "commands" USING btree ("device_id","issued_at");--> statement-breakpoint
CREATE INDEX "device_group_devices_device_idx" ON "device_group_devices" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "device_models_vendor_idx" ON "device_models" USING btree ("vendor_id");--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_device_model_device_models_code_fk" FOREIGN KEY ("device_model") REFERENCES "public"."device_models"("code") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sensors" ADD CONSTRAINT "sensors_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assets_parent_idx" ON "assets" USING btree ("parent_asset_id");--> statement-breakpoint
CREATE INDEX "devices_org_idx" ON "devices" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "devices_team_idx" ON "devices" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "devices_dev_eui_idx" ON "devices" USING btree ("dev_eui");--> statement-breakpoint
CREATE INDEX "sensors_device_idx" ON "sensors" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "sensors_org_idx" ON "sensors" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_org_slug_key" UNIQUE("organization_id","asset_slug");--> statement-breakpoint
CREATE VIEW "public"."nats_device_profiles" AS (
  select
    replace(d.id::text, '-', '') as device,
    replace(d.organization_id::text, '-', '') as org,
    coalesce(replace(d.team_id::text, '-', ''), 'none') as team,
    case d.visibility when 'team' then 't' when 'public' then 'p' else 'o' end as visibility,
    d.device_model,
    '' as device_submodel,
    coalesce(d.metadata->>'provider', d.device_type) as provider,
    (d.allow and coalesce(c.active, false)) as active,
    c.secret_sha256
  from public.devices d
  left join public.device_credentials c on c.device_id = d.id
);