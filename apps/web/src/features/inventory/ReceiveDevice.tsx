// D88: Inventory's "Receive device" -- the same Devices form (catalog models only, LoRaWAN / camera / gateway
// set-up included), so a device enters zc8 one way whichever app it starts from. The database gives the new device
// its item here at once (number per the org's numbering, or "to be labeled"); its location and label are set on
// that item.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { NewDevice } from "@/features/devices/NewDevice";
import { registryFetch } from "@/features/registry/api";
import type { Asset } from "@/features/registry/types";
import type { Overview } from "@/lib/inventory";
import { t } from "@/i18n";

export function ReceiveDevice({ org, ov, onClose, onDone }: { org: string; ov: Overview; onClose: () => void; onDone: (msg: string) => void }) {
  const qc = useQueryClient();
  const assets = useQuery({ queryKey: ["registry", "assets", org], queryFn: () => registryFetch<Asset[]>("/assets") });
  const teams = ov.teams.filter((tm) => ov.orgAdmin || ov.editTeams.includes(tm.id));
  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-x-hidden overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{t("inventory.receiveDevice")}</SheetTitle>
          <SheetDescription>{t("inventory.receiveHelp")}</SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-6">
          <NewDevice
            org={org}
            canAdmin={ov.orgAdmin}
            assets={assets.data ?? []}
            teams={teams}
            defaultTeamId={ov.slice ?? ""}
            onCancel={onClose}
            onCreated={async (msg) => {
              await qc.invalidateQueries({ queryKey: ["inventory", org] });
              await qc.invalidateQueries({ queryKey: ["registry"] });
              onDone(msg);
            }}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}
