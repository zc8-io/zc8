CREATE SCHEMA "drones";
--> statement-breakpoint
CREATE TABLE "drones"."aircraft" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"name" text NOT NULL,
	"model" text DEFAULT 'dji_m4t' NOT NULL,
	"aircraft_sn" text,
	"rc_sn" text,
	"registry_device_id" uuid,
	"mqtt_token_sha256" text,
	"mqtt_token_created_at" timestamp with time zone,
	"pair_code" text,
	"pair_code_expires_at" timestamp with time zone,
	"online_at" timestamp with time zone,
	"last_position" jsonb,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drones_aircraft_sn_key" UNIQUE("organization_id","aircraft_sn"),
	CONSTRAINT "drones_aircraft_pair_code_key" UNIQUE("pair_code")
);
--> statement-breakpoint
CREATE TABLE "drones"."flights" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"aircraft_id" uuid NOT NULL,
	"status" text DEFAULT 'flying' NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"track" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"distance_m" double precision,
	"max_elevation_m" double precision,
	"battery_start" double precision,
	"battery_end" double precision,
	"home_lat" double precision,
	"home_lng" double precision,
	"route_id" uuid,
	"authorization" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"notes" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "drones"."routes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"name" text NOT NULL,
	"model" text DEFAULT 'dji_m4t' NOT NULL,
	"height_m" double precision DEFAULT 60 NOT NULL,
	"speed_ms" double precision DEFAULT 8 NOT NULL,
	"finish" text DEFAULT 'goHome' NOT NULL,
	"waypoints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "drones"."aircraft" ADD CONSTRAINT "aircraft_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."aircraft" ADD CONSTRAINT "aircraft_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."aircraft" ADD CONSTRAINT "aircraft_registry_device_id_devices_id_fk" FOREIGN KEY ("registry_device_id") REFERENCES "public"."devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."aircraft" ADD CONSTRAINT "drones_aircraft_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."flights" ADD CONSTRAINT "flights_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."flights" ADD CONSTRAINT "flights_aircraft_id_aircraft_id_fk" FOREIGN KEY ("aircraft_id") REFERENCES "drones"."aircraft"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."flights" ADD CONSTRAINT "flights_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."routes" ADD CONSTRAINT "routes_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."routes" ADD CONSTRAINT "routes_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drones"."routes" ADD CONSTRAINT "routes_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "drones_aircraft_org_idx" ON "drones"."aircraft" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "drones_flights_aircraft_idx" ON "drones"."flights" USING btree ("aircraft_id","started_at");--> statement-breakpoint
CREATE INDEX "drones_routes_org_idx" ON "drones"."routes" USING btree ("organization_id");