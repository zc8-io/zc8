-- D51: install Irrigation for orgs whose plan includes every app, as syncPlanApps would. Teams get
-- their grants themselves (IMT's Agro team: scripts/seed-irrigation.ts).
INSERT INTO "projects"."org_apps" ("organization_id", "app_slug")
  SELECT s."reference_id", 'irrigation' FROM "billing"."subscription" s
  JOIN "billing"."plans" p ON p."code" = s."plan"
  WHERE p."included_apps" IS NULL AND s."status" IN ('active', 'trialing')
ON CONFLICT DO NOTHING;
