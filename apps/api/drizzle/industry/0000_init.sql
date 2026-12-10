CREATE SCHEMA "industry";
--> statement-breakpoint
CREATE TABLE "industry"."line_steps" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "industry_line_steps_asset_key" UNIQUE("line_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "industry"."lines" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "industry"."line_steps" ADD CONSTRAINT "line_steps_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."line_steps" ADD CONSTRAINT "line_steps_line_id_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "industry"."lines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."line_steps" ADD CONSTRAINT "line_steps_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."line_steps" ADD CONSTRAINT "industry_line_steps_asset_same_org_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."lines" ADD CONSTRAINT "lines_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."lines" ADD CONSTRAINT "lines_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "industry"."lines" ADD CONSTRAINT "industry_lines_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "industry_line_steps_line_idx" ON "industry"."line_steps" USING btree ("line_id");--> statement-breakpoint
CREATE INDEX "industry_lines_team_idx" ON "industry"."lines" USING btree ("team_id");