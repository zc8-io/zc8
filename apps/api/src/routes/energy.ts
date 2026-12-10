import { Elysia, t } from "elysia";
import type { SensorData, SensorsResponse } from "@zc8/types";
import { querySensors } from "../facilities/influx";
import { getSensorById, getSensorsByType } from "../facilities/sensors";
import { appGuard } from "../access/guard";

// Legacy single-tenant (IMT) data -- src/access/guard.ts.
export const energyRoutes = new Elysia({ prefix: "/energy" })
  .onBeforeHandle(appGuard(["maps", "reports"], { legacyData: true }))
  .get(
    "/sensors",
    async () => {
      const sensors = getSensorsByType("energy");
      let rows: Record<string, unknown>[] = [];

      const data: SensorData[] = sensors.map((sensor) => {
        const reading = rows.find((r) => String(r["device_id"]) === sensor.id);
        return {
          sensor,
          latestReading: reading
            ? {
                sensorId: sensor.id,
                timestamp: Number(reading["time"]),
                value: Number(reading["a_plus"]),
                unit: String("kWh"),
                type: "energy",
              }
            : undefined,
        };
      });

      const response: SensorsResponse = {
        data,
        type: "energy",
        timestamp: new Date().toISOString(),
      };
      return response;
    },
    {
      detail: {
        summary: "List all energy sensors with latest readings",
        tags: ["energy"],
      },
    }
  )
  .get(
    "/sensors/:id/readings",
    async ({ params, query }) => {
      const sensor = getSensorById(params.id);
      if (!sensor || sensor.type !== "energy") {
        return new Response(JSON.stringify({ error: "Sensor not found" }), { status: 404 });
      }

      const limit = Number(query.limit ?? 100);
      let readings: Record<string, unknown>[] = [];

      try {
        readings = await querySensors("energy", limit, params.id);
      } catch {
        // Return empty readings if InfluxDB is unavailable
      }

      return {
        readings: readings.map((r) => ({
          sensorId: params.id,
          timestamp: Number(r["time"]),
          value: Number(r["a_plus"]),
          unit: String("kWh"),
          type: "energy" as const,
        })),
      };
    },
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ limit: t.Optional(t.Number()) }),
      detail: {
        summary: "Get historical readings for an energy sensor",
        tags: ["energy"],
      },
    }
  );
