CREATE TABLE "buildings"."bookings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"title" text NOT NULL,
	"notes" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"series_id" uuid,
	"booked_by" uuid,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "buildings"."computers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"name" text NOT NULL,
	"hostname" text,
	"os" text,
	"notes" text,
	"token_hash" text,
	"seen_at" timestamp with time zone,
	"in_use" boolean,
	"in_use_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "computers_org_id_key" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "buildings"."managers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"role" text NOT NULL,
	"scope_id" uuid,
	CONSTRAINT "managers_team_scope_key" UNIQUE NULLS NOT DISTINCT("team_id","scope_id")
);
--> statement-breakpoint
CREATE TABLE "buildings"."software" (
	"computer_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"version" text,
	"publisher" text,
	"source" text DEFAULT 'manual' NOT NULL,
	CONSTRAINT "software_pkey" PRIMARY KEY("computer_id","name")
);
--> statement-breakpoint
ALTER TABLE "buildings"."spaces" ADD COLUMN "booking" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "buildings"."bookings" ADD CONSTRAINT "bookings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."bookings" ADD CONSTRAINT "bookings_booked_by_user_id_fk" FOREIGN KEY ("booked_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."bookings" ADD CONSTRAINT "bookings_decided_by_user_id_fk" FOREIGN KEY ("decided_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."bookings" ADD CONSTRAINT "bookings_space_same_org_fk" FOREIGN KEY ("organization_id","space_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."computers" ADD CONSTRAINT "computers_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."computers" ADD CONSTRAINT "computers_space_same_org_fk" FOREIGN KEY ("organization_id","space_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."managers" ADD CONSTRAINT "managers_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."managers" ADD CONSTRAINT "managers_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."managers" ADD CONSTRAINT "managers_scope_same_org_fk" FOREIGN KEY ("organization_id","scope_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."software" ADD CONSTRAINT "software_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings"."software" ADD CONSTRAINT "software_computer_same_org_fk" FOREIGN KEY ("organization_id","computer_id") REFERENCES "buildings"."computers"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bookings_space_time_idx" ON "buildings"."bookings" USING btree ("space_id","starts_at");--> statement-breakpoint
CREATE INDEX "bookings_org_time_idx" ON "buildings"."bookings" USING btree ("organization_id","starts_at");--> statement-breakpoint
CREATE INDEX "bookings_series_idx" ON "buildings"."bookings" USING btree ("series_id");--> statement-breakpoint
CREATE INDEX "computers_space_idx" ON "buildings"."computers" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "managers_org_idx" ON "buildings"."managers" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "software_org_idx" ON "buildings"."software" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "buildings"."bookings" ADD CONSTRAINT "bookings_time_check" CHECK ("ends_at" > "starts_at");--> statement-breakpoint
-- Rooms people already teach or meet in take requests from day one; everything else stays off.
UPDATE "buildings"."spaces" SET "booking" = 'approval' WHERE "use" IN ('classroom', 'lab', 'meeting', 'auditorium');
