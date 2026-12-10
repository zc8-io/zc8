CREATE SCHEMA "rollups";
--> statement-breakpoint
CREATE TABLE "rollups"."device_days" (
	"organization_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"sensor_type" text NOT NULL,
	"day" date NOT NULL,
	"delta" double precision,
	"q15" "bytea",
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revised_at" timestamp with time zone,
	CONSTRAINT "device_days_pkey" PRIMARY KEY("organization_id","device_id","sensor_type","day")
);
--> statement-breakpoint
ALTER TABLE "rollups"."device_days" ADD CONSTRAINT "device_days_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rollups"."device_days" ADD CONSTRAINT "device_days_device_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_days_revised_idx" ON "rollups"."device_days" USING btree ("organization_id","revised_at");