-- D82: the last pre-D75 column names -- a kiosk player is a player, not a display.
ALTER TABLE "kiosk"."player_pairings" RENAME COLUMN "display_id" TO "player_id";
--> statement-breakpoint
ALTER TABLE "kiosk"."screens" RENAME COLUMN "display_id" TO "player_id";
