-- D83: the service types nothing ever ran (MQTT/HTTP/gRPC inputs, gRPC push, ClickHouse) are gone; their config
-- tables were empty. Inputs come back as their own integrations when built (like network servers).
DROP TABLE IF EXISTS "transport"."service_input_mqtt_config";
--> statement-breakpoint
DROP TABLE IF EXISTS "transport"."service_input_grpcserver_config";
--> statement-breakpoint
DROP TABLE IF EXISTS "transport"."service_input_grpcpull_config";
--> statement-breakpoint
DROP TABLE IF EXISTS "transport"."service_input_httpserver_config";
--> statement-breakpoint
DROP TABLE IF EXISTS "transport"."service_input_httppull_config";
--> statement-breakpoint
DROP TABLE IF EXISTS "transport"."service_output_grpcpush_config";
--> statement-breakpoint
DROP TABLE IF EXISTS "transport"."service_output_clickhouse_config";
