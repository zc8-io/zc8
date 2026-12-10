-- D58: groups of devices, assets or sensors (one table, a kind each), still team-owned. Members of
-- an asset group / sensor group live in their own tables, pinned to the same org like device groups.
ALTER TABLE "public"."device_groups" ADD COLUMN "kind" text DEFAULT 'device' NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."device_groups" ADD CONSTRAINT "device_groups_kind_check" CHECK ("kind" IN ('device', 'asset', 'sensor'));
--> statement-breakpoint
CREATE TABLE "public"."asset_group_assets" (
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
	"group_id" uuid NOT NULL REFERENCES "public"."device_groups"("id") ON DELETE CASCADE,
	"asset_id" uuid NOT NULL REFERENCES "public"."assets"("id") ON DELETE CASCADE,
	"assigned_by" uuid REFERENCES "auth"."user"("id") ON DELETE SET NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_group_assets_pkey" PRIMARY KEY ("group_id", "asset_id"),
	CONSTRAINT "asset_group_assets_group_same_org_fk" FOREIGN KEY ("organization_id", "group_id") REFERENCES "public"."device_groups"("organization_id", "id"),
	CONSTRAINT "asset_group_assets_asset_same_org_fk" FOREIGN KEY ("organization_id", "asset_id") REFERENCES "public"."assets"("organization_id", "id")
);
--> statement-breakpoint
CREATE INDEX "asset_group_assets_asset_idx" ON "public"."asset_group_assets" ("asset_id");
--> statement-breakpoint
ALTER TABLE "public"."sensors" ADD CONSTRAINT "sensors_org_id_key" UNIQUE ("organization_id", "id");
--> statement-breakpoint
CREATE TABLE "public"."sensor_group_sensors" (
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
	"group_id" uuid NOT NULL REFERENCES "public"."device_groups"("id") ON DELETE CASCADE,
	"sensor_id" uuid NOT NULL REFERENCES "public"."sensors"("id") ON DELETE CASCADE,
	"assigned_by" uuid REFERENCES "auth"."user"("id") ON DELETE SET NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sensor_group_sensors_pkey" PRIMARY KEY ("group_id", "sensor_id"),
	CONSTRAINT "sensor_group_sensors_group_same_org_fk" FOREIGN KEY ("organization_id", "group_id") REFERENCES "public"."device_groups"("organization_id", "id"),
	CONSTRAINT "sensor_group_sensors_sensor_same_org_fk" FOREIGN KEY ("organization_id", "sensor_id") REFERENCES "public"."sensors"("organization_id", "id")
);
--> statement-breakpoint
CREATE INDEX "sensor_group_sensors_sensor_idx" ON "public"."sensor_group_sensors" ("sensor_id");
