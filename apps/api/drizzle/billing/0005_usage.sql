-- D91: pay as you go. Usage per org, month and metric (lake.scan_bytes, lake.download_bytes, video.minutes are
-- charged; api.requests, live.messages, connector.calls only counted), and what each plan includes per month
-- (usage_allowance: {metric: amount}, a missing metric = unlimited) and charges beyond it (usage_prices: {metric:
-- BRL cents per unit -- per GB for bytes, per minute for video}). alerted_pct: the highest budget alert sent this month.
CREATE TABLE IF NOT EXISTS "billing"."usage" (
  "organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
  "month" date NOT NULL,
  "metric" text NOT NULL,
  "quantity" bigint DEFAULT 0 NOT NULL,
  "alerted_pct" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("organization_id", "month", "metric")
);
--> statement-breakpoint
ALTER TABLE "billing"."plans" ADD COLUMN IF NOT EXISTS "usage_allowance" jsonb;
--> statement-breakpoint
ALTER TABLE "billing"."plans" ADD COLUMN IF NOT EXISTS "usage_prices" jsonb;
