import { useEffect, useRef, useState } from "react";
import { connectRealtime, rtSubject, type RealtimeHandle } from "@/lib/nats-realtime";

// proto.RtPoint's JSON shape (packages/go-proto/envelopes.go) -- the compact chart payload
// apps/docs/src/content/docs/engineering/nats-design.md §2 defines for rt.{org}.{team}.{vis}.{device}.
export type RtPoint = { device: string; sensor_type: string; value: number; timestamp: string };

const MAX_POINTS = 200;

// One hook, one subscription: unlike src/features/can2's TelemetryStore (a module-level
// singleton justified by 100+ simultaneous signal cards there), a live chart page here is
// expected to render a handful of series at most, so a plain per-hook connection is simpler
// and there's no shared-state reason to centralize it.
export function useRealtimeSeries(
  org: string,
  team: string,
  vis: "t" | "o" | "p",
  device: string,
  sensorType: string,
) {
  const [points, setPoints] = useState<{ t: number; v: number }[]>([]);
  const [status, setStatus] = useState<"connecting" | "live" | "error">("connecting");
  const handleRef = useRef<RealtimeHandle | null>(null);

  useEffect(() => {
    let closed = false;

    (async () => {
      setStatus("connecting");
      setPoints([]);

      let handle: RealtimeHandle;
      try {
        handle = await connectRealtime();
      } catch (err) {
        console.error("useRealtimeSeries: connect failed", err);
        if (!closed) setStatus("error");
        return;
      }
      if (closed) {
        void handle.close();
        return;
      }
      handleRef.current = handle;
      setStatus("live");

      const sub = handle.nc.subscribe(rtSubject(org, team, vis, device));
      for await (const msg of sub) {
        const pt = JSON.parse(new TextDecoder().decode(msg.data)) as RtPoint;
        if (pt.sensor_type !== sensorType) continue;
        setPoints((prev) => {
          const next = [...prev, { t: new Date(pt.timestamp).getTime(), v: pt.value }];
          return next.length > MAX_POINTS ? next.slice(next.length - MAX_POINTS) : next;
        });
      }
    })();

    return () => {
      closed = true;
      void handleRef.current?.close();
      handleRef.current = null;
    };
  }, [org, team, vis, device, sensorType]);

  return { points, status };
}
