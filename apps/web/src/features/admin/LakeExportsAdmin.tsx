import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { fmtDateTime, t } from "@/i18n";

// D91 first connector: a daily Parquet file of the org's readings in its own S3-compatible bucket
// (apps/api/src/routes/lake-exports.ts; services/output/lake sends them). The secret key is never shown again.
type Exp = { id: string; name: string; endpoint: string | null; region: string; bucket: string; prefix: string; pathStyle: boolean; accessKeyId: string; startDay: string; lastDay: string | null; lastStatus: string | null; lastAt: string | null; enabled: boolean };

export function LakeExportsAdmin({ org }: { org: string }) {
  const qc = useQueryClient();
  const base = `/api/orgs/${org}/integrations/lake-exports`;
  const { data } = useQuery({ queryKey: ["lake-exports", org], queryFn: async () => ((await (await apiFetch(`${API_URL}${base}`)).json()) as { exports: Exp[] }).exports });
  const empty = { name: "", endpoint: "", region: "us-east-1", bucket: "", prefix: "zc8", pathStyle: false, accessKeyId: "", secret: "", startDay: "" };
  const [f, setF] = useState(empty);
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["lake-exports", org] }),
  });
  const input = "rounded border bg-background px-2 py-1.5 text-sm text-foreground";
  const field = (k: keyof typeof empty, label: string, extra: Partial<React.InputHTMLAttributes<HTMLInputElement>> = {}) => (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <input className={input} value={String(f[k])} onChange={(e) => setF({ ...f, [k]: e.target.value })} {...extra} />
    </label>
  );
  return (
    <div className="grid gap-3">
      <p className="text-sm text-muted-foreground">{t("exports.lead")}</p>
      <ul className="divide-y rounded border">
        {(data ?? []).map((x) => (
          <li key={x.id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
            <span className="min-w-0 flex-1">
              <span className="font-medium">{x.name}</span>{" "}
              <span className="font-mono text-xs text-muted-foreground">
                s3://{x.bucket}/{x.prefix}/date=…/readings.parquet{x.endpoint ? ` @ ${x.endpoint}` : ""}
              </span>
              <span className="block text-xs text-muted-foreground">
                {x.lastDay ? t("exports.upTo", { day: x.lastDay }) : t("exports.from", { day: x.startDay })}
                {x.lastStatus && ` · ${x.lastStatus}`}
                {x.lastAt && ` · ${fmtDateTime(x.lastAt)}`}
              </span>
            </span>
            <Button size="xs" variant="outline" disabled={run.isPending} onClick={() => run.mutate(() => adminCall("PATCH", `${base}/${x.id}`, { enabled: !x.enabled }))}>
              {x.enabled ? t("exports.pause") : t("exports.resume")}
            </Button>
            <Button size="xs" variant="ghost" disabled={run.isPending} onClick={() => confirm(t("exports.deleteConfirm", { name: x.name })) && run.mutate(() => adminCall("DELETE", `${base}/${x.id}`))}>
              {t("exports.delete")}
            </Button>
          </li>
        ))}
        {data && !data.length && <li className="px-3 py-3 text-sm text-muted-foreground">{t("exports.none")}</li>}
      </ul>
      <form
        className="grid gap-2 rounded border p-3 sm:grid-cols-2 lg:grid-cols-3"
        onSubmit={(e) => {
          e.preventDefault();
          run.mutate(async () => {
            await adminCall("POST", base, { ...f, endpoint: f.endpoint || null, ...(f.startDay ? {} : { startDay: undefined }) });
            setF(empty);
          });
        }}
      >
        {field("name", t("exports.name"), { required: true, maxLength: 100 })}
        {field("bucket", t("exports.bucket"), { required: true })}
        {field("prefix", t("exports.prefix"))}
        {field("endpoint", t("exports.endpoint"), { placeholder: t("exports.endpointPlaceholder") })}
        {field("region", t("exports.region"))}
        {field("startDay", t("exports.startDay"), { type: "date" })}
        {field("accessKeyId", t("exports.keyId"), { required: true, autoComplete: "off" })}
        {field("secret", t("exports.secret"), { required: true, type: "password", autoComplete: "new-password" })}
        <label className="flex items-center gap-2 self-end text-sm">
          <input type="checkbox" checked={f.pathStyle} onChange={(e) => setF({ ...f, pathStyle: e.target.checked })} /> {t("exports.pathStyle")}
        </label>
        <div className="sm:col-span-2 lg:col-span-3">
          <Button size="sm" type="submit" disabled={run.isPending}>
            {t("exports.add")}
          </Button>
          {error && <span className="ml-3 text-sm text-destructive">{error}</span>}
        </div>
      </form>
    </div>
  );
}
