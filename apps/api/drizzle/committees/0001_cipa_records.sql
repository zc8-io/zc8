CREATE TABLE "committees"."committee_incidents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"committee_id" uuid NOT NULL,
	"system" text NOT NULL,
	"year" integer NOT NULL,
	"month" integer NOT NULL,
	"day" integer NOT NULL,
	"severity" text NOT NULL,
	"type" text,
	"category" text,
	"description" text DEFAULT '' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"legacy_cipa_id" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "committee_incidents_legacy_cipa_id_unique" UNIQUE("legacy_cipa_id")
);--> statement-breakpoint
CREATE TABLE "committees"."committee_public_categories" (
	"organization_id" uuid NOT NULL,
	"committee_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"sort_order" integer NOT NULL,
	CONSTRAINT "committee_public_categories_pkey" PRIMARY KEY("committee_id","key")
);--> statement-breakpoint
CREATE TABLE "committees"."committee_work_kpis" (
	"organization_id" uuid NOT NULL,
	"committee_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"month" integer NOT NULL,
	"man_hours" integer DEFAULT 0 NOT NULL,
	"lost_days" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "committee_work_kpis_pkey" PRIMARY KEY("committee_id","year","month")
);--> statement-breakpoint
-- HAND-REORDERED: the composite same-org FKs below reference this constraint.
ALTER TABLE "committees"."workplace_committees" ADD CONSTRAINT "workplace_committees_org_id_key" UNIQUE("organization_id","id");--> statement-breakpoint
ALTER TABLE "committees"."committee_incidents" ADD CONSTRAINT "committee_incidents_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_incidents" ADD CONSTRAINT "committee_incidents_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_incidents" ADD CONSTRAINT "committee_incidents_committee_same_org_fk" FOREIGN KEY ("organization_id","committee_id") REFERENCES "committees"."workplace_committees"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_public_categories" ADD CONSTRAINT "committee_public_categories_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_public_categories" ADD CONSTRAINT "committee_public_categories_committee_same_org_fk" FOREIGN KEY ("organization_id","committee_id") REFERENCES "committees"."workplace_committees"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_work_kpis" ADD CONSTRAINT "committee_work_kpis_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_work_kpis" ADD CONSTRAINT "committee_work_kpis_committee_same_org_fk" FOREIGN KEY ("organization_id","committee_id") REFERENCES "committees"."workplace_committees"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "committee_incidents_lookup_idx" ON "committees"."committee_incidents" USING btree ("committee_id","system","year","month");
