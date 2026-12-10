CREATE SCHEMA IF NOT EXISTS "pm";
--> statement-breakpoint
CREATE TABLE "pm"."connections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"provider" text DEFAULT 'openproject' NOT NULL,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"api_token_enc" text NOT NULL,
	"projects" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"link_field" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"cursor" text,
	"last_sync_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pm"."projects" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"connection_id" uuid NOT NULL REFERENCES "pm"."connections"("id") ON DELETE cascade,
	"external_id" integer NOT NULL,
	"identifier" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pm_projects_conn_ext" UNIQUE("connection_id","external_id")
);
--> statement-breakpoint
CREATE TABLE "pm"."tasks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"connection_id" uuid NOT NULL REFERENCES "pm"."connections"("id") ON DELETE cascade,
	"external_id" integer NOT NULL,
	"project_external_id" integer,
	"project_name" text,
	"subject" text NOT NULL,
	"type" text,
	"status" text,
	"is_closed" boolean DEFAULT false NOT NULL,
	"priority" text,
	"assignee" text,
	"author" text,
	"start_date" date,
	"due_date" date,
	"percent_done" integer,
	"excerpt" text,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at_ext" timestamp with time zone,
	"created_at_ext" timestamp with time zone,
	"synced_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pm_tasks_conn_ext" UNIQUE("connection_id","external_id")
);
--> statement-breakpoint
CREATE INDEX "pm_tasks_org_idx" ON "pm"."tasks" ("organization_id","is_closed");
--> statement-breakpoint
CREATE TABLE "pm"."task_links" (
	"task_id" uuid NOT NULL REFERENCES "pm"."tasks"("id") ON DELETE cascade,
	"organization_id" uuid NOT NULL REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"kind" text NOT NULL,
	"entity_id" uuid NOT NULL,
	CONSTRAINT "pm_task_links_key" UNIQUE("task_id","kind","entity_id")
);
--> statement-breakpoint
CREATE INDEX "pm_task_links_entity_idx" ON "pm"."task_links" ("organization_id","kind","entity_id");
