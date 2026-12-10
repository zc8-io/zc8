CREATE TABLE "dashboards"."screens" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"display_id" uuid NOT NULL,
	"name" text NOT NULL,
	"col" integer DEFAULT 0 NOT NULL,
	"row" integer DEFAULT 0 NOT NULL,
	"aspect_w" integer DEFAULT 16 NOT NULL,
	"aspect_h" integer DEFAULT 9 NOT NULL,
	"orientation" text DEFAULT 'landscape' NOT NULL,
	"rotation" integer DEFAULT 0 NOT NULL,
	"monitor" integer,
	"dashboard_id" uuid,
	"playlist_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "screens_display_cell_key" UNIQUE("display_id","col","row")
);
--> statement-breakpoint
ALTER TABLE "dashboards"."display_pairings" ADD COLUMN "info" jsonb;--> statement-breakpoint
ALTER TABLE "dashboards"."screens" ADD CONSTRAINT "screens_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboards"."screens" ADD CONSTRAINT "screens_display_id_displays_id_fk" FOREIGN KEY ("display_id") REFERENCES "dashboards"."displays"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboards"."screens" ADD CONSTRAINT "screens_dashboard_id_dashboards_id_fk" FOREIGN KEY ("dashboard_id") REFERENCES "dashboards"."dashboards"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboards"."screens" ADD CONSTRAINT "screens_playlist_id_playlists_id_fk" FOREIGN KEY ("playlist_id") REFERENCES "dashboards"."playlists"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "screens_display_idx" ON "dashboards"."screens" USING btree ("display_id");--> statement-breakpoint
-- D49: every existing display (now "player") gets its first screen, showing what it showed before.
INSERT INTO "dashboards"."screens" ("organization_id", "display_id", "name", "col", "row", "playlist_id")
SELECT d."organization_id", d."id", 'Screen 1', 0, 0, d."playlist_id" FROM "dashboards"."displays" d
WHERE NOT EXISTS (SELECT 1 FROM "dashboards"."screens" s WHERE s."display_id" = d."id");
