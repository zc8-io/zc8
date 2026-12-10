-- (D75: names kiosk.players / tv.streams: on an empty database this runs after those schemas were renamed; existing databases ran it under the old names, and the rename carried the foreign key.)
-- D54 phase 2: live video. The aircraft's camera (tv.streams kind "drone", was security.cameras: its video is pushed by
-- DJI Pilot 2 to the gateway's pub/{camera} path), what Pilot 2 can stream (live_capacity, from its
-- state topic), what it streams now (live_status) and the last live command's outcome.
ALTER TABLE "drones"."aircraft" ADD COLUMN "camera_id" uuid REFERENCES "tv"."streams"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "drones"."aircraft" ADD COLUMN "live_capacity" jsonb;
--> statement-breakpoint
ALTER TABLE "drones"."aircraft" ADD COLUMN "live_status" jsonb;
--> statement-breakpoint
ALTER TABLE "drones"."aircraft" ADD COLUMN "live_command" jsonb;
--> statement-breakpoint
-- Pilot 2's route library (wayline favorites).
ALTER TABLE "drones"."routes" ADD COLUMN "favorited" boolean DEFAULT false NOT NULL;