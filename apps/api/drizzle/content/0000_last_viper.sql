CREATE SCHEMA "content";
--> statement-breakpoint
CREATE TABLE "content"."public_pages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"tagline" text NOT NULL,
	"body" text NOT NULL,
	"hero_image_url" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "public_pages_org_team_key" UNIQUE("organization_id","team_id")
);
--> statement-breakpoint
ALTER TABLE "content"."public_pages" ADD CONSTRAINT "public_pages_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content"."public_pages" ADD CONSTRAINT "public_pages_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;