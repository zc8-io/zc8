-- D94: words. A place is any part of the world in the tree; a space is a place people use (a room, a zone, an
-- outdoor area: a classroom, a soccer field, a parking lot). This table holds every place's details (a floor's level,
-- a building's area, a space's use / capacity / booking), so it is place_details, not "spaces".
ALTER TABLE IF EXISTS "buildings"."spaces" RENAME TO "place_details";
--> statement-breakpoint
ALTER TABLE "buildings"."place_details" RENAME CONSTRAINT "spaces_asset_same_org_fk" TO "place_details_asset_same_org_fk";
--> statement-breakpoint
ALTER INDEX IF EXISTS "buildings"."spaces_org_idx" RENAME TO "place_details_org_idx";
--> statement-breakpoint
ALTER TABLE "buildings"."place_details" RENAME CONSTRAINT "spaces_organization_id_organization_id_fk" TO "place_details_organization_id_organization_id_fk";
--> statement-breakpoint
ALTER INDEX IF EXISTS "buildings"."spaces_pkey" RENAME TO "place_details_pkey";
