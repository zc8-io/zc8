import type { ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

// One card's data state, so each part of a dashboard loads, fails and retries on its own instead
// of one slow or failed request blanking the page: a skeleton while any part is still loading; a
// "reload this part" button when a part failed (only those queries refetch -- never the page),
// while the queries themselves retry every 30 s (lib/part-retry.ts).
// A part that failed on a refresh but still has data keeps showing it.
export type Part = { isPending: boolean; isError: boolean; isFetching: boolean; data: unknown; refetch: () => unknown };

export function PartState({ parts, children, className, height = "h-40" }: { parts: Part[]; children?: ReactNode; className?: string; height?: string }) {
  const failed = parts.filter((p) => p.isError && p.data === undefined);
  if (failed.length) {
    const busy = failed.some((p) => p.isFetching);
    return (
      <div role="alert" className={cn("flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed bg-card p-4 text-center text-sm text-muted-foreground", height, className)}>
        <span>{t("common.partFailed")}</span>
        <button
          type="button"
          onClick={() => failed.forEach((p) => void p.refetch())}
          disabled={busy}
          title={t("common.partRetry")}
          aria-label={t("common.partRetry")}
          className="inline-flex size-8 items-center justify-center rounded-full border bg-background transition hover:bg-muted disabled:opacity-60"
        >
          <RotateCw className={cn("size-4", busy && "animate-spin")} />
        </button>
        <span className="text-xs">{t("common.partAutoRetry")}</span>
      </div>
    );
  }
  if (parts.some((p) => p.isPending)) return <div aria-busy="true" className={cn("animate-pulse rounded-xl border bg-muted/40", height, className)} />;
  return <>{children}</>;
}
