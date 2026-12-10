import { PLATFORM_NAME } from "@/lib/brand";
import { useRef, useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLink, ImageUp, Lock, Plus, Trash2 } from "lucide-react";
import { API_URL, apiFetch } from "@/lib/api";
import { adminCall } from "@/lib/admin-api";
import { t } from "@/i18n";

// Administration > Public site: the org's and each team's landing page (tagline, text, own website
// and links -- apps/api src/routes/site.ts) and, on plans with white-label, the org's own name and
// logo in place of zc8's.
type Page = { tagline: string; body: string; websiteUrl: string | null; links: { label: string; url: string }[] } | null;
type SiteData = {
  org: { slug: string; name: string; page: Page };
  teams: { slug: string; name: string; page: Page }[];
  branding: { allowed: boolean; plan: string; name: string | null; logoUrl: string | null };
};

const siteQuery = (org: string) =>
  queryOptions({
    queryKey: ["site", org],
    queryFn: async (): Promise<SiteData> => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/site`);
      if (!res.ok) throw new Error(`site responded ${res.status}`);
      return res.json();
    },
  });

const input = "h-9 w-full rounded-md border bg-background px-3 text-sm";
const label = "mb-1 block text-xs font-medium text-muted-foreground";

export function SiteTab({ org }: { org: string }) {
  const { data, error } = useQuery(siteQuery(org));
  const [which, setWhich] = useState<string>(""); // "" = org page, else team slug
  if (error) return <p className="text-sm text-destructive">{error.message}</p>;
  if (!data) return <p className="text-sm text-muted-foreground">…</p>;
  const current = which ? data.teams.find((tm) => tm.slug === which) : null;
  return (
    <div className="flex flex-col gap-6">
      <Branding org={org} data={data} />
      <section className="rounded-xl border bg-card p-4 shadow-xs">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">{t("site.pages")}</h2>
          <select value={which} onChange={(e) => setWhich(e.target.value)} className={`${input} w-auto`} aria-label={t("site.whichPage")}>
            <option value="">{t("site.orgPage", { name: data.org.name })}</option>
            {data.teams.map((tm) => (
              <option key={tm.slug} value={tm.slug}>
                {t("site.teamPage", { name: tm.name })}
              </option>
            ))}
          </select>
        </div>
        <p className="mb-4 text-sm text-muted-foreground">{t("site.pagesHelp", { org: data.org.slug })}</p>
        <PageForm key={which || "_org"} org={org} team={which || null} page={current ? current.page : data.org.page} />
      </section>
    </div>
  );
}

function PageForm({ org, team, page }: { org: string; team: string | null; page: Page }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ tagline: page?.tagline ?? "", body: page?.body ?? "", websiteUrl: page?.websiteUrl ?? "", links: page?.links ?? [] });
  const save = useMutation({
    mutationFn: () =>
      adminCall("PUT", `/api/orgs/${org}/site/pages`, {
        team,
        tagline: f.tagline,
        body: f.body,
        websiteUrl: f.websiteUrl.trim() || null,
        links: f.links.filter((l) => l.label.trim() && l.url.trim()).map((l) => ({ label: l.label.trim(), url: l.url.trim() })),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["site", org] });
      void qc.invalidateQueries({ queryKey: team ? ["public-team-page", org, team] : ["public-org-page", org] });
    },
  });
  const setLink = (i: number, k: "label" | "url", v: string) => setF({ ...f, links: f.links.map((l, j) => (j === i ? { ...l, [k]: v } : l)) });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <label>
        <span className={label}>{t("site.tagline")}</span>
        <input value={f.tagline} maxLength={200} onChange={(e) => setF({ ...f, tagline: e.target.value })} className={input} />
      </label>
      <label>
        <span className={label}>{t("site.body")}</span>
        <textarea value={f.body} rows={5} maxLength={20000} onChange={(e) => setF({ ...f, body: e.target.value })} className="w-full rounded-md border bg-background px-3 py-2 text-sm" />
      </label>
      <label>
        <span className={label}>{t("site.website")}</span>
        <input type="url" placeholder="https://" value={f.websiteUrl} onChange={(e) => setF({ ...f, websiteUrl: e.target.value })} className={input} />
      </label>
      <div>
        <span className={label}>{t("site.links")}</span>
        <div className="flex flex-col gap-2">
          {f.links.map((l, i) => (
            <div key={i} className="flex gap-2">
              <input placeholder={t("site.linkLabel")} value={l.label} maxLength={60} onChange={(e) => setLink(i, "label", e.target.value)} className="h-9 w-32 shrink-0 rounded-md border bg-background px-3 text-sm sm:w-44" />
              <input type="url" placeholder="https://" value={l.url} onChange={(e) => setLink(i, "url", e.target.value)} className="h-9 min-w-0 flex-1 rounded-md border bg-background px-3 text-sm" />
              <button type="button" onClick={() => setF({ ...f, links: f.links.filter((_, j) => j !== i) })} className="shrink-0 rounded-md border px-2 hover:bg-muted" aria-label={t("common.remove")}>
                <Trash2 className="size-4" />
              </button>
            </div>
          ))}
          {f.links.length < 12 && (
            <button type="button" onClick={() => setF({ ...f, links: [...f.links, { label: "", url: "" }] })} className="inline-flex w-fit items-center gap-1 rounded-md border px-3 py-1.5 text-sm hover:bg-muted">
              <Plus className="size-4" /> {t("site.addLink")}
            </button>
          )}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <button type="submit" disabled={save.isPending} className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50">
          {t("common.save")}
        </button>
        {team ? (
          <Link to="/$org/$project" params={{ org, project: team }} target="_blank" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
            {t("site.view")} <ExternalLink className="size-3.5" />
          </Link>
        ) : (
          <Link to="/$org" params={{ org }} target="_blank" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
            {t("site.view")} <ExternalLink className="size-3.5" />
          </Link>
        )}
        {save.isSuccess && <span className="text-sm text-muted-foreground">{t("site.saved")}</span>}
        {save.error && <span className="text-sm text-destructive">{save.error.message}</span>}
      </div>
    </form>
  );
}

function Branding({ org, data }: { org: string; data: SiteData }) {
  const qc = useQueryClient();
  const b = data.branding;
  const [name, setName] = useState(b.name ?? "");
  const file = useRef<HTMLInputElement>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["site", org] });
    void qc.invalidateQueries({ queryKey: ["public-org-page", org] });
    void qc.invalidateQueries({ queryKey: ["public-team-page", org] });
  };
  const run = useMutation({ mutationFn: (fn: () => Promise<unknown>) => fn(), onSuccess: refresh });
  const upload = (f: File) =>
    run.mutate(async () => {
      if (f.size > 512 * 1024) throw new Error(t("site.logoTooBig"));
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/site/branding/logo`, { method: "PUT", headers: { "Content-Type": f.type || "application/octet-stream" }, body: f });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `upload failed (${res.status})`);
    });

  return (
    <section className="rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-1 flex items-center gap-2">
        <h2 className="font-semibold">{t("site.branding")}</h2>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{t("site.enterprise")}</span>
      </div>
      {!b.allowed ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Lock className="size-4" /> {t("site.brandingLocked", { plan: b.plan, platform: PLATFORM_NAME })}
        </p>
      ) : (
        <>
          <p className="mb-4 text-sm text-muted-foreground">{t("site.brandingHelp", { platform: PLATFORM_NAME })}</p>
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
            <div className="flex items-center gap-3">
              <div className="flex size-20 items-center justify-center overflow-hidden rounded-lg border bg-background">
                {b.logoUrl ? <img src={`${API_URL}${b.logoUrl}`} alt="" className="max-h-full max-w-full object-contain" /> : <span className="text-2xl text-muted-foreground">⬡</span>}
              </div>
              <div className="flex flex-col gap-1.5">
                <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" className="hidden" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
                <button type="button" onClick={() => file.current?.click()} disabled={run.isPending} className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm hover:bg-muted">
                  <ImageUp className="size-4" /> {t("site.uploadLogo")}
                </button>
                {b.logoUrl && (
                  <button type="button" onClick={() => run.mutate(() => adminCall("DELETE", `/api/orgs/${org}/site/branding/logo`))} className="text-left text-xs text-muted-foreground hover:text-destructive">
                    {t("site.removeLogo")}
                  </button>
                )}
              </div>
            </div>
            <form
              className="flex flex-1 items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                run.mutate(() => adminCall("PUT", `/api/orgs/${org}/site/branding`, { name: name.trim() || null }));
              }}
            >
              <label className="flex-1">
                <span className={label}>{t("site.brandName", { platform: PLATFORM_NAME })}</span>
                <input value={name} maxLength={60} placeholder={PLATFORM_NAME} onChange={(e) => setName(e.target.value)} className={input} />
              </label>
              <button type="submit" disabled={run.isPending} className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50">
                {t("common.save")}
              </button>
            </form>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">{t("site.logoHelp")}</p>
        </>
      )}
      {run.error && <p className="mt-2 text-sm text-destructive">{run.error.message}</p>}
    </section>
  );
}
