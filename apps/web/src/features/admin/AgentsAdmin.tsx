import { queryOptions, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { AccordionItem } from "@/components/ui/accordion";
import { API_URL, apiFetch } from "@/lib/api";
import { fmtDateTime, t } from "@/i18n";
import { TvAgentsTab } from "./TvAgentsAdmin";

// Administration > Agents (D83; apps/api/src/routes/agents.ts): our software running on the org's hosts -- TV agents,
// kiosk players, lab PCs -- in one list with state, version and last contact. Agents aren't devices (a device
// produces data about the world, in Devices) and aren't integrations (external systems, in Integrations). TV agents
// are managed here; players in Kiosk (screens, playlists), PCs in Smart Buildings.

type Kind = "tv" | "kiosk" | "pc";
type Agent = { kind: Kind; id: string; name: string; state: "online" | "offline" | "never" | "disabled"; version: string | null; seenAt: string | null; shared: boolean; detail: string | null };
type Data = { agents: Agent[]; counts: Record<Kind, { total: number; online: number }> };

const agentsQuery = (org: string) =>
  queryOptions({
    queryKey: ["agents", org],
    queryFn: async () => {
      const res = await apiFetch(`${API_URL}/api/orgs/${org}/agents`);
      if (!res.ok) throw new Error(`${res.status}`);
      return (await res.json()) as Data;
    },
    refetchInterval: 30_000,
  });

const DOT: Record<Agent["state"], string> = { online: "bg-emerald-500", offline: "bg-red-500", never: "bg-muted-foreground/40", disabled: "bg-muted-foreground/40" };

export function AgentsTab({ org }: { org: string }) {
  const q = useQuery(agentsQuery(org));
  const counts = q.data?.counts;
  const meta = (k: Kind) => (counts ? t("agents.meta", { n: counts[k].total, on: counts[k].online }) : "");
  return (
    <div className="grid gap-3">
      <p className="text-sm text-muted-foreground">{t("agents.lead")}</p>
      {q.isError && <p className="text-sm text-destructive">{q.error.message}</p>}
      {q.data && (
        <div className="overflow-x-auto rounded border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="px-2 py-1.5 font-medium">{t("agents.col.name")}</th>
                <th className="px-2 py-1.5 font-medium">{t("agents.col.kind")}</th>
                <th className="px-2 py-1.5 font-medium">{t("agents.col.state")}</th>
                <th className="px-2 py-1.5 font-medium">{t("agents.col.version")}</th>
                <th className="px-2 py-1.5 font-medium">{t("agents.col.seen")}</th>
              </tr>
            </thead>
            <tbody>
              {q.data.agents.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-2 py-3 text-center text-muted-foreground">{t("agents.none")}</td>
                </tr>
              )}
              {q.data.agents.map((a) => (
                <tr key={`${a.kind}:${a.id}`} className="border-t">
                  <td className="px-2 py-1.5">
                    {a.name}
                    {a.detail && <span className="ml-1 text-xs text-muted-foreground">· {a.detail}</span>}
                    {a.shared && <span className="ml-1 rounded-full bg-accent px-2 text-xs text-accent-foreground">{t("tvAgents.shared")}</span>}
                  </td>
                  <td className="px-2 py-1.5">{t(`agents.kind.${a.kind}`)}</td>
                  <td className="px-2 py-1.5">
                    <span className={`mr-1.5 inline-block size-2 rounded-full ${DOT[a.state]}`} aria-hidden />
                    {t(`agents.state.${a.state}`)}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-xs">{a.version ?? "—"}</td>
                  <td className="px-2 py-1.5 text-xs text-muted-foreground">{a.seenAt ? fmtDateTime(a.seenAt) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <AccordionItem title={t("agents.kind.tv")} meta={meta("tv")} remember={`${org}:agents:tv`}>
        <TvAgentsTab base={`/api/orgs/${org}/tv/agents`} />
      </AccordionItem>
      <AccordionItem title={t("agents.kind.kiosk")} meta={meta("kiosk")} remember={`${org}:agents:kiosk`}>
        <p className="text-sm text-muted-foreground">
          {t("agents.kioskHelp")}{" "}
          <Link to="/$org/kiosk" params={{ org }} className="text-primary hover:underline">{t("agents.openKiosk")}</Link>
        </p>
      </AccordionItem>
      <AccordionItem title={t("agents.kind.pc")} meta={meta("pc")} remember={`${org}:agents:pc`}>
        <p className="text-sm text-muted-foreground">
          {t("agents.pcHelp")}{" "}
          <Link to="/$org/buildings" params={{ org }} search={{ tab: "software" }} className="text-primary hover:underline">{t("agents.openBuildings")}</Link>
        </p>
      </AccordionItem>
    </div>
  );
}
