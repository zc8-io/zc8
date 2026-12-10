-- D93: one tree of where things are. public.assets holds two kinds of thing in one id space (devices, installations,
-- maps, Energy/Water and the lake all point at assets.id):
--   category 'place'     -- a fixed part of the world: site > building > floor > room / zone, outdoor areas. Created in
--                           Smart Buildings only. Its parent is a place (or none: a site).
--   category 'equipment' -- a managed physical thing (hydrometer, tank, pump, vehicle, engine). Created through
--                           registerAsset (Inventory, and Irrigation / Manufacturing / Test benches); every one has an
--                           Inventory item. Its parent is where it stands: a place, or other equipment it sits in.
--   null                 -- not classified yet (shown as "to classify").
-- ancestors: every asset above this one, root first -- "everything in Block H" is one indexed query.
-- mobile: equipment that moves (a vehicle); its location is the GPS of the device installed on it.
-- asset_placements: where equipment has stood -- time ranges kept by a trigger on parent_asset_id, like
-- device_installations (who/why from set_config zc8.place_by / zc8.place_note).
ALTER TABLE "public"."assets" ADD COLUMN IF NOT EXISTS "category" text;
--> statement-breakpoint
ALTER TABLE "public"."assets" ADD COLUMN IF NOT EXISTS "mobile" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."assets" ADD COLUMN IF NOT EXISTS "ancestors" uuid[] DEFAULT '{}' NOT NULL;
--> statement-breakpoint
ALTER TABLE "public"."assets" DROP CONSTRAINT IF EXISTS "assets_category_check";
--> statement-breakpoint
ALTER TABLE "public"."assets" ADD CONSTRAINT "assets_category_check" CHECK ("category" IS NULL OR "category" IN ('place', 'equipment'));
--> statement-breakpoint
ALTER TABLE "public"."assets" DROP CONSTRAINT IF EXISTS "assets_mobile_equipment";
--> statement-breakpoint
ALTER TABLE "public"."assets" ADD CONSTRAINT "assets_mobile_equipment" CHECK (NOT "mobile" OR "category" = 'equipment');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "assets_ancestors_idx" ON "public"."assets" USING gin ("ancestors");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "assets_category_idx" ON "public"."assets" ("organization_id", "category");
--> statement-breakpoint
-- Irrigation's fields become outdoor places ("area"); the place kinds are site, building, floor, room, zone, area.
UPDATE "public"."assets" SET "asset_type" = 'area' WHERE "asset_type" = 'field';
--> statement-breakpoint
UPDATE "public"."assets" SET "category" = 'place' WHERE "category" IS NULL AND "asset_type" IN ('site', 'building', 'floor', 'room', 'zone', 'area');
--> statement-breakpoint
UPDATE "public"."assets" SET "category" = 'equipment' WHERE "category" IS NULL AND "asset_type" IS NOT NULL;
--> statement-breakpoint
-- ancestors, from the existing tree
WITH RECURSIVE t AS (
  SELECT id, ARRAY[]::uuid[] AS anc FROM "public"."assets" WHERE "parent_asset_id" IS NULL
  UNION ALL
  SELECT a.id, t.anc || a.parent_asset_id FROM "public"."assets" a JOIN t ON a.parent_asset_id = t.id
)
UPDATE "public"."assets" a SET "ancestors" = t.anc FROM t WHERE t.id = a.id AND a."ancestors" IS DISTINCT FROM t.anc;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."zc8_asset_tree"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  p record;
BEGIN
  IF NEW.parent_asset_id IS NULL THEN
    NEW.ancestors := '{}';
  ELSE
    SELECT id, category, ancestors INTO p FROM public.assets WHERE id = NEW.parent_asset_id;
    IF p.id = NEW.id OR NEW.id = ANY (p.ancestors) THEN
      RAISE EXCEPTION 'an asset can''t be inside itself' USING ERRCODE = 'check_violation';
    END IF;
    -- a place sits only in a place; equipment in a place or in other equipment
    IF NEW.category = 'place' AND p.category IS DISTINCT FROM 'place' THEN
      RAISE EXCEPTION 'a place can only be inside another place' USING ERRCODE = 'check_violation';
    END IF;
    NEW.ancestors := p.ancestors || p.id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "assets_tree" ON "public"."assets";
--> statement-breakpoint
CREATE TRIGGER "assets_tree" BEFORE INSERT OR UPDATE OF "parent_asset_id", "category" ON "public"."assets"
  FOR EACH ROW EXECUTE FUNCTION "public"."zc8_asset_tree"();
--> statement-breakpoint
-- a move carries its whole subtree's ancestors along
CREATE OR REPLACE FUNCTION "public"."zc8_asset_subtree"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.ancestors IS NOT DISTINCT FROM OLD.ancestors THEN RETURN NEW; END IF;
  UPDATE public.assets c SET ancestors = NEW.ancestors || NEW.id || c.ancestors[array_position(c.ancestors, NEW.id) + 1:]
   WHERE NEW.id = ANY (c.ancestors);
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "assets_subtree" ON "public"."assets";
--> statement-breakpoint
CREATE TRIGGER "assets_subtree" AFTER UPDATE OF "parent_asset_id" ON "public"."assets"
  FOR EACH ROW EXECUTE FUNCTION "public"."zc8_asset_subtree"();
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "public"."asset_placements" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"asset_id" uuid NOT NULL,
	-- where it stood (a place or equipment); null once that is deleted, place_name keeps what it was called
	"place_id" uuid REFERENCES "public"."assets"("id") ON DELETE set null,
	"place_name" text,
	"placed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"placed_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"removed_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"note" text,
	"removal_note" text,
	CONSTRAINT "asset_placements_range" CHECK ("removed_at" IS NULL OR "removed_at" >= "placed_at")
);
--> statement-breakpoint
ALTER TABLE "public"."asset_placements" DROP CONSTRAINT IF EXISTS "asset_placements_asset_same_org_fk";
--> statement-breakpoint
ALTER TABLE "public"."asset_placements" ADD CONSTRAINT "asset_placements_asset_same_org_fk" FOREIGN KEY ("organization_id", "asset_id") REFERENCES "public"."assets"("organization_id", "id") ON DELETE cascade;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "asset_placements_open_key" ON "public"."asset_placements" ("asset_id") WHERE "removed_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "asset_placements_asset_idx" ON "public"."asset_placements" ("asset_id", "placed_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "asset_placements_place_idx" ON "public"."asset_placements" ("place_id", "placed_at");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."zc8_asset_placement"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  who uuid := nullif(current_setting('zc8.place_by', true), '')::uuid;
  why text := nullif(current_setting('zc8.place_note', true), '');
BEGIN
  IF NEW.category IS DISTINCT FROM 'equipment' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.parent_asset_id IS NOT DISTINCT FROM OLD.parent_asset_id AND OLD.category = 'equipment' THEN
    RETURN NEW;
  END IF;
  UPDATE public.asset_placements SET removed_at = now(), removed_by = who, removal_note = why
   WHERE asset_id = NEW.id AND removed_at IS NULL;
  IF NEW.parent_asset_id IS NOT NULL THEN
    INSERT INTO public.asset_placements (organization_id, asset_id, place_id, place_name, placed_by, note)
    SELECT NEW.organization_id, NEW.id, p.id, p.asset_name, who, why FROM public.assets p WHERE p.id = NEW.parent_asset_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "assets_placement_history" ON "public"."assets";
--> statement-breakpoint
CREATE TRIGGER "assets_placement_history" AFTER INSERT OR UPDATE OF "parent_asset_id", "category" ON "public"."assets"
  FOR EACH ROW EXECUTE FUNCTION "public"."zc8_asset_placement"();
--> statement-breakpoint
INSERT INTO "public"."asset_placements" ("organization_id", "asset_id", "place_id", "place_name", "placed_at", "note")
SELECT a."organization_id", a."id", p."id", p."asset_name", a."created_at", 'placed before placement history began'
FROM "public"."assets" a JOIN "public"."assets" p ON p."id" = a."parent_asset_id"
WHERE a."category" = 'equipment'
  AND NOT EXISTS (SELECT 1 FROM "public"."asset_placements" x WHERE x."asset_id" = a."id" AND x."removed_at" IS NULL);
