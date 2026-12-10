-- D79 step 1: InfluxDB 3 instances zc8 manages (list/create/delete databases) and what it knows about
-- their databases. Owner-only (scripts/apply-rls.ts): the admin tokens never reach the tenant role.
CREATE TABLE "transport"."influx_instances" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"name" text NOT NULL,
	"flavor" text DEFAULT 'core' NOT NULL,
	"url" text NOT NULL,
	"token" text,
	"manage" boolean DEFAULT true NOT NULL,
	"checked_at" timestamp with time zone,
	"ok" boolean,
	"version" text,
	"error" text,
	"created_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "influx_instances_org_idx" ON "transport"."influx_instances" ("organization_id");
--> statement-breakpoint
CREATE TABLE "transport"."influx_databases" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"instance_id" uuid NOT NULL REFERENCES "transport"."influx_instances"("id") ON DELETE cascade,
	"name" text NOT NULL,
	"data_class" text,
	"role" text,
	"organization_id" uuid REFERENCES "auth"."organization"("id") ON DELETE set null,
	"created_by_zc8" boolean DEFAULT false NOT NULL,
	"created_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "influx_databases_instance_name_key" UNIQUE("instance_id","name")
);
