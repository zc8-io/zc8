// Service-type registry: each type's direction, typed config table (src/db/transport/schema.ts)
// and secret columns. The admin UI's forms are derived from the tables' own columns
// (configFields), so adding a column is a schema change only -- never a second form definition.
import { getTableColumns } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  inputInfluxdb3Config,
  outputHttpPushConfig,
  outputInfluxdb3Config,
  outputMqttConfig,
  type ServiceType,
} from "../db/transport/schema";

type Spec = { direction: "input" | "output"; table: PgTable; label: string };

export const SERVICE_TYPE_SPECS: Record<ServiceType, Spec> = {
  "input.influxdb3": { direction: "input", table: inputInfluxdb3Config, label: "InfluxDB 3 (leitura)" },
  "output.mqtt": { direction: "output", table: outputMqttConfig, label: "MQTT (publicação)" },
  "output.http-push": { direction: "output", table: outputHttpPushConfig, label: "HTTP push" },
  "output.influxdb3": { direction: "output", table: outputInfluxdb3Config, label: "InfluxDB 3 (escrita)" },
};

// Columns holding AES-GCM ciphertext (src/lib/secrets.ts): write-only, never returned.
export const SECRET_COLUMNS = new Set(["password", "token", "read_token", "auth_credentials", "tls_client_key", "tls_key"]);
const INTERNAL_COLUMNS = new Set(["service_id", "created_at", "updated_at"]);

export type ConfigField = {
  name: string;
  kind: "text" | "number" | "boolean" | "json" | "secret";
  required: boolean;
  default: unknown;
};

export function configFields(type: ServiceType): ConfigField[] {
  return Object.entries(getTableColumns(SERVICE_TYPE_SPECS[type].table))
    // instance_id (D79 step 3) has its own picker in the UI (server > database), not a generic field
    .filter(([, col]) => !INTERNAL_COLUMNS.has(col.name) && col.name !== "instance_id")
    .map(([, col]) => ({
      name: col.name,
      kind: SECRET_COLUMNS.has(col.name)
        ? "secret"
        : col.dataType === "number"
          ? "number"
          : col.dataType === "boolean"
            ? "boolean"
            : col.columnType === "PgCustomColumn"
              ? "json"
              : "text",
      required: col.notNull && !col.hasDefault,
      default: col.hasDefault && typeof col.default !== "object" ? col.default : col.hasDefault && Array.isArray(col.default) ? col.default : null,
    }));
}

// Keep only this type's known config columns from a request body (by DB column name).
export function pickConfig(type: ServiceType, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [prop, col] of Object.entries(getTableColumns(SERVICE_TYPE_SPECS[type].table))) {
    if (INTERNAL_COLUMNS.has(col.name)) continue;
    if (col.name in input) out[prop] = input[col.name];
  }
  return out;
}
