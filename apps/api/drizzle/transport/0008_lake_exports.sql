-- D91 first connector: a daily Parquet push of the org's readings to its own S3-compatible bucket (AWS S3, GCS
-- interoperability, MinIO, Garage, Ceph...). Run by services/output/lake; the secret key is encrypted (SECRETS_KEY).
CREATE TABLE IF NOT EXISTS "transport"."lake_exports" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
  "name" text NOT NULL,
  "endpoint" text,
  "region" text DEFAULT 'us-east-1' NOT NULL,
  "bucket" text NOT NULL,
  "prefix" text DEFAULT 'zc8' NOT NULL,
  "path_style" boolean DEFAULT false NOT NULL,
  "access_key_id" text NOT NULL,
  "secret_enc" text NOT NULL,
  "start_day" date NOT NULL,
  "last_day" date,
  "last_status" text,
  "last_at" timestamp with time zone,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lake_exports_org_idx" ON "transport"."lake_exports" ("organization_id");
