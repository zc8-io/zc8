ALTER TABLE "dashboards"."displays" ADD COLUMN "agent_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dashboards"."displays" ADD COLUMN "agent_info" jsonb;--> statement-breakpoint
ALTER TABLE "dashboards"."displays" ADD COLUMN "screenshot" text;--> statement-breakpoint
ALTER TABLE "dashboards"."displays" ADD COLUMN "screenshot_at" timestamp with time zone;