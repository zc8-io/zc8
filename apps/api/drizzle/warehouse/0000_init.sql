CREATE SCHEMA "warehouse";
--> statement-breakpoint
CREATE TABLE "warehouse"."items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"category" text,
	"manufacturer" text,
	"model" text,
	"serial_number" text,
	"rfid_epc" text,
	"status" text DEFAULT 'in_stock' NOT NULL,
	"location_id" uuid,
	"holder_user_id" uuid,
	"holder_name" text,
	"due_at" timestamp with time zone,
	"device_id" uuid,
	"asset_id" uuid,
	"acquired_at" date,
	"value" numeric(14, 2),
	"notes" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "warehouse"."locations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"parent_id" uuid,
	"kind" text DEFAULT 'room' NOT NULL,
	"name" text NOT NULL,
	"code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "warehouse_locations_org_id_key" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "warehouse"."movements" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"from_location_id" uuid,
	"to_location_id" uuid,
	"holder_user_id" uuid,
	"holder_name" text,
	"due_at" timestamp with time zone,
	"note" text,
	"by_user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "warehouse"."settings" (
	"organization_id" uuid NOT NULL,
	"code_prefix" text DEFAULT '' NOT NULL,
	"code_digits" integer DEFAULT 6 NOT NULL,
	"next_seq" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "warehouse_settings_pkey" PRIMARY KEY("organization_id")
);
--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "items_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "items_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "items_holder_user_id_user_id_fk" FOREIGN KEY ("holder_user_id") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "items_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "warehouse_items_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "warehouse_items_location_same_org_fk" FOREIGN KEY ("organization_id","location_id") REFERENCES "warehouse"."locations"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "warehouse_items_device_same_org_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."items" ADD CONSTRAINT "warehouse_items_asset_same_org_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."locations" ADD CONSTRAINT "locations_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."locations" ADD CONSTRAINT "locations_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."locations" ADD CONSTRAINT "warehouse_locations_parent_same_org_fk" FOREIGN KEY ("organization_id","parent_id") REFERENCES "warehouse"."locations"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."locations" ADD CONSTRAINT "warehouse_locations_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."movements" ADD CONSTRAINT "movements_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."movements" ADD CONSTRAINT "movements_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "warehouse"."items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."movements" ADD CONSTRAINT "movements_from_location_id_locations_id_fk" FOREIGN KEY ("from_location_id") REFERENCES "warehouse"."locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."movements" ADD CONSTRAINT "movements_to_location_id_locations_id_fk" FOREIGN KEY ("to_location_id") REFERENCES "warehouse"."locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."movements" ADD CONSTRAINT "movements_holder_user_id_user_id_fk" FOREIGN KEY ("holder_user_id") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."movements" ADD CONSTRAINT "movements_by_user_id_user_id_fk" FOREIGN KEY ("by_user_id") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouse"."settings" ADD CONSTRAINT "settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "warehouse_items_code_key" ON "warehouse"."items" USING btree ("organization_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "warehouse_items_rfid_key" ON "warehouse"."items" USING btree ("organization_id","rfid_epc");--> statement-breakpoint
CREATE UNIQUE INDEX "warehouse_items_device_key" ON "warehouse"."items" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "warehouse_items_serial_idx" ON "warehouse"."items" USING btree ("organization_id","serial_number");--> statement-breakpoint
CREATE INDEX "warehouse_items_team_idx" ON "warehouse"."items" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "warehouse_items_location_idx" ON "warehouse"."items" USING btree ("location_id");--> statement-breakpoint
CREATE INDEX "warehouse_items_holder_idx" ON "warehouse"."items" USING btree ("holder_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "warehouse_locations_code_key" ON "warehouse"."locations" USING btree ("organization_id","code");--> statement-breakpoint
CREATE INDEX "warehouse_locations_parent_idx" ON "warehouse"."locations" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "warehouse_movements_item_idx" ON "warehouse"."movements" USING btree ("item_id","at");