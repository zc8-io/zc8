-- D84 step 6: links between platforms. A "peer" is another zc8 platform whose zc-agent relays only what
-- `share` names into this org (no updates, configuration or commands from here).
ALTER TABLE "sites"."sites" ADD COLUMN "kind" text DEFAULT 'site' NOT NULL;--> statement-breakpoint
ALTER TABLE "sites"."sites" ADD COLUMN "share" jsonb DEFAULT '{"scope":"all"}'::jsonb NOT NULL;
