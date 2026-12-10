import { useState, type ReactNode } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";
import { adminCall, orgAdminQuery, unwrap, type OrgAdmin as OrgAdminData } from "@/lib/admin-api";
import { meContextQuery } from "@/lib/me-context";
import { Link } from "@tanstack/react-router";
import { appLabel } from "@/lib/apps";
import { t } from "@/i18n";
import { IntegrationsTab } from "./IntegrationsAdmin";
import { AgentsTab } from "./AgentsAdmin";
import { SitesTab } from "./SitesAdmin";
import { DomainsTab } from "./DomainsAdmin";
import { DevelopersTab } from "./DevelopersTab";
import { UsagePanel } from "./UsagePanel";
import { SiteTab } from "@/features/admin/SiteAdmin";
import { BillingPanel } from "./BillingPanel";
import { GrantEditor } from "./GrantEditor";
import { LoginTab } from "./LoginAdmin";

// Org admin console (apps/docs/src/content/docs/engineering/decisions.md D6): members & invitations, teams (+ their apps
// and members), installed apps, plan & usage. Mutations either hit Better Auth's organization
// client (members, invitations, teams, team membership -- it enforces owner/admin itself) or
// apps/api's admin routes (apps, team display name/apps/roles); every one refetches the overview.

// Devices and device groups live in the Devices app (/{org}/devices, Provisioning/Groups tabs).
const TABS = {
  members: t("admin.tabs.members"),
  teams: t("admin.tabs.teams"),
  apps: t("admin.tabs.apps"),
  integrations: t("admin.tabs.integrations"),
  agents: t("admin.tabs.agents"),
  sites: t("admin.tabs.sites"),
  domains: t("admin.tabs.domains"),
  developers: t("admin.tabs.developers"),
  site: t("admin.tabs.site"),
  login: t("admin.tabs.login"),
  plan: t("admin.tabs.plan"),
} as const;
type Tab = keyof typeof TABS;

const ORG_ROLES = ["member", "admin", "owner"] as const;
const ROLE_LABEL: Record<string, string> = { member: t("roles.member"), admin: t("roles.admin"), owner: t("roles.owner"), lead: t("roles.lead") };


export function OrgAdmin({ org, initialTab }: { org: string; initialTab?: string }) {
  const { data } = useSuspenseQuery(orgAdminQuery(org));
  const wanted = initialTab;
  const [tab, setTab] = useState<Tab>(wanted && wanted in TABS ? (wanted as Tab) : "members");
  const [error, setError] = useState<string | null>(null);
  const queryClient = useQueryClient();

  // One mutation wrapper for the whole page: run, then refresh this page and the viewer's own
  // context (sidebar/app access may have changed).
  const run = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onMutate: () => setError(null),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["org-admin", org] });
      void queryClient.invalidateQueries({ queryKey: meContextQuery.queryKey });
    },
  });
  const act = (fn: () => Promise<unknown>) => run.mutate(fn);

  return (
    <main className="mx-auto max-w-5xl p-6 md:p-8">
      <h1 className="text-xl font-bold">{t("nav.admin")} · {data.org.name}</h1>
      <p className="mb-5 text-sm text-muted-foreground">
        {t("admin.plan")} <strong>{data.plan.code}</strong> · {t("admin.summary", { members: data.usage.members, teams: data.usage.teams })} ·{" "}
        <Link to="/$org/devices" params={{ org }} search={{ tab: "devices" }} className="text-primary hover:underline">
          {t("admin.devicesCount", { devices: data.usage.devices })}
        </Link>
      </p>

      <div className="mb-6 flex flex-wrap gap-1 border-b" role="tablist">
        {(Object.keys(TABS) as Tab[]).filter((k) => k !== "sites" || data.plan.sites || data.isPlatformAdmin).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            role="tab"
            aria-selected={tab === k}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
              tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {TABS[k]}
          </button>
        ))}
      </div>

      {error && <div className="mb-4 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

      {tab === "members" && <MembersTab data={data} act={act} busy={run.isPending} />}
      {tab === "teams" && <TeamsTab data={data} act={act} busy={run.isPending} />}
      {tab === "apps" && <AppsTab data={data} act={act} busy={run.isPending} />}
      {tab === "integrations" && <IntegrationsTab org={org} />}
      {tab === "agents" && <AgentsTab org={org} />}
      {tab === "sites" && <SitesTab base={`/api/orgs/${org}/sites`} />}
      {tab === "domains" && <DomainsTab org={org} />}
      {tab === "developers" && <DevelopersTab org={org} />}
      {tab === "site" && <SiteTab org={org} />}
      {tab === "login" && <LoginTab org={org} />}
      {tab === "plan" && <PlanTab data={data} org={org} />}
    </main>
  );
}

type TabProps = { data: OrgAdminData; act: (fn: () => Promise<unknown>) => void; busy: boolean };

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="mb-6 rounded-xl border bg-card p-4 shadow-xs">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

const inputCls = "rounded border bg-background px-2 py-1.5 text-sm";

function MembersTab({ data, act, busy }: TabProps) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<(typeof ORG_ROLES)[number]>("member");
  const [team, setTeam] = useState("");
  const organizationId = data.org.id;
  const limitReached = data.plan.maxMembers >= 0 && data.usage.members >= data.plan.maxMembers;

  return (
    <>
      <Section title={t("admin.members.invite")}>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const teamId = data.teams.find((tm) => tm.slug === team)?.id;
            act(() => unwrap(authClient.organization.inviteMember({ email, role, organizationId, ...(teamId ? { teamId } : {}) })));
            setEmail("");
          }}
        >
          <input type="email" required placeholder={t("admin.members.emailPlaceholder")} value={email} onChange={(e) => setEmail(e.target.value)} className={`${inputCls} min-w-64 flex-1`} />
          <select value={role} onChange={(e) => setRole(e.target.value as typeof role)} className={inputCls} aria-label={t("admin.members.role")}>
            {ORG_ROLES.map((r) => (
              <option key={r} value={r}>{ROLE_LABEL[r]}</option>
            ))}
          </select>
          <select value={team} onChange={(e) => setTeam(e.target.value)} className={inputCls} aria-label={t("admin.members.team")}>
            <option value="">{t("admin.members.noTeam")}</option>
            {data.teams.map((tm) => (
              <option key={tm.slug} value={tm.slug}>{tm.name}</option>
            ))}
          </select>
          <Button type="submit" size="sm" disabled={busy || limitReached}>{t("admin.members.sendInvite")}</Button>
        </form>
        {limitReached && <p className="mt-2 text-xs text-muted-foreground">{t("admin.members.limit", { max: data.plan.maxMembers })}</p>}
      </Section>

      {data.invitations.length > 0 && (
        <Section title={t("admin.members.pending")}>
          <ul className="divide-y text-sm">
            {data.invitations.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-2 py-2">
                <span>
                  {i.email} · {ROLE_LABEL[i.role ?? "member"] ?? i.role}
                  {i.team && <> · {data.teams.find((tm) => tm.slug === i.team)?.name}</>}
                </span>
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => act(() => unwrap(authClient.organization.cancelInvitation({ invitationId: i.id })))}>
                  {t("common.cancel")}
                </Button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title={`${t("admin.tabs.members")} (${data.members.length})`}>
        <ul className="divide-y text-sm">
          {data.members.map((m) => (
            <li key={m.memberId} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div>
                <div className="font-medium">{m.name}</div>
                <div className="text-muted-foreground">
                  {m.email}
                  {m.teams.length > 0 && <> · {m.teams.map((s) => data.teams.find((tm) => tm.slug === s)?.name ?? s).join(", ")}</>}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={m.role}
                  disabled={busy}
                  aria-label={t("admin.members.roleOf", { name: m.name })}
                  onChange={(e) => act(() => unwrap(authClient.organization.updateMemberRole({ memberId: m.memberId, role: e.target.value as (typeof ORG_ROLES)[number], organizationId })))}
                  className={inputCls}
                >
                  {ORG_ROLES.map((r) => (
                    <option key={r} value={r}>{ROLE_LABEL[r]}</option>
                  ))}
                </select>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (confirm(t("admin.members.removeConfirm", { email: m.email }))) act(() => unwrap(authClient.organization.removeMember({ memberIdOrEmail: m.memberId, organizationId })));
                  }}
                >
                  {t("common.remove")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

function TeamsTab({ data, act, busy }: TabProps) {
  const [name, setName] = useState("");
  const organizationId = data.org.id;
  const installed = data.apps.filter((a) => a.installed);
  const limitReached = data.plan.maxTeams >= 0 && data.usage.teams >= data.plan.maxTeams;
  const base = `/api/orgs/${data.org.slug}/teams`;

  return (
    <>
      <Section title={t("admin.teams.new")}>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => unwrap(authClient.organization.createTeam({ name, organizationId })));
            setName("");
          }}
        >
          <input required placeholder={t("admin.teams.namePlaceholder")} value={name} onChange={(e) => setName(e.target.value)} className={`${inputCls} min-w-64 flex-1`} />
          <Button type="submit" size="sm" disabled={busy || limitReached}>{t("admin.teams.create")}</Button>
        </form>
        {limitReached && <p className="mt-2 text-xs text-muted-foreground">{t("admin.teams.limit", { max: data.plan.maxTeams })}</p>}
      </Section>

      {data.teams.map((tm) => {
        const nonMembers = data.members.filter((m) => !tm.members.some((tm) => tm.userId === m.userId));
        return (
          <Section
            key={tm.id}
            title={`${tm.name}  /${tm.slug}`}
            aside={
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    const displayName = prompt(t("admin.teams.renamePrompt"), tm.name);
                    if (displayName) act(() => adminCall("PATCH", `${base}/${tm.slug}`, { displayName }));
                  }}
                >
                  {t("common.rename")}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (confirm(t("admin.teams.deleteConfirm", { name: tm.name }))) act(() => unwrap(authClient.organization.removeTeam({ teamId: tm.id, organizationId })));
                  }}
                >
                  {t("common.delete")}
                </Button>
              </div>
            }
          >
            <h3 className="mb-1 text-xs font-semibold uppercase text-muted-foreground">{t("grants.title")}</h3>
            <p className="mb-2 text-xs text-muted-foreground">{t("grants.lead")}</p>
            <div className="mb-4 flex flex-col gap-2 text-sm">
              {installed.length === 0 && <span className="text-muted-foreground">{t("admin.teams.noOrgApps")}</span>}
              {installed.map((a) => {
                const on = tm.apps.includes(a.slug);
                return (
                  <div key={a.slug} className="flex flex-col gap-1">
                  <div className="flex items-center gap-1.5">
                    <label className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={busy}
                        onChange={() => act(() => adminCall(on ? "DELETE" : "PUT", `${base}/${tm.slug}/apps/${a.slug}`))}
                      />
                      {appLabel(a.slug)}
                      {a.scope === "org" && <span className="text-xs text-muted-foreground">(org)</span>}
                    </label>
                    {/* The team's own name for its instance of this app (shown in the side nav). */}
                    {on && (
                      <input
                        key={tm.labels[a.slug] ?? ""}
                        defaultValue={tm.labels[a.slug] ?? ""}
                        placeholder={t("admin.teams.menuName")}
                        aria-label={t("admin.teams.menuNameOf", { app: appLabel(a.slug), team: tm.name })}
                        disabled={busy}
                        maxLength={80}
                        className="w-40 rounded border bg-background px-1.5 py-0.5 text-xs"
                        onBlur={(e) =>
                          e.target.value.trim() !== (tm.labels[a.slug] ?? "") &&
                          act(() => adminCall("PATCH", `${base}/${tm.slug}/apps/${a.slug}`, { label: e.target.value.trim() || null }))
                        }
                      />
                    )}
                  </div>
                  {/* The team's grant on the app (D43): role + what its view covers. */}
                  {on && <GrantEditor org={data.org.slug} app={a.slug} grant={tm.grants?.[a.slug]} disabled={busy} onSave={(patch) => act(() => adminCall("PATCH", `${base}/${tm.slug}/apps/${a.slug}`, patch))} />}
                  </div>
                );
              })}
            </div>

            <h3 className="mb-2 text-xs font-semibold uppercase text-muted-foreground">{t("admin.tabs.members")} ({tm.members.length})</h3>
            <ul className="mb-3 divide-y text-sm">
              {tm.members.map((m) => (
                <li key={m.userId} className="flex items-center justify-between gap-2 py-1.5">
                  <span>
                    {m.name} <span className="text-muted-foreground">{m.email}</span>
                  </span>
                  <div className="flex items-center gap-2">
                    <select
                      value={m.role}
                      disabled={busy}
                      aria-label={t("admin.teams.roleOf", { name: m.name })}
                      onChange={(e) => act(() => adminCall("PATCH", `${base}/${tm.slug}/members/${m.userId}`, { role: e.target.value }))}
                      className={inputCls}
                    >
                      <option value="member">{ROLE_LABEL.member}</option>
                      <option value="lead">{ROLE_LABEL.lead}</option>
                    </select>
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => act(() => unwrap(authClient.organization.removeTeamMember({ teamId: tm.id, userId: m.userId })))}>
                      {t("admin.teams.removeMember")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            {nonMembers.length > 0 && (
              <select
                value=""
                disabled={busy}
                aria-label={t("admin.teams.addMemberTo", { team: tm.name })}
                onChange={(e) => {
                  const userId = e.target.value;
                  if (userId) act(() => unwrap(authClient.organization.addTeamMember({ teamId: tm.id, userId })));
                }}
                className={inputCls}
              >
                <option value="">{t("admin.teams.addMember")}</option>
                {nonMembers.map((m) => (
                  <option key={m.userId} value={m.userId}>{m.name} ({m.email})</option>
                ))}
              </select>
            )}
          </Section>
        );
      })}
    </>
  );
}

function AppsTab({ data, act, busy }: TabProps) {
  return (
    <Section title={t("admin.apps.installed")}>
      <p className="mb-3 text-sm text-muted-foreground">
        {t("admin.apps.help")}
      </p>
      <ul className="divide-y text-sm">
        {data.apps.map((a) => (
          <li key={a.slug} className="flex items-center justify-between gap-2 py-2">
            <span>
              <span className="font-medium">{appLabel(a.slug)}</span>{" "}
              <span className="text-muted-foreground">· {t("admin.apps.orgData")}</span>
              {!a.inPlan && <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-xs">{t("admin.apps.notInPlan", { plan: data.plan.code })}</span>}
            </span>
            {a.installed && (
              <label className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground" title={t("admin.apps.everyMemberHelp")}>
                <input
                  type="checkbox"
                  checked={a.audience === "org"}
                  disabled={busy}
                  onChange={() => act(() => adminCall("PATCH", `/api/orgs/${data.org.slug}/apps/${a.slug}`, { audience: a.audience === "org" ? "teams" : "org" }))}
                />
                {t("admin.apps.everyMember")}
              </label>
            )}
            <Button
              variant={a.installed ? "outline" : "default"}
              size="sm"
              disabled={busy || (!a.installed && !a.inPlan)}
              onClick={() => {
                if (a.installed && !confirm(t("admin.apps.uninstallConfirm", { app: appLabel(a.slug) }))) return;
                act(() => adminCall(a.installed ? "DELETE" : "PUT", `/api/orgs/${data.org.slug}/apps/${a.slug}`));
              }}
            >
              {a.installed ? t("admin.apps.uninstall") : t("admin.apps.install")}
            </Button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function PlanTab({ data, org }: { data: OrgAdminData; org: string }) {
  const rows: [string, number, number][] = [
    [t("admin.tabs.teams"), data.usage.teams, data.plan.maxTeams],
    [t("admin.tabs.members"), data.usage.members, data.plan.maxMembers],
    [t("devices.tabs.devices"), data.usage.devices, data.plan.maxDevices],
    [t("devices.tabs.groups"), data.usage.deviceGroups, data.plan.maxDeviceGroups],
    [t("apps.kiosk"), data.usage.players, data.plan.maxPlayers],
  ];
  return (
    <Section title={`${t("admin.plan")} ${data.plan.code}`}>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 font-normal">{t("admin.planTab.resource")}</th>
            <th className="py-1 font-normal">{t("admin.planTab.used")}</th>
            <th className="py-1 font-normal">{t("admin.planTab.limit")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, used, max]) => (
            <tr key={label} className="border-t">
              <td className="py-1.5">{label}</td>
              <td className="py-1.5 tabular-nums">{used}</td>
              <td className="py-1.5 tabular-nums">{max < 0 ? t("admin.planTab.unlimited") : max}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <UsagePanel org={org} />
      <BillingPanel org={org} />
    </Section>
  );
}
