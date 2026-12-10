import { Elysia, t } from "elysia";
import type { SensorData, SensorsResponse } from "@zc8/types";
import { querySensors } from "../facilities/influx";
import { getSensorById, getSensorsByType } from "../facilities/sensors";
import { appGuard } from "../access/guard";

// Legacy single-tenant (IMT) data -- src/access/guard.ts.
export const restaurantRoutes = new Elysia({ prefix: "/restaurant" })
  .onBeforeHandle(appGuard(["maps", "reports"], { legacyData: true }))
  .get(
    "/sensors",
    async () => {
      const sensors = getSensorsByType("restaurant");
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
                type: "restaurant",
              }
            : undefined,
        };
      });
      const response: SensorsResponse = {
        data,
        type: "restaurant",
        timestamp: new Date().toISOString(),
      };
      return response;
    },
    {
      detail: {
        summary: "List all restaurants with latest readings",
        tags: ["restaurant"],
      },
    }
  )
  .get(
    "/sensors/:id/readings",
    async ({ params, query }) => {
      const sensor = getSensorById(params.id);
      if (!sensor || sensor.type !== "restaurant") {
        return new Response(JSON.stringify({ error: "Sensor not found" }), { status: 404 });
      }
      let readings: Record<string, unknown>[] = [];
      const limit = Number(query.limit ?? 1);

      try {
        readings = await querySensors("restaurant", limit, params.id);
      } catch (e) {
        console.log(e);
      }
      return {
        readings: readings.map((r) => ({
          sensorId: params.id,
          timestamp: Number(r["time"]),
          value: Number(r["a_plus"]),
          unit: String("kWh"),
          type: "restaurant" as const,
        })),
      };
    },
    {
      params: t.Object({ id: t.String() }),
      query: t.Object({ limit: t.Optional(t.Number()) }),
      detail: {
        summary: "Get historical readings for a restaurant",
        tags: ["restaurant"],
      },
    }
  );
