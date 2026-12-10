-- D84: alert rules on managed sites (mode "site"): which site (null = every site of the org) and what to watch.
ALTER TABLE "alerts"."rules" ADD COLUMN "site_id" uuid REFERENCES "sites"."sites"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "alerts"."rules" ADD COLUMN "site_check" text;
