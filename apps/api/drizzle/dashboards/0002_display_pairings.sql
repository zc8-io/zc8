CREATE TABLE "dashboards"."display_pairings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"secret_sha256" text NOT NULL,
	"display_id" uuid,
	"token_enc" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "display_pairings_code_unique" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "dashboards"."displays" DROP CONSTRAINT "displays_pairing_code_unique";--> statement-breakpoint
ALTER TABLE "dashboards"."display_pairings" ADD CONSTRAINT "display_pairings_display_id_displays_id_fk" FOREIGN KEY ("display_id") REFERENCES "dashboards"."displays"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboards"."displays" DROP COLUMN "pairing_code";--> statement-breakpoint
ALTER TABLE "dashboards"."displays" DROP COLUMN "pairing_expires_at";