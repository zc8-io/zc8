-- D88: one way in. A virtual device (model kind "virtual": computed, no hardware) gets no item; a device's item
-- takes its maker and model from the catalog (shown read-only in Inventory); existing device items get them too.
CREATE OR REPLACE FUNCTION "inventory"."zc8_device_item"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, inventory, public AS $$
DECLARE
  who uuid := nullif(current_setting('zc8.install_by', true), '')::uuid;
  why text := nullif(current_setting('zc8.install_note', true), '');
  it record;
  st text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- a virtual device (computed, no hardware) has nothing to own
    IF NEW.kind = 'virtual' THEN RETURN NEW; END IF;
    IF EXISTS (SELECT 1 FROM inventory.items WHERE device_id = NEW.id) THEN RETURN NEW; END IF;
    st := CASE WHEN NEW.asset_id IS NULL THEN 'in_stock' ELSE 'installed' END;
    -- maker and model from the catalog (D88: a device's item shows them, read-only)
    INSERT INTO inventory.items (organization_id, team_id, code, name, category, manufacturer, model, serial_number, status, device_id, asset_id, created_by)
    SELECT NEW.organization_id, NEW.team_id, inventory.zc8_next_code(NEW.organization_id),
           upper(NEW.device_model) || coalesce(' · ' || coalesce(NEW.serial_number, NEW.dev_eui, NEW.mac_address, NEW.gateway_id), ''),
           'device', v.name, m.name, NEW.serial_number, st, NEW.id, NEW.asset_id, who
    FROM public.device_models m LEFT JOIN public.device_vendors v ON v.id = m.vendor_id
    WHERE m.code = NEW.device_model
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
UPDATE "inventory"."items" i SET "manufacturer" = v."name", "model" = m."name", "updated_at" = now()
FROM "public"."devices" d
JOIN "public"."device_models" m ON m."code" = d."device_model"
LEFT JOIN "public"."device_vendors" v ON v."id" = m."vendor_id"
WHERE i."device_id" = d."id" AND (i."manufacturer" IS DISTINCT FROM v."name" OR i."model" IS DISTINCT FROM m."name");
