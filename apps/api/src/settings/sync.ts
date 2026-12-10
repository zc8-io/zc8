// Every replica re-reads settings the moment an admin saves one (replica bus, src/lib/bus.ts),
// instead of waiting for the 30 s refresh.
import { busSubscribe } from "../lib/bus";
import { invalidateContext } from "../access/guard";
import { invalidateLoginPolicy } from "../login/policy";
import { invalidateSsoOrigins } from "../login/origins";
import { invalidateOrgSettings, reloadSettings } from "./store";

busSubscribe("settings.changed", (_subject, data) => {
  const orgId = (data as { orgId?: string } | null)?.orgId;
  void reloadSettings();
  invalidateOrgSettings(orgId);
  invalidateLoginPolicy(orgId);
  invalidateSsoOrigins();
  invalidateContext();
});
