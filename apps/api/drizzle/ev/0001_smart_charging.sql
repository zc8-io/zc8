-- D60 smart charging: which chargers zc8 may limit (an EVLunic network balanced by its own master is
-- left alone), and the limit each running session was last given.
ALTER TABLE "ev"."chargers" ADD COLUMN "smart_charging" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "ev"."sessions" ADD COLUMN "limit_w" double precision;
--> statement-breakpoint
ALTER TABLE "ev"."sessions" ADD COLUMN "limit_sent_at" timestamp with time zone;
