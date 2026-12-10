-- D82: an agent_offline rule watches a kiosk player (was display_id).
ALTER TABLE "alerts"."rules" RENAME COLUMN "display_id" TO "player_id";
