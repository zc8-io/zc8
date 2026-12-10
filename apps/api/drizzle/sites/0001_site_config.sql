-- D84 step 3: devices and apps assigned to a site; what the site last applied.
CREATE TABLE "sites"."site_devices" (
	"device_id" uuid PRIMARY KEY NOT NULL REFERENCES "public"."devices"("id") ON DELETE cascade,
	"site_id" uuid NOT NULL REFERENCES "sites"."sites"("id") ON DELETE cascade,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "site_devices_site_idx" ON "sites"."site_devices" ("site_id");
--> statement-breakpoint
ALTER TABLE "sites"."sites" ADD COLUMN "apps" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "sites"."sites" ADD COLUMN "config_applied" jsonb;
