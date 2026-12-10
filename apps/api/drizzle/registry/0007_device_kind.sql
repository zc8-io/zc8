ALTER TABLE "device_models" ADD COLUMN "kind" text DEFAULT 'end_device' NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "kind" text DEFAULT 'end_device' NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "gateway_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "devices_org_gateway_id_key" ON "devices" USING btree ("organization_id","gateway_id") WHERE gateway_id is not null;