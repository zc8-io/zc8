-- DJI Mini 5 Pro (consumer, flown with DJI Fly on the RC-N3 / RC 2): no DJI Cloud API (enterprise
-- aircraft only) and no Mobile SDK support yet, so no telemetry reaches zc8 -- it only pushes its live
-- video over RTMP from DJI Fly to a video gateway (Drones app "Stream address", D54/D65). No sensor types.
-- Code follows the catalog's MODEL_SUBMODEL convention (registry/0010): model "mini5", variant "pro".
INSERT INTO "public"."device_models" ("vendor_id", "code", "name", "device_type", "kind", "description")
SELECT v."id", 'mini5_pro', 'DJI Mini 5 Pro', 'ip', 'end_device', 'Live video only: DJI Fly pushes RTMP to a video gateway (no telemetry API for consumer DJI aircraft) -- Drones app, D65'
FROM "public"."device_vendors" v WHERE v."code" = 'dji'
ON CONFLICT DO NOTHING;
