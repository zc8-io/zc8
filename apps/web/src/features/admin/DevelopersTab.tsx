import { useMemo, useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { strToU8, zipSync } from "fflate";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { fmtDateTime, t } from "@/i18n";
import { ApiKeysTab } from "./ApiKeysAdmin";

// Developers (D90): everything someone needs to build on this org's data -- secret keys for servers (ApiKeysTab),
// publishable keys for browser apps (read-only, chosen devices and origins, traded for 15-minute tokens), a
// stand-alone app template (Vite + React + the zc8 SDK) downloaded with its .env filled in, and examples.

// The template, bundled at build time from packages/create-zc8-app (the same files `pnpm create zc8-app` copies).
const TEMPLATE = import.meta.glob("../../../../../packages/create-zc8-app/template/**/*", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

type PubKey = { id: string; name: string; kind: string; token?: string; origins: string[]; deviceIds: string[] | null; createdAt: string; lastUsedAt: string | null; revokedAt: string | null };
type Dev = { id: string; device_model: string; serial_number: string | null; dev_eui: string | null };

const keysQuery = (org: string) =>
  queryOptions({
    queryKey: ["org-api-keys", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/admin/api-keys`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as { keys: PubKey[] };
    },
  });

const publicApi = () => (API_URL && /^https?:/.test(API_URL) ? API_URL : window.location.origin).replace(/\/+$/, "");

function Section({ title, help, children }: { title: string; help?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <div>
        <h2 className="font-semibold">{title}</h2>
        {help && <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{help}</p>}
      </div>
      {children}
    </section>
  );
}

function Code({ children }: { children: string }) {
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs leading-relaxed">{children}</pre>
      <Button size="xs" variant="outline" className="absolute top-2 right-2" onClick={() => void navigator.clipboard.writeText(children)}>
        {t("common.copy")}
      </Button>
    </div>
  );
}

export function DevelopersTab({ org }: { org: string }) {
  const queryClient = useQueryClient();
  const { data } = useQuery(keysQuery(org));
  const devices = useQuery({
    queryKey: ["org-admin-devices-lite", org],
    queryFn: async () => ((await (await apiFetch(`${API_URL}/api/orgs/${org}/admin/devices`)).json()) as { devices: Dev[] }).devices,
  });
  const pubKeys = (data?.keys ?? []).filter((k) => k.kind === "publishable");
  const active = pubKeys.filter((k) => !k.revokedAt);
  const [name, setName] = useState("");
  const [origins, setOrigins] = useState("http://localhost:5173");
  const [picked, setPicked] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [forZip, setForZip] = useState<string>("");
  const base = `/api/orgs/${org}/admin/api-keys`;
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["org-api-keys", org] }),
  });
  const shown = useMemo(() => (devices.data ?? []).filter((d) => !filter || `${d.device_model} ${d.serial_number ?? ""} ${d.dev_eui ?? ""}`.toLowerCase().includes(filter.toLowerCase())).slice(0, 200), [devices.data, filter]);
  const zipKey = active.find((k) => k.id === forZip)?.token ?? active[0]?.token ?? "zpk1_";
  const url = publicApi();

  function downloadTemplate() {
    const files: Record<string, Uint8Array> = {};
    for (const [path, text] of Object.entries(TEMPLATE)) {
      let rel = path.split("/template/")[1]!;
      if (rel === "_gitignore") rel = ".gitignore";
      if (rel === "_env.example") rel = ".env.example";
      files[`my-zc8-app/${rel}`] = strToU8(text);
    }
    files["my-zc8-app/.env"] = strToU8(`VITE_ZC8_URL=${url}\nVITE_ZC8_KEY=${zipKey}\n`);
    const blob = new Blob([zipSync(files) as Uint8Array<ArrayBuffer>], { type: "application/zip" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "my-zc8-app.zip";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div className="space-y-6">
      <p className="max-w-3xl text-sm text-muted-foreground">{t("developers.help")}</p>

      <Section title={t("developers.start.title")} help={t("developers.start.help")}>
        <div className="flex flex-wrap items-center gap-3">
          {active.length > 1 && (
            <select className="h-9 rounded-md border bg-background px-2 text-sm" value={forZip} onChange={(e) => setForZip(e.target.value)} aria-label={t("developers.pub.title")}>
              {active.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </select>
          )}
          <Button onClick={downloadTemplate}>
            <Download className="size-4" /> {t("developers.start.download")}
          </Button>
          {!active.length && <span className="text-xs text-amber-700 dark:text-amber-400">{t("developers.start.noKey")}</span>}
        </div>
        <Code>{`pnpm create zc8-app my-app --url ${url} --key ${zipKey}\ncd my-app && pnpm install && pnpm dev`}</Code>
      </Section>

      <Section title={t("developers.pub.title")} help={t("developers.pub.help")}>
        <form
          className="grid gap-3 md:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            const list = origins.split(/[\s,]+/).filter(Boolean);
            if (!name.trim() || !list.length) return;
            run.mutate(async () => {
              await adminCall("POST", base, { name: name.trim(), kind: "publishable", scopes: ["read", "stream"], origins: list, ...(picked.length ? { deviceIds: picked } : {}) });
              setName("");
              setPicked([]);
            });
          }}
        >
          <div className="space-y-3">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {t("apiKeys.name")}
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} placeholder={t("developers.pub.namePlaceholder")} className="rounded border bg-background px-2 py-1.5 text-sm text-foreground" />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {t("developers.pub.origins")}
              <textarea value={origins} onChange={(e) => setOrigins(e.target.value)} rows={3} className="rounded border bg-background px-2 py-1.5 font-mono text-sm text-foreground" />
              <span>{t("developers.pub.originsHelp")}</span>
            </label>
            <Button type="submit" size="sm" disabled={run.isPending || !name.trim()}>
              {t("developers.pub.create")}
            </Button>
          </div>
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <span>
              {t("developers.pub.devices")} · {picked.length ? t("developers.pub.picked", { n: picked.length }) : t("developers.pub.allDevices")}
            </span>
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("developers.pub.filter")} className="rounded border bg-background px-2 py-1 text-sm text-foreground" />
            <div className="max-h-48 overflow-auto rounded border p-1">
              {shown.map((d) => (
                <label key={d.id} className="flex items-center gap-2 px-1 py-0.5 text-sm text-foreground">
                  <input type="checkbox" checked={picked.includes(d.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id))} />
                  <span className="font-medium">{d.device_model}</span>
                  <span className="truncate text-xs text-muted-foreground">{d.serial_number ?? d.dev_eui ?? d.id.slice(0, 8)}</span>
                </label>
              ))}
            </div>
          </div>
        </form>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="py-1">{t("apiKeys.name")}</th>
              <th>{t("apiKeys.key")}</th>
              <th>{t("developers.pub.origins")}</th>
              <th>{t("developers.pub.devices")}</th>
              <th>{t("apiKeys.lastUsed")}</th>
              <th />
            </tr>
          </thead>
          <tbody className="divide-y">
            {pubKeys.map((k) => (
              <tr key={k.id} className={k.revokedAt ? "text-muted-foreground line-through" : ""}>
                <td className="py-1.5">{k.name}</td>
                <td className="font-mono text-xs">
                  {k.token}{" "}
                  {!k.revokedAt && k.token && (
                    <Button size="xs" variant="ghost" onClick={() => void navigator.clipboard.writeText(k.token!)}>
                      {t("common.copy")}
                    </Button>
                  )}
                </td>
                <td className="font-mono text-xs">{k.origins.join(" ")}</td>
                <td>{k.deviceIds ? k.deviceIds.length : t("developers.pub.allDevices")}</td>
                <td>{k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : "—"}</td>
                <td className="text-right">
                  {!k.revokedAt && (
                    <Button size="xs" variant="outline" disabled={run.isPending} onClick={() => confirm(t("apiKeys.revokeConfirm", { name: k.name })) && run.mutate(() => adminCall("DELETE", `${base}/${k.id}`))}>
                      {t("apiKeys.revoke")}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
            {data && !pubKeys.length && (
              <tr>
                <td colSpan={6} className="py-4 text-center text-muted-foreground">
                  {t("developers.pub.none")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </Section>

      <Section title={t("developers.secret.title")} help={t("developers.secret.help")}>
        <ApiKeysTab org={org} />
      </Section>

      <Section title={t("developers.examples.title")} help={t("developers.examples.help")}>
        <h3 className="text-sm font-medium">curl</h3>
        <Code>{`curl -H "Authorization: Bearer $ZC8_KEY" ${url}/api/v1/devices\ncurl -H "Authorization: Bearer $ZC8_KEY" "${url}/api/v1/devices/<device-id>/series?types=air_temp&points=200"`}</Code>
        <h3 className="text-sm font-medium">{t("developers.examples.python")}</h3>
        <Code>{`# pip install requests duckdb pandas   -- a secret key with the "lake" scope
import io, os, requests, duckdb
r = requests.post("${url}/api/v1/lake/sql", headers={"Authorization": f"Bearer {os.environ['ZC8_KEY']}"},
                  json={"sql": "select * from readings where time >= now() - interval 30 day", "format": "parquet"})
r.raise_for_status()
open("readings.parquet", "wb").write(r.content)
print(duckdb.sql("select sensor_type, avg(value_float) from 'readings.parquet' group by 1").df())`}</Code>
        <h3 className="text-sm font-medium">{t("developers.examples.video")}</h3>
        <Code>{`# pip install requests opencv-python   -- a secret key with the "video" scope
import os, requests, cv2
links = requests.get("${url}/api/v1/streams/<stream-id>/play", headers={"Authorization": f"Bearer {os.environ['ZC8_KEY']}"}).json()
cap = cv2.VideoCapture(links["rtsp"])   # local network; links["srt"] across the internet. Valid 10 minutes: ask again to renew
ok, frame = cap.read()`}</Code>
        <h3 className="text-sm font-medium">JavaScript (@zc8/sdk)</h3>
        <Code>{`import { createClient } from "@zc8/sdk";   // or the template's src/zc8.ts
const zc8 = createClient({ url: "${url}", publishableKey: "${zipKey}" });
const devices = await zc8.devices();
const stop = zc8.live([devices[0].id], (r) => console.log(r.sensorType, r.value));`}</Code>
      </Section>
    </div>
  );
}
