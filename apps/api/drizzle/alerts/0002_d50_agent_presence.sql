-- (D75: names kiosk.players / tv.streams: on an empty database this runs after those schemas were renamed; existing databases ran it under the old names, and the rename carried the foreign key.)
ALTER TABLE "alerts"."rules" ALTER COLUMN "device_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "alerts"."rules" ALTER COLUMN "sensor_type" SET DEFAULT '';--> statement-breakpoint
ALTER TABLE "alerts"."rules" ADD COLUMN "display_id" uuid;--> statement-breakpoint
ALTER TABLE "alerts"."rules" ADD CONSTRAINT "rules_display_id_displays_id_fk" FOREIGN KEY ("display_id") REFERENCES "kiosk"."players"("id") ON DELETE cascade ON UPDATE no action;