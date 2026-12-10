-- D61: settings that used to be environment variables. The environment keeps DATABASE_URL and
-- SECRETS_KEY only; everything else is a row here (platform-wide or per org).
CREATE SCHEMA IF NOT EXISTS "settings";
--> statement-breakpoint
CREATE TABLE "settings"."platform" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb,
	"secret" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE "settings"."org" (
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"key" text NOT NULL,
	"value" jsonb,
	"secret" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	CONSTRAINT "org_pkey" PRIMARY KEY ("organization_id", "key")
);
