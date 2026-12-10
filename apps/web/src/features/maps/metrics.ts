import { dashboardsFromTypes as codesFromTypes, metricFor as baseMetricFor, type DashboardCode } from "@zc8/assets/metrics";
import type { Asset } from "@zc8/assets/types";
import { t, type MessageKey } from "@/i18n";

// @zc8/assets' metric metadata with labels in the UI language (src/i18n). The package
// itself stays dependency-free (apps/api uses it too), so translation happens here.
const KNOWN = new Set(["voltage_u_ll_avg", "current_i_avg", "power_factor", "energy_a_plus", "energy_a_minus", "water_level", "pulse_count", "battery_level"]);

export function metricFor(sensorType: string) {
  const m = baseMetricFor(sensorType);
  if (!KNOWN.has(sensorType)) return m;
  return { ...m, label: t(`maps.metric.${sensorType}` as MessageKey), unit: sensorType === "pulse_count" ? t("maps.pulses") : m.unit };
}

const DASH: Record<DashboardCode, MessageKey> = { energy: "maps.dash.energy", water: "maps.dash.water", other: "maps.dash.other" };
export const dashboardsFromTypes = (types: string[]) => codesFromTypes(types).map((c) => t(DASH[c]));
export const dashboardsOf = (asset: Asset) => dashboardsFromTypes(asset.sensors.map((s) => s.type));
