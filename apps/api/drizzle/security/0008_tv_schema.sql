-- D75: the Cameras app is the TVs app -- every stream the zctv-agents carry (cameras, drones, RTMP/SRT
-- pushers...). Its tables and the agents' table (was media.gateways) live in one schema, "tv". Data, keys,
-- policies and foreign keys move with them. This folder stays the history (__drizzle_migrations_security);
-- The gateways' table came along with the schema (created in 0003; it was drizzle/media before a fresh zc8 database).
ALTER SCHEMA "security" RENAME TO "tv";
--> statement-breakpoint
ALTER TABLE "tv"."cameras" RENAME TO "streams";
--> statement-breakpoint
ALTER TABLE "tv"."video_endpoints" RENAME TO "endpoints";
--> statement-breakpoint
ALTER TABLE "tv"."camera_shares" RENAME TO "stream_shares";
--> statement-breakpoint
ALTER TABLE "tv"."gateways" RENAME TO "agents";

