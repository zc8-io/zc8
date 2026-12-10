CREATE SCHEMA "testbench";
--> statement-breakpoint
CREATE TABLE "testbench"."bench_devices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"bench_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"role" text DEFAULT 'bench' NOT NULL,
	"label" text
);
--> statement-breakpoint
CREATE TABLE "testbench"."benches" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"name" text NOT NULL,
	"code" text,
	"description" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "testbench"."engines" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"manufacturer" text NOT NULL,
	"model" text NOT NULL,
	"serial" text,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "testbench"."runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"bench_id" uuid NOT NULL,
	"engine_id" uuid,
	"name" text NOT NULL,
	"procedure" text,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"source" text DEFAULT 'manual' NOT NULL,
	"started_by" uuid,
	"bench_params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ambient" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "testbench"."bench_devices" ADD CONSTRAINT "bench_devices_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."bench_devices" ADD CONSTRAINT "bench_devices_bench_id_benches_id_fk" FOREIGN KEY ("bench_id") REFERENCES "testbench"."benches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."bench_devices" ADD CONSTRAINT "testbench_bench_devices_device_same_org_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."benches" ADD CONSTRAINT "benches_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."benches" ADD CONSTRAINT "benches_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."benches" ADD CONSTRAINT "testbench_benches_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."benches" ADD CONSTRAINT "testbench_benches_asset_same_org_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."engines" ADD CONSTRAINT "engines_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."engines" ADD CONSTRAINT "engines_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."engines" ADD CONSTRAINT "testbench_engines_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."engines" ADD CONSTRAINT "testbench_engines_asset_same_org_fk" FOREIGN KEY ("organization_id","asset_id") REFERENCES "public"."assets"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."runs" ADD CONSTRAINT "runs_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."runs" ADD CONSTRAINT "runs_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."runs" ADD CONSTRAINT "runs_bench_id_benches_id_fk" FOREIGN KEY ("bench_id") REFERENCES "testbench"."benches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."runs" ADD CONSTRAINT "runs_engine_id_engines_id_fk" FOREIGN KEY ("engine_id") REFERENCES "testbench"."engines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "testbench"."runs" ADD CONSTRAINT "runs_started_by_user_id_fk" FOREIGN KEY ("started_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "testbench_bench_devices_device_key" ON "testbench"."bench_devices" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "testbench_bench_devices_bench_idx" ON "testbench"."bench_devices" USING btree ("bench_id");--> statement-breakpoint
CREATE INDEX "testbench_benches_team_idx" ON "testbench"."benches" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "testbench_engines_team_idx" ON "testbench"."engines" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "testbench_runs_bench_idx" ON "testbench"."runs" USING btree ("bench_id","started_at");--> statement-breakpoint
CREATE INDEX "testbench_runs_engine_idx" ON "testbench"."runs" USING btree ("engine_id");--> statement-breakpoint
CREATE UNIQUE INDEX "testbench_runs_one_running" ON "testbench"."runs" USING btree ("bench_id") WHERE status = 'running';