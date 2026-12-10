// Mirrors apps/api/src/routes/timeseries.ts's GET /api/timeseries/:version/_meta and
// /:org/sensors response shapes exactly -- this is the live registry snapshot the whole
// builder below is driven by, not a hardcoded copy of versions/orgs/resources/tags.
export type ResourceMeta = { tags: string[]; shaped: boolean };
export type TimeseriesMeta = {
  orgs: string[];
  domains: Record<string, Record<string, ResourceMeta>>;
};

export type Sensor = {
  sensor_id: string;
  sensor_type: string;
  sensor_name?: string;
  device_id: string;
  device_model?: string;
  dev_eui?: string;
  mac_address?: string;
  asset_id?: string;
  asset_name?: string;
  asset_slug?: string;
};
