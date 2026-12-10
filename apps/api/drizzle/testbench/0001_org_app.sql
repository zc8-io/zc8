ALTER TABLE "testbench"."benches" ALTER COLUMN "team_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "testbench"."engines" ALTER COLUMN "team_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "testbench"."runs" ALTER COLUMN "team_id" DROP NOT NULL;