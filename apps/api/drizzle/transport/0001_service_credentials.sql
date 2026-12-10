CREATE TABLE "transport"."service_credentials" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"secret_sha256" text NOT NULL,
	"secret_enc" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "transport"."service_credentials" ADD CONSTRAINT "service_credentials_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "transport"."services"("id") ON DELETE cascade ON UPDATE no action;