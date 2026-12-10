ALTER TABLE "billing"."plans" ADD COLUMN "white_label" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "billing"."plans" SET "white_label" = true WHERE "code" = 'enterprise';
