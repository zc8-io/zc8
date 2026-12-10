CREATE SCHEMA "weblab";
--> statement-breakpoint
CREATE TABLE "weblab"."commands" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"rig_id" uuid NOT NULL,
	"session_id" uuid,
	"user_id" uuid,
	"epoch" integer NOT NULL,
	"change" jsonb NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "weblab"."rigs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"kind" text NOT NULL,
	"audience" text DEFAULT 'team' NOT NULL,
	"driver" text DEFAULT 'sim' NOT NULL,
	"device_id" uuid,
	"session_minutes" integer DEFAULT 10 NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"epoch" integer DEFAULT 0 NOT NULL,
	"camera_kind" text,
	"camera_url" text,
	"public_token_sha256" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "weblab"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"rig_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"position" double precision NOT NULL,
	"epoch" integer,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"granted_by" uuid,
	"ended_by" uuid
);
--> statement-breakpoint
ALTER TABLE "weblab"."commands" ADD CONSTRAINT "commands_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."commands" ADD CONSTRAINT "commands_rig_id_rigs_id_fk" FOREIGN KEY ("rig_id") REFERENCES "weblab"."rigs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."commands" ADD CONSTRAINT "commands_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "weblab"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."commands" ADD CONSTRAINT "commands_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."rigs" ADD CONSTRAINT "rigs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."rigs" ADD CONSTRAINT "rigs_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."rigs" ADD CONSTRAINT "weblab_rigs_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."rigs" ADD CONSTRAINT "weblab_rigs_device_same_org_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."sessions" ADD CONSTRAINT "sessions_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."sessions" ADD CONSTRAINT "sessions_rig_id_rigs_id_fk" FOREIGN KEY ("rig_id") REFERENCES "weblab"."rigs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."sessions" ADD CONSTRAINT "sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."sessions" ADD CONSTRAINT "sessions_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weblab"."sessions" ADD CONSTRAINT "sessions_ended_by_user_id_fk" FOREIGN KEY ("ended_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "weblab_commands_rig_idx" ON "weblab"."commands" USING btree ("rig_id","created_at");--> statement-breakpoint
CREATE INDEX "weblab_rigs_team_idx" ON "weblab"."rigs" USING btree ("team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "weblab_rigs_public_token_key" ON "weblab"."rigs" USING btree ("public_token_sha256");--> statement-breakpoint
CREATE INDEX "weblab_sessions_rig_idx" ON "weblab"."sessions" USING btree ("rig_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "weblab_sessions_one_active" ON "weblab"."sessions" USING btree ("rig_id") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "weblab_sessions_one_open_per_user" ON "weblab"."sessions" USING btree ("rig_id","user_id") WHERE status in ('queued', 'active');