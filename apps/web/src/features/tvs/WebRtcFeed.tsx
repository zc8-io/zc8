import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { LoaderCircle, VideoOff } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { t } from "@/i18n";

// An RTSP camera through the MediaMTX gateway (DECISIONS.md D32). `play` is an apps/api endpoint
// that checks the viewer's rights and returns { whep, hls, iceServers } with a short-lived token.
// WebRTC first (WHEP: one POST with our SDP offer, the answer comes back; sub-second latency). No
// stream on the path yet (a drone not streaming): wait and retry WebRTC -- HLS couldn't play it either.
// WebRTC unreachable within 8 s (UDP blocked, no TURN): LL-HLS (a few seconds behind), while WebRTC is
// re-tried in the background every 30 s and takes over as soon as it connects.
// Drops reconnect on their own with a fresh token.
type PlayInfo = { whep: string; hls: string | null; iceServers: RTCIceServer[] };
type Mode = "connecting" | "waiting" | "webrtc" | "hls" | "failed" | "unavailable";

const NATIVE_HLS = typeof document !== "undefined" && document.createElement("video").canPlayType("application/vnd.apple.mpegurl") !== "";

function iceGathered(pc: RTCPeerConnection, ms: number) {
  return new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => pc.iceGatheringState === "complete" && done();
    pc.addEventListener("icegatheringstatechange", check);
    setTimeout(done, ms);
  });
}

export function WebRtcFeed({ play, name }: { play: string; name: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const [mode, setMode] = useState<Mode>("connecting");
  const [message, setMessage] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const el = video.current;
    let stopped = false;
    let hls: Hls | null = null;
    const pcs = new Set<RTCPeerConnection>();
    const sessions = new Set<string>();
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (fn: () => void, ms: number) => timers.push(setTimeout(() => !stopped && fn(), ms));
    const retry = (ms: number) => later(() => setAttempt((n) => n + 1), ms);

    const stopHls = () => {
      hls?.destroy();
      hls = null;
      const v = video.current;
      if (v && !v.srcObject) {
        v.removeAttribute("src");
        v.load();
      }
    };
    const startHls = (info: PlayInfo) => {
      const v = video.current;
      if (!v || !info.hls) {
        setMode("failed");
        return retry(10_000);
      }
      if (NATIVE_HLS) v.src = info.hls;
      else if (Hls.isSupported()) {
        hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 2 });
        hls.on(Hls.Events.ERROR, (_, d) => {
          if (!d.fatal || stopped) return;
          setMode("failed");
          retry(5_000);
        });
        hls.loadSource(info.hls);
        hls.attachMedia(v);
      } else return setMode("failed");
      setMode("hls");
    };

    // One WebRTC attempt (WHEP). Outcomes:
    //   connected  -> the video plays over WebRTC
    //   offline    -> the server answered but has no stream on this path (a pushed camera / drone not
    //                 streaming yet): HLS couldn't play it either, so wait and try WebRTC again
    //   network    -> the WHEP endpoint is unreachable or ICE never connected: HLS may still get through
    const tryWebRtc = (info: PlayInfo, onResult: (r: "connected" | "offline" | "network") => void) => {
      if (typeof RTCPeerConnection === "undefined") return onResult("network");
      const pc = new RTCPeerConnection({ iceServers: info.iceServers });
      pcs.add(pc);
      let session: string | null = null;
      let settled = false;
      const done = (r: "connected" | "offline" | "network") => {
        if (settled || stopped) return;
        settled = true;
        if (r !== "connected") {
          pc.close();
          pcs.delete(pc);
          if (session) {
            sessions.delete(session);
            void fetch(session, { method: "DELETE" }).catch(() => {});
          }
        }
        onResult(r);
      };
      pc.addTransceiver("video", { direction: "recvonly" });
      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.ontrack = (e) => {
        const v = video.current;
        if (settled && v && e.streams[0] && v.srcObject !== e.streams[0]) v.srcObject = e.streams[0];
        else if (e.streams[0]) (pc as RTCPeerConnection & { _stream?: MediaStream })._stream = e.streams[0];
      };
      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === "connected" && !settled) {
          const v = video.current;
          const stream = (pc as RTCPeerConnection & { _stream?: MediaStream })._stream;
          stopHls();
          if (v && stream) v.srcObject = stream;
          setMode("webrtc");
          done("connected");
        } else if ((st === "failed" || st === "disconnected") && settled && !stopped) {
          // A running stream dropped: start over (new token, new session).
          setMode("connecting");
          retry(2_000);
        }
      };
      void (async () => {
        try {
          await pc.setLocalDescription(await pc.createOffer());
          await iceGathered(pc, 1500);
          let res: Response;
          try {
            res = await fetch(info.whep, { method: "POST", headers: { "content-type": "application/sdp" }, body: pc.localDescription!.sdp });
          } catch {
            return done("network");
          }
          if (res.status !== 201) return done("offline");
          const loc = res.headers.get("location");
          session = loc ? new URL(loc, info.whep).toString() : null;
          if (session) sessions.add(session);
          await pc.setRemoteDescription({ type: "answer", sdp: await res.text() });
          later(() => done("network"), 8_000);
        } catch {
          done("network");
        }
      })();
    };

    (async () => {
      let info: PlayInfo;
      try {
        const res = await apiFetch(play);
        if (res.status === 503 || res.status === 400) {
          setMessage(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? null);
          return setMode("unavailable");
        }
        if (!res.ok) throw new Error(String(res.status));
        info = (await res.json()) as PlayInfo;
      } catch {
        setMode("failed");
        return retry(10_000);
      }
      if (stopped) return;
      tryWebRtc(info, (r) => {
        if (r === "connected") return;
        if (r === "offline") {
          setMode("waiting");
          return retry(4_000);
        }
        // Network trouble: play HLS now, and keep checking whether WebRTC gets through (every 30 s);
        // when it does, it takes over without a black gap.
        startHls(info);
        const probe = () =>
          tryWebRtc(info, (p) => {
            if (p !== "connected") later(probe, 30_000);
          });
        later(probe, 30_000);
      });
    })();

    return () => {
      stopped = true;
      timers.forEach(clearTimeout);
      pcs.forEach((pc) => pc.close());
      hls?.destroy();
      sessions.forEach((u) => void fetch(u, { method: "DELETE" }).catch(() => {}));
      if (el) el.srcObject = null;
    };
  }, [play, attempt]);

  return (
    <div className="relative h-full w-full">
      <video ref={video} className="h-full w-full object-contain" autoPlay muted playsInline aria-label={name} />
      {(mode === "connecting" || mode === "waiting" || mode === "failed" || mode === "unavailable") && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center text-white/70">
          {mode === "connecting" || mode === "waiting" ? <LoaderCircle className="size-7 animate-spin" /> : <VideoOff className="size-8" />}
          <span className="text-xs">{mode === "connecting" ? t("tvs.connecting") : mode === "waiting" ? t("tvs.waitingStream") : mode === "unavailable" ? (message ?? t("tvs.streamingOff")) : t("tvs.noSignal")}</span>
        </div>
      )}
      {(mode === "webrtc" || mode === "hls") && (
        <span className="absolute bottom-2 right-2 rounded bg-black/50 px-1.5 py-0.5 font-mono text-[10px] text-white/80" title={mode === "webrtc" ? t("tvs.webrtcHint") : t("tvs.hlsHint")}>
          {mode === "webrtc" ? "WebRTC" : "HLS"}
        </span>
      )}
    </div>
  );
}
