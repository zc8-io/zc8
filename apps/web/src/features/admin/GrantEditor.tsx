import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { APP_ROLES, isAppSlug, scopeKindsFor, type AppRole, type GrantScope, type ScopeKind } from "@zc8/types";
import { orgDevicesQuery } from "@/lib/admin-api";
import { overviewQuery as benchesQuery } from "@/lib/testbench";
import { t } from "@/i18n";

// A team's grant on one app (DECISIONS.md D43): its role there and what its view covers. Saved at
// once (PATCH /api/orgs/:org/teams/:team/apps/:app { role } | { scope }).
const cls = "h-7 rounded border bg-background px-1.5 text-xs";

export function GrantEditor({
  org,
  app,
  grant,
  disabled,
  onSave,
}: {
  org: string;
  app: string;
  grant: { role: AppRole; scope: GrantScope } | undefined;
  disabled: boolean;
  onSave: (patch: { role?: AppRole; scope?: GrantScope }) => void;
}) {
  const role = grant?.role ?? "viewer";
  const scope = grant?.scope ?? { kind: "org" as const };
  const kinds = isAppSlug(app) ? scopeKindsFor(app) : (["org"] as const);
  const needsList = scope.kind === "assets" || scope.kind === "groups" || scope.kind === "items";
  const devices = useQuery({ ...orgDevicesQuery(org), enabled: needsList && scope.kind !== "items" });
  const benches = useQuery({ ...benchesQuery(org, undefined), enabled: scope.kind === "items" && app === "testbench" });
  const options: { id: string; name: string }[] =
    scope.kind === "assets"
      ? (devices.data?.assets ?? []).map((a) => ({ id: a.id, name: a.name }))
      : scope.kind === "groups"
        ? (devices.data?.groups ?? []).map((g) => ({ id: g.id, name: g.name }))
        : scope.kind === "items"
          ? (benches.data?.benches ?? []).map((b) => ({ id: b.id, name: b.code ? `${b.code} · ${b.name}` : b.name }))
          : [];
  const ids = "ids" in scope ? scope.ids : [];
  const nameOf = (id: string) => options.find((o) => o.id === id)?.name ?? id.slice(0, 8);
  const setKind = (kind: ScopeKind) => onSave({ scope: kind === "org" || kind === "owned" ? { kind } : { kind, ids: [] } });
  const setIds = (next: string[]) => needsList && onSave({ scope: { kind: scope.kind as "assets" | "groups" | "items", ids: next } });

  return (
    <div className="flex flex-wrap items-center gap-1.5 pl-5 text-xs">
      <select className={cls} value={role} disabled={disabled} aria-label={t("grants.role")} onChange={(e) => onSave({ role: e.target.value as AppRole })}>
        {APP_ROLES.map((r) => (
          <option key={r} value={r}>
            {t(`grants.roles.${r}`)}
          </option>
        ))}
      </select>
      {kinds.length > 1 && (
        <select className={cls} value={scope.kind} disabled={disabled} aria-label={t("grants.scope")} onChange={(e) => setKind(e.target.value as ScopeKind)}>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {t(`grants.kinds.${k}`)}
            </option>
          ))}
        </select>
      )}
      {needsList && (
        <>
          {ids.map((id) => (
            <span key={id} className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5">
              {nameOf(id)}
              <button type="button" disabled={disabled} onClick={() => setIds(ids.filter((x) => x !== id))} aria-label={t("common.remove")}>
                <X className="size-3" />
              </button>
            </span>
          ))}
          {!ids.length && <span className="text-amber-700 dark:text-amber-300">{t("grants.none")}</span>}
          <select className={cls} value="" disabled={disabled} aria-label={t("grants.pick")} onChange={(e) => e.target.value && setIds([...ids, e.target.value])}>
            <option value="">+ {t("grants.pick")}</option>
            {options
              .filter((o) => !ids.includes(o.id))
              .map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
          </select>
        </>
      )}
    </div>
  );
}
