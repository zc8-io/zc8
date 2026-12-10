import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { meContextQuery } from "@/lib/me-context";
import { WORKSPACES, type WorkspaceKey } from "@/lib/apps";
import { cn } from "@/lib/utils";

// One app in the menus, several entitlements underneath (DECISIONS.md D59): the tab bar on top of each
// member page of a workspace (Alerts & Reports, Smart Buildings + Facilities). Each tab is still its
// own app for access -- a tab shows only when the user may open it; with one tab, no bar at all.
// Deep links (alert e-mails, map pins, notifications) keep their own URLs.
export function WorkspaceTabs({ org, workspace, current }: { org: string; workspace: WorkspaceKey; current: string }) {
  const { data: me } = useQuery(meContextQuery);
  const mine = me?.orgs.find((o) => o.slug === org)?.apps ?? [];
  const tabs = WORKSPACES[workspace].members.filter((m) => (mine as readonly string[]).includes(m.slug));
  if (tabs.length < 2) return null;
  return (
    <nav className="mx-auto flex w-full max-w-[110rem] gap-1 border-b px-4 pt-3" aria-label={WORKSPACES[workspace].label}>
      {tabs.map((m) => (
        <Link
          key={m.slug}
          to={m.to}
          params={{ org }}
          className={cn("-mb-px border-b-2 px-3 py-2 text-sm font-medium", m.slug === current ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}
        >
          {m.label}
        </Link>
      ))}
    </nav>
  );
}
