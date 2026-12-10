-- D81: inventory numbers can come from the org's own asset system (barcode labels) instead of zc8's sequence.
ALTER TABLE "inventory"."settings" ADD COLUMN "numbering" text DEFAULT 'auto' NOT NULL;
