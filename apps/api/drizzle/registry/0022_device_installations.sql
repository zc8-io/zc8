-- D86: where a device has been installed, and what an asset was measured by -- time ranges, never overwritten.
-- devices.asset_id stays the current mount (what every reader uses); this table is its history, kept by the
-- trigger below on EVERY change of devices.asset_id, whichever route made it (Devices, Buildings, Manufacturing,
-- LoRaWAN, video, EV, drones, a site's apply). An install made through the installation API also records who and
-- why: it sets zc8.install_by / zc8.install_note for its transaction (set_config(..., true)).
CREATE TABLE "public"."device_installations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	-- null once the asset is deleted; asset_name keeps what it was called
	"asset_id" uuid,
	"asset_name" text,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"installed_by" uuid,
	"removed_by" uuid,
	"note" text,
	"removal_note" text,
	CONSTRAINT "device_installations_range" CHECK ("removed_at" IS NULL OR "removed_at" >= "installed_at")
);
--> statement-breakpoint
ALTER TABLE "public"."device_installations" ADD CONSTRAINT "device_installations_org_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."device_installations" ADD CONSTRAINT "device_installations_device_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "public"."device_installations" ADD CONSTRAINT "device_installations_asset_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."device_installations" ADD CONSTRAINT "device_installations_installed_by_fk" FOREIGN KEY ("installed_by") REFERENCES "auth"."user"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."device_installations" ADD CONSTRAINT "device_installations_removed_by_fk" FOREIGN KEY ("removed_by") REFERENCES "auth"."user"("id") ON DELETE set null;
--> statement-breakpoint
ALTER TABLE "public"."device_installations" ADD CONSTRAINT "device_installations_device_same_org_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "device_installations_open_key" ON "public"."device_installations" ("device_id") WHERE "removed_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "device_installations_device_idx" ON "public"."device_installations" ("device_id", "installed_at");
--> statement-breakpoint
CREATE INDEX "device_installations_asset_idx" ON "public"."device_installations" ("asset_id", "installed_at");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."zc8_device_installation"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  who uuid := nullif(current_setting('zc8.install_by', true), '')::uuid;
  why text := nullif(current_setting('zc8.install_note', true), '');
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.asset_id IS NOT DISTINCT FROM OLD.asset_id THEN
    RETURN NEW;
  END IF;
  -- close the open installation (the device left that asset)
  UPDATE public.device_installations SET removed_at = now(), removed_by = who, removal_note = why
   WHERE device_id = NEW.id AND removed_at IS NULL;
  -- open the new one
  IF NEW.asset_id IS NOT NULL THEN
    INSERT INTO public.device_installations (organization_id, device_id, asset_id, asset_name, installed_by, note)
    SELECT NEW.organization_id, NEW.id, NEW.asset_id, a.asset_name, who, why FROM public.assets a WHERE a.id = NEW.asset_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "devices_installation_history" AFTER INSERT OR UPDATE OF "asset_id" ON "public"."devices"
  FOR EACH ROW EXECUTE FUNCTION "public"."zc8_device_installation"();
--> statement-breakpoint
-- History starts now: every device already mounted gets its open installation, dated when the device was created
-- (the real install date wasn't recorded before).
INSERT INTO "public"."device_installations" ("organization_id", "device_id", "asset_id", "asset_name", "installed_at", "note")
SELECT d."organization_id", d."id", d."asset_id", a."asset_name", d."created_at", 'mounted before installation history began'
FROM "public"."devices" d JOIN "public"."assets" a ON a."id" = d."asset_id"
WHERE NOT EXISTS (SELECT 1 FROM "public"."device_installations" i WHERE i."device_id" = d."id" AND i."removed_at" IS NULL);
