import { useQuery } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetchSrtLinks } from "@/lib/tvs";
import { t } from "@/i18n";

// SRT links of one stream (DECISIONS.md D78). The publish link goes into the encoder / OBS / vMix
// ("Custom" output, SRT); the read link lets OBS/vMix pull the stream. Both carry a token: treat them as
// passwords. New links are minted on every open; a new agent signing key revokes them all.
export function SrtLinks({ org, team, id }: { org: string; team?: string; id: string }) {
  const q = useQuery({ queryKey: ["tvs", org, "srt", id], queryFn: () => fetchSrtLinks(org, team, id), retry: false, staleTime: Infinity });
  const row = (label: string, hint: string, url: string) => (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{label}</span>
        <Button size="xs" variant="outline" onClick={() => void navigator.clipboard?.writeText(url)}>
          <Copy /> {t("tvAgents.copy")}
        </Button>
      </div>
      <code className="block break-all rounded bg-muted px-2 py-1 text-[11px]">{url}</code>
      <span className="block text-[11px] text-muted-foreground">{hint}</span>
    </div>
  );
  if (q.isError) return <p className="text-xs text-destructive">{(q.error as Error).message}</p>;
  if (!q.data) return <p className="text-xs text-muted-foreground">…</p>;
  return (
    <div className="space-y-3 rounded-md border bg-card p-3">
      {q.data.publish && row(t("tvs.srt.publish"), t("tvs.srt.publishHint"), q.data.publish)}
      {q.data.read && row(t("tvs.srt.read"), t("tvs.srt.readHint"), q.data.read)}
      <p className="text-[11px] text-muted-foreground">{t("tvs.srt.secret", { gateway: q.data.gateway ?? "?" })}</p>
    </div>
  );
}
