CREATE SCHEMA "access";
--> statement-breakpoint
CREATE TABLE "access"."resource_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"asset_id" uuid,
	"sensor_id" uuid,
	"permission" text DEFAULT 'view' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "access"."resource_grants" ADD CONSTRAINT "resource_grants_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access"."resource_grants" ADD CONSTRAINT "resource_grants_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access"."resource_grants" ADD CONSTRAINT "resource_grants_sensor_id_sensors_id_fk" FOREIGN KEY ("sensor_id") REFERENCES "public"."sensors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "resource_grants_subject_idx" ON "access"."resource_grants" USING btree ("organization_id","subject_kind","subject_id");--> statement-breakpoint
CREATE INDEX "resource_grants_asset_idx" ON "access"."resource_grants" USING btree ("asset_id");--> statement-breakpoint
CREATE INDEX "resource_grants_sensor_idx" ON "access"."resource_grants" USING btree ("sensor_id");