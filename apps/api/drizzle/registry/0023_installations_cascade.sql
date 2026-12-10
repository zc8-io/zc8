-- D86: a deleted device takes its installation history with it (the same-org check must not block that).
ALTER TABLE "public"."device_installations" DROP CONSTRAINT IF EXISTS "device_installations_device_same_org_fk";
--> statement-breakpoint
ALTER TABLE "public"."device_installations" ADD CONSTRAINT "device_installations_device_same_org_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE cascade;
