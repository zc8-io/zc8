-- D84: managed sites (zc8 installs run by their zc-agent), signed releases, approved updates, queued commands, events.
CREATE SCHEMA IF NOT EXISTS "sites";
--> statement-breakpoint
CREATE TABLE "sites"."sites" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"name" text NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"enroll_code_hash" text,
	"enroll_expires_at" timestamp with time zone,
	"public_key" text UNIQUE,
	"enrolled_at" timestamp with time zone,
	"agent_state" text,
	"last_seen_at" timestamp with time zone,
	"agent_version" text,
	"status" jsonb,
	"channel" text DEFAULT 'stable' NOT NULL,
	"auto_update" boolean DEFAULT false NOT NULL,
	"window" jsonb DEFAULT '{"days":[0,1,2,3,4,5,6],"start":"02:00","hours":3,"tz":"America/Sao_Paulo"}'::jsonb NOT NULL,
	"pinned_version" text,
	"canary" boolean DEFAULT false NOT NULL,
	"created_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "sites_org_idx" ON "sites"."sites" ("organization_id");
--> statement-breakpoint
CREATE TABLE "sites"."releases" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"version" text NOT NULL UNIQUE,
	"channel" text NOT NULL,
	"manifest" text NOT NULL,
	"sig" text NOT NULL,
	"key_id" text NOT NULL,
	"body" jsonb NOT NULL,
	"withdrawn" boolean DEFAULT false NOT NULL,
	"created_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sites"."updates" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"site_id" uuid NOT NULL REFERENCES "sites"."sites"("id") ON DELETE cascade,
	"version" text NOT NULL,
	"from_version" text,
	"state" text DEFAULT 'approved' NOT NULL,
	"step" text,
	"error" text,
	"now" boolean DEFAULT false NOT NULL,
	"auto" boolean DEFAULT false NOT NULL,
	"approved_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"log" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "updates_site_idx" ON "sites"."updates" ("site_id", "approved_at");
--> statement-breakpoint
CREATE INDEX "updates_version_idx" ON "sites"."updates" ("version", "state");
--> statement-breakpoint
CREATE TABLE "sites"."commands" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"site_id" uuid NOT NULL REFERENCES "sites"."sites"("id") ON DELETE cascade,
	"command" text NOT NULL,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"created_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "commands_site_idx" ON "sites"."commands" ("site_id", "state", "created_at");
--> statement-breakpoint
CREATE TABLE "sites"."events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"site_id" uuid NOT NULL REFERENCES "sites"."sites"("id") ON DELETE cascade,
	"kind" text NOT NULL,
	"actor" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
CREATE INDEX "events_site_at_idx" ON "sites"."events" ("site_id", "at");
