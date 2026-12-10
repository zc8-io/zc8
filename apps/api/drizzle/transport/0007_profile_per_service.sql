-- D83: no shared integration profiles. Each service gets its own (service_id), holding its "what to send";
-- a profile that fed several services is split into one copy per service (sources + sensor types copied).
-- Routing stays in these tables, so the Go workers and nats-auth are unchanged.
ALTER TABLE "transport"."integration_profiles" ADD COLUMN "service_id" uuid UNIQUE REFERENCES "transport"."services"("id") ON DELETE cascade;
--> statement-breakpoint
DO $$
DECLARE
  link record;
  copy_id uuid;
  src record;
  new_src uuid;
BEGIN
  FOR link IN
    SELECT ps.profile_id, ps.service_id, ps.organization_id, s.name AS service_name,
           row_number() OVER (PARTITION BY ps.profile_id ORDER BY s.created_at) AS n
    FROM transport.integration_profile_services ps JOIN transport.services s ON s.id = ps.service_id
  LOOP
    IF link.n = 1 THEN
      UPDATE transport.integration_profiles SET service_id = link.service_id WHERE id = link.profile_id AND service_id IS NULL;
    ELSE
      INSERT INTO transport.integration_profiles (organization_id, team_id, name, description, is_active, service_id, created_by)
        SELECT organization_id, team_id, link.service_name || ' (' || name || ')', description, is_active, link.service_id, created_by
        FROM transport.integration_profiles WHERE id = link.profile_id
        RETURNING id INTO copy_id;
      FOR src IN SELECT * FROM transport.integration_profile_sources WHERE profile_id = link.profile_id LOOP
        INSERT INTO transport.integration_profile_sources (organization_id, profile_id, kind, source_organization_id, team_id, device_group_id, device_id, created_by)
          VALUES (src.organization_id, copy_id, src.kind, src.source_organization_id, src.team_id, src.device_group_id, src.device_id, src.created_by)
          RETURNING id INTO new_src;
        INSERT INTO transport.integration_profile_source_sensor_types (source_id, sensor_type)
          SELECT new_src, sensor_type FROM transport.integration_profile_source_sensor_types WHERE source_id = src.id;
      END LOOP;
      UPDATE transport.integration_profile_services SET profile_id = copy_id WHERE profile_id = link.profile_id AND service_id = link.service_id;
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
-- profiles that route nothing are dropped
DELETE FROM transport.integration_profiles WHERE service_id IS NULL;
