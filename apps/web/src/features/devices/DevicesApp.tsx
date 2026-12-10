import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { meContextQuery } from "@/lib/me-context";
import { RegistryPage, type RegistryTab } from "@/features/registry/RegistryPage";
import { QueryBuilder } from "@/features/query-builder/QueryBuilder";
import { GroupsTab } from "./GroupsTab";
import { TasksTab } from "./TasksTab";
import { t } from "@/i18n";
import { REGISTRY_TABS, availableDevicesTabs, type DevicesTabKey } from "./tabs";

// The Devices app (/{org}/devices): one workspace for everything about an org's devices. Each tab
// is gated by what actually authorizes it, so grouping them in the UI changes no access rule:
//   Devices, Assets, Sensors, Modbus channels  -- the `devices` entitlement (registry API); owners/
//                                                 admins also see provisioning columns on Devices
//   Query                                      -- the `query` entitlement (timeseries API)
//   Groups                                     -- org owner/admin role (apps/api admin-devices routes)
// LoRaWAN devices and gateways are created here (New device: the model decides, the network server
// is picked in the form, D55); each network server's mirror lives in Administration > Integrations.
// The platform console keeps only the *device model catalog* (vendors/models = decoder keys),
// which is platform-wide, not any one org's devices.
const LABEL: Record<DevicesTabKey, string> = {
  devices: t("devices.tabs.devices"),
  assets: t("devices.tabs.assets"),
  sensors: t("devices.tabs.sensors"),
  channels: t("devices.tabs.channels"),
  query: t("devices.tabs.query"),
  groups: t("devices.tabs.groups"),
  tasks: t("devices.tabs.tasks"),
};
const HELP: Record<DevicesTabKey, string> = {
  devices: t("devices.help.devices"),
  assets: t("devices.help.assets"),
  sensors: t("devices.help.sensors"),
  channels: t("devices.help.channels"),
  query: t("devices.help.query"),
  groups: t("devices.help.groups"),
  tasks: t("devices.help.tasks"),
};

export function DevicesApp({ org, tab: wanted }: { org: string; tab?: DevicesTabKey }) {
  const { data: me } = useQuery(meContextQuery);
  const myOrg = me?.orgs.find((o) => o.slug === org);
  const canAdmin = me?.user.platformRole === "admin" || myOrg?.role === "owner" || myOrg?.role === "admin";
  const tabs = availableDevicesTabs({ apps: myOrg?.apps ?? [], canAdmin });
  const tab = wanted && tabs.includes(wanted) ? wanted : tabs[0];

  return (
    <main className="mx-auto w-full max-w-6xl p-6 md:p-8 xl:max-w-7xl 2xl:max-w-[110rem]">
      <h1 className="text-xl font-bold">{t("apps.devices")}</h1>
      {tab && <p className="mb-5 text-sm text-muted-foreground">{HELP[tab]}</p>}

      <nav className="mb-6 flex flex-wrap gap-1 border-b" role="tablist">
        {tabs.map((k) => (
          <Link
            key={k}
            to="/$org/devices"
            params={{ org }}
            search={(prev) => ({ ...prev, tab: k })}
            role="tab"
            aria-selected={tab === k}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
              tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {LABEL[k]}
          </Link>
        ))}
      </nav>

      {!tab && <p className="text-sm text-muted-foreground">{t("devices.noAccess")}</p>}
      {tab && REGISTRY_TABS.includes(tab) && <RegistryPage tab={tab as RegistryTab} org={org} canAdmin={canAdmin} />}
      {tab === "query" && <QueryBuilder />}
      {tab === "groups" && <GroupsTab org={org} />}
      {tab === "tasks" && <TasksTab org={org} />}
    </main>
  );
}
