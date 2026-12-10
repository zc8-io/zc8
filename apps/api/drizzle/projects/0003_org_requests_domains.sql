CREATE TABLE "projects"."org_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"requested_by" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"segment" text NOT NULL,
	"message" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_org_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects"."org_domains" ADD COLUMN "verification_token" text;--> statement-breakpoint
ALTER TABLE "projects"."org_domains" ADD COLUMN "last_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects"."org_domains" ADD COLUMN "last_check_error" text;--> statement-breakpoint
ALTER TABLE "projects"."org_requests" ADD CONSTRAINT "org_requests_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."org_requests" ADD CONSTRAINT "org_requests_decided_by_user_id_fk" FOREIGN KEY ("decided_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects"."org_requests" ADD CONSTRAINT "org_requests_created_org_id_organization_id_fk" FOREIGN KEY ("created_org_id") REFERENCES "auth"."organization"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "org_requests_pending_slug" ON "projects"."org_requests" USING btree ("slug") WHERE status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "org_requests_pending_user" ON "projects"."org_requests" USING btree ("requested_by") WHERE status = 'pending';