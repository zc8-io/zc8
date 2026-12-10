-- D86: every device is also an item in Inventory (for now: all of them). An item's number belongs to the
-- item from the day it's received, independent of being registered as a device or installed; numbering "auto" =
-- zc8 gives it one, "external" = it stays empty ("to be labeled") until the org's own label is typed or scanned.
ALTER TABLE "inventory"."items" ALTER COLUMN "code" DROP NOT NULL;
--> statement-breakpoint
-- the next automatic number of an org (prefix + zero-padded sequence, skipping numbers already used), or null
-- when the org's numbers come from its own asset system
CREATE OR REPLACE FUNCTION "inventory"."zc8_next_code"(org uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, inventory AS $$
DECLARE s record; c text;
BEGIN
  INSERT INTO inventory.settings (organization_id) VALUES (org) ON CONFLICT DO NOTHING;
  IF (SELECT numbering FROM inventory.settings WHERE organization_id = org) = 'external' THEN
    RETURN NULL;
  END IF;
  FOR i IN 1..1000 LOOP
    UPDATE inventory.settings SET next_seq = next_seq + 1, updated_at = now() WHERE organization_id = org
      RETURNING code_prefix, code_digits, next_seq - 1 AS seq INTO s;
    c := s.code_prefix || lpad(s.seq::text, greatest(s.code_digits, length(s.seq::text)), '0');
    IF NOT EXISTS (SELECT 1 FROM inventory.items WHERE organization_id = org AND code = c) THEN
      RETURN c;
    END IF;
  END LOOP;
  RAISE EXCEPTION 'no free inventory number for org %', org;
END $$;
--> statement-breakpoint
-- a device's item: created with the device; its "installed on" and status follow the device's mount
CREATE OR REPLACE FUNCTION "inventory"."zc8_device_item"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, inventory, public AS $$
DECLARE
  who uuid := nullif(current_setting('zc8.install_by', true), '')::uuid;
  why text := nullif(current_setting('zc8.install_note', true), '');
  it record;
  st text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM inventory.items WHERE device_id = NEW.id) THEN RETURN NEW; END IF;
    st := CASE WHEN NEW.asset_id IS NULL THEN 'in_stock' ELSE 'installed' END;
    INSERT INTO inventory.items (organization_id, team_id, code, name, category, serial_number, status, device_id, asset_id, created_by)
    VALUES (NEW.organization_id, NEW.team_id, inventory.zc8_next_code(NEW.organization_id),
            upper(NEW.device_model) || coalesce(' · ' || coalesce(NEW.serial_number, NEW.dev_eui, NEW.mac_address, NEW.gateway_id), ''),
            'device', NEW.serial_number, st, NEW.id, NEW.asset_id, who)
    RETURNING id INTO it;
    INSERT INTO inventory.movements (organization_id, item_id, kind, to_status, note, by_user_id)
    VALUES (NEW.organization_id, it.id, 'created', st, 'from its registry device', who);
    RETURN NEW;
  END IF;
  IF NEW.asset_id IS NOT DISTINCT FROM OLD.asset_id THEN RETURN NEW; END IF;
  FOR it IN SELECT id, status FROM inventory.items WHERE device_id = NEW.id LOOP
    st := CASE WHEN NEW.asset_id IS NOT NULL THEN 'installed' WHEN it.status = 'installed' THEN 'in_stock' ELSE it.status END;
    UPDATE inventory.items SET asset_id = NEW.asset_id, status = st, updated_at = now() WHERE id = it.id;
    INSERT INTO inventory.movements (organization_id, item_id, kind, from_status, to_status, note, by_user_id)
    VALUES (NEW.organization_id, it.id, 'install', it.status, st,
            coalesce(why, CASE WHEN NEW.asset_id IS NULL THEN 'removed from its asset' ELSE 'installed with its device' END), who);
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "devices_inventory_item" AFTER INSERT OR UPDATE OF "asset_id" ON "public"."devices"
  FOR EACH ROW EXECUTE FUNCTION "inventory"."zc8_device_item"();
--> statement-breakpoint
-- every existing device gets its item (numbered per the org's numbering)
INSERT INTO "inventory"."items" ("organization_id", "team_id", "code", "name", "category", "serial_number", "status", "device_id", "asset_id")
SELECT d."organization_id", d."team_id", "inventory"."zc8_next_code"(d."organization_id"),
       upper(d."device_model") || coalesce(' · ' || coalesce(d."serial_number", d."dev_eui", d."mac_address", d."gateway_id"), ''),
       'device', d."serial_number", CASE WHEN d."asset_id" IS NULL THEN 'in_stock' ELSE 'installed' END, d."id", d."asset_id"
FROM "public"."devices" d
WHERE NOT EXISTS (SELECT 1 FROM "inventory"."items" i WHERE i."device_id" = d."id")
ORDER BY d."created_at";
--> statement-breakpoint
INSERT INTO "inventory"."movements" ("organization_id", "item_id", "kind", "to_status", "note")
SELECT i."organization_id", i."id", 'created', i."status", 'from its registry device (D86 backfill)'
FROM "inventory"."items" i
WHERE i."device_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "inventory"."movements" m WHERE m."item_id" = i."id");
