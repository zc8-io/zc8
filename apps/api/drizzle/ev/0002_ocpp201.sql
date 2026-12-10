-- D60 OCPP 2.0.1: a charger's own transaction id (a string it chooses; 1.6 sessions leave it null),
-- and the protocol each charger speaks.
ALTER TABLE "ev"."sessions" ADD COLUMN "ocpp_tx" text;
--> statement-breakpoint
CREATE UNIQUE INDEX "ev_sessions_ocpp_tx_idx" ON "ev"."sessions" ("charger_id", "ocpp_tx") WHERE "ocpp_tx" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "ev"."chargers" ADD COLUMN "protocol" text;
