-- D61: per-organization sign-in providers (@better-auth/sso).
CREATE TABLE "auth"."sso_provider" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"issuer" text NOT NULL,
	"oidc_config" text,
	"saml_config" text,
	"user_id" uuid REFERENCES "auth"."user"("id") ON DELETE set null,
	"provider_id" text NOT NULL,
	"organization_id" uuid REFERENCES "auth"."organization"("id") ON DELETE cascade,
	"domain" text NOT NULL,
	"domain_verified" boolean DEFAULT false,
	CONSTRAINT "sso_provider_provider_id_unique" UNIQUE("provider_id")
);
--> statement-breakpoint
CREATE INDEX "sso_provider_org_idx" ON "auth"."sso_provider" USING btree ("organization_id");
