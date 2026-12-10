-- D84: managing your own sites (Administration › Sites) is a plan feature; Enterprise has it.
ALTER TABLE "billing"."plans" ADD COLUMN "sites" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "billing"."plans" SET "sites" = true WHERE "code" = 'enterprise';
