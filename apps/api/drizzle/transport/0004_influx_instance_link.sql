-- D79 step 3: InfluxDB services pick a registered server (transport.influx_instances) instead of a typed
-- host/token. The API copies the server's address and encrypted token into the existing columns.
ALTER TABLE "transport"."service_output_influxdb3_config" ADD COLUMN "instance_id" uuid REFERENCES "transport"."influx_instances"("id") ON DELETE restrict;
--> statement-breakpoint
ALTER TABLE "transport"."service_input_influxdb3_config" ADD COLUMN "instance_id" uuid REFERENCES "transport"."influx_instances"("id") ON DELETE restrict;
