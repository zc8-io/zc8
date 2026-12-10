-- D82: plan limit on kiosk players (was max_displays).
ALTER TABLE "billing"."plans" RENAME COLUMN "max_displays" TO "max_players";
