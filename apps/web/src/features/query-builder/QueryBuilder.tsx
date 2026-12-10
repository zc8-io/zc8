import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import type { ResourceMeta, Sensor, TimeseriesMeta } from "./types";
import { apiFetch } from "@/lib/api";
import { API_URL } from "@/lib/host";
import { t } from "@/i18n";
import { meContextQuery } from "@/lib/me-context";
import { downloadReport } from "@/lib/reports";

// Hardcoded rather than served by an endpoint -- there's only one version today, and adding a
// real "list of versions" API before a second version exists would be speculative. Extend this
// array (newest first, so it's the default selection) when v0.5+ ships. Ported 1:1 from
// apps/api/src/public/index.html, now a React page at /$org/query instead of a static file.
const API_VERSIONS = ["v0.4"];

const TAG_PLACEHOLDERS: Record<string, string> = {
  devEui: "24e124136f484616",
  deviceId: "019f7092-1baa-779f-b712-a9b740f7a6bc",
  deviceModel: "em500_swl",
  macAddress: "aa:bb:cc:dd:ee:ff",
  provider: "chirpstackv4",
  sensorType: "airTemp",
  eventType: "payload_ingest",
};

type RunResult = { kind: "idle" } | { kind: "loading" } | { kind: "exported" } | { kind: "done"; status: number; statusText: string; body: unknown } | { kind: "error"; message: string };

export function QueryBuilder() {
  const [version, setVersion] = useState(API_VERSIONS[0]);
  const [org, setOrg] = useState("");
  const [resourceKey, setResourceKey] = useState("");
  const [endpoint, setEndpoint] = useState<"response" | "export">("response");
  const [format, setFormat] = useState<"parquet" | "csv" | "json">("parquet");
  const [tagValues, setTagValues] = useState<Record<string, string>>({});
  const [selectedSensorIds, setSelectedSensorIds] = useState<Set<string>>(new Set());
  const [sensorSearch, setSensorSearch] = useState("");
  const [fields, setFields] = useState({ deviceId: true, assetId: true, identity: true });
  const [timeMode, setTimeMode] = useState<"interval" | "range">("interval");
  const [interval, setInterval_] = useState("");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [limit, setLimit] = useState("");
  const [builtUrl, setBuiltUrl] = useState("");
  const [result, setResult] = useState<RunResult>({ kind: "idle" });
  // "PDF": the same selection and time window as a data report (Reports app, server-rendered).
  const { data: me } = useQuery(meContextQuery);
  const canPdf = !!me?.orgs.find((o) => o.slug === org)?.apps.includes("reports");
  // D89: the same selection as SQL in Data analysis (every reading kept, any period, joins with devices/places/units)
  const canAnalysis = !!me?.orgs.find((o) => o.slug === org)?.apps.includes("analysis");
  function analysisSql(): string {
    const q = (v: string) => `'${v.replaceAll("'", "''")}'`;
    const snake = (v: string) => v.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    const where: string[] = [];
    const picked = (sensorsQuery.data ?? []).filter((s) => selectedSensorIds.has(s.sensor_id));
    if (picked.length) where.push(`(${picked.map((s) => `(r.device_id = ${q(s.device_id)} and r.sensor_type = ${q(s.sensor_type)})`).join("\n    or ")})`);
    const devs = (tagValues.deviceId ?? "").split(",").map((v) => v.trim()).filter(Boolean);
    if (devs.length) where.push(`r.device_id in (${devs.map(q).join(", ")})`);
    const types = (tagValues.sensorType ?? "").split(",").map(snake).filter(Boolean);
    if (types.length) where.push(`r.sensor_type in (${types.map(q).join(", ")})`);
    if (timeMode === "range" && startTime) where.push(`r.time >= TIMESTAMPTZ ${q(new Date(startTime).toISOString())}`);
    if (timeMode === "range" && endTime) where.push(`r.time < TIMESTAMPTZ ${q(new Date(endTime).toISOString())}`);
    if (timeMode === "interval") where.push(`r.time >= now() - interval ${Math.max(1, Number(interval) || 60)} minute`);
    return `-- from Devices › Query: the same selection, every reading kept (lake)
select r.time, r.device_id, d.device_model, r.sensor_type, st.unit, coalesce(r.value_float, r.value_int, r.value_bool::int) as value
from readings r
left join devices d on d.id = r.device_id
left join sensor_types st on st.code = r.sensor_type
where ${where.join("\n  and ")}
order by r.time desc`;
  }
  const [pdfState, setPdfState] = useState<{ busy: boolean; error?: string }>({ busy: false });
  async function downloadPdf() {
    const end = timeMode === "range" && endTime ? new Date(endTime) : new Date();
    const start = timeMode === "range" && startTime ? new Date(startTime) : new Date(end.getTime() - (Number(interval) || 1) * 60_000);
    setPdfState({ busy: true });
    try {
      await downloadReport(org, {
        template: "data",
        selection: { sensors: [...selectedSensorIds] },
        params: { includeReadings: true },
        period: "custom",
        periodStart: start.toISOString(),
        periodEnd: end.toISOString(),
      });
      setPdfState({ busy: false });
    } catch (e) {
      setPdfState({ busy: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const apiBase = `${API_URL}/api/timeseries/${version}`;

  const metaQuery = useQuery({
    queryKey: ["timeseries-meta", version],
    queryFn: async (): Promise<TimeseriesMeta> => {
      const res = await apiFetch(`${apiBase}/_meta`);
      if (!res.ok) throw new Error(`_meta responded ${res.status}`);
      const meta: TimeseriesMeta = await res.json();
      if (!org && meta.orgs.length > 0) setOrg(meta.orgs[0]);
      return meta;
    },
  });

  const resourceOptions = useMemo(() => {
    if (!metaQuery.data) return [];
    const options: { key: string; meta: ResourceMeta }[] = [];
    for (const [domain, resources] of Object.entries(metaQuery.data.domains)) {
      for (const [resource, meta] of Object.entries(resources)) {
        options.push({ key: `${domain}/${resource}`, meta });
      }
    }
    return options;
  }, [metaQuery.data]);

  const currentResource = resourceOptions.find((r) => r.key === resourceKey)?.meta;
  const hasSensorPicker = currentResource?.tags.includes("sensorId") ?? false;
  const hasAssetSlug = currentResource?.tags.includes("assetId") ?? false;

  const sensorsQuery = useQuery({
    queryKey: ["timeseries-sensors", version, org],
    queryFn: async (): Promise<Sensor[]> => {
      const res = await apiFetch(`${apiBase}/${org}/sensors`);
      return res.ok ? res.json() : [];
    },
    enabled: Boolean(org) && hasSensorPicker,
  });

  const sensorsByDevice = useMemo(() => {
    const map = new Map<string, Sensor[]>();
    for (const s of sensorsQuery.data ?? []) {
      if (!map.has(s.device_id)) map.set(s.device_id, []);
      map.get(s.device_id)!.push(s);
    }
    return map;
  }, [sensorsQuery.data]);

  function buildUrl(): string {
    const [domain, resource] = resourceKey.split("/");
    let path = `${apiBase}/${org}/${domain}/${resource}`;
    if (endpoint === "export") path += "/export";

    const params = new URLSearchParams();
    if (endpoint === "export") params.set("format", format);

    const tagMap = new Map<string, string[]>();
    for (const [tag, value] of Object.entries(tagValues)) {
      if (tag === "sensorId" || !value.trim()) continue;
      tagMap.set(tag, [value.trim()]);
    }
    if (selectedSensorIds.size > 0) tagMap.set("sensorId", [...selectedSensorIds]);
    for (const [tag, values] of tagMap) params.set(tag, values.join(","));

    if (timeMode === "interval") {
      if (interval) params.set("interval", interval);
    } else {
      // datetime-local has no timezone of its own -- new Date(value) parses it as the
      // browser's local wall-clock time; toISOString() converts that to the explicit-UTC
      // format the API requires (it rejects an unmarked datetime rather than guessing).
      if (startTime) params.set("startTime", new Date(startTime).toISOString());
      if (endTime) params.set("endTime", new Date(endTime).toISOString());
    }
    if (limit) params.set("limit", limit);

    if (endpoint !== "export") {
      const selected: string[] = [];
      if (fields.deviceId) selected.push("deviceId");
      if (fields.assetId) selected.push("assetId");
      if (fields.identity) selected.push("devEui", "macAddress");
      if (selected.length < 4) params.set("fields", selected.join(","));
    }

    const qs = params.toString();
    return qs ? `${path}?${qs}` : path;
  }

  async function run() {
    const url = buildUrl();
    setBuiltUrl(url);

    if (endpoint === "export") {
      window.open(url, "_blank");
      setResult({ kind: "exported" });
      return;
    }

    setResult({ kind: "loading" });
    try {
      const res = await apiFetch(url);
      const body = await res.json();
      setResult({ kind: "done", status: res.status, statusText: res.statusText, body });
    } catch (err) {
      setResult({ kind: "error", message: String(err) });
    }
  }

  const filteredDevices = useMemo(() => {
    const q = sensorSearch.trim().toLowerCase();
    return [...sensorsByDevice.entries()]
      .map(([deviceId, sensors]) => {
        const first = sensors[0];
        const identity = first.dev_eui ?? first.mac_address ?? deviceId;
        const header = `${first.device_model ?? "unknown model"} · ${identity} (${sensors.length})`;
        const groupHaystack = `${first.device_model ?? ""} ${identity} ${deviceId}`.toLowerCase();
        const rows = sensors
          .map((s) => {
            const label = s.sensor_name ?? s.sensor_type;
            const haystack = `${groupHaystack} ${label} ${s.sensor_type} ${s.sensor_id}`.toLowerCase();
            return { sensor: s, label, haystack };
          })
          .filter((r) => !q || r.haystack.includes(q));
        return { deviceId, header, rows, visible: !q || groupHaystack.includes(q) || rows.length > 0 };
      })
      .filter((d) => d.visible);
  }, [sensorsByDevice, sensorSearch]);

  return (
    <div className="max-w-3xl">
      <p className="mb-6 text-sm text-muted-foreground">{t("query.intro")}</p>

      <fieldset className="mb-4 rounded-lg border p-4">
        <legend className="px-1 text-xs font-semibold uppercase text-muted-foreground">{t("query.target")}</legend>
        <div className="flex flex-wrap gap-4">
          <Field label="version">
            <select value={version} onChange={(e) => setVersion(e.target.value)} className="rounded border px-2 py-1.5 text-sm">
              {API_VERSIONS.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
          </Field>
          <Field label="org">
            <select value={org} onChange={(e) => setOrg(e.target.value)} className="rounded border px-2 py-1.5 text-sm">
              {(metaQuery.data?.orgs ?? []).map((o) => (
                <option key={o} value={o}>{o}</option>
              ))}
            </select>
          </Field>
          <Field label="domain / resource">
            <select value={resourceKey} onChange={(e) => setResourceKey(e.target.value)} className="min-w-48 rounded border px-2 py-1.5 text-sm">
              <option value="">—</option>
              {resourceOptions.map((r) => (
                <option key={r.key} value={r.key}>{r.key}</option>
              ))}
            </select>
          </Field>
          <Field label="endpoint">
            <select
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value as "response" | "export")}
              className="rounded border px-2 py-1.5 text-sm"
            >
              <option value="response" disabled={currentResource ? !currentResource.shaped : false}>{t("query.response")}</option>
              <option value="export">{t("query.export")}</option>
            </select>
          </Field>
          {endpoint === "export" && (
            <Field label="format">
              <select value={format} onChange={(e) => setFormat(e.target.value as typeof format)} className="rounded border px-2 py-1.5 text-sm">
                <option value="parquet">parquet (.zip)</option>
                <option value="csv">csv</option>
                <option value="json">json</option>
              </select>
            </Field>
          )}
        </div>
        {currentResource && !currentResource.shaped && (
          <p className="mt-2 text-xs text-muted-foreground">
            This resource has no sensor_type/value columns — only Export is available (Response would 400).
          </p>
        )}
      </fieldset>

      <fieldset className="mb-4 rounded-lg border p-4">
        <legend className="px-1 text-xs font-semibold uppercase text-muted-foreground">
          {t("query.tagFilters")}
        </legend>
        <div className="flex flex-col gap-3">
          {currentResource?.tags
            .filter((tag) => tag !== "sensorId")
            .map((tag) => (
              <Field key={tag} label={tag}>
                <input
                  type="text"
                  value={tagValues[tag] ?? ""}
                  onChange={(e) => setTagValues((prev) => ({ ...prev, [tag]: e.target.value }))}
                  placeholder={t("query.eg", { v: TAG_PLACEHOLDERS[tag] ?? tag })}
                  className="rounded border px-2 py-1.5 text-sm"
                />
              </Field>
            ))}
          {hasAssetSlug && (
            <Field label="assetSlug">
              <input
                type="text"
                value={tagValues.assetSlug ?? ""}
                onChange={(e) => setTagValues((prev) => ({ ...prev, assetSlug: e.target.value }))}
                placeholder={t("query.eg", { v: "asset-1" })}
                className="rounded border px-2 py-1.5 text-sm"
              />
            </Field>
          )}
          {hasSensorPicker && (
            <div className="flex flex-col gap-1">
              <label className="text-xs text-muted-foreground">sensorId — {t("query.searchSelect")}</label>
              <input
                type="text"
                value={sensorSearch}
                onChange={(e) => setSensorSearch(e.target.value)}
                placeholder={t("query.sensorFilter")}
                className="rounded border px-2 py-1.5 text-sm"
              />
              <div className="max-h-64 overflow-auto rounded border bg-muted/30 p-2">
                {!sensorsQuery.data ? (
                  <p className="text-xs text-muted-foreground">{t("query.loadingSensors")}</p>
                ) : sensorsQuery.data.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t("query.registryUnavailable")}</p>
                ) : (
                  filteredDevices.map((d) => (
                    <details key={d.deviceId} open={Boolean(sensorSearch)}>
                      <summary className="cursor-pointer py-1 text-sm hover:text-primary">{d.header}</summary>
                      {d.rows.map(({ sensor, label }) => (
                        <div key={sensor.sensor_id} className="flex items-center gap-2 py-1 pl-5">
                          <input
                            type="checkbox"
                            id={`sensor-${sensor.sensor_id}`}
                            checked={selectedSensorIds.has(sensor.sensor_id)}
                            onChange={(e) =>
                              setSelectedSensorIds((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(sensor.sensor_id);
                                else next.delete(sensor.sensor_id);
                                return next;
                              })
                            }
                          />
                          <label htmlFor={`sensor-${sensor.sensor_id}`} className="text-sm">
                            {label} <span className="text-muted-foreground">({sensor.sensor_type})</span>
                          </label>
                        </div>
                      ))}
                    </details>
                  ))
                )}
              </div>
              {selectedSensorIds.size > 0 && (
                <p className="text-xs text-muted-foreground">{t("query.sensorsSelected", { n: selectedSensorIds.size })}</p>
              )}
            </div>
          )}
        </div>
      </fieldset>

      {endpoint !== "export" && (
        <fieldset className="mb-4 rounded-lg border p-4">
          <legend className="px-1 text-xs font-semibold uppercase text-muted-foreground">
            {t("query.responseFields")}
          </legend>
          <div className="flex gap-4 text-sm">
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={fields.deviceId} onChange={(e) => setFields((f) => ({ ...f, deviceId: e.target.checked }))} /> device_id
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={fields.assetId} onChange={(e) => setFields((f) => ({ ...f, assetId: e.target.checked }))} /> asset_id
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={fields.identity} onChange={(e) => setFields((f) => ({ ...f, identity: e.target.checked }))} /> dev_eui / mac_address
            </label>
          </div>
        </fieldset>
      )}

      <fieldset className="mb-4 rounded-lg border p-4">
        <legend className="px-1 text-xs font-semibold uppercase text-muted-foreground">{t("query.timeWindow")}</legend>
        <div className="mb-3 flex gap-4 text-sm">
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={timeMode === "interval"} onChange={() => setTimeMode("interval")} /> {t("query.relative")}
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={timeMode === "range"} onChange={() => setTimeMode("range")} /> {t("query.absolute")}
          </label>
        </div>
        <div className="flex flex-wrap gap-4">
          {timeMode === "interval" ? (
            <Field label="interval (minutes)">
              <input type="number" min={1} value={interval} onChange={(e) => setInterval_(e.target.value)} placeholder={`1 (${t("query.default")})`} className="w-32 rounded border px-2 py-1.5 text-sm" />
            </Field>
          ) : (
            <>
              <Field label="startTime">
                <input type="datetime-local" value={startTime} onChange={(e) => setStartTime(e.target.value)} className="rounded border px-2 py-1.5 text-sm" />
              </Field>
              <Field label="endTime">
                <input type="datetime-local" value={endTime} onChange={(e) => setEndTime(e.target.value)} className="rounded border px-2 py-1.5 text-sm" />
              </Field>
            </>
          )}
          <Field label="limit">
            <input type="number" min={1} max={100_000} value={limit} onChange={(e) => setLimit(e.target.value)} placeholder={`1000 (${t("query.default")})`} className="w-32 rounded border px-2 py-1.5 text-sm" />
          </Field>
        </div>
      </fieldset>

      <Button onClick={run} disabled={!org || !resourceKey}>{t("query.run")}</Button>
      {canPdf && (
        <Button variant="outline" className="ml-2" disabled={!org || selectedSensorIds.size === 0 || pdfState.busy} onClick={() => void downloadPdf()} title={t("query.pdfHelp")}>
          {t("query.pdf")}
        </Button>
      )}
      {canAnalysis && (
        <Button variant="outline" className="ml-2" disabled={!org} title={t("query.analysisHelp")} onClick={() => window.location.assign(`/${org}/analysis?sql=${encodeURIComponent(analysisSql())}`)}>
          {t("query.analysis")}
        </Button>
      )}
      {pdfState.error && <p className="mt-2 text-sm text-destructive">{pdfState.error}</p>}

      <div className="my-4 flex gap-2">
        <input type="text" readOnly value={builtUrl} placeholder={t("query.urlPlaceholder")} className="flex-1 rounded border px-2 py-1.5 font-mono text-xs" />
        <Button
          variant="outline"
          size="sm"
          onClick={() => builtUrl && navigator.clipboard.writeText(builtUrl)}
        >
          {t("query.copy")}
        </Button>
      </div>

      {result.kind !== "idle" && (
        <div className={`max-h-96 overflow-auto rounded-lg border p-4 ${result.kind === "error" || (result.kind === "done" && !(result.status >= 200 && result.status < 300)) ? "border-destructive/50 bg-destructive/10" : ""}`}>
          {result.kind === "loading" && <p className="text-sm font-semibold">{t("common.loading")}</p>}
          {result.kind === "exported" && <p className="text-sm font-semibold">{t("query.exported")}</p>}
          {result.kind === "error" && <p className="text-sm font-semibold">{t("query.failed")}: {result.message}</p>}
          {result.kind === "done" && (
            <>
              <p className="mb-2 text-sm font-semibold">{result.status} {result.statusText}</p>
              <pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify(result.body, null, 2)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-xs text-muted-foreground">{label}</label>
      {children}
    </div>
  );
}
