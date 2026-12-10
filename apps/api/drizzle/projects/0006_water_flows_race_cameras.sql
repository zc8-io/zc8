-- D24-D27: install the Water Center and Flow map (org apps) for orgs whose plan includes every app,
-- as syncPlanApps would. Race analysis and Cameras are team apps: an org installs them here, and
-- teams enable them (the IMT "Security" team is created by scripts/ensure-team-app.ts).
INSERT INTO "projects"."org_apps" ("organization_id", "app_slug")
  SELECT s."reference_id", a.slug FROM "billing"."subscription" s
  JOIN "billing"."plans" p ON p."code" = s."plan"
  CROSS JOIN (VALUES ('water'), ('flows'), ('race'), ('cameras')) AS a(slug)
  WHERE p."included_apps" IS NULL AND s."status" IN ('active', 'trialing')
ON CONFLICT DO NOTHING;
