-- D60: EV charging. Chargers are registry devices (their readings go through the parser like any
-- meter); this schema holds what OCPP adds: the charger's OCPP identity and login, connector status,
-- charging sessions with their cost, RFID / app id tags, and prices per kWh.
CREATE SCHEMA IF NOT EXISTS "ev";
--> statement-breakpoint
CREATE SEQUENCE "ev"."transaction_seq" START 1;
--> statement-breakpoint
CREATE TABLE "ev"."chargers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
	"registry_device_id" uuid NOT NULL REFERENCES "public"."devices"("id") ON DELETE CASCADE,
	"name" text NOT NULL,
	"charge_point_id" text NOT NULL,
	"password_sha256" text,
	"password_created_at" timestamp with time zone,
	"vendor" text,
	"model" text,
	"serial_number" text,
	"firmware" text,
	"connected_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"last_boot_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ev_chargers_cpid_key" UNIQUE ("charge_point_id"),
	CONSTRAINT "ev_chargers_device_key" UNIQUE ("registry_device_id"),
	CONSTRAINT "ev_chargers_org_id_key" UNIQUE ("organization_id", "id"),
	CONSTRAINT "ev_chargers_device_same_org_fk" FOREIGN KEY ("organization_id", "registry_device_id") REFERENCES "public"."devices"("organization_id", "id")
);
--> statement-breakpoint
CREATE TABLE "ev"."connectors" (
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
	"charger_id" uuid NOT NULL REFERENCES "ev"."chargers"("id") ON DELETE CASCADE,
	"connector_id" integer NOT NULL,
	"status" text NOT NULL,
	"error_code" text,
	"info" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ev_connectors_pkey" PRIMARY KEY ("charger_id", "connector_id")
);
--> statement-breakpoint
CREATE TABLE "ev"."id_tags" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
	"id_tag" text NOT NULL,
	"user_id" uuid REFERENCES "auth"."user"("id") ON DELETE CASCADE,
	"kind" text DEFAULT 'rfid' NOT NULL,
	"label" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ev_id_tags_org_tag_key" UNIQUE ("organization_id", "id_tag"),
	CONSTRAINT "ev_id_tags_kind_check" CHECK ("kind" IN ('app', 'rfid'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ev_id_tags_app_user_idx" ON "ev"."id_tags" ("organization_id", "user_id") WHERE "kind" = 'app';
--> statement-breakpoint
CREATE TABLE "ev"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
	"charger_id" uuid NOT NULL REFERENCES "ev"."chargers"("id") ON DELETE CASCADE,
	"connector_id" integer NOT NULL,
	"transaction_id" integer NOT NULL,
	"id_tag" text NOT NULL,
	"user_id" uuid REFERENCES "auth"."user"("id") ON DELETE SET NULL,
	"authorized" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"stopped_at" timestamp with time zone,
	"meter_start_wh" double precision NOT NULL,
	"meter_stop_wh" double precision,
	"last_meter_wh" double precision,
	"last_power_w" double precision,
	"last_meter_at" timestamp with time zone,
	"energy_wh" double precision DEFAULT 0 NOT NULL,
	"price_per_kwh" numeric(12, 4),
	"currency" text DEFAULT 'BRL' NOT NULL,
	"cost" numeric(14, 4),
	"stop_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ev_sessions_tx_key" UNIQUE ("charger_id", "transaction_id"),
	CONSTRAINT "ev_sessions_status_check" CHECK ("status" IN ('active', 'completed'))
);
--> statement-breakpoint
CREATE INDEX "ev_sessions_org_started_idx" ON "ev"."sessions" ("organization_id", "started_at");
--> statement-breakpoint
CREATE INDEX "ev_sessions_user_idx" ON "ev"."sessions" ("user_id", "started_at");
--> statement-breakpoint
CREATE TABLE "ev"."tariffs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE CASCADE,
	"scope" text NOT NULL,
	"target_id" uuid,
	"price_per_kwh" numeric(12, 4) NOT NULL,
	"currency" text DEFAULT 'BRL' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ev_tariffs_scope_check" CHECK ("scope" IN ('org', 'group', 'charger')),
	CONSTRAINT "ev_tariffs_target_check" CHECK (("scope" = 'org') = ("target_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ev_tariffs_target_idx" ON "ev"."tariffs" ("organization_id", "scope", coalesce("target_id", '00000000-0000-0000-0000-000000000000'::uuid));
