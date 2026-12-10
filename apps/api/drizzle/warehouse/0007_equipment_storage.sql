-- D93: (1) every equipment asset is Inventory property -- it gets an item, made by the trigger below, exactly as
-- devices do (D86): items.equipment_id = the asset the item IS; items.asset_id = where it stands (its parent).
-- (2) Inventory stops keeping its own places: inventory.locations becomes STORAGE only (cabinet, shelf, bin, other),
-- each top-level storage inside a place (place_id, a Smart Buildings place). The old site / building / room rows
-- become places in public.assets (same names, teams and nesting); stock kept directly in one of them moves to a
-- general storage spot named after it; shelves and bins move under their place.
ALTER TABLE "inventory"."items" ADD COLUMN IF NOT EXISTS "equipment_id" uuid;
--> statement-breakpoint
ALTER TABLE "inventory"."items" DROP CONSTRAINT IF EXISTS "warehouse_items_equipment_same_org_fk";
--> statement-breakpoint
ALTER TABLE "inventory"."items" ADD CONSTRAINT "warehouse_items_equipment_same_org_fk" FOREIGN KEY ("organization_id","equipment_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE SET NULL ("equipment_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "warehouse_items_equipment_key" ON "inventory"."items" ("equipment_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "inventory"."zc8_equipment_item"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, inventory, public AS $$
DECLARE
  who uuid := nullif(current_setting('zc8.place_by', true), '')::uuid;
  why text := nullif(current_setting('zc8.place_note', true), '');
  it record;
  st text;
BEGIN
  IF NEW.category IS DISTINCT FROM 'equipment' THEN RETURN NEW; END IF;
  SELECT id, status, asset_id, name INTO it FROM inventory.items WHERE equipment_id = NEW.id;
  IF it.id IS NULL THEN
    st := CASE WHEN NEW.parent_asset_id IS NULL THEN 'in_stock' ELSE 'installed' END;
    INSERT INTO inventory.items (organization_id, team_id, code, name, category, status, equipment_id, asset_id, created_by)
    VALUES (NEW.organization_id, NEW.team_id, inventory.zc8_next_code(NEW.organization_id), NEW.asset_name,
            coalesce(NEW.asset_type, 'equipment'), st, NEW.id, NEW.parent_asset_id, who)
    RETURNING id INTO it;
    INSERT INTO inventory.movements (organization_id, item_id, kind, to_status, note, by_user_id)
    VALUES (NEW.organization_id, it.id, 'created', st, 'from its asset', who);
    RETURN NEW;
  END IF;
  IF NEW.asset_name IS DISTINCT FROM it.name THEN
    UPDATE inventory.items SET name = NEW.asset_name, updated_at = now() WHERE id = it.id;
  END IF;
  IF NEW.parent_asset_id IS DISTINCT FROM it.asset_id THEN
    st := CASE WHEN NEW.parent_asset_id IS NOT NULL THEN 'installed' WHEN it.status = 'installed' THEN 'in_stock' ELSE it.status END;
    UPDATE inventory.items SET asset_id = NEW.parent_asset_id, status = st, updated_at = now() WHERE id = it.id;
    INSERT INTO inventory.movements (organization_id, item_id, kind, from_status, to_status, note, by_user_id)
    VALUES (NEW.organization_id, it.id, 'move', it.status, st, coalesce(why, CASE WHEN NEW.parent_asset_id IS NULL THEN 'taken from its place' ELSE 'placed' END), who);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "assets_inventory_item" ON "public"."assets";
--> statement-breakpoint
CREATE TRIGGER "assets_inventory_item" AFTER INSERT OR UPDATE OF "category", "parent_asset_id", "asset_name" ON "public"."assets"
  FOR EACH ROW EXECUTE FUNCTION "inventory"."zc8_equipment_item"();
--> statement-breakpoint
-- deleting equipment leaves its item (property) in Inventory, unlinked and back in stock
CREATE OR REPLACE FUNCTION "inventory"."zc8_equipment_item_deleted"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, inventory, public AS $$
DECLARE it record; st text;
BEGIN
  FOR it IN SELECT id, status FROM inventory.items WHERE equipment_id = OLD.id LOOP
    st := CASE WHEN it.status = 'installed' THEN 'in_stock' ELSE it.status END;
    UPDATE inventory.items SET asset_id = NULL, status = st, updated_at = now() WHERE id = it.id;
    INSERT INTO inventory.movements (organization_id, item_id, kind, from_status, to_status, note, by_user_id)
    VALUES (OLD.organization_id, it.id, 'edit', it.status, st, 'its asset was deleted', nullif(current_setting('zc8.place_by', true), '')::uuid);
  END LOOP;
  RETURN OLD;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "assets_inventory_item_deleted" ON "public"."assets";
--> statement-breakpoint
CREATE TRIGGER "assets_inventory_item_deleted" BEFORE DELETE ON "public"."assets"
  FOR EACH ROW EXECUTE FUNCTION "inventory"."zc8_equipment_item_deleted"();
--> statement-breakpoint
-- equipment that exists already gets its item now
INSERT INTO "inventory"."items" ("organization_id", "team_id", "code", "name", "category", "status", "equipment_id", "asset_id")
SELECT a."organization_id", a."team_id", "inventory"."zc8_next_code"(a."organization_id"), a."asset_name", coalesce(a."asset_type", 'equipment'),
       CASE WHEN a."parent_asset_id" IS NULL THEN 'in_stock' ELSE 'installed' END, a."id", a."parent_asset_id"
FROM "public"."assets" a
WHERE a."category" = 'equipment' AND NOT EXISTS (SELECT 1 FROM "inventory"."items" i WHERE i."equipment_id" = a."id");
--> statement-breakpoint
ALTER TABLE "inventory"."locations" ADD COLUMN IF NOT EXISTS "place_id" uuid;
--> statement-breakpoint
ALTER TABLE "inventory"."locations" DROP CONSTRAINT IF EXISTS "warehouse_locations_place_same_org_fk";
--> statement-breakpoint
ALTER TABLE "inventory"."locations" ADD CONSTRAINT "warehouse_locations_place_same_org_fk" FOREIGN KEY ("organization_id","place_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE SET NULL ("place_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "warehouse_locations_place_idx" ON "inventory"."locations" ("place_id");
--> statement-breakpoint
DO $$
DECLARE
  l record;
  new_id uuid;
  st uuid;
BEGIN
  CREATE TEMP TABLE zc8_loc_place (loc_id uuid PRIMARY KEY, place_id uuid) ON COMMIT DROP;
  -- places first, parents before children
  FOR l IN
    WITH RECURSIVE t AS (
      SELECT id, 0 AS depth FROM inventory.locations WHERE parent_id IS NULL
      UNION ALL SELECT c.id, t.depth + 1 FROM inventory.locations c JOIN t ON c.parent_id = t.id
    )
    SELECT x.*, t.depth FROM inventory.locations x JOIN t ON t.id = x.id
    WHERE x.kind IN ('site', 'building', 'room') ORDER BY t.depth
  LOOP
    INSERT INTO public.assets (organization_id, team_id, asset_name, asset_slug, asset_type, category, parent_asset_id)
    VALUES (l.organization_id, l.team_id, l.name, 'place-' || replace(l.id::text, '-', ''), l.kind, 'place',
            (SELECT place_id FROM zc8_loc_place WHERE loc_id = l.parent_id))
    RETURNING id INTO new_id;
    INSERT INTO zc8_loc_place VALUES (l.id, new_id);
    -- stock kept directly there: a general storage spot named after it
    IF EXISTS (SELECT 1 FROM inventory.items WHERE location_id = l.id) THEN
      INSERT INTO inventory.locations (organization_id, team_id, kind, name, place_id)
      VALUES (l.organization_id, l.team_id, 'other', l.name, new_id) RETURNING id INTO st;
      UPDATE inventory.items SET location_id = st, updated_at = now() WHERE location_id = l.id;
    END IF;
  END LOOP;
  -- shelves, bins... directly under a converted place move under that place
  UPDATE inventory.locations s SET place_id = m.place_id, parent_id = NULL
    FROM zc8_loc_place m WHERE s.parent_id = m.loc_id;
  UPDATE inventory.movements SET from_location_id = NULL WHERE from_location_id IN (SELECT loc_id FROM zc8_loc_place);
  UPDATE inventory.movements SET to_location_id = NULL WHERE to_location_id IN (SELECT loc_id FROM zc8_loc_place);
  DELETE FROM inventory.locations WHERE id IN (SELECT loc_id FROM zc8_loc_place);
END $$;
--> statement-breakpoint
UPDATE "inventory"."locations" SET "kind" = 'other' WHERE "kind" NOT IN ('cabinet', 'shelf', 'bin', 'other');
