// jsonb column for the bun-sql driver (src/db/client.ts). drizzle-orm's built-in jsonb()
// JSON.stringify()s values before binding, and Bun's SQL client JSON-encodes the bound parameter
// again -- every jsonb value landed as a JSON *string* ("{\"en\":...}", jsonb_typeof = string),
// which is how projects.display_name ended up double-encoded. Passing the raw value through lets
// Bun encode it exactly once; verified for objects, arrays (incl. []), arrays of objects and
// scalars on insert and update. Use this everywhere instead of drizzle-orm/pg-core's jsonb.
import { customType } from "drizzle-orm/pg-core";

export const jsonb = <T = unknown>(name: string) =>
  customType<{ data: T; driverData: unknown }>({
    dataType: () => "jsonb",
    // Always JSON text: Bun binds a JS array as a Postgres array literal and an object containing
    // arrays fails too ("invalid input syntax for type json"); Postgres parses JSON text into a
    // real jsonb value (verified with jsonb_typeof -- not a double-encoded string).
    toDriver: (value) => (value === null || value === undefined ? value : JSON.stringify(value)),
    fromDriver: (value) => (typeof value === "string" ? (JSON.parse(value) as T) : (value as T)),
  })(name);
