ALTER TABLE "security"."cameras" ADD COLUMN "visibility" text DEFAULT 'org' NOT NULL;--> statement-breakpoint
ALTER TABLE "security"."cameras" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "security"."cameras" ADD CONSTRAINT "cameras_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- D43: cameras follow the devices' rule. The ones a team already had stay that team's only (they were
-- the Security team's video wall); new cameras are the org's unless restricted.
UPDATE "security"."cameras" SET "visibility" = 'team' WHERE "team_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "security"."cameras" ADD CONSTRAINT "cameras_visibility_check" CHECK ("visibility" IN ('org', 'team'));
