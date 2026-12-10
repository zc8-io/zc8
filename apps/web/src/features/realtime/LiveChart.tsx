import { useMemo } from "react";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { useChartGroup } from "@/components/charts/group-context";
import { column, extentOf } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { fmtTime, t } from "@/i18n";
import { useRealtimeSeries } from "./useRealtimeSeries";

interface Props {
  org: string;
  team: string;
  vis: "t" | "o" | "p";
  device: string;
  sensorType: string;
  label: string;
}

const secs = (x: number) => fmtTime(x, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// Live equivalent of src/features/maps/SeriesCharts.tsx's LineCard, fed by
// rt.{org}.{team}.{vis}.{device} instead of a historical query. Follows the newest readings until
// you zoom or pan (then it holds still while data keeps arriving); "show everything" resumes.
export function LiveChart({ org, team, vis, device, sensorType, label }: Props) {
  const { points, status } = useRealtimeSeries(org, team, vis, device, sensorType);
  const traces = useMemo<Trace[]>(() => [{ label, color: "var(--chart-1)", kind: "area", x: column(points, (p) => p.t), y: column(points, (p) => p.v) }], [points, label]);

  return (
    <section className="rounded-lg border p-4">
      <ChartGroup full={extentOf(traces)} minSpan={2_000}>
        <div className="mb-1 flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">
            {label} <span className="font-normal text-muted-foreground">({status})</span>
          </h3>
          <ChartToolbar>
            <FollowState />
          </ChartToolbar>
        </div>
        {points.length === 0 ? (
          <p className="py-8 text-center text-xs italic text-muted-foreground">{t("telemetry.waiting")}</p>
        ) : (
          <GroupChart traces={traces} time showX height={140} xFormat={secs} cursorFormat={secs} />
        )}
      </ChartGroup>
    </section>
  );
}

function FollowState() {
  const g = useChartGroup();
  return <span className="mr-1 hidden sm:inline">{g.zoomed ? t("chart.paused") : t("chart.following")}</span>;
}
