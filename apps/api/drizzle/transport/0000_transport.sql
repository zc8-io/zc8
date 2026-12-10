CREATE SCHEMA "transport";
--> statement-breakpoint
CREATE TABLE "transport"."service_input_grpcpull_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 50051 NOT NULL,
	"service_name" text DEFAULT '' NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_cert" text,
	"tls_key" text,
	"connection_timeout_sec" integer DEFAULT 10 NOT NULL,
	"keep_alive_sec" integer DEFAULT 60 NOT NULL,
	"keep_alive_timeout_sec" integer DEFAULT 20 NOT NULL,
	"max_idle_conns" integer DEFAULT 10 NOT NULL,
	"max_connections" integer DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_input_grpcserver_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text DEFAULT '0.0.0.0' NOT NULL,
	"port" integer DEFAULT 50051 NOT NULL,
	"service_name" text DEFAULT '' NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_cert" text,
	"tls_key" text,
	"max_connection_age_sec" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_input_httppull_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"base_url" text NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"timeout_sec" integer DEFAULT 30 NOT NULL,
	"content_type" text DEFAULT 'application/json' NOT NULL,
	"retry_count" integer DEFAULT 3 NOT NULL,
	"retry_delay_sec" integer DEFAULT 5 NOT NULL,
	"auth_type" text DEFAULT 'none' NOT NULL,
	"auth_credentials" text,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_cert" text,
	"tls_key" text,
	"tls_skip_verify" boolean DEFAULT false NOT NULL,
	"method" text DEFAULT 'GET' NOT NULL,
	"poll_interval_sec" integer DEFAULT 60 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_input_httpserver_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"listen_path" text DEFAULT '/ingest' NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auth_type" text DEFAULT 'none' NOT NULL,
	"auth_credentials" text,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_cert" text,
	"tls_key" text,
	"tls_skip_verify" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_input_influxdb3_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 8181 NOT NULL,
	"token" text,
	"database" text NOT NULL,
	"measurement" text DEFAULT 'sensor_data' NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_input_mqtt_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 1883 NOT NULL,
	"username" text,
	"password" text,
	"qos" smallint DEFAULT 1 NOT NULL,
	"clean_session" boolean DEFAULT false NOT NULL,
	"keep_alive_sec" integer DEFAULT 60 NOT NULL,
	"connection_timeout_sec" integer DEFAULT 10 NOT NULL,
	"max_reconnect_interval_sec" integer DEFAULT 10 NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_client_cert" text,
	"tls_client_key" text,
	"tls_skip_verify" boolean DEFAULT false NOT NULL,
	"subscribe_topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"publish_topic_template" text DEFAULT 'devices/{device_key}/command' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."integration_profile_services" (
	"organization_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"role" text NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"topic_template" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_profile_services_pkey" PRIMARY KEY("profile_id","service_id")
);
--> statement-breakpoint
CREATE TABLE "transport"."integration_profile_source_sensor_types" (
	"source_id" uuid NOT NULL,
	"sensor_type" text NOT NULL,
	CONSTRAINT "ipsst_pkey" PRIMARY KEY("source_id","sensor_type")
);
--> statement-breakpoint
CREATE TABLE "transport"."integration_profile_sources" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source_organization_id" uuid NOT NULL,
	"team_id" uuid,
	"device_group_id" uuid,
	"device_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_profile_sources_one_target" CHECK (("transport"."integration_profile_sources"."kind" = 'organization' and "transport"."integration_profile_sources"."team_id" is null and "transport"."integration_profile_sources"."device_group_id" is null and "transport"."integration_profile_sources"."device_id" is null)
       or ("transport"."integration_profile_sources"."kind" = 'team' and "transport"."integration_profile_sources"."team_id" is not null and "transport"."integration_profile_sources"."device_group_id" is null and "transport"."integration_profile_sources"."device_id" is null)
       or ("transport"."integration_profile_sources"."kind" = 'device_group' and "transport"."integration_profile_sources"."device_group_id" is not null and "transport"."integration_profile_sources"."team_id" is null and "transport"."integration_profile_sources"."device_id" is null)
       or ("transport"."integration_profile_sources"."kind" = 'device' and "transport"."integration_profile_sources"."device_id" is not null and "transport"."integration_profile_sources"."team_id" is null and "transport"."integration_profile_sources"."device_group_id" is null))
);
--> statement-breakpoint
CREATE TABLE "transport"."integration_profiles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"name" text NOT NULL,
	"description" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_profiles_org_name_key" UNIQUE("organization_id","name"),
	CONSTRAINT "integration_profiles_org_id_key" UNIQUE("organization_id","id")
);
--> statement-breakpoint
CREATE TABLE "transport"."service_output_clickhouse_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 9000 NOT NULL,
	"database" text DEFAULT 'default' NOT NULL,
	"username" text DEFAULT 'default' NOT NULL,
	"password" text,
	"table_name" text DEFAULT 'telemetry' NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"batch_size" integer DEFAULT 1000 NOT NULL,
	"flush_interval_ms" integer DEFAULT 1000 NOT NULL,
	"workers" integer DEFAULT 2 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_output_grpcpush_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 50051 NOT NULL,
	"service_name" text DEFAULT '' NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_cert" text,
	"tls_key" text,
	"connection_timeout_sec" integer DEFAULT 10 NOT NULL,
	"keep_alive_sec" integer DEFAULT 60 NOT NULL,
	"keep_alive_timeout_sec" integer DEFAULT 20 NOT NULL,
	"max_idle_conns" integer DEFAULT 10 NOT NULL,
	"max_connections" integer DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_output_httppush_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"base_url" text NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"timeout_sec" integer DEFAULT 30 NOT NULL,
	"content_type" text DEFAULT 'application/json' NOT NULL,
	"retry_count" integer DEFAULT 3 NOT NULL,
	"retry_delay_sec" integer DEFAULT 5 NOT NULL,
	"auth_type" text DEFAULT 'none' NOT NULL,
	"auth_credentials" text,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_cert" text,
	"tls_key" text,
	"tls_skip_verify" boolean DEFAULT false NOT NULL,
	"method" text DEFAULT 'POST' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_output_influxdb3_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 8181 NOT NULL,
	"token" text,
	"database" text NOT NULL,
	"measurement" text DEFAULT 'sensor_data' NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"write_precision" text DEFAULT 'ns' NOT NULL,
	"batch_size" integer DEFAULT 5000 NOT NULL,
	"flush_interval_ms" integer DEFAULT 2000 NOT NULL,
	"max_retries" integer DEFAULT 3 NOT NULL,
	"retry_delay_ms" integer DEFAULT 500 NOT NULL,
	"workers" integer DEFAULT 4 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_output_mqtt_config" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 1883 NOT NULL,
	"username" text,
	"password" text,
	"qos" smallint DEFAULT 1 NOT NULL,
	"clean_session" boolean DEFAULT false NOT NULL,
	"keep_alive_sec" integer DEFAULT 60 NOT NULL,
	"connection_timeout_sec" integer DEFAULT 10 NOT NULL,
	"max_reconnect_interval_sec" integer DEFAULT 10 NOT NULL,
	"use_tls" boolean DEFAULT false NOT NULL,
	"tls_ca_cert" text,
	"tls_client_cert" text,
	"tls_client_key" text,
	"tls_skip_verify" boolean DEFAULT false NOT NULL,
	"publish_topic_template" text DEFAULT 'devices/{device_key}/data' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "transport"."service_providers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"display_name" text NOT NULL,
	"description" text,
	"is_builtin" boolean DEFAULT true NOT NULL,
	"is_lns" boolean DEFAULT false NOT NULL,
	"default_subscribe_topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_providers_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "transport"."services" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"team_id" uuid,
	"name" text NOT NULL,
	"description" text,
	"service_type" text NOT NULL,
	"provider_id" uuid,
	"is_lorawan" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "services_org_name_key" UNIQUE("organization_id","name"),
	CONSTRAINT "services_org_id_key" UNIQUE("organization_id","id")
);
--> statement-breakpoint
ALTER TABLE "transport"."service_input_grpcpull_config" ADD CONSTRAINT "service_input_grpcpull_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_input_grpcserver_config" ADD CONSTRAINT "service_input_grpcserver_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_input_httppull_config" ADD CONSTRAINT "service_input_httppull_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_input_httpserver_config" ADD CONSTRAINT "service_input_httpserver_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_input_influxdb3_config" ADD CONSTRAINT "service_input_influxdb3_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_input_mqtt_config" ADD CONSTRAINT "service_input_mqtt_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_services" ADD CONSTRAINT "integration_profile_services_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_services" ADD CONSTRAINT "ips_org_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_services" ADD CONSTRAINT "ips_profile_fk" FOREIGN KEY ("profile_id") REFERENCES "transport"."integration_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_services" ADD CONSTRAINT "integration_profile_services_profile_same_org_fk" FOREIGN KEY ("organization_id","profile_id") REFERENCES "transport"."integration_profiles"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_services" ADD CONSTRAINT "integration_profile_services_service_same_org_fk" FOREIGN KEY ("organization_id","service_id") REFERENCES "transport"."services"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_source_sensor_types" ADD CONSTRAINT "ipsst_source_fk" FOREIGN KEY ("source_id") REFERENCES "transport"."integration_profile_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_source_sensor_types" ADD CONSTRAINT "ipsst_sensor_type_fk" FOREIGN KEY ("sensor_type") REFERENCES "public"."sensor_types"("code") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "ipsrc_profile_fk" FOREIGN KEY ("profile_id") REFERENCES "transport"."integration_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "ipsrc_source_org_fk" FOREIGN KEY ("source_organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "ipsrc_group_fk" FOREIGN KEY ("device_group_id") REFERENCES "public"."device_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_profile_same_org_fk" FOREIGN KEY ("organization_id","profile_id") REFERENCES "transport"."integration_profiles"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_team_source_org_fk" FOREIGN KEY ("source_organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_group_source_org_fk" FOREIGN KEY ("source_organization_id","device_group_id") REFERENCES "public"."device_groups"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profile_sources" ADD CONSTRAINT "integration_profile_sources_device_source_org_fk" FOREIGN KEY ("source_organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profiles" ADD CONSTRAINT "integration_profiles_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profiles" ADD CONSTRAINT "integration_profiles_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profiles" ADD CONSTRAINT "integration_profiles_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."integration_profiles" ADD CONSTRAINT "integration_profiles_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_output_clickhouse_config" ADD CONSTRAINT "service_output_clickhouse_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_output_grpcpush_config" ADD CONSTRAINT "service_output_grpcpush_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_output_httppush_config" ADD CONSTRAINT "service_output_httppush_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_output_influxdb3_config" ADD CONSTRAINT "service_output_influxdb3_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."service_output_mqtt_config" ADD CONSTRAINT "service_output_mqtt_config_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."services" ADD CONSTRAINT "services_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."services" ADD CONSTRAINT "services_team_id_team_id_fk" FOREIGN KEY ("team_id") REFERENCES "auth"."team"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."services" ADD CONSTRAINT "services_provider_id_service_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "transport"."service_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."services" ADD CONSTRAINT "services_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."services" ADD CONSTRAINT "services_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "auth"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transport"."services" ADD CONSTRAINT "services_team_same_org_fk" FOREIGN KEY ("organization_id","team_id") REFERENCES "auth"."team"("organization_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "integration_profile_services_service_idx" ON "transport"."integration_profile_services" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "integration_profile_sources_profile_idx" ON "transport"."integration_profile_sources" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX "integration_profile_sources_device_idx" ON "transport"."integration_profile_sources" USING btree ("device_id");--> statement-breakpoint
CREATE INDEX "services_type_active_idx" ON "transport"."services" USING btree ("service_type","is_active");