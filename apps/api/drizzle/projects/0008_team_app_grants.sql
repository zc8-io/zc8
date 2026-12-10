ALTER TABLE "projects"."team_apps" ADD COLUMN "role" text DEFAULT 'viewer' NOT NULL;--> statement-breakpoint
ALTER TABLE "projects"."team_apps" ADD COLUMN "scope" jsonb DEFAULT '{"kind":"org"}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "projects"."team_apps" ADD CONSTRAINT "team_apps_role_check" CHECK ("role" IN ('viewer', 'operator', 'manager'));--> statement-breakpoint
-- D43: team_apps rows become access grants to the org's one app. Scopes from the D35 slices: a
-- row configured { "slice": "org" } keeps the whole org; otherwise a team that owns devices keeps
-- its own devices ("owned"), and one that owns none (it looks after the org's) gets the org.
-- Team apps (data = the team's own) are "owned".
UPDATE "projects"."team_apps" ta SET "scope" = '{"kind":"owned"}'::jsonb
WHERE coalesce(ta."config"->>'slice', '') <> 'org'
  AND (ta."app_slug" IN ('telemetry', 'race', 'live', 'cameras', 'industry', 'weblab', 'testbench')
       OR EXISTS (SELECT 1 FROM "public"."devices" d WHERE d."team_id" = ta."team_id"));--> statement-breakpoint
-- Members already started runs / took control / watched their streams in team apps: operators.
UPDATE "projects"."team_apps" SET "role" = 'operator'
WHERE "app_slug" IN ('telemetry', 'race', 'live', 'cameras', 'industry', 'weblab', 'testbench');--> statement-breakpoint
UPDATE "projects"."team_apps" SET "config" = "config" - 'slice' WHERE "config" ? 'slice';--> statement-breakpoint
-- D42's Smart Buildings manager teams (buildings.managers, dropped by drizzle/buildings/0002) become
-- the team's buildings grant: admin -> manager, bookings -> operator; buildings -> assets scope.
DO $$
BEGIN
  IF to_regclass('buildings.managers') IS NOT NULL THEN
    INSERT INTO "projects"."team_apps" ("team_id", "app_slug", "role", "scope")
    SELECT m."team_id", 'buildings',
           CASE WHEN bool_or(m."role" = 'admin') THEN 'manager' ELSE 'operator' END,
           CASE WHEN bool_or(m."scope_id" IS NULL) THEN '{"kind":"org"}'::jsonb
                ELSE jsonb_build_object('kind', 'assets', 'ids', jsonb_agg(m."scope_id") FILTER (WHERE m."scope_id" IS NOT NULL)) END
    FROM "buildings"."managers" m GROUP BY m."team_id"
    ON CONFLICT ("team_id", "app_slug") DO UPDATE SET "role" = EXCLUDED."role", "scope" = EXCLUDED."scope";
  END IF;
END $$;
