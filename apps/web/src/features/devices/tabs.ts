// Devices app tabs and who may see them (features/devices/DevicesApp.tsx).
export const DEVICES_TABS = ["devices", "assets", "sensors", "channels", "query", "groups", "tasks"] as const;
export type DevicesTabKey = (typeof DEVICES_TABS)[number];

export const REGISTRY_TABS: readonly DevicesTabKey[] = ["devices", "assets", "sensors", "channels"];

export function availableDevicesTabs(o: { apps: readonly string[]; canAdmin: boolean }): DevicesTabKey[] {
  return DEVICES_TABS.filter((tab) =>
    // Groups (D58): everyone with the Devices app sees the groups visible to them; managing is checked by the API.
    // Tasks (D63): the org's OpenProject mirror, for everyone with the Devices app.
    REGISTRY_TABS.includes(tab) || tab === "groups" || tab === "tasks" ? o.apps.includes("devices") : tab === "query" ? o.apps.includes("query") : o.canAdmin,
  );
}

