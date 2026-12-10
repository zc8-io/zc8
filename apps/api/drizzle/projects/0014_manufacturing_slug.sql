-- D80: app slug "industry" (Industry Process) is "manufacturing". Installs, team grants and plans' app
-- lists are renamed in place.
UPDATE "projects"."org_apps" SET "app_slug" = 'manufacturing' WHERE "app_slug" = 'industry';
--> statement-breakpoint
UPDATE "projects"."team_apps" SET "app_slug" = 'manufacturing' WHERE "app_slug" = 'industry';
--> statement-breakpoint
UPDATE "billing"."plans" SET "included_apps" = (
  SELECT jsonb_agg(CASE x WHEN 'industry' THEN 'manufacturing' ELSE x END ORDER BY o)
  FROM jsonb_array_elements_text("included_apps") WITH ORDINALITY AS e(x, o)
) WHERE "included_apps" ? 'industry';
