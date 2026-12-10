CREATE SCHEMA "buildings";
--> statement-breakpoint
CREATE TABLE "buildings"."placements" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"plan_asset_id" uuid NOT NULL,
	"x" double precision NOT NULL,
	"y" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "buildings"."plans" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"image" "bytea" NOT NULL,
	"image_mime" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"sha" text NOT NULL,
	"source" "bytea",
	"source_mime" text,
	"source_name" text,
	"bytes" integer NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_asset_key" UNIQUE("asset_id")
);
--> statement-breakpoint
CREATE TABLE "buildings"."spaces" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"level" integer,
	"area_m2" double precision,
	"capacity" integer,
	"use" text,
	"shape" jsonb,
	"sort" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "buildings"."placements" ADD CONSTRAINT "placements_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."placements" ADD CONSTRAINT "placements_device_same_org_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."placements" ADD CONSTRAINT "placements_plan_same_org_fk" FOREIGN KEY ("organization_id","plan_asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."plans" ADD CONSTRAINT "plans_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."plans" ADD CONSTRAINT "plans_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."plans" ADD CONSTRAINT "plans_asset_same_org_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."spaces" ADD CONSTRAINT "spaces_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."spaces" ADD CONSTRAINT "spaces_asset_same_org_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "placements_plan_idx" ON "buildings"."placements" USING btree ("plan_asset_id");--> statement-breakpoint
CREATE INDEX "spaces_org_idx" ON "buildings"."spaces" USING btree ("organization_id");