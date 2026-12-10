-- D60: install xEV Charging for orgs whose plan includes every app, open to every member
-- (audience "org", D42): anyone in the org may charge, no team needed.
INSERT INTO "projects"."org_apps" ("organization_id", "app_slug", "config")
  SELECT s."reference_id", 'ev', '{"audience":"org"}'::jsonb FROM "billing"."subscription" s
  JOIN "billing"."plans" p ON p."code" = s."plan"
  WHERE p."included_apps" IS NULL AND s."status" IN ('active', 'trialing')
ON CONFLICT DO NOTHING;
