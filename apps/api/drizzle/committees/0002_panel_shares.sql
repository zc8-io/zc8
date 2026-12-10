-- D76: the lobby safety panels belong to the Safety app. Public links to them (committees.panel_shares),
-- and the kiosk content that showed them through dashboards moves to the panel pages:
--   a dashboard whose widgets are all safety panels -> its playlist items / screens show the (first) panel's page,
--     its share links become panel links (same token: the link keeps working), the dashboard goes
--   any other dashboard just loses its safety-panel widgets
-- Runs after kiosk 0011 (playlist_items.page): on a database without it this waits for the next round.
CREATE TABLE "committees"."panel_shares" (
  "id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
  "system" text NOT NULL CHECK ("system" IN ('work', 'public')),
  "token_sha256" text NOT NULL UNIQUE,
  "label" text,
  "expires_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "panel_shares_org_idx" ON "committees"."panel_shares" ("organization_id");
--> statement-breakpoint
CREATE TEMP TABLE "d76_panels" ON COMMIT DROP AS
  SELECT d."id", d."organization_id", (d."spec"->'widgets'->0->>'system') AS "system"
  FROM "kiosk"."dashboards" d
  WHERE jsonb_array_length(d."spec"->'widgets') >= 1
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d."spec"->'widgets') w WHERE w->>'type' <> 'safety-panel');
--> statement-breakpoint
UPDATE "kiosk"."playlist_items" pi SET "page" = 'safety/' || p."system", "dashboard_id" = NULL
  FROM "d76_panels" p WHERE pi."dashboard_id" = p."id";
--> statement-breakpoint
UPDATE "kiosk"."screens" s SET "page" = 'safety/' || p."system", "dashboard_id" = NULL
  FROM "d76_panels" p WHERE s."dashboard_id" = p."id";
--> statement-breakpoint
INSERT INTO "committees"."panel_shares" ("organization_id", "system", "token_sha256", "label", "expires_at", "revoked_at", "created_by", "created_at")
  SELECT sh."organization_id", p."system", sh."token_sha256", sh."label", sh."expires_at", sh."revoked_at", sh."created_by", sh."created_at"
  FROM "kiosk"."dashboard_shares" sh JOIN "d76_panels" p ON p."id" = sh."dashboard_id";
--> statement-breakpoint
DELETE FROM "kiosk"."dashboards" d USING "d76_panels" p WHERE d."id" = p."id";
--> statement-breakpoint
UPDATE "kiosk"."dashboards" SET "spec" = jsonb_set("spec", '{widgets}',
  (SELECT coalesce(jsonb_agg(w ORDER BY o), '[]'::jsonb) FROM jsonb_array_elements("spec"->'widgets') WITH ORDINALITY AS e(w, o) WHERE w->>'type' <> 'safety-panel'))
  WHERE EXISTS (SELECT 1 FROM jsonb_array_elements("spec"->'widgets') w WHERE w->>'type' = 'safety-panel');
