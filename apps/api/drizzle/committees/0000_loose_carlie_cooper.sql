CREATE SCHEMA "committees";
--> statement-breakpoint
CREATE TABLE "committees"."committee_event_attendees" (
	"event_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"signed_at" timestamp with time zone,
	CONSTRAINT "committee_event_attendees_pkey" PRIMARY KEY("event_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "committees"."committee_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"committee_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"title" jsonb NOT NULL,
	"description" jsonb,
	"scheduled_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"event_notes" text,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "committees"."committee_members" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"committee_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text NOT NULL,
	"representation" text NOT NULL,
	"mandate_start_date" date NOT NULL,
	"mandate_end_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "committees"."workplace_committees" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"category" text NOT NULL,
	"type_code" text NOT NULL,
	"display_name" jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "committees"."committee_event_attendees" ADD CONSTRAINT "committee_event_attendees_event_id_committee_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "committees"."committee_events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_event_attendees" ADD CONSTRAINT "committee_event_attendees_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_events" ADD CONSTRAINT "committee_events_committee_id_workplace_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "committees"."workplace_committees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_members" ADD CONSTRAINT "committee_members_committee_id_workplace_committees_id_fk" FOREIGN KEY ("committee_id") REFERENCES "committees"."workplace_committees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."committee_members" ADD CONSTRAINT "committee_members_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."workplace_committees" ADD CONSTRAINT "workplace_committees_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "committees"."workplace_committees" ADD CONSTRAINT "workplace_committees_team_id_projects_id_fk" FOREIGN KEY ("team_id") REFERENCES "projects"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "committee_event_attendees_user_idx" ON "committees"."committee_event_attendees" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "committee_events_committee_idx" ON "committees"."committee_events" USING btree ("committee_id");--> statement-breakpoint
CREATE INDEX "committee_members_committee_idx" ON "committees"."committee_members" USING btree ("committee_id");--> statement-breakpoint
CREATE INDEX "committee_members_user_idx" ON "committees"."committee_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "workplace_committees_org_category_idx" ON "committees"."workplace_committees" USING btree ("organization_id","category");