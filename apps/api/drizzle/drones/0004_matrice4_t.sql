-- The Matrice 4T's catalog code is now matrice4_t (registry/0010).
ALTER TABLE "drones"."aircraft" ALTER COLUMN "model" SET DEFAULT 'matrice4_t';
--> statement-breakpoint
ALTER TABLE "drones"."routes" ALTER COLUMN "model" SET DEFAULT 'matrice4_t';
--> statement-breakpoint
UPDATE "drones"."aircraft" SET "model" = 'matrice4_t' WHERE "model" = 'dji_m4t';
--> statement-breakpoint
UPDATE "drones"."routes" SET "model" = 'matrice4_t' WHERE "model" = 'dji_m4t';
--> statement-breakpoint
UPDATE "drones"."model_codes" SET "model" = 'matrice4_t' WHERE "model" = 'dji_m4t';
