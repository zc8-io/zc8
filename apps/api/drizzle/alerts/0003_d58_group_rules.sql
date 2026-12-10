-- D58: a rule may watch a group (device, asset or sensor group) instead of one device: it fires when
-- any member meets the condition. Deleting the group leaves the rule without a target (it reports
-- that on its next evaluation) rather than deleting it silently.
ALTER TABLE "alerts"."rules" ADD COLUMN "group_id" uuid REFERENCES "public"."device_groups"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX "alert_rules_group_idx" ON "alerts"."rules" ("group_id");
