-- Camera share links (D66): watch one camera live without an account, until it expires or is revoked.
CREATE TABLE IF NOT EXISTS "security"."camera_shares" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"camera_id" uuid NOT NULL REFERENCES "security"."cameras"("id") ON DELETE cascade,
	"token_sha256" text NOT NULL UNIQUE,
	"label" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "camera_shares_camera_idx" ON "security"."camera_shares" ("camera_id");
