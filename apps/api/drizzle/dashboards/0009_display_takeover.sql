-- D72: a URL every screen of a player shows until it is cleared (an event stream, an announcement).
ALTER TABLE "dashboards"."displays" ADD COLUMN IF NOT EXISTS "takeover" jsonb;
