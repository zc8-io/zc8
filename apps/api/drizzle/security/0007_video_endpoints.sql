-- D71: how zc8 reaches a camera / recorder device (password encrypted with SECRETS_KEY).
CREATE TABLE IF NOT EXISTS "security"."video_endpoints" (
  "device_id" uuid PRIMARY KEY REFERENCES "public"."devices"("id") ON DELETE CASCADE,
  "organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
  "host" text NOT NULL,
  "rtsp_port" integer DEFAULT 554 NOT NULL,
  "http_port" integer DEFAULT 80 NOT NULL,
  "username" text,
  "password_enc" text,
  "info" jsonb,
  "info_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
