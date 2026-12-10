import { useEffect, useRef } from "react";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { subjectToken } from "@zc8/types";
import { connectRealtime, type RealtimeHandle } from "@/lib/nats-realtime";
import { meContextQuery } from "@/lib/me-context";

// Push instead of polling for the Energy/Water Centers' live part (DECISIONS.md D46): listens to
// the rt.* subjects the signed-in user may read in this org (same set as the sensor map: org-visible,
// public, and each of their teams' -- services/nats-auth grants) and, when one of `devices` reports,
// refetches the queries under `queryKey` -- at most once per MIN_GAP_MS. The numbers still come from
// the API (one place computes the cards); NATS only says "something changed". No NATS (local dev,
// /api/nats/connect not configured) -> nothing happens and the queries keep polling.
const MIN_GAP_MS = 15_000;
type RtPoint = { device: string };

export function useLivePulse(org: string, devices: string[] | undefined, queryKey: QueryKey) {
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meContextQuery);
  const myOrg = me?.orgs.find((o) => o.slug === org);
  const orgId = myOrg?.id;
  const teamKey = (myOrg?.teams ?? [])
    .filter((tm) => tm.isMember)
    .map((tm) => tm.id)
    .join(",");
  const wanted = useRef(new Set<string>());
  useEffect(() => {
    wanted.current = new Set((devices ?? []).map(subjectToken));
  }, [devices]);
  const keyRef = useRef(queryKey);
  useEffect(() => {
    keyRef.current = queryKey;
  }, [queryKey]);
  const hasDevices = !!devices?.length;

  useEffect(() => {
    if (!orgId || !hasDevices) return;
    let closed = false;
    let handle: RealtimeHandle | null = null;
    // The page just loaded its live part: the first push waits a full gap too.
    let last = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pulse = () => {
      if (timer) return;
      const wait = Math.max(0, last + MIN_GAP_MS - Date.now());
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        void queryClient.invalidateQueries({ queryKey: keyRef.current });
      }, wait);
    };
    const o = subjectToken(orgId);
    (async () => {
      try {
        handle = await connectRealtime();
      } catch {
        return; // NATS not configured: polling only
      }
      if (closed) return void handle.close();
      const subjects = [`rt.${o}.*.o.>`, `rt.${o}.*.p.>`, ...teamKey.split(",").filter(Boolean).map((tm) => `rt.${o}.${subjectToken(tm)}.t.>`)];
      for (const subject of subjects) {
        void (async () => {
          try {
            for await (const msg of handle!.nc.subscribe(subject)) {
              try {
                const p = JSON.parse(new TextDecoder().decode(msg.data)) as RtPoint;
                if (wanted.current.has(p.device)) pulse();
              } catch {
                // not a point
              }
            }
          } catch {
            // a subject this user may not read: keep the others
          }
        })();
      }
    })();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      void handle?.close();
    };
  }, [orgId, teamKey, hasDevices, queryClient]);
}
