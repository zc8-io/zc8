-- D81: app slug "warehouse" is "inventory". Installs, team grants and plans' app lists are renamed in place.
UPDATE "projects"."org_apps" SET "app_slug" = 'inventory' WHERE "app_slug" = 'warehouse';
--> statement-breakpoint
UPDATE "projects"."team_apps" SET "app_slug" = 'inventory' WHERE "app_slug" = 'warehouse';
--> statement-breakpoint
UPDATE "billing"."plans" SET "included_apps" = (
  SELECT jsonb_agg(CASE x WHEN 'warehouse' THEN 'inventory' ELSE x END ORDER BY o)
  FROM jsonb_array_elements_text("included_apps") WITH ORDINALITY AS e(x, o)
) WHERE "included_apps" ? 'warehouse';
