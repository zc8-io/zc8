import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { t } from "@/i18n";

// The page DJI Pilot 2 shows as zc8's "third-party cloud" (DECISIONS.md D54, DJI Cloud API JSBridge).
// 1. the pilot types the 6-digit code shown in zc8 (Drones > aircraft > Pair controller);
// 2. the page sends it with the controller's and aircraft's serial numbers (read from Pilot 2);
// 3. zc8 answers with the MQTT login (NATS, zdj1_ token) and its DJI Cloud API license;
// 4. the page verifies the license and loads Pilot 2's cloud module with that login -- from then on
//    Pilot 2 publishes telemetry to zc8 by itself, also when this page is closed;
// 5. phase 2: the api + ws + mission modules (Pilot 2's route library shows zc8's routes, fetched over
//    HTTPS with the same credential) and liveshare (zc8 starts/stops the live video on demand).
type Bridge = {
  platformVerifyLicense: (appId: string, appKey: string, license: string) => string;
  platformIsVerified: () => string;
  platformSetWorkspaceId: (id: string) => string;
  platformSetInformation: (platform: string, workspace: string, desc: string) => string;
  platformGetRemoteControllerSN: () => string;
  platformGetAircraftSN: () => string;
  platformLoadComponent: (name: string, param: string) => string;
  platformIsComponentLoaded: (name: string) => string;
  thingGetConnectState: () => string;
};
type Pairing = {
  aircraft: { name: string; aircraftSn: string; rcSn: string };
  workspaceId: string;
  license: { appId: string; appKey: string; license: string } | null;
  mqtt: { host: string; username: string; password: string };
  api: { host: string; ws: string };
};

const bridge = () => (window as unknown as { djiBridge?: Bridge }).djiBridge;
// JSBridge answers are JSON strings: {"code":0,"message":"...","data":...}
const ok = (res: string | undefined) => {
  try {
    const r = JSON.parse(res ?? "{}") as { code?: number; data?: unknown };
    return r.code === 0 ? (r.data ?? true) : false;
  } catch {
    return false;
  }
};
const value = (res: string | undefined) => {
  try {
    const r = JSON.parse(res ?? "{}") as { data?: unknown };
    return typeof r.data === "string" ? r.data : "";
  } catch {
    return res ?? "";
  }
};

export function DjiPilotPage() {
  const b = bridge();
  const [code, setCode] = useState("");
  const [state, setState] = useState<{ step: "code" | "busy" | "done" | "error"; msg?: string; pairing?: Pairing }>({ step: "code" });
  const [connected, setConnected] = useState<boolean | null>(null);
  const [modules, setModules] = useState<Record<string, boolean>>({});
  const sn = { rc: b ? value(b.platformGetRemoteControllerSN()) : "", aircraft: b ? value(b.platformGetAircraftSN()) : "" };

  useEffect(() => {
    // Pilot 2 calls this with the MQTT connection state.
    (window as unknown as Record<string, unknown>).zc8ThingCallback = (s: unknown) => setConnected(s === true || s === "true" || s === 1 || s === "1");
    (window as unknown as Record<string, unknown>).zc8WsCallback = () => {};
    (window as unknown as Record<string, unknown>).zc8LiveCallback = () => {};
  }, []);

  const pair = async () => {
    setState({ step: "busy" });
    try {
      const res = await fetch(`${API_URL}/api/dji/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, ...(sn.rc ? { rcSn: sn.rc } : {}), ...(sn.aircraft ? { aircraftSn: sn.aircraft } : {}) }),
      });
      const body = (await res.json()) as Pairing & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `${res.status}`);
      if (b) {
        if (body.license && !ok(b.platformVerifyLicense(body.license.appId, body.license.appKey, body.license.license))) throw new Error(t("dji.licenseFailed"));
        if (!body.license && !ok(b.platformIsVerified())) throw new Error(t("dji.noLicense"));
        b.platformSetWorkspaceId(body.workspaceId);
        b.platformSetInformation("zc8", body.aircraft.name, "zc8 Drones");
        const loaded = b.platformLoadComponent("thing", JSON.stringify({ host: body.mqtt.host, username: body.mqtt.username, password: body.mqtt.password, connectCallback: "zc8ThingCallback" }));
        if (!ok(loaded)) throw new Error(t("dji.thingFailed"));
        // Route library and on-demand live video: failures here don't undo the telemetry link.
        const load = (name: string, param: unknown) => !!ok(b.platformLoadComponent(name, JSON.stringify(param)));
        const m: Record<string, boolean> = {};
        m.api = load("api", { host: body.api.host, token: body.mqtt.password });
        m.ws = load("ws", { host: body.api.ws, token: body.mqtt.password, connectCallback: "zc8WsCallback" });
        m.mission = m.api && m.ws && load("mission", {});
        m.liveshare = load("liveshare", { videoPublishType: "video-demand-aux-manual", statusCallback: "zc8LiveCallback" });
        setModules(m);
      }
      setState({ step: "done", pairing: body });
    } catch (err) {
      setState({ step: "error", msg: (err as Error).message });
    }
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-5 p-6">
      <h1 className="text-2xl font-semibold">zc8 · {t("apps.drones")}</h1>
      {!b && <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">{t("dji.notInPilot")}</p>}
      {b && (
        <p className="text-sm text-muted-foreground">
          {t("dji.serials", { rc: sn.rc || "—", aircraft: sn.aircraft || "—" })}
        </p>
      )}
      {state.step !== "done" ? (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void pair();
          }}
        >
          <label className="flex flex-col gap-2">
            <span className="text-sm font-medium">{t("dji.enterCode")}</span>
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              className="rounded-lg border bg-background px-4 py-3 text-center text-3xl tracking-[0.4em] tabular-nums"
            />
          </label>
          <button type="submit" disabled={code.length !== 6 || state.step === "busy"} className="w-full rounded-lg bg-primary px-4 py-3 text-lg font-medium text-primary-foreground disabled:opacity-50">
            {state.step === "busy" ? t("dji.pairing") : t("dji.pair")}
          </button>
          {state.step === "error" && <p className="text-sm text-destructive">{state.msg}</p>}
          <p className="text-xs text-muted-foreground">{t("dji.help")}</p>
        </form>
      ) : (
        <div className="space-y-2 rounded-lg border p-4">
          <p className="text-lg font-medium">{t("dji.paired", { name: state.pairing!.aircraft.name })}</p>
          <p className="text-sm text-muted-foreground">
            {connected === null ? t("dji.connecting") : connected ? t("dji.connected") : t("dji.disconnected")}
          </p>
          {Object.keys(modules).length > 0 && (
            <ul className="space-y-0.5 text-sm">
              <li>{modules.mission ? "✓" : "✗"} {t("dji.mod.routes")}</li>
              <li>{modules.liveshare ? "✓" : "✗"} {t("dji.mod.live")}</li>
            </ul>
          )}
          {!b && (
            <p className="break-all font-mono text-xs text-muted-foreground">
              {state.pairing!.mqtt.host} · {state.pairing!.mqtt.username}
            </p>
          )}
        </div>
      )}
    </main>
  );
}
