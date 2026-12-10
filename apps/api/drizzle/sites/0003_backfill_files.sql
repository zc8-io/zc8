-- D96: catching up a long outage with files. A site's zc-agent uploads what its relay could no longer send (a gap
-- older than the site's DATA stream) as Parquet exported from the site's InfluxDB; the lake service imports each
-- file into the lake under the site's org (skipping readings already there) and then drops its bytes.
CREATE TABLE "sites"."backfill_files" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"site_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"range_from" timestamp with time zone NOT NULL,
	"range_to" timestamp with time zone NOT NULL,
	"sha256" text NOT NULL,
	"size" integer NOT NULL,
	"data" bytea,
	"status" text DEFAULT 'pending' NOT NULL,
	"rows" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"imported_at" timestamp with time zone,
	CONSTRAINT "backfill_files_site_fk" FOREIGN KEY ("site_id") REFERENCES "sites"."sites"("id") ON DELETE cascade,
	CONSTRAINT "backfill_files_org_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade,
	CONSTRAINT "backfill_files_status_check" CHECK ("status" IN ('pending', 'imported', 'failed')),
	CONSTRAINT "backfill_files_range_check" CHECK ("range_to" > "range_from")
);--> statement-breakpoint
CREATE UNIQUE INDEX "backfill_files_site_sha_key" ON "sites"."backfill_files" ("site_id", "sha256");--> statement-breakpoint
CREATE INDEX "backfill_files_pending_idx" ON "sites"."backfill_files" ("created_at") WHERE "status" = 'pending';
