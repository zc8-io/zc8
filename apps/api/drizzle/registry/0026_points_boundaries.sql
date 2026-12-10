-- D94: measurement points and place boundaries.
--   category 'point' -- what is measured, and where: "Water inlet - Bloco A", "QGBT circuit 3". It holds a meter's
--                       history across swaps (the devices and equipment installed at it change; the point stays).
--                       It sits in a place or in equipment (a panel), never at the top; it has no Inventory item
--                       (it isn't a thing you own) and no placement history (it doesn't move).
--   boundary         -- a place's outline on the map (GeoJSON Polygon, [lng, lat] rings): sites, buildings, outdoor
--                       areas. Maps draw it; src/places/locate.ts tells which area a vehicle's GPS is in.
--   device_models.equipment_type -- what a model IS when the device is the meter itself (a KS3000 is an energy
--                       meter, a LoRaWAN hydrometer a hydrometer): one box = one device = one item, no equipment row.
ALTER TABLE "public"."assets" DROP CONSTRAINT IF EXISTS "assets_category_check";
--> statement-breakpoint
ALTER TABLE "public"."assets" ADD CONSTRAINT "assets_category_check" CHECK ("category" IS NULL OR "category" IN ('place', 'point', 'equipment'));
--> statement-breakpoint
ALTER TABLE "public"."assets" ADD COLUMN IF NOT EXISTS "boundary" jsonb;
--> statement-breakpoint
ALTER TABLE "public"."assets" DROP CONSTRAINT IF EXISTS "assets_boundary_place";
--> statement-breakpoint
ALTER TABLE "public"."assets" ADD CONSTRAINT "assets_boundary_place" CHECK ("boundary" IS NULL OR "category" = 'place');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."zc8_asset_tree"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  p record;
BEGIN
  IF NEW.parent_asset_id IS NULL THEN
    IF NEW.category = 'point' THEN
      RAISE EXCEPTION 'a measurement point must be in a place or in equipment' USING ERRCODE = 'check_violation';
    END IF;
    NEW.ancestors := '{}';
  ELSE
    SELECT id, category, ancestors INTO p FROM public.assets WHERE id = NEW.parent_asset_id;
    IF p.id = NEW.id OR NEW.id = ANY (p.ancestors) THEN
      RAISE EXCEPTION 'an asset can''t be inside itself' USING ERRCODE = 'check_violation';
    END IF;
    -- a place sits only in a place; a point in a place or equipment; equipment in a place, a point or equipment
    IF NEW.category = 'place' AND p.category IS DISTINCT FROM 'place' THEN
      RAISE EXCEPTION 'a place can only be inside another place' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.category = 'point' AND p.category IS DISTINCT FROM 'place' AND p.category IS DISTINCT FROM 'equipment' THEN
      RAISE EXCEPTION 'a measurement point must be in a place or in equipment' USING ERRCODE = 'check_violation';
    END IF;
    NEW.ancestors := p.ancestors || p.id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
ALTER TABLE "public"."device_models" ADD COLUMN IF NOT EXISTS "equipment_type" text;
--> statement-breakpoint
UPDATE "public"."device_models" SET "equipment_type" = 'energy_meter' WHERE "code" IN ('ks3000_lora', 'ks3000_wifi') AND "equipment_type" IS NULL;
