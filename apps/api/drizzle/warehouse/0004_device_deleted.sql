-- D86: deleting a device leaves its item (company property) in Inventory, unlinked: back in stock if it was
-- installed, with a movement saying why. Only device_id is nulled (PostgreSQL 15+ column list), never the org.
ALTER TABLE "inventory"."items" DROP CONSTRAINT IF EXISTS "warehouse_items_device_same_org_fk";
--> statement-breakpoint
ALTER TABLE "inventory"."items" ADD CONSTRAINT "warehouse_items_device_same_org_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE SET NULL ("device_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "inventory"."zc8_device_item_deleted"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, inventory, public AS $$
DECLARE it record; st text;
BEGIN
  FOR it IN SELECT id, status FROM inventory.items WHERE device_id = OLD.id LOOP
    st := CASE WHEN it.status = 'installed' THEN 'in_stock' ELSE it.status END;
    UPDATE inventory.items SET asset_id = NULL, status = st, updated_at = now() WHERE id = it.id;
    INSERT INTO inventory.movements (organization_id, item_id, kind, from_status, to_status, note, by_user_id)
    VALUES (OLD.organization_id, it.id, 'edit', it.status, st, 'its registry device was deleted',
            nullif(current_setting('zc8.install_by', true), '')::uuid);
  END LOOP;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER "devices_inventory_item_deleted" BEFORE DELETE ON "public"."devices"
  FOR EACH ROW EXECUTE FUNCTION "inventory"."zc8_device_item_deleted"();
