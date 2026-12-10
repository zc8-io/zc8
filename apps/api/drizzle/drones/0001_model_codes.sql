CREATE TABLE "drones"."model_codes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"organization_id" uuid NOT NULL,
	"model" text NOT NULL,
	"drone_enum" integer NOT NULL,
	"drone_sub_enum" integer,
	"payload_enum" integer,
	"payload_position" integer DEFAULT 0 NOT NULL,
	"learned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "drones_model_codes_key" UNIQUE("organization_id","model")
);
--> statement-breakpoint
ALTER TABLE "drones"."model_codes" ADD CONSTRAINT "model_codes_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "auth"."organization"("id") ON DELETE cascade ON UPDATE no action;