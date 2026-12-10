-- D86 wording: an inventory record is an *item* ("unit" is kept for SI units). Installs that ran 0003/0004 before the
-- rename get the new names; fresh installs already have them (no-op).
DO $$
BEGIN
  IF to_regprocedure('inventory.zc8_device_unit()') IS NOT NULL THEN ALTER FUNCTION inventory.zc8_device_unit() RENAME TO zc8_device_item; END IF;
  IF to_regprocedure('inventory.zc8_device_unit_deleted()') IS NOT NULL THEN ALTER FUNCTION inventory.zc8_device_unit_deleted() RENAME TO zc8_device_item_deleted; END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'devices_inventory_unit') THEN ALTER TRIGGER devices_inventory_unit ON public.devices RENAME TO devices_inventory_item; END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'devices_inventory_unit_deleted') THEN ALTER TRIGGER devices_inventory_unit_deleted ON public.devices RENAME TO devices_inventory_item_deleted; END IF;
END $$;
