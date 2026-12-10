// MediaMTX global settings an org/platform admin may set per ZCTV agent (DECISIONS.md D77; tv.agents.mediamtx).
// The agent applies them through MediaMTX's control API (only the keys that differ) and re-applies them after a
// MediaMTX restart. Allowlisted on purpose: listener addresses, auth, the control API, metrics and paths stay in
// mediamtx.yml / the agent's hands -- a setting must never cut zc8 off from its gateway.
type Rule = { kind: "enum"; values: readonly string[] } | { kind: "duration" } | { kind: "int"; min: number; max: number } | { kind: "bool" } | { kind: "list"; values: readonly string[] };

export const MEDIAMTX_SETTINGS: Record<string, Rule> = {
  logLevel: { kind: "enum", values: ["error", "warn", "info", "debug"] },
  readTimeout: { kind: "duration" },
  writeTimeout: { kind: "duration" },
  writeQueueSize: { kind: "int", min: 64, max: 65536 },
  udpMaxPayloadSize: { kind: "int", min: 500, max: 1472 },
  rtspTransports: { kind: "list", values: ["udp", "multicast", "tcp"] },
  hlsVariant: { kind: "enum", values: ["mpegts", "fmp4", "lowLatency"] },
  hlsSegmentCount: { kind: "int", min: 3, max: 30 },
  hlsSegmentDuration: { kind: "duration" },
  hlsPartDuration: { kind: "duration" },
  hlsSegmentMaxSize: { kind: "enum", values: ["10M", "50M", "100M"] },
  webrtcHandshakeTimeout: { kind: "duration" },
  webrtcTrackGatherTimeout: { kind: "duration" },
  webrtcSTUNGatherTimeout: { kind: "duration" },
  webrtcIPsFromInterfaces: { kind: "bool" },
};

const DURATION = /^\d{1,4}(ms|s|m)$/;

// The settings as stored, or the first problem (key and why).
export function checkMediamtxSettings(input: Record<string, unknown>): { ok: Record<string, unknown> } | { error: string } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    const r = MEDIAMTX_SETTINGS[k];
    if (!r) return { error: `${k} can't be set from zc8 (allowed: ${Object.keys(MEDIAMTX_SETTINGS).join(", ")})` };
    const bad = (why: string) => ({ error: `${k}: ${why}` });
    if (r.kind === "enum" && !(typeof v === "string" && r.values.includes(v))) return bad(`one of ${r.values.join(", ")}`);
    if (r.kind === "duration" && !(typeof v === "string" && DURATION.test(v))) return bad("a duration like 10s, 500ms or 1m");
    if (r.kind === "int" && !(Number.isInteger(v) && (v as number) >= r.min && (v as number) <= r.max)) return bad(`a whole number ${r.min}-${r.max}`);
    if (r.kind === "bool" && typeof v !== "boolean") return bad("true or false");
    if (r.kind === "list" && !(Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && r.values.includes(x)))) return bad(`a list of ${r.values.join(", ")}`);
    out[k] = v;
  }
  return { ok: out };
}
