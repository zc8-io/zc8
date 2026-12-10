-- D75: app slugs follow the new names -- "displays" is the Kiosk app, "cameras" is the TVs app (every
-- zctv-agent stream). Installs, team grants and plans' app lists are renamed in place.
UPDATE "projects"."org_apps" SET "app_slug" = 'kiosk' WHERE "app_slug" = 'displays';
--> statement-breakpoint
UPDATE "projects"."org_apps" SET "app_slug" = 'tvs' WHERE "app_slug" = 'cameras';
--> statement-breakpoint
UPDATE "projects"."team_apps" SET "app_slug" = 'kiosk' WHERE "app_slug" = 'displays';
--> statement-breakpoint
UPDATE "projects"."team_apps" SET "app_slug" = 'tvs' WHERE "app_slug" = 'cameras';
--> statement-breakpoint
UPDATE "billing"."plans" SET "included_apps" = (
  SELECT jsonb_agg(CASE x WHEN 'displays' THEN 'kiosk' WHEN 'cameras' THEN 'tvs' ELSE x END ORDER BY o)
  FROM jsonb_array_elements_text("included_apps") WITH ORDINALITY AS e(x, o)
) WHERE "included_apps" ?| ARRAY['displays', 'cameras'];
