import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { X as XIcon } from "lucide-react";
import { ChartGroup, ChartToolbar, GroupChart } from "@/components/charts/ChartGroup";
import { useChartGroup } from "@/components/charts/group-context";
import { column } from "@/components/charts/traces";
import type { Trace } from "@/components/charts/SignalChart";
import { type Run, channelsQuery, seriesQuery, useNow } from "@/lib/testbench";
import { fmtDateTime, fmtNumber, t } from "@/i18n";

// A run's channels, one chart each, sharing one time axis (components/charts ChartGroup, D47): the
// min-max band of every bucket plus its mean, so spikes in a 600-hour run stay visible at any zoom.
// Wheel/pinch/shift-drag to zoom (the server re-buckets the window), drag to pan, hover to read
// all charts at the same instant.
const COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)"];
type Pick = { deviceId: string; channel: string };

export function RunCharts({ org, team, run }: { org: string; team: string | undefined; run: Run }) {
  const ch = useQuery(channelsQuery(org, team, run.id));
  const [picked, setPicked] = useState<Pick[] | null>(null);
  const now = useNow(30_000);
  const from = new Date(run.startedAt).getTime();
  const to = run.endedAt ? new Date(run.endedAt).getTime() : now;
  const full = useMemo<[number, number]>(() => [from, Math.max(from + 1000, to)], [from, to]);

  // Default: the first four channels of the bench PC, the usual ones first.
  const defaults = useMemo(() => {
    const d = ch.data?.devices.find((x) => x.role === "bench") ?? ch.data?.devices[0];
    if (!d) return [];
    const pref = ["engine_speed", "torque", "brake_power", "oil_temperature", "coolant_temperature", "exhaust_temperature"];
    return [...d.channels].sort((a, b) => (pref.indexOf(a) + 1 || 99) - (pref.indexOf(b) + 1 || 99)).slice(0, 4).map((c) => ({ deviceId: d.deviceId, channel: c }));
  }, [ch.data]);
  const list = picked ?? defaults;
  const all = ch.data?.devices.flatMap((d) => d.channels.map((c) => ({ deviceId: d.deviceId, channel: c, label: `${d.role === "can" ? "CAN · " : ""}${c}` }))) ?? [];
  const available = all.filter((a) => !list.some((p) => p.deviceId === a.deviceId && p.channel === a.channel));

  if (ch.isPending) return <p className="text-sm text-muted-foreground">{t("common.loading")}</p>;
  if (ch.isError) return <p className="text-sm text-destructive">{ch.error.message}</p>;
  if (!all.length) return <p className="text-sm text-muted-foreground">{t("testbench.noChannels")}</p>;

  return (
    <ChartGroup full={full} minSpan={2_000}>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <WindowLabel />
          <ChartToolbar />
          <select
            className="ml-auto h-7 rounded-md border bg-background px-2 text-xs"
            value=""
            aria-label={t("testbench.addChannel")}
            onChange={(e) => {
              const [deviceId, channel] = e.target.value.split("|");
              if (deviceId && channel) setPicked([...list, { deviceId, channel }].slice(0, 8));
            }}
          >
            <option value="">+ {t("testbench.addChannel")}</option>
            {available.map((a) => (
              <option key={`${a.deviceId}|${a.channel}`} value={`${a.deviceId}|${a.channel}`}>
                {a.label}
              </option>
            ))}
          </select>
        </div>
        {list.map((p, i) => (
          <ChannelChart key={`${p.deviceId}|${p.channel}`} org={org} team={team} run={run} pick={p} color={COLORS[i % COLORS.length]!} onRemove={() => setPicked(list.filter((x) => x !== p))} />
        ))}
      </div>
    </ChartGroup>
  );
}

function WindowLabel() {
  const g = useChartGroup();
  return (
    <span className="text-muted-foreground">
      {fmtDateTime(g.view[0])} → {fmtDateTime(g.view[1])}
    </span>
  );
}

// One channel: min-max band + mean per bucket. When a zoom settles, the server re-buckets the
// visible window (~600 buckets), so detail grows as you zoom in; the coarser data stays on screen
// until the finer arrives.
function ChannelChart({ org, team, run, pick, color, onRemove }: { org: string; team: string | undefined; run: Run; pick: Pick; color: string; onRemove: () => void }) {
  const g = useChartGroup();
  const win = g.zoomed ? { from: Math.floor(g.settled[0]), to: Math.ceil(g.settled[1]) } : null;
  const q = useQuery({ ...seriesQuery(org, team, run.id, pick.deviceId, pick.channel, win, run.status === "running" && !win ? 30_000 : false), placeholderData: (prev) => prev });
  const data = useMemo(() => (q.data && "buckets" in q.data ? q.data.buckets : []), [q.data]);
  const traces = useMemo<Trace[]>(
    () => [{ label: t("testbench.mean"), color, x: column(data, (b) => b.t), y: column(data, (b) => b.mean), lo: column(data, (b) => b.min), hi: column(data, (b) => b.max) }],
    [data, color],
  );
  const fmtV = (v: number) => fmtNumber(v, { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 });

  return (
    <section className="rounded-lg border bg-card px-2 pb-1">
      <header className="flex items-center gap-2 px-1 pt-2 text-xs">
        <span className="inline-block size-2.5 rounded-sm" style={{ background: color }} />
        <span className="font-mono font-medium">{pick.channel}</span>
        {q.data && "bucketMs" in q.data && <span className="text-muted-foreground">{t("testbench.bucket", { s: fmtNumber(q.data.bucketMs / 1000) })}</span>}
        {q.isFetching && <span className="text-muted-foreground">…</span>}
        <button type="button" className="ml-auto rounded p-0.5 text-muted-foreground hover:bg-muted" onClick={onRemove} aria-label={t("testbench.removeChannel")}>
          <XIcon className="size-3.5" />
        </button>
      </header>
      {q.isPending ? (
        <p className="px-3 py-8 text-xs text-muted-foreground">{t("common.loading")}</p>
      ) : q.isError ? (
        <p className="px-3 py-8 text-xs text-destructive">{q.error.message}</p>
      ) : q.data && "unavailable" in q.data ? (
        <p className="px-3 py-8 text-xs text-muted-foreground">{q.data.unavailable}</p>
      ) : !data.length ? (
        <p className="px-3 py-8 text-xs text-muted-foreground">{t("testbench.noData")}</p>
      ) : (
        <GroupChart traces={traces} time showX height={140} yFormat={fmtV} />
      )}
    </section>
  );
}
