import { useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { t } from "@/i18n";

// /admin > Settings (DECISIONS.md D61; apps/api/src/settings/catalog.ts is the list): everything
// that used to be an environment variable. Each field says where its value comes from now -- saved
// here, still the old variable, the default -- so an install can move off its .env one group at a
// time. Secrets are write-only.

type Setting = {
  key: string;
  group: string;
  kind: "text" | "url" | "number" | "secret" | "multiline" | "boolean";
  restart: boolean;
  env: string[];
  source: "database" | "environment" | "default" | "unset";
  value: string | null;
};

const settingsQuery = queryOptions({
  queryKey: ["platform-settings"],
  queryFn: async () => {
    const res = await apiFetch(`${API_URL}/api/platform/settings`);
    if (!res.ok) throw new Error(`${res.status}`);
    return (await res.json()) as { settings: Setting[] };
  },
});

// The page's order; a group the catalog (apps/api src/settings/catalog.ts) adds later is shown after these,
// never hidden (sites.releaseKeys was unreachable while "sites" was missing here).
const GROUPS = ["general", "mail", "maps", "nats", "monitoring", "dji", "ocpp", "media", "billing", "sites", "lake", "auth"];
const input = "rounded border bg-background px-2 py-1.5 text-sm";

export function PlatformSettings() {
  const { data, error: loadError } = useQuery(settingsQuery);
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<string, string | null>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => adminCall("PUT", "/api/platform/settings", { values: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== "")) }),
    onMutate: () => setMsg(null),
    onSuccess: () => {
      setValues({});
      setMsg(t("settings.saved"));
      void queryClient.invalidateQueries({ queryKey: settingsQuery.queryKey });
    },
    onError: (e) => setMsg(e instanceof Error ? e.message : String(e)),
  });
  if (loadError) return <p className="rounded bg-destructive/10 px-3 py-2 text-sm text-destructive">{t("signin.loadFailed", { error: loadError.message })}</p>;
  if (!data) return null;

  const source = (s: Setting) =>
    s.source === "environment" ? t("settings.source.environment", { env: s.env.join(" / ") }) : t(`settings.source.${s.source}`);

  return (
    <section className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">{t("settings.help")}</p>
      {[...GROUPS, ...new Set(data.settings.map((s) => s.group).filter((g) => !GROUPS.includes(g)))].map((g) => {
        const rows = data.settings.filter((s) => s.group === g);
        if (!rows.length) return null;
        return (
          <div key={g} className="rounded-xl border bg-card p-4 shadow-xs">
            <h2 className="mb-3 font-semibold">{t(`settings.group.${g}` as Parameters<typeof t>[0])}</h2>
            <div className="flex flex-col gap-3">
              {rows.map((s) => {
                const pending = s.key in values;
                const shown = pending ? (values[s.key] ?? "") : s.kind === "secret" ? "" : s.source === "database" ? (s.value ?? "") : "";
                const placeholder = s.kind === "secret" ? (s.source !== "unset" ? t("settings.keep") : "") : (s.value ?? "");
                return (
                  <label key={s.key} className="flex flex-col gap-1 text-sm">
                    <span className="flex flex-wrap items-baseline gap-2">
                      <span className="font-mono text-xs">{s.key}</span>
                      <span className="text-xs text-muted-foreground">{source(s)}</span>
                      {s.restart && <span className="text-xs text-amber-700 dark:text-amber-300">{t("settings.restart")}</span>}
                    </span>
                    <span className="flex gap-2">
                      {s.kind === "multiline" || (s.kind === "secret" && s.key.startsWith("nats.")) ? (
                        <textarea
                          rows={3}
                          className={`${input} flex-1 font-mono text-xs`}
                          placeholder={placeholder}
                          value={shown}
                          onChange={(e) => setValues({ ...values, [s.key]: e.target.value })}
                        />
                      ) : (
                        <input
                          className={`${input} flex-1`}
                          type={s.kind === "secret" ? "password" : s.kind === "number" ? "number" : "text"}
                          autoComplete="off"
                          placeholder={placeholder}
                          value={shown}
                          onChange={(e) => setValues({ ...values, [s.key]: e.target.value })}
                        />
                      )}
                      {s.source === "database" && (
                        <Button type="button" size="sm" variant="ghost" onClick={() => setValues({ ...values, [s.key]: null })}>
                          {t("settings.clear")}
                        </Button>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        );
      })}
      <div className="sticky bottom-0 flex items-center gap-3 border-t bg-background py-3">
        <Button disabled={save.isPending || Object.keys(values).length === 0} onClick={() => save.mutate()}>
          {t("settings.save")}
        </Button>
        {msg && <span className="text-sm text-muted-foreground">{msg}</span>}
      </div>
    </section>
  );
}
