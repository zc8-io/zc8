-- DECISIONS.md D20 follow-up: the `registry` app is now the Devices app (`devices`), and the new
-- `alerts` app (D21) joins the catalog. Rename the entitlement everywhere it is stored, and install
-- `alerts` for orgs whose plan includes every app (included_apps null), as syncPlanApps would.
UPDATE "projects"."org_apps" SET "app_slug" = 'devices' WHERE "app_slug" = 'registry'
  AND NOT EXISTS (SELECT 1 FROM "projects"."org_apps" o2 WHERE o2."organization_id" = "org_apps"."organization_id" AND o2."app_slug" = 'devices');--> statement-breakpoint
DELETE FROM "projects"."org_apps" WHERE "app_slug" = 'registry';--> statement-breakpoint
UPDATE "projects"."team_apps" SET "app_slug" = 'devices' WHERE "app_slug" = 'registry'
  AND NOT EXISTS (SELECT 1 FROM "projects"."team_apps" t2 WHERE t2."team_id" = "team_apps"."team_id" AND t2."app_slug" = 'devices');--> statement-breakpoint
DELETE FROM "projects"."team_apps" WHERE "app_slug" = 'registry';--> statement-breakpoint
UPDATE "billing"."plans" SET "included_apps" = (
  SELECT jsonb_agg(CASE WHEN a = 'registry' THEN 'devices' ELSE a END) FROM jsonb_array_elements_text("included_apps") a
) WHERE "included_apps" ? 'registry';--> statement-breakpoint
INSERT INTO "projects"."org_apps" ("organization_id", "app_slug")
  SELECT s."reference_id", 'alerts' FROM "billing"."subscription" s
  JOIN "billing"."plans" p ON p."code" = s."plan"
  WHERE p."included_apps" IS NULL AND s."status" IN ('active', 'trialing')
ON CONFLICT DO NOTHING;
