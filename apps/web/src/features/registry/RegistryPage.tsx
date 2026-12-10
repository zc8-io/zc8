import { useState } from "react";
import { t } from "@/i18n";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { registryFetch } from "./api";
import type { Asset, Device, Sensor, ModbusChannel } from "./types";
import { AssetsTab } from "./AssetsTab";
import { DevicesTab } from "./DevicesTab";
import { SensorsTab } from "./SensorsTab";
import { ChannelsTab } from "./ChannelsTab";
import { LiveFeed } from "@/features/devices/LiveFeed";

export type Status = { message: string; kind: "ok" | "error" } | null;

export type RegistryTab = "assets" | "devices" | "sensors" | "channels";

// Rendered as tabs of the Devices app (features/devices/DevicesApp.tsx), which owns the tab bar.
export function RegistryPage({ tab, org, canAdmin }: { tab: RegistryTab; org: string; canAdmin: boolean }) {
  const [status, setStatus] = useState<Status>(null);
  const queryClient = useQueryClient();

  const assetsQuery = useQuery({ queryKey: ["registry", "assets"], queryFn: () => registryFetch<Asset[]>("/assets") });
  const devicesQuery = useQuery({ queryKey: ["registry", "devices"], queryFn: () => registryFetch<Device[]>("/devices") });
  const sensorsQuery = useQuery({ queryKey: ["registry", "sensors"], queryFn: () => registryFetch<Sensor[]>("/sensors") });
  const channelsQuery = useQuery({ queryKey: ["registry", "channels"], queryFn: () => registryFetch<ModbusChannel[]>("/modbus-channels") });

  async function reload() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["registry", "assets"] }),
      queryClient.invalidateQueries({ queryKey: ["registry", "devices"] }),
      queryClient.invalidateQueries({ queryKey: ["registry", "sensors"] }),
      queryClient.invalidateQueries({ queryKey: ["registry", "channels"] }),
    ]);
  }

  const loading = !assetsQuery.data || !devicesQuery.data || !sensorsQuery.data || !channelsQuery.data;

  return (
    <div>
      {status && (
        <div className={`mb-4 rounded-lg px-3 py-2 text-sm ${status.kind === "error" ? "bg-destructive/10 text-destructive" : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"}`}>
          {status.message}
        </div>
      )}

      {loading ? (
        <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
      ) : (
        <>
          {tab !== "channels" && <LiveFeed org={org} mode={tab} devices={devicesQuery.data!} assets={assetsQuery.data!} sensors={sensorsQuery.data!} />}
          {tab === "assets" && (
            <AssetsTab assets={assetsQuery.data!} devices={devicesQuery.data!} sensors={sensorsQuery.data!} reload={reload} setStatus={setStatus} />
          )}
          {tab === "devices" && (
            <DevicesTab
              org={org}
              canAdmin={canAdmin}
              devices={devicesQuery.data!}
              assets={assetsQuery.data!}
              sensors={sensorsQuery.data!}
              reload={reload}
              setStatus={setStatus}
            />
          )}
          {tab === "sensors" && (
            <SensorsTab
              sensors={sensorsQuery.data!}
              devices={devicesQuery.data!}
              assets={assetsQuery.data!}
              reload={reload}
              setStatus={setStatus}
            />
          )}
          {tab === "channels" && (
            <ChannelsTab
              channels={channelsQuery.data!}
              devices={devicesQuery.data!}
              sensors={sensorsQuery.data!}
              reload={reload}
              setStatus={setStatus}
            />
          )}
        </>
      )}

    </div>
  );
}
