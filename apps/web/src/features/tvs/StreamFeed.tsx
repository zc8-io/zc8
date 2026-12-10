import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { VideoOff } from "lucide-react";
import type { Stream } from "@/lib/tvs";
import { t } from "@/i18n";
import { WebRtcFeed } from "./WebRtcFeed";

// Safari plays HLS natively; elsewhere hls.js (Media Source Extensions) does.
const NATIVE_HLS = typeof document !== "undefined" && document.createElement("video").canPlayType("application/vnd.apple.mpegurl") !== "";

// Used by the video wall (CameraWall.tsx) and the sensor map's camera panel. Key it by kind+url so a
// new source starts fresh.
// One camera's video, by source kind.
export function StreamFeed({ camera }: { camera: Pick<Stream, "kind" | "url" | "name" | "snapshotIntervalSec" | "playUrl"> }) {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(() => Date.now());

  // Remounted per source (key in Tile), so `failed` starts fresh for a new URL.
  useEffect(() => {
    if (camera.kind !== "hls" || !video.current || (!NATIVE_HLS && !Hls.isSupported())) return;
    const v = video.current;
    if (NATIVE_HLS) {
      v.src = camera.url;
      return;
    }
    const hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 2 });
    hls.on(Hls.Events.ERROR, (_, d) => d.fatal && setFailed(true));
    hls.loadSource(camera.url);
    hls.attachMedia(v);
    return () => hls.destroy();
  }, [camera.kind, camera.url]);

  useEffect(() => {
    if (camera.kind !== "snapshot") return;
    const id = setInterval(() => setTick(Date.now()), Math.max(1, camera.snapshotIntervalSec) * 1000);
    return () => clearInterval(id);
  }, [camera.kind, camera.snapshotIntervalSec]);

  if (camera.kind === "rtsp" || camera.kind === "drone" || camera.kind === "srt")
    return camera.playUrl ? (
      <WebRtcFeed key={camera.playUrl} play={camera.playUrl} name={camera.name} />
    ) : (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-white/60">
        <VideoOff className="size-8" />
        <span className="text-xs">{t("tvs.noSignal")}</span>
      </div>
    );
  if (failed || (camera.kind === "hls" && !NATIVE_HLS && !Hls.isSupported()))
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-white/60">
        <VideoOff className="size-8" />
        <span className="text-xs">{t("tvs.noSignal")}</span>
      </div>
    );
  if (camera.kind === "hls") return <video ref={video} className="h-full w-full object-contain" autoPlay muted playsInline onError={() => setFailed(true)} />;
  if (camera.kind === "embed") return <iframe src={camera.url} title={camera.name} className="h-full w-full border-0" allow="autoplay; fullscreen" sandbox="allow-scripts allow-same-origin" />;
  const src = camera.kind === "snapshot" ? `${camera.url}${camera.url.includes("?") ? "&" : "?"}_=${tick}` : camera.url;
  return <img src={src} alt={camera.name} className="h-full w-full object-contain" onError={() => setFailed(true)} />;
}

