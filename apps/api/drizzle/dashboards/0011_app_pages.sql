-- D76: a playlist item or a screen can show an app page (the Safety app's lobby panels) instead of a
-- kiosk dashboard. Playlist items carry exactly one of the two.
ALTER TABLE "kiosk"."playlist_items" ALTER COLUMN "dashboard_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "kiosk"."playlist_items" ADD COLUMN "page" text;
--> statement-breakpoint
ALTER TABLE "kiosk"."playlist_items" ADD CONSTRAINT "playlist_items_one_content" CHECK (("dashboard_id" IS NULL) <> ("page" IS NULL));
--> statement-breakpoint
ALTER TABLE "kiosk"."playlist_items" ADD CONSTRAINT "playlist_items_page_check" CHECK ("page" IS NULL OR "page" IN ('safety/work', 'safety/public'));
--> statement-breakpoint
ALTER TABLE "kiosk"."screens" ADD COLUMN "page" text;
--> statement-breakpoint
ALTER TABLE "kiosk"."screens" ADD CONSTRAINT "screens_page_check" CHECK ("page" IS NULL OR "page" IN ('safety/work', 'safety/public'));
