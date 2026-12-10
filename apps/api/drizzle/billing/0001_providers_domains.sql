ALTER TABLE "billing"."plans" ADD COLUMN "max_domains" integer DEFAULT -1 NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."plans" ADD COLUMN "price_monthly_cents" integer;--> statement-breakpoint
ALTER TABLE "billing"."plans" ADD COLUMN "stripe_price_id" text;--> statement-breakpoint
ALTER TABLE "billing"."plans" ADD COLUMN "stripe_annual_price_id" text;--> statement-breakpoint
ALTER TABLE "billing"."plans" ADD COLUMN "self_service" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "cancel_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "canceled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "billing_interval" text;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "stripe_schedule_id" text;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "provider" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "provider_customer_id" text;--> statement-breakpoint
ALTER TABLE "billing"."subscription" ADD COLUMN "provider_subscription_id" text;--> statement-breakpoint
-- Defaults for the seeded plans (DECISIONS.md D16/D17): white-label domains are a paid feature;
-- pro is the self-service plan. Prices/Stripe ids are set by an operator when billing goes live.
UPDATE "billing"."plans" SET "max_domains" = 0 WHERE "code" = 'free';--> statement-breakpoint
UPDATE "billing"."plans" SET "max_domains" = 3, "self_service" = true WHERE "code" = 'pro';--> statement-breakpoint
UPDATE "billing"."plans" SET "max_domains" = -1 WHERE "code" = 'enterprise';
