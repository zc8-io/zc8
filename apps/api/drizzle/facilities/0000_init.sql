CREATE SCHEMA "facilities";
--> statement-breakpoint
CREATE TABLE "facilities"."events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"work_order_id" uuid,
	"kind" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"note" text,
	"user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facilities"."photos" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"work_order_id" uuid,
	"stage" text DEFAULT 'report' NOT NULL,
	"data" "bytea" NOT NULL,
	"mime" text NOT NULL,
	"bytes" integer NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facilities"."requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"category" text DEFAULT 'other' NOT NULL,
	"priority" text DEFAULT 'medium' NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"lat" double precision,
	"lng" double precision,
	"asset_id" uuid,
	"location_text" text,
	"requester_id" uuid,
	"team_id" uuid,
	"duplicate_of" uuid,
	"respond_by" timestamp with time zone,
	"resolve_by" timestamp with time zone,
	"responded_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"rating" smallint,
	"feedback" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facilities_requests_org_id_key" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "facilities"."settings" (
	"organization_id" uuid NOT NULL,
	"request_prefix" text DEFAULT 'SR-' NOT NULL,
	"next_request" integer DEFAULT 1 NOT NULL,
	"work_order_prefix" text DEFAULT 'WO-' NOT NULL,
	"next_work_order" integer DEFAULT 1 NOT NULL,
	"resolved_visible_hours" integer DEFAULT 72 NOT NULL,
	"sla" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facilities_settings_pkey" PRIMARY KEY("organization_id")
);
--> statement-breakpoint
CREATE TABLE "facilities"."work_orders" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"instructions" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"priority" text DEFAULT 'medium' NOT NULL,
	"assignee_id" uuid,
	"scheduled_for" timestamp with time zone,
	"due_at" timestamp with time zone,
	"hold_reason" text,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"resolution" text,
	"cause" text,
	"labor_minutes" integer,
	"parts" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "facilities"."events" ADD CONSTRAINT "events_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."events" ADD CONSTRAINT "events_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "facilities"."work_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."events" ADD CONSTRAINT "events_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."events" ADD CONSTRAINT "facilities_events_request_same_org_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "facilities"."requests"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."photos" ADD CONSTRAINT "photos_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."photos" ADD CONSTRAINT "photos_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "facilities"."work_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."photos" ADD CONSTRAINT "photos_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."photos" ADD CONSTRAINT "facilities_photos_request_same_org_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "facilities"."requests"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "requests_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "requests_requester_id_user_id_fk" FOREIGN KEY ("requester_id") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "requests_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "facilities_requests_asset_same_org_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE SET NULL ("asset_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "facilities_requests_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "facilities_requests_duplicate_same_org_fk" FOREIGN KEY ("organization_id","duplicate_of") REFERENCES "facilities"."requests"("organization_id","id") ON DELETE SET NULL ("duplicate_of") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."settings" ADD CONSTRAINT "settings_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."work_orders" ADD CONSTRAINT "work_orders_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."work_orders" ADD CONSTRAINT "work_orders_assignee_id_user_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."work_orders" ADD CONSTRAINT "work_orders_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facilities"."work_orders" ADD CONSTRAINT "facilities_work_orders_request_same_org_fk" FOREIGN KEY ("organization_id","request_id") REFERENCES "facilities"."requests"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "facilities_events_request_idx" ON "facilities"."events" USING btree ("request_id","at");--> statement-breakpoint
CREATE INDEX "facilities_photos_request_idx" ON "facilities"."photos" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "facilities_requests_code_key" ON "facilities"."requests" USING btree ("organization_id","code");--> statement-breakpoint
CREATE INDEX "facilities_requests_status_idx" ON "facilities"."requests" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "facilities_requests_requester_idx" ON "facilities"."requests" USING btree ("requester_id");--> statement-breakpoint
CREATE UNIQUE INDEX "facilities_work_orders_code_key" ON "facilities"."work_orders" USING btree ("organization_id","code");--> statement-breakpoint
CREATE INDEX "facilities_work_orders_request_idx" ON "facilities"."work_orders" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "facilities_work_orders_assignee_idx" ON "facilities"."work_orders" USING btree ("assignee_id","status");;--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "facilities_requests_status_check" CHECK ("status" IN ('new','assigned','in_progress','on_hold','resolved','closed','cancelled'));--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "facilities_requests_priority_check" CHECK ("priority" IN ('low','medium','high','urgent'));--> statement-breakpoint
ALTER TABLE "facilities"."requests" ADD CONSTRAINT "facilities_requests_rating_check" CHECK ("rating" IS NULL OR "rating" BETWEEN 1 AND 5);--> statement-breakpoint
ALTER TABLE "facilities"."work_orders" ADD CONSTRAINT "facilities_work_orders_status_check" CHECK ("status" IN ('open','assigned','in_progress','on_hold','done','cancelled'));--> statement-breakpoint
ALTER TABLE "facilities"."work_orders" ADD CONSTRAINT "facilities_work_orders_priority_check" CHECK ("priority" IN ('low','medium','high','urgent'));
