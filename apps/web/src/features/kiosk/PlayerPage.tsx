import { useCallback, useEffect, useMemo, useState } from "react";
import { DashboardView, type DashboardLoaders } from "@/features/kiosk/DashboardView";
import { pageSystem, SafetyPanel } from "@/features/safety/SafetyPanel";
import { QrCode } from "@/components/QrCode";
import { obterPainelDisplay, type Sistema } from "@/lib/safety";
import {
  agentPairingCode,
  fetchMe,
  fetchPlayerEnergy,
  fetchSeries,
  connectPlayerFeed,
  type PlayerFeed,
  adoptFragmentToken,
  loadPlayerToken,
  pairUrl,
  pollPairing,
  savePlayerToken,
  startPairing,
  type PlayerMe,
  type Pairing,
} from "@/lib/kiosk";
import { t } from "@/i18n";

// The TV / videowall player (DECISIONS.md D9-D11, D49). /d/{screen} shows one screen of a player
// -- the display agent opens one per monitor -- and /d its first screen (a TV's browser on its own).
// Unpaired, it shows a 6-digit code and its QR; paired, it rotates through what its screen shows,
// re-reading it every minute (changes apply without touching the TV) and going back to pairing if
// the player is removed. No login, no shell, no navigation.
export function PlayerPage({ screen }: { screen?: string }) {
  const [token, setToken] = useState<string | null>(() => adoptFragmentToken() ?? loadPlayerToken());
  // The display agent pairs the PC itself and only asks this page to show its code (D49).
  const [agentCode] = useState(agentPairingCode);
  // Stable identities: both are effect dependencies below (a new function per render would restart
  // pairing -- a new code -- on every re-render).
  const onPaired = useCallback((t: string) => {
    savePlayerToken(t);
    setToken(t);
  }, []);
  const onRevoked = useCallback(() => {
    savePlayerToken(null);
    setToken(null);
  }, []);
  return (
    <div className="h-screen w-screen overflow-hidden bg-[#0b1220] text-white">
      {agentCode ? <PairingCode code={agentCode} hint={t("player.agentPairing")} /> : token ? <Player token={token} screen={screen} onRevoked={onRevoked} /> : <PairingScreen onPaired={onPaired} />}
    </div>
  );
}

function PairingScreen({ onPaired }: { onPaired: (token: string) => void }) {
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function begin() {
      try {
        const p = await startPairing();
        if (cancelled) return;
        setPairing(p);
        setError(null);
        const tick = async () => {
          try {
            const token = await pollPairing(p);
            if (cancelled) return;
            if (token) onPaired(token);
            else timer = setTimeout(tick, 3000);
          } catch {
            if (!cancelled) begin(); // expired: new code
          }
        };
        timer = setTimeout(tick, 3000);
      } catch {
        if (cancelled) return;
        setError(t("player.noServer"));
        timer = setTimeout(begin, 10_000);
      }
    }
    begin();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [onPaired]);

  return <PairingCode code={pairing?.code ?? null} hint={error ?? t("player.codeRotates")} />;
}

// The code, big, and a QR of it: point a phone's camera at it (zc8 opens, signed in, ready to pair
// this code) or type the 6 digits in Displays > Pair.
function PairingCode({ code, hint }: { code: string | null; hint: string }) {
  return (
    <div className="flex h-full items-center justify-center gap-[6vmin] p-[4vmin] text-center max-md:flex-col">
      <div className="flex flex-col items-center gap-[3vmin]">
        <p className="max-w-[60vw] text-[3vmin] text-white/70">
          {t("player.pairBefore")} <strong>{t("apps.kiosk")}</strong> {t("player.pairAfter")}
        </p>
        <p className="font-mono text-[16vmin] font-bold leading-none tracking-[0.15em] tabular-nums" aria-live="polite">
          {code ? `${code.slice(0, 3)} ${code.slice(3)}` : "··· ···"}
        </p>
        <p className="text-[2.2vmin] text-white/50">{hint}</p>
      </div>
      {code && (
        <div className="flex flex-col items-center gap-[1.5vmin]">
          <QrCode value={pairUrl(code)} className="size-[36vmin] rounded-lg bg-white p-[1.5vmin]" title={t("player.scanToPair")} />
          <p className="text-[2.2vmin] text-white/60">{t("player.scanToPair")}</p>
        </div>
      )}
    </div>
  );
}

function Player({ token, screen, onRevoked }: { token: string; screen?: string; onRevoked: () => void }) {
  const [me, setMe] = useState<PlayerMe | null>(null);
  const [index, setIndex] = useState(0);
  const [offline, setOffline] = useState(false);

  // Playlist (and heartbeat) every minute.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const next = await fetchMe(token, screen);
        if (cancelled) return;
        if (!next) return onRevoked();
        setMe(next);
        setOffline(false);
      } catch {
        if (!cancelled) setOffline(true); // keep showing the last playlist
      }
    }
    load();
    const t = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [token, screen, onRevoked]);

  const items = useMemo(() => me?.playlist ?? [], [me]);
  const current = items.length ? items[index % items.length] : null;

  // D97: live points over NATS. Its grants are read at login, so the connection is remade whenever the
  // dashboards (or their series sensors) this screen shows change.
  const liveKey = useMemo(
    () =>
      JSON.stringify(
        items
          .flatMap((x) => (x.dashboard ? [[x.dashboard.id, x.dashboard.spec.widgets.flatMap((w) => (w.type === "series" ? w.sensorIds : []))]] : []))
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
      ),
    [items],
  );
  const [feed, setFeed] = useState<PlayerFeed | null>(null);
  useEffect(() => {
    if (liveKey === "[]") return;
    let closed = false;
    let f: PlayerFeed | null = null;
    connectPlayerFeed(token)
      .then((x) => (closed ? x?.close() : ((f = x), setFeed(x))))
      .catch(() => {}); // no live feed: the widgets reload every minute
    return () => {
      closed = true;
      f?.close();
      setFeed(null);
    };
  }, [token, liveKey]);

  // Display-token data: its own org, only its playlist's sensors (apps/api routes/kiosk.ts).
  const currentDashboard = current?.dashboard?.id ?? null;
  const loaders = useMemo<DashboardLoaders>(
    () => ({
      series: (_i, w) => fetchSeries(token, w.sensorIds, w.minutes),
      energy: (w) => fetchPlayerEnergy(token, w.teamId),
      subscribe: feed && currentDashboard ? (i, onPoint) => feed.subscribe(currentDashboard, i, onPoint) : undefined,
    }),
    [token, feed, currentDashboard],
  );

  // Rotation.
  useEffect(() => {
    if (items.length < 2 || !current) return;
    const timer = setTimeout(() => setIndex((i) => (i + 1) % items.length), current.duration_sec * 1000);
    return () => clearTimeout(timer);
  }, [index, items.length, current]);

  if (!me) return <Centered>{t("common.loading")}</Centered>;
  // Takeover (D72): one URL instead of the playlist until it is cleared. Players with the kiozc-agent open
  // the URL in their windows directly; this covers a player that is only a browser (checked every minute).
  if (me.takeover)
    return (
      <Rotated rotation={me.screen?.rotation ?? 0}>
        <iframe src={me.takeover} title="takeover" className="absolute inset-0 h-full w-full border-0 bg-black" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" referrerPolicy="strict-origin-when-cross-origin" />
      </Rotated>
    );
  if (!current)
    return (
      <Centered>
        <p className="text-4xl font-semibold">{me.display.name}</p>
        {me.screen && <p className="mt-2 text-xl text-white/50">{me.screen.name}</p>}
        <p className="mt-4 text-xl text-white/60">{t("player.noPlaylist")}</p>
      </Centered>
    );

  return (
    <Rotated rotation={me.screen?.rotation ?? 0}>
      {current.page ? (
        pageSystem(current.page) && <SafetyPanel key={`${current.page}-${index}`} system={pageSystem(current.page)!} load={(s: Sistema, ano: number, mes: number) => obterPainelDisplay(token, s, ano, mes)} />
      ) : (
        current.dashboard && <DashboardView key={`${current.dashboard.id}-${index}`} widgets={current.dashboard.spec.widgets} size={current.dashboard.spec.size} loaders={loaders} />
      )}
      {offline && <div className="absolute right-3 top-3 rounded bg-amber-500/80 px-2 py-1 text-xs text-black">{t("player.offline")}</div>}
    </Rotated>
  );
}

// A monitor turned on its side without the OS rotating its output: the page turns its content
// instead (any compositor, X11 or Wayland).
function Rotated({ rotation, children }: { rotation: 0 | 90 | 180 | 270; children: React.ReactNode }) {
  if (!rotation) return <div className="relative h-full w-full">{children}</div>;
  const side = rotation === 90 || rotation === 270;
  return (
    <div
      className="absolute left-1/2 top-1/2"
      style={{ width: side ? "100vh" : "100vw", height: side ? "100vw" : "100vh", transform: `translate(-50%, -50%) rotate(${rotation}deg)` }}
    >
      <div className="relative h-full w-full">{children}</div>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full flex-col items-center justify-center text-center text-2xl">{children}</div>;
}
