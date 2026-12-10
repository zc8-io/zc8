import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cog, Copy, FlaskConical, Globe, LoaderCircle, Plus, Settings2, Thermometer, Trash2, Waves } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TeamViewBar } from "@/components/TeamViewBar";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { type Audience, type RigKind, type RigState, type RigSummary, RIG_KINDS, rigsQuery, useRigLive, weblabBase, weblabCall } from "@/lib/weblab";
import { t } from "@/i18n";
import { LiveBadge, RigView, SimBadge, type RigActions } from "./RigView";

// WebLab, a team app (DECISIONS.md D36): the team's rigs along the top, the selected one below.
const KIND_ICON: Record<RigKind, typeof Waves> = { tank: Waves, stepper: Cog, thermal: Thermometer };
export function WebLabApp({ org, team, rigId, onSelect }: { org: string; team: string | undefined; rigId?: string; onSelect: (id: string) => void }) {
  const qc = useQueryClient();
  const { data, error, isPending } = useQuery(rigsQuery(org, team));
  const [editing, setEditing] = useState<RigSummary | "new" | null>(null);
  const selected = data?.rigs.find((r) => r.id === rigId) ?? data?.rigs[0];
  const url = selected ? `${weblabBase(org)}/rigs/${selected.id}` : null;
  const live = useRigLive(url);

  // Keep the rail's "who is in control" in step with the selected rig's live state.
  useEffect(() => {
    if (live.state) void qc.invalidateQueries({ queryKey: ["weblab", org] });
  }, [live.state, qc, org, team]);

  const call = (method: string, path: string, body?: unknown) => weblabCall(org, team, method, `/rigs/${selected!.id}${path}`, body);
  const actions: RigActions | null = selected
    ? {
        request: () => call("POST", "/control", { action: "request" }),
        leave: () => call("POST", "/control", { action: "leave" }),
        command: (change) => call("POST", "/commands", { epoch: live.state?.me?.epoch ?? -1, change }),
        revoke: () => call("POST", "/queue", { action: "revoke" }),
        extend: () => call("POST", "/queue", { action: "extend" }),
        grant: (sessionId) => call("POST", "/queue", { action: "grant", sessionId }),
        remove: (sessionId) => call("POST", "/queue", { action: "remove", sessionId }),
        reorder: (ids) => call("PUT", "/queue", { ids }),
      }
    : null;

  return (
    <main className="flex min-h-screen w-full min-w-0 flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b px-4 py-3 sm:px-6">
        <FlaskConical className="size-5 text-muted-foreground" aria-hidden />
        <h1 className="text-lg font-semibold">{t("apps.weblab")}</h1>
        {selected && <LiveBadge live={live.live} sim={selected.driver === "sim"} />}
        <div className="ml-auto flex items-center gap-2">
          {selected?.canManage && (
            <Button size="sm" variant="outline" onClick={() => setEditing(selected)}>
              <Settings2 className="size-4" /> {t("weblab.settings.edit")}
            </Button>
          )}
          {data?.canCreate && (
            <Button size="sm" onClick={() => setEditing("new")}>
              <Plus className="size-4" /> {t("weblab.settings.add")}
            </Button>
          )}
        </div>
      </header>
      <div className="grid gap-4 p-4 sm:p-6">
        <TeamViewBar org={org} app="weblab" team={team} />
        {isPending ? (
          <p className="text-sm text-muted-foreground">{t("weblab.loading")}</p>
        ) : error ? (
          <p className="text-sm text-destructive">{t("weblab.loadFailed")}</p>
        ) : !data.rigs.length ? (
          <div className="grid justify-items-center gap-2 rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">
            <FlaskConical className="size-8" />
            {data.canManage ? t("weblab.emptyLead") : t("weblab.empty")}
          </div>
        ) : (
          <>
            <nav className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-2.5" aria-label={t("weblab.rigs")}>
              {data.rigs.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => onSelect(r.id)}
                  aria-current={r.id === selected?.id}
                  className="grid grid-cols-[2.5rem_1fr] items-center gap-x-3 rounded-xl border bg-card px-3 py-2.5 text-left transition hover:border-primary/50 aria-[current=true]:border-primary aria-[current=true]:ring-3 aria-[current=true]:ring-primary/15"
                >
                  <span className="row-span-2 grid size-10 place-items-center rounded-lg bg-accent text-accent-foreground">
                    {(() => {
                      const Icon = KIND_ICON[r.kind] ?? Waves;
                      return <Icon className="size-5" />;
                    })()}
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 truncate font-medium">
                    {r.name}
                    {r.driver === "sim" && <SimBadge />}
                    {r.public && <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("weblab.public")} />}
                  </span>
                  <span className="flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
                    <span className={`size-1.5 shrink-0 rounded-full ${!r.enabled ? "bg-muted-foreground/50" : r.controller ? "bg-amber-500" : "bg-emerald-500"}`} />
                    {!r.enabled ? t("weblab.rail.off") : r.controller ? (r.controller.me ? t("weblab.rail.you") : t("weblab.rail.controlled", { name: r.controller.name })) : t("weblab.rail.free")}
                    {r.queueLength > 0 && ` · ${t("weblab.lease.waiting", { n: r.queueLength })}`}
                  </span>
                </button>
              ))}
            </nav>
            {live.error ? (
              <p className="text-sm text-destructive">{live.error}</p>
            ) : !live.state ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" /> {t("weblab.loading")}
              </p>
            ) : (
              <>
                {live.state.rig.description && <p className="max-w-3xl text-sm text-muted-foreground">{live.state.rig.description}</p>}
                <RigView s={live.state} live={live.live} last={live.last} frames={live.frames} serverNow={live.serverNow} actions={actions} cameraPlayUrl={`${url}/camera/play`} />
              </>
            )}
          </>
        )}
      </div>
      {editing && (
        <RigSettings
          org={org}
          team={team}
          rig={editing === "new" ? null : editing}
          state={editing !== "new" && live.state?.rig.id === editing.id ? live.state : null}
          onClose={(id) => {
            setEditing(null);
            void qc.invalidateQueries({ queryKey: ["weblab", org] });
            if (id) onSelect(id);
          }}
        />
      )}
    </main>
  );
}

// Create / edit a rig: name, who may watch and queue, session length, camera, on/off, public link.
function RigSettings({ org, team, rig, state, onClose }: { org: string; team: string | undefined; rig: RigSummary | null; state: RigState | null; onClose: (selectId?: string) => void }) {
  const [kind, setKind] = useState<RigKind>(rig?.kind ?? "tank");
  const [name, setName] = useState(rig?.name ?? t("weblab.kinds.tank"));
  const [driver, setDriver] = useState<"sim" | "device">(rig?.driver ?? "sim");
  const [deviceId, setDeviceId] = useState<string>(state?.rig.deviceId ?? "");
  const esp = useQuery({
    queryKey: ["weblab", org, team, "devices", kind],
    queryFn: () => weblabCall<{ model: string; devices: { id: string; label: string }[] }>(org, team, "GET", `/devices?kind=${kind}`),
  });
  const [description, setDescription] = useState(state?.rig.description ?? "");
  const [audience, setAudience] = useState<Audience>(rig?.audience ?? "team");
  const [minutes, setMinutes] = useState(state?.rig.sessionMinutes ?? 10);
  const cam = state?.rig.camera;
  // "" none · "cam:{id}" a Cameras-app camera · "url" a direct browser-playable URL
  const [cameraSrc, setCameraSrc] = useState<string>(cam?.cameraId ? `cam:${cam.cameraId}` : cam ? "url" : "");
  const [cameraKind, setCameraKind] = useState<string>(cam && !cam.cameraId ? cam.kind : "hls");
  const [cameraUrl, setCameraUrl] = useState(cam && !cam.cameraId ? (cam.url ?? "") : "");
  const orgCameras = useQuery({
    queryKey: ["weblab", org, team, "cameras"],
    queryFn: () => weblabCall<{ streaming: boolean; cameras: { id: string; name: string; kind: string; location: string | null }[] }>(org, team, "GET", "/cameras"),
  });
  const [enabled, setEnabled] = useState(rig?.enabled ?? true);
  const [isPublic, setIsPublic] = useState(rig?.public ?? false);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const go = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const direct = cameraSrc === "url" && cameraUrl.trim();
  const body = {
    name: name.trim(),
    description: description.trim() || null,
    audience,
    sessionMinutes: minutes,
    cameraId: cameraSrc.startsWith("cam:") ? cameraSrc.slice(4) : null,
    cameraKind: direct ? cameraKind : null,
    cameraUrl: direct ? cameraUrl.trim() : null,
    enabled,
    driver,
    deviceId: driver === "device" ? deviceId || null : null,
  };
  const save = () =>
    go("save", async () => {
      if (rig) {
        await weblabCall(org, team, "PATCH", `/rigs/${rig.id}`, body);
        onClose();
      } else {
        const r = await weblabCall<{ id: string }>(org, team, "POST", "/rigs", { ...body, kind });
        onClose(r.id);
      }
    });
  const share = () =>
    go("share", async () => {
      const r = await weblabCall<{ token: string }>(org, team, "POST", `/rigs/${rig!.id}/share`);
      setLink(`${window.location.origin}/lab/${r.token}`);
      setIsPublic(true);
    });
  const unshare = () =>
    go("unshare", async () => {
      await weblabCall(org, team, "DELETE", `/rigs/${rig!.id}/share`);
      setLink(null);
      setIsPublic(false);
    });
  const remove = () =>
    go("delete", async () => {
      await weblabCall(org, team, "DELETE", `/rigs/${rig!.id}`);
      onClose();
    });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link!);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* the link stays selectable */
    }
  };
  const field = "grid gap-1 text-sm";
  const input = "h-9 rounded-lg border bg-background px-2.5 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40";

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{rig ? t("weblab.settings.titleEdit") : t("weblab.settings.titleNew")}</SheetTitle>
          <SheetDescription>{t("weblab.settings.desc")}</SheetDescription>
        </SheetHeader>
        <div className="grid gap-4 px-4 pb-4">
          {!rig && (
            <div className={field}>
              <span className="text-xs text-muted-foreground">{t("weblab.settings.kind")}</span>
              <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label={t("weblab.settings.kind")}>
                {RIG_KINDS.map((k) => {
                  const Icon = KIND_ICON[k];
                  return (
                    <button
                      key={k}
                      type="button"
                      role="radio"
                      aria-checked={kind === k}
                      onClick={() => {
                        if (name === t(`weblab.kinds.${kind}`)) setName(t(`weblab.kinds.${k}`));
                        setKind(k);
                        setDeviceId("");
                      }}
                      className="grid justify-items-center gap-1 rounded-lg border px-2 py-2 text-xs aria-checked:border-primary aria-checked:bg-accent/50"
                    >
                      <Icon className="size-5" /> {t(`weblab.kinds.${k}`)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <label className={field}>
            <span className="text-xs text-muted-foreground">{t("weblab.settings.name")}</span>
            <input id="wl-name" className={input} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className={field}>
            <span className="text-xs text-muted-foreground">{t("weblab.settings.description")}</span>
            <textarea id="wl-description" className={`${input} h-20 py-2`} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-xs text-muted-foreground">{t("weblab.settings.audience")}</legend>
            {(["team", "org"] as const).map((a) => (
              <label key={a} className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-sm has-[:checked]:border-primary has-[:checked]:bg-accent/40">
                <input type="radio" name="wl-audience" className="mt-0.5 accent-[var(--primary)]" checked={audience === a} onChange={() => setAudience(a)} />
                <span>
                  <span className="font-medium">{t(`weblab.settings.aud.${a}`)}</span>
                  <span className="block text-xs text-muted-foreground">{t(`weblab.settings.aud.${a}Hint`)}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <label className={field}>
            <span className="text-xs text-muted-foreground">{t("weblab.settings.minutes")}</span>
            <input id="wl-minutes" type="number" min={1} max={240} className={`${input} w-28`} value={minutes} onChange={(e) => setMinutes(e.target.valueAsNumber || 10)} />
          </label>
          <div className="grid gap-2">
            <label className={field}>
              <span className="text-xs text-muted-foreground">{t("weblab.settings.camera")}</span>
              <select id="wl-camera" className={input} value={cameraSrc} onChange={(e) => setCameraSrc(e.target.value)}>
                <option value="">{t("weblab.settings.noCamera")}</option>
                {(orgCameras.data?.cameras ?? []).map((c) => (
                  <option key={c.id} value={`cam:${c.id}`}>
                    {c.name}
                    {c.location ? ` · ${c.location}` : ""} · {c.kind === "rtsp" ? "WebRTC" : c.kind.toUpperCase()}
                  </option>
                ))}
                <option value="url">{t("weblab.settings.directUrl")}</option>
              </select>
            </label>
            {cameraSrc.startsWith("cam:") && orgCameras.data && !orgCameras.data.streaming && orgCameras.data.cameras.find((c) => `cam:${c.id}` === cameraSrc)?.kind === "rtsp" && (
              <p className="text-xs text-amber-700 dark:text-amber-400">{t("weblab.settings.streamingOff")}</p>
            )}
            {cameraSrc === "url" && (
              <div className="grid grid-cols-[8rem_1fr] gap-2">
                <select id="wl-camera-kind" className={input} value={cameraKind} onChange={(e) => setCameraKind(e.target.value)} aria-label={t("weblab.settings.camera")}>
                  <option value="hls">HLS</option>
                  <option value="mjpeg">MJPEG</option>
                  <option value="snapshot">JPEG</option>
                  <option value="embed">{t("weblab.settings.embed")}</option>
                </select>
                <input id="wl-camera-url" className={input} value={cameraUrl} placeholder="https://…/index.m3u8" aria-label="URL" onChange={(e) => setCameraUrl(e.target.value)} />
              </div>
            )}
            <p className="text-xs text-muted-foreground">{t("weblab.settings.cameraHint")}</p>
          </div>
          <div className="grid gap-2 rounded-lg border p-3 text-sm">
            <div className="font-medium">{t("weblab.settings.driverPick")}</div>
            <div className="flex rounded-lg bg-muted p-0.5" role="radiogroup" aria-label={t("weblab.settings.driverPick")}>
              {(["sim", "device"] as const).map((d) => (
                <button key={d} type="button" role="radio" aria-checked={driver === d} onClick={() => setDriver(d)} className={`flex-1 rounded-md px-2 py-1.5 text-xs font-medium ${driver === d ? "bg-card shadow-sm" : "text-muted-foreground"}`}>
                  {d === "sim" ? t("weblab.settings.driverSimShort") : t("weblab.settings.driverDeviceShort")}
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">{driver === "device" ? t("weblab.settings.driverDevice") : t("weblab.settings.driverSim")}</p>
            {driver === "device" &&
              (esp.data && !esp.data.devices.length ? (
                <p className="text-xs text-amber-700 dark:text-amber-400">{t("weblab.settings.noDevices", { model: esp.data.model })}</p>
              ) : (
                <select id="wl-device" className={input} value={deviceId} onChange={(e) => setDeviceId(e.target.value)} aria-label={t("weblab.settings.device")}>
                  <option value="">{t("weblab.settings.device")}…</option>
                  {(esp.data?.devices ?? []).map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label}
                    </option>
                  ))}
                </select>
              ))}
            {state?.rigEpoch != null && <p className="text-xs text-muted-foreground">{t("weblab.settings.rigEpoch", { n: state.rigEpoch })}</p>}
          </div>
          <label className="flex items-center justify-between gap-3 text-sm">
            <span>
              {t("weblab.settings.enabled")}
              <span className="block text-xs text-muted-foreground">{t("weblab.settings.enabledHint")}</span>
            </span>
            <input type="checkbox" className="size-5 accent-[var(--primary)]" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
          </label>
          {rig && (
            <div className="grid gap-2 rounded-lg border p-3 text-sm">
              <div className="flex items-center gap-2 font-medium">
                <Globe className="size-4" /> {t("weblab.settings.public")}
              </div>
              <p className="text-xs text-muted-foreground">{isPublic ? t("weblab.settings.publicOn") : t("weblab.settings.publicOff")}</p>
              {link && (
                <div className="flex items-center gap-2">
                  <input readOnly className={`${input} min-w-0 flex-1 font-mono text-xs`} value={link} onFocus={(e) => e.target.select()} />
                  <Button size="sm" variant="outline" onClick={copy}>
                    <Copy className="size-4" /> {copied ? t("weblab.settings.copied") : t("weblab.settings.copy")}
                  </Button>
                </div>
              )}
              {link && <p className="text-xs text-muted-foreground">{t("weblab.settings.linkOnce")}</p>}
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={!!busy} onClick={share}>
                  {busy === "share" && <LoaderCircle className="size-4 animate-spin" />} {isPublic ? t("weblab.settings.newLink") : t("weblab.settings.makePublic")}
                </Button>
                {isPublic && (
                  <Button size="sm" variant="outline" disabled={!!busy} onClick={unshare}>
                    {t("weblab.settings.stopPublic")}
                  </Button>
                )}
              </div>
            </div>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
        <SheetFooter className="flex-row flex-wrap items-center gap-2 border-t">
          {rig &&
            (confirmDelete ? (
              <Button size="sm" variant="destructive" disabled={!!busy} onClick={remove}>
                <Trash2 className="size-4" /> {t("weblab.settings.confirmDelete")}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}>
                <Trash2 className="size-4" /> {t("weblab.settings.delete")}
              </Button>
            ))}
          <span className="flex-1" />
          <Button size="sm" variant="outline" onClick={() => onClose()}>
            {t("weblab.settings.cancel")}
          </Button>
          <Button size="sm" disabled={!!busy || !name.trim() || (driver === "device" && !deviceId)} onClick={save}>
            {busy === "save" && <LoaderCircle className="size-4 animate-spin" />} {rig ? t("weblab.settings.save") : t("weblab.settings.create")}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
