CREATE TABLE "content"."branding" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"name" text,
	"logo" "bytea",
	"logo_mime" text,
	"logo_sha" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "content"."public_pages" ADD COLUMN "website_url" text;--> statement-breakpoint
ALTER TABLE "content"."public_pages" ADD COLUMN "links" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "content"."branding" ADD CONSTRAINT "branding_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;