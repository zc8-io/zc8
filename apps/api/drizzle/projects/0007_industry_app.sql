-- D35: install Industry Process (team app) for orgs whose plan includes every app, as syncPlanApps
-- would. Teams enable it themselves (IMT's NSPI team: scripts/seed-teams-d35.ts).
INSERT INTO "projects"."org_apps" ("organization_id", "app_slug")
  SELECT s."reference_id", 'industry' FROM "billing"."subscription" s
  JOIN "billing"."plans" p ON p."code" = s."plan"
  WHERE p."included_apps" IS NULL AND s."status" IN ('active', 'trialing')
ON CONFLICT DO NOTHING;
