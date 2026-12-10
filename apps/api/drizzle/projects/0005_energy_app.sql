ALTER TABLE "projects"."org_apps" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
-- D23: install the Energy Center for orgs whose plan includes every app (as syncPlanApps would).
INSERT INTO "projects"."org_apps" ("organization_id", "app_slug")
  SELECT s."reference_id", 'energy' FROM "billing"."subscription" s
  JOIN "billing"."plans" p ON p."code" = s."plan"
  WHERE p."included_apps" IS NULL AND s."status" IN ('active', 'trialing')
ON CONFLICT DO NOTHING;
