-- D50: players with an agent get a presence state from their last heartbeat (agents that died
-- before presence existed count as offline instead of never being reported).
UPDATE "dashboards"."displays"
   SET "agent_state" = CASE WHEN "agent_seen_at" > now() - interval '60 seconds' THEN 'online' ELSE 'offline' END
 WHERE "agent_state" IS NULL AND "agent_seen_at" IS NOT NULL;
