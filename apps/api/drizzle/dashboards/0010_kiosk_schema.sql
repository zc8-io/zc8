-- D75: the Displays/TVs app is the Kiosk app (kiozc-agent players). The schema and its player tables take
-- the new names; data, keys, policies and foreign keys move with them (Postgres renames in place).
-- This folder stays the schema's migration history (tracking table __drizzle_migrations_dashboards).
ALTER SCHEMA "dashboards" RENAME TO "kiosk";
--> statement-breakpoint
ALTER TABLE "kiosk"."displays" RENAME TO "players";
--> statement-breakpoint
ALTER TABLE "kiosk"."display_pairings" RENAME TO "player_pairings";
