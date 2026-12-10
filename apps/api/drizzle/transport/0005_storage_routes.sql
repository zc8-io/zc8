-- D79 step 4: storage routes -- the home (read, later write) of an org's or team's data of one class, from
-- valid_from on (append-only). service_id null = the install's default source (read-only legacy).
CREATE TABLE "transport"."storage_routes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"team_id" uuid,
	"data_class" text NOT NULL,
	"service_id" uuid,
	"valid_from" timestamp with time zone DEFAULT now() NOT NULL,
	"note" text,
	"created_by" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_routes_team_same_org_fk" FOREIGN KEY ("organization_id", "team_id") REFERENCES "auth"."team"("organization_id", "id") ON DELETE cascade,
	CONSTRAINT "storage_routes_service_same_org_fk" FOREIGN KEY ("organization_id", "service_id") REFERENCES "transport"."services"("organization_id", "id") ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX "storage_routes_org_idx" ON "transport"."storage_routes" ("organization_id", "data_class");
--> statement-breakpoint
CREATE UNIQUE INDEX "storage_routes_one_per_instant" ON "transport"."storage_routes" ("organization_id", "team_id", "data_class", "valid_from") NULLS NOT DISTINCT;
