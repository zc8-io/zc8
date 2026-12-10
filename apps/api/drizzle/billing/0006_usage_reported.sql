-- D91: what of each month's usage beyond the allowance was already sent to Stripe's meters (MB for byte metrics,
-- minutes for video), so the hourly job sends only the difference.
ALTER TABLE "billing"."usage" ADD COLUMN IF NOT EXISTS "reported" bigint DEFAULT 0 NOT NULL;
