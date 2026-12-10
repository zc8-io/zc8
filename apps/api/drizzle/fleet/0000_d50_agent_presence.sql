CREATE SCHEMA "fleet";
--> statement-breakpoint
CREATE TABLE "fleet"."agent_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_kind" text NOT NULL,
	"agent_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
ALTER TABLE "fleet"."agent_events" ADD CONSTRAINT "agent_events_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_events_org_at_idx" ON "fleet"."agent_events" USING btree ("organization_id","at");--> statement-breakpoint
CREATE INDEX "agent_events_agent_idx" ON "fleet"."agent_events" USING btree ("agent_kind","agent_id","at");