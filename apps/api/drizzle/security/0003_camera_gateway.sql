-- The video gateways' table (was drizzle/media, folded in here for fresh installs: D75 moved it to tv.agents in 0008).
CREATE TABLE "security"."gateways" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid,
	"name" text NOT NULL,
	"site" text,
	"webrtc_url" text NOT NULL,
	"hls_url" text,
	"ice_servers" jsonb,
	"enabled" boolean DEFAULT true NOT NULL,
	"token_hash" text,
	"signing_key_enc" text NOT NULL,
	"last_seen_at" timestamp with time zone,
	"agent_version" text,
	"mediamtx_version" text,
	"status" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rtmp_url" text,
	"weight" integer DEFAULT 1 NOT NULL,
	"public_hosts" text[],
	"agent_state" text,
	CONSTRAINT "media_gateways_weight_range" CHECK ("weight" BETWEEN 1 AND 100)
);
--> statement-breakpoint
ALTER TABLE "security"."gateways" ADD CONSTRAINT "gateways_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_gateways_org_idx" ON "security"."gateways" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "security"."cameras" ADD COLUMN "gateway_id" uuid;--> statement-breakpoint
ALTER TABLE "security"."cameras" ADD CONSTRAINT "cameras_gateway_id_gateways_id_fk" FOREIGN KEY ("gateway_id") REFERENCES "security"."gateways"("id") ON DELETE set null ON UPDATE no action;