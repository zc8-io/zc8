import { createFileRoute, redirect } from "@tanstack/react-router";
import { Building2 } from "lucide-react";
import { LinkTile } from "@/components/home/Tiles";
import { useSuspenseQuery } from "@tanstack/react-query";
import { AppShell } from "@/components/AppShell";
import { Header } from "@/components/Header";
import { publicOrgsQuery } from "@/lib/public-content";
import { API_URL, isPlatformHost } from "@/lib/host";
import { t } from "@/i18n";

// White-label hosts (DECISIONS.md D17): iot.example.com/ opens its org's home; every other path is
// identical to zc8.io's.
async function hostOrg(): Promise<string | null> {
  if (typeof window === "undefined" || isPlatformHost()) return null;
  try {
    const res = await fetch(`${API_URL}/api/public/hosts/${encodeURIComponent(window.location.hostname)}`);
    return res.ok ? ((await res.json()) as { org: string }).org : null;
  } catch {
    return null;
  }
}

export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    const org = await hostOrg();
    if (org) throw redirect({ to: "/$org", params: { org } });
  },
  loader: ({ context }) => context.queryClient.ensureQueryData(publicOrgsQuery),
  component: Home,
  head: () => ({ meta: [{ title: "zc8" }] }),
});

function Home() {
  const { data } = useSuspenseQuery(publicOrgsQuery);

  return (
    <AppShell>
      <Header />
      <main className="mx-auto flex max-w-3xl flex-col gap-8 p-8">
        <div>
          <h1 className="text-3xl font-bold">zc8</h1>
          <p className="text-muted-foreground">{t("home.platformTagline")}</p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {data.orgs.map((org) => (
            <LinkTile key={org.slug} icon={Building2} title={org.name} subtitle={`/${org.slug}`} to="/$org" params={{ org: org.slug }} />
          ))}
        </div>
      </main>
    </AppShell>
  );
}
