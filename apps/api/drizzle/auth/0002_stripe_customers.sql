ALTER TABLE "auth"."organization" ADD COLUMN "stripe_customer_id" text;--> statement-breakpoint
ALTER TABLE "auth"."user" ADD COLUMN "stripe_customer_id" text;