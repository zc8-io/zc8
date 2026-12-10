-- Which remote controller flies the aircraft (DJI RC Plus 2 Enterprise by default).
ALTER TABLE "drones"."aircraft" ADD COLUMN "controller" text DEFAULT 'rc_plus_2' NOT NULL;
