import { Elysia, t } from "elysia";
import type { SensorData, SensorsResponse } from "@zc8/types";
import { querySensors } from "../facilities/influx";
import { getSensorById, getSensorsByType } from "../facilities/sensors";
import { appGuard } from "../access/guard";

// Legacy single-tenant (IMT) data -- src/access/guard.ts.
export const waterRoutes = new Elysia({ prefix: "/water" })
  .onBeforeHandle(appGuard(["maps", "reports"], { legacyData: true }))
  .get(
    "/sensors",
    async () => {
      const sensors = getSensorsByType("water");
      let rows: Record<string, unknown>[] = [];

      const data: SensorData[] = sensors.map((sensor) => {
        const reading = rows.find((r) => String(r["device_id"]) === sensor.id);
        return {
          sensor,
          latestReading: reading
            ? {
                sensorId: sensor.id,
                timestamp: Number(reading["time"]),
                value: Number(reading["water_level"]),
                unit: String("m"),
                type: "water",
              }
            : undefined,
        };
      });

      const response: SensorsResponse = {
        data,
        type: "water",
        timestamp: new Date().toISOString(),
      };
      return response;
    },
    {
      detail: {
        summary: "List all water sensors with latest readings",
        tags: ["water"],
      },
    }
  )
  .get(
    "/sensors/:id/readings",
    async ({ params, query }) => {
      const sensor = getSensorById(params.id);
      if (!sensor || sensor.type !== "water") {
        return new Response(JSON.stringify({ error: "Sensor not found" }), { status: 404 });
      }

      let readings: Record<string, unknown>[] = [];
      const limit = Number(query.limit ?? 1);

      try {
        readings = await querySensors("water", limit, params.id);
      } catch {
        // Return empty readings if InfluxDB is unavailable
      }

      return {
        readings: readings.map((r) => ({
          sensorId: params.id,
          timestamp: Number(r["time"]),
          value: Number(r["water_level"]),
          unit: String("m"),
          type: "water" as const,
        })),
      };
    },
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ limit: t.Optional(t.Number()) }),
      detail: {
        summary: "Get historical readings for a water sensor",
        tags: ["water"],
      },
    }
  );
