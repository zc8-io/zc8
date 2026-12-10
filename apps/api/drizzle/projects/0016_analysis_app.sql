-- D89/D90: install Data analysis (SQL over the org's lake) for orgs whose plan includes every app. Owners and admins
-- use it at once; members through a team grant, like every other app.
INSERT INTO "projects"."org_apps" ("organization_id", "app_slug")
  SELECT s."reference_id", 'analysis' FROM "billing"."subscription" s
  JOIN "billing"."plans" p ON p."code" = s."plan"
  WHERE p."included_apps" IS NULL AND s."status" IN ('active', 'trialing')
ON CONFLICT DO NOTHING;
