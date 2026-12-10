// Mirrors apps/api/src/db/schema.ts's Drizzle tables exactly (the registry API's own response
// shape) -- this is the Postgres-backed device/asset/sensor/bus registry, not the timeseries
// query builder's read-only sensor list (src/features/query-builder/types.ts).
export type Asset = {
  id: string;
  asset_name: string;
  asset_slug: string;
  asset_coords: { latitude: number; longitude: number; altitude?: number } | null;
  parent_asset_id: string | null;
  asset_type?: string | null;
  // Owning team (D35): its leads may edit the asset; null = org-owned (owners/admins only).
  team_id?: string | null;
  // D93/D94: "place" (Smart Buildings) | "point" (a measurement point) | "equipment" (Inventory) | null = to classify
  category?: "place" | "point" | "equipment" | null;
  mobile?: boolean;
};

// GET /api/registry/v0.1/assets/rights -- what the caller may edit.
export type AssetRights = { orgAdmin: boolean; lead: string[]; teams: { id: string; slug: string; name: string }[] };

export type Device = {
  id: string;
  device_model: string;
  device_type: "lorawan" | "ip";
  // D37: gateways are devices too, identified by their Gateway ID.
  kind?: "end_device" | "gateway";
  gateway_id?: string | null;
  serial_number: string | null;
  dev_eui: string | null;
  mac_address: string | null;
  asset_id: string | null;
  // D81: the org's inventory number for this physical unit (its Inventory item), if it has one
  inventory_code?: string | null;
  // D43: devices are the org's (everyone with an app sees them) unless restricted to their team.
  team_id?: string | null;
  visibility?: "org" | "team" | "public";
  // The LoRaWAN network server it's on (the LNS mirror's link), null = none.
  network_server?: { provider: string; name: string } | null;
};

export type Sensor = {
  id: string;
  sensor_type: string;
  device_id: string;
  device_index: number | null;
  sensor_name: string | null;
  allow: boolean;
  // "never_reported": zc8 switched it off (its device reports, never this type); back on by itself
  // when the type is read (apps/api src/registry/activation.ts). null = set by hand.
  inactive_reason?: string | null;
  asset_id: string | null;
};

export type ModbusChannel = {
  id: string;
  device_id: string;
  bus_type: "modbus_rs485" | "modbus_rs232";
  sensor_id: string;
  modbus_channel: number;
  modbus_slave_id: number;
};
