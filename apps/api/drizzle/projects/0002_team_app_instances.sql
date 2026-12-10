ALTER TABLE "projects"."team_apps" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "projects"."team_apps" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;