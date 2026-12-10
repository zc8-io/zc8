CREATE TABLE "sensor_types" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"unit" text,
	"value_type" text,
	"description" text,
	"in_decoders" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sensor_types_code_unique" UNIQUE("code")
);
--> statement-breakpoint
-- HAND-EDITED: register every sensor_type already in use before the FKs below are added, so this
-- migration succeeds on a database with data. scripts/sync-sensor-types.ts then loads the full
-- go-parse vocabulary (and flags anything here that decoders no longer emit).
INSERT INTO "sensor_types" ("code")
SELECT "sensor_type" FROM "sensors"
UNION SELECT "sensor_type" FROM "device_model_sensors"
UNION SELECT "sensor_type" FROM "device_group_sensor_types"
ON CONFLICT ("code") DO NOTHING;--> statement-breakpoint
ALTER TABLE "device_group_sensor_types" ADD CONSTRAINT "device_group_sensor_types_sensor_type_sensor_types_code_fk" FOREIGN KEY ("sensor_type") REFERENCES "public"."sensor_types"("code") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "device_model_sensors" ADD CONSTRAINT "device_model_sensors_sensor_type_sensor_types_code_fk" FOREIGN KEY ("sensor_type") REFERENCES "public"."sensor_types"("code") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "sensors" ADD CONSTRAINT "sensors_sensor_type_sensor_types_code_fk" FOREIGN KEY ("sensor_type") REFERENCES "public"."sensor_types"("code") ON DELETE no action ON UPDATE cascade;