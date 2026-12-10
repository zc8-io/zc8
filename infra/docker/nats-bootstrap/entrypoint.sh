#!/usr/bin/env bash
# Runs once into the nats-keys volume (mounted at /data here; mounted at /etc/nats/keys for the
# nats service itself, so nats.conf's `include "keys/auth.conf"` resolves to /data/auth.conf
# written below -- paths inside the volume stay flat on purpose, "keys/" is just the nats
# service's own mount point name, not a directory inside the volume).
set -euo pipefail

export NSC_DIR=/data/.nsc
export OUT=/data/out

# APP account's *plain* signing key -> $OUT/sk-service.nk, for services/nats-auth to mint
# per-service identities with explicit permissions (apps/docs/src/content/docs/engineering/decisions.md D1; the scoped
# role keys can't express per-service subjects). 01-bootstrap-auth.sh (fixed, never modified)
# creates this key for its service users but doesn't export it; it is the one APP signing key
# that isn't a scoped-key object. Runs on every start, so an already-bootstrapped volume gets
# it too; exported once, 0600.
export_service_sk() {
  [ -s "$OUT/sk-service.nk" ] && return 0
  local pk
  pk=$(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys" \
         describe account --name APP --json | jq -r '.nats.signing_keys // [] | map(select(type == "string")) | .[0] // empty')
  if [ -z "$pk" ]; then
    echo "no plain APP signing key found -- service identities (zs1_) will be denied" >&2
    return 0
  fi
  find "$NSC_DIR/keys" -name "$pk.nk" -exec cat {} \; > "$OUT/sk-service.nk"
  chmod 0600 "$OUT/sk-service.nk"
  echo "wrote $OUT/sk-service.nk (APP plain signing key)"
}

# apps/api's own creds (KV GAPS/LAST, commands -- the "api" user) for its container, which runs
# as the non-root bun user (uid 1000): a copy owned by that uid, 0400. Not world-readable like
# sentinel-readable.creds -- the api user carries real permissions.
export_api_creds() {
  [ -s "$OUT/api.creds" ] || return 0
  [ -s "$OUT/api-bun.creds" ] && return 0
  cp "$OUT/api.creds" "$OUT/api-bun.creds"
  chown 1000:1000 "$OUT/api-bun.creds"
  chmod 0400 "$OUT/api-bun.creds"
  echo "wrote $OUT/api-bun.creds (owner uid 1000, 0400)"
}

# services/input/lns publishing ChirpStack uplinks to ingest.> as the "adapters" user (D46,
# LNS_FORWARD=nats): its scratch image runs as appuser (uid 10001) -- same copy-per-uid pattern.
export_lns_creds() {
  [ -s "$OUT/adapters.creds" ] || return 0
  [ -s "$OUT/adapters-lns.creds" ] && return 0
  cp "$OUT/adapters.creds" "$OUT/adapters-lns.creds"
  chown 10001:10001 "$OUT/adapters-lns.creds"
  chmod 0400 "$OUT/adapters-lns.creds"
  echo "wrote $OUT/adapters-lns.creds (owner uid 10001, 0400)"
}

# apps/api signs browsers' short-lived NATS JWTs (EdDSA) with this key; services/nats-auth verifies
# them through the API's JWKS (D12). Generated once per install (D48) -- never the committed dev
# fixture (infra/nats-auth-dev/ba-dev.priv.pem). Owned by the bun user (uid 1000), 0400.
export_browser_key() {
  [ -s "$OUT/browser-signing.pem" ] && return 0
  openssl genpkey -algorithm ed25519 -out "$OUT/browser-signing.pem"
  chown 1000:1000 "$OUT/browser-signing.pem"
  chmod 0400 "$OUT/browser-signing.pem"
  echo "wrote $OUT/browser-signing.pem (Ed25519, owner uid 1000, 0400)"
}

# D18 (apps/docs/src/content/docs/engineering/decisions.md): DATA moved from telemetry.data.> to data.>. A volume bootstrapped
# before the rename holds a parser user allowed to publish telemetry.> only; re-issue it with data.>
# and rewrite parser.creds (user JWTs live only in creds files, so nothing to push to the server).
# Restart the parser containers afterwards to pick the new creds up.
migrate_parser_d18() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name parser --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("telemetry.>")' >/dev/null || return 0
  "${nscx[@]}" edit user --account APP --name parser --rm 'telemetry.>' --allow-pub 'data.>' >/dev/null
  "${nscx[@]}" generate creds --account APP --name parser > "$OUT/parser.creds.new"
  chmod 0600 "$OUT/parser.creds.new"
  mv "$OUT/parser.creds.new" "$OUT/parser.creds"
  echo "parser user: publish telemetry.> -> data.> (D18), parser.creds rewritten"
}

# D34 (apps/docs/src/content/docs/engineering/decisions.md): display agents. The api user answers agents' state requests
# (dspapi.>), reads their heartbeats/events, pushes desired state (dsp.{org}.{display}.state) and
# sends them commands (dcmd.>, request-reply). Re-issues api.creds (+ the bun-owned copy) once.
migrate_api_d34() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("dcmd.>")' >/dev/null && return 0
  "${nscx[@]}" edit user --account APP --name api \
    --allow-pub 'dcmd.>,dsp.*.*.state' \
    --allow-sub 'dsp.*.*.hb,dsp.*.*.evt,dspapi.>' >/dev/null
  "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
  chmod 0600 "$OUT/api.creds.new"
  mv "$OUT/api.creds.new" "$OUT/api.creds"
  rm -f "$OUT/api-bun.creds"
  export_api_creds
  echo "api user: + display agents (D34), api.creds rewritten -- restart apps/api"
}

# D36: WebLab device rigs -- apps/api follows each rig's ESP32 on rt.{org}.*.*.{device}.
migrate_api_d36() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.sub.allow // [] | index("rt.>")' >/dev/null && return 0
  "${nscx[@]}" edit user --account APP --name api --allow-sub 'rt.>' >/dev/null
  "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
  chmod 0600 "$OUT/api.creds.new"
  mv "$OUT/api.creds.new" "$OUT/api.creds"
  rm -f "$OUT/api-bun.creds"
  export_api_creds
  echo "api user: + rt.> (D36 WebLab device rigs), api.creds rewritten -- restart apps/api"
}

# D48: API replicas share live state over core NATS api.> (WebLab frames/params/state/watchers,
# rig reloads, session expiry) -- what made apps/api a single-replica service.
migrate_api_d48() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.sub.allow // [] | index("api.>")' >/dev/null && return 0
  "${nscx[@]}" edit user --account APP --name api --allow-pub 'api.>' --allow-sub 'api.>' >/dev/null
  "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
  chmod 0600 "$OUT/api.creds.new"
  mv "$OUT/api.creds.new" "$OUT/api.creds"
  rm -f "$OUT/api-bun.creds"
  export_api_creds
  echo "api user: + api.> (D48 replica bus), api.creds rewritten -- restart apps/api"
}

# D54: the DJI bridge (services/input/lns, adapters user) reads DJI Pilot 2's Cloud API topics and
# answers on each controller's reply topics.
migrate_adapters_d54() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name adapters --json 2>/dev/null | jq -e '.nats.sub.allow // [] | index("thing.>")' >/dev/null && return 0
  "${nscx[@]}" edit user --account APP --name adapters --allow-sub 'thing.>,sys.>' \
    --allow-pub 'thing.product.*.services,thing.product.*.events_reply,thing.product.*.requests_reply,thing.product.*.property.set,sys.product.*.status_reply' >/dev/null
  "${nscx[@]}" generate creds --account APP --name adapters > "$OUT/adapters.creds.new"
  chmod 0600 "$OUT/adapters.creds.new"
  mv "$OUT/adapters.creds.new" "$OUT/adapters.creds"
  rm -f "$OUT/adapters-lns.creds"
  export_lns_creds
  echo "adapters user: + DJI Cloud API topics (D54), adapters.creds rewritten -- restart lns, http-adapter, upload"
}

# D54 phase 2: live video -- apps/api asks the DJI bridge for live_start_push/stop on dji.cmd.{aircraft}
# (the bridge alone speaks the DJI protocol). api: + pub dji.cmd.>; adapters (lns): + sub dji.cmd.>.
migrate_dji_live_d54() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  if ! "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("dji.cmd.>")' >/dev/null; then
    "${nscx[@]}" edit user --account APP --name api --allow-pub 'dji.cmd.>' >/dev/null
    "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
    chmod 0600 "$OUT/api.creds.new"
    mv "$OUT/api.creds.new" "$OUT/api.creds"
    rm -f "$OUT/api-bun.creds"
    export_api_creds
    echo "api user: + dji.cmd.> (D54 live video), api.creds rewritten -- restart apps/api"
  fi
  if ! "${nscx[@]}" describe user --account APP --name adapters --json 2>/dev/null | jq -e '.nats.sub.allow // [] | index("dji.cmd.>")' >/dev/null; then
    "${nscx[@]}" edit user --account APP --name adapters --allow-sub 'dji.cmd.>' >/dev/null
    "${nscx[@]}" generate creds --account APP --name adapters > "$OUT/adapters.creds.new"
    chmod 0600 "$OUT/adapters.creds.new"
    mv "$OUT/adapters.creds.new" "$OUT/adapters.creds"
    rm -f "$OUT/adapters-lns.creds"
    export_lns_creds
    echo "adapters user: + dji.cmd.> (D54 live video), adapters.creds rewritten -- restart lns, http-adapter, upload"
  fi
}

migrate_ocpp_d60() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  if ! "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("ocpp.cmd.>")' >/dev/null; then
    "${nscx[@]}" edit user --account APP --name api --allow-pub 'ocpp.cmd.>' >/dev/null
    "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
    chmod 0600 "$OUT/api.creds.new"
    mv "$OUT/api.creds.new" "$OUT/api.creds"
    rm -f "$OUT/api-bun.creds"
    export_api_creds
    echo "api user: + ocpp.cmd.> (D60 EV charger commands), api.creds rewritten -- restart apps/api"
  fi
  if ! "${nscx[@]}" describe user --account APP --name adapters --json 2>/dev/null | jq -e '.nats.sub.allow // [] | index("ocpp.cmd.>")' >/dev/null; then
    # the CSMS answers each command request: --allow-pub-response (one reply per request)
    "${nscx[@]}" edit user --account APP --name adapters --allow-sub 'ocpp.cmd.>' --allow-pub-response >/dev/null
    "${nscx[@]}" generate creds --account APP --name adapters > "$OUT/adapters.creds.new"
    chmod 0600 "$OUT/adapters.creds.new"
    mv "$OUT/adapters.creds.new" "$OUT/adapters.creds"
    rm -f "$OUT/adapters-lns.creds"
    export_lns_creds
    echo "adapters user: + ocpp.cmd.> and replies (D60 CSMS), adapters.creds rewritten -- restart lns, ocpp, http-adapter, upload"
  fi
}

# D53: MQTT clients (a ThingPark connection on NATS's MQTT listener) can't present the sentinel JWT the
# way NATS clients do, so the server maps credential-less logins to it: default_sentinel = the
# sentinel's bearer JWT (zero permissions on its own; it only routes the login to the auth callout,
# which then decides from the MQTT password -- a zl1_ token). Generated next to auth.conf, never committed.
export_default_sentinel() {
  [ -s "$OUT/sentinel.creds" ] || return 0
  local jwt
  jwt=$(awk '/BEGIN NATS USER JWT/{f=1;next} /END NATS USER JWT/{f=0} f' "$OUT/sentinel.creds" | tr -d '\n ')
  [ -n "$jwt" ] || return 0
  printf 'default_sentinel: "%s"\n' "$jwt" > /data/sentinel.conf.new
  if ! cmp -s /data/sentinel.conf.new /data/sentinel.conf 2>/dev/null; then
    mv /data/sentinel.conf.new /data/sentinel.conf
    echo "wrote /data/sentinel.conf (default_sentinel, D53) -- restart the NATS servers"
  else
    rm -f /data/sentinel.conf.new
  fi
}

# D53: services/input/lns (adapters user) consumes the LNS stream (network-server messages that
# arrive over NATS's MQTT listener) and publishes downlinks on lns.*.*.down.>.
migrate_api_d71() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  if ! "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("ingest.>")' >/dev/null; then
    "${nscx[@]}" edit user --account APP --name api --allow-pub 'ingest.>' >/dev/null
    "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
    chmod 0600 "$OUT/api.creds.new"
    mv "$OUT/api.creds.new" "$OUT/api.creds"
    rm -f "$OUT/api-bun.creds"
    export_api_creds
    echo "api user: + ingest.> (D71 video gateways' camera readings), api.creds rewritten -- restart apps/api"
  fi
}

# D74: zctv-agent (video gateways) on NATS -- apps/api reads their heartbeats, readings and config
# requests, publishes each gateway's config and sends them commands (probe, discover, resync, restart).
migrate_api_d74() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("zcmd.>")' >/dev/null && return 0
  "${nscx[@]}" edit user --account APP --name api \
    --allow-pub 'zcmd.>,zctv.*.config' \
    --allow-sub 'zctv.*.hb,zctv.*.rd,zctvapi.>' >/dev/null
  "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
  chmod 0600 "$OUT/api.creds.new"
  mv "$OUT/api.creds.new" "$OUT/api.creds"
  rm -f "$OUT/api-bun.creds"
  export_api_creds
  echo "api user: + zctv agents (D74), api.creds rewritten -- restart apps/api"
}

# D84: sites' zc-agent on NATS -- apps/api reads their heartbeats, update events and config requests,
# publishes each site's desired state and sends them commands (request-reply).
migrate_api_d84() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name api --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("scmd.>")' >/dev/null && return 0
  "${nscx[@]}" edit user --account APP --name api \
    --allow-pub 'scmd.>,site.*.cfg' \
    --allow-sub 'site.*.hb,site.*.evt,siteapi.>' >/dev/null
  "${nscx[@]}" generate creds --account APP --name api > "$OUT/api.creds.new"
  chmod 0600 "$OUT/api.creds.new"
  mv "$OUT/api.creds.new" "$OUT/api.creds"
  rm -f "$OUT/api-bun.creds"
  export_api_creds
  echo "api user: + sites (D84), api.creds rewritten -- restart apps/api"
}

migrate_adapters_d53() {
  local nscx=(nsc --config-dir "$NSC_DIR/config" --data-dir "$NSC_DIR/stores" --keystore-dir "$NSC_DIR/keys")
  "${nscx[@]}" describe user --account APP --name adapters --json 2>/dev/null | jq -e '.nats.pub.allow // [] | index("$JS.API.CONSUMER.MSG.NEXT.LNS.lns")' >/dev/null && return 0
  "${nscx[@]}" edit user --account APP --name adapters \
    --allow-pub 'lns.*.*.down.>,$JS.API.CONSUMER.INFO.LNS.lns,$JS.API.CONSUMER.MSG.NEXT.LNS.lns,$JS.ACK.LNS.lns.>' >/dev/null
  "${nscx[@]}" generate creds --account APP --name adapters > "$OUT/adapters.creds.new"
  chmod 0600 "$OUT/adapters.creds.new"
  mv "$OUT/adapters.creds.new" "$OUT/adapters.creds"
  rm -f "$OUT/adapters-lns.creds"
  export_lns_creds
  echo "adapters user: + LNS consumer, lns.*.*.down.> (D53), adapters.creds rewritten -- restart lns, http-adapter, upload"
}

if [ -f /data/auth.conf ]; then
  echo "nats-keys already bootstrapped (/data/auth.conf exists) -- skipping bootstrap"
  export_service_sk
  export_api_creds
  export_lns_creds
  export_browser_key
  migrate_parser_d18
  migrate_api_d34
  migrate_api_d36
  migrate_api_d48
  migrate_adapters_d53
  migrate_adapters_d54
  migrate_dji_live_d54
  migrate_ocpp_d60
  migrate_api_d71
  migrate_api_d74
  migrate_api_d84
  export_default_sentinel
  exit 0
fi
export ACCOUNT_SERVER="${ACCOUNT_SERVER:-nats://nats:4222}"

mkdir -p /data
bash /reference/01-bootstrap-auth.sh

# 01-bootstrap-auth.sh's own output is out/values-auth.yaml -- a Helm values fragment
# (config.merge.operator / system_account / resolver_preload), not NATS config syntax. Convert
# it to the auth.conf nats.conf actually includes.
Y="$OUT/values-auth.yaml"
operator=$(yq '.config.merge.operator' "$Y")
system_account=$(yq '.config.merge.system_account' "$Y")

{
  echo "operator: \"$operator\""
  echo "system_account: \"$system_account\""
  echo "resolver: MEMORY"
  echo "resolver_preload: {"
  yq '.config.merge.resolver_preload | keys | .[]' "$Y" | while IFS= read -r id; do
    jwt=$(yq ".config.merge.resolver_preload.\"$id\"" "$Y")
    echo "  $id: \"$jwt\""
  done
  echo "}"
} > /data/auth.conf

echo "wrote /data/auth.conf"
echo "bootstrap complete: $(ls "$OUT"/*.creds | wc -l | tr -d ' ') creds files in $OUT"

# World-readable copy of sentinel.creds only -- it carries a user JWT/nkey with zero permissions
# of its own (apps/docs/src/content/docs/engineering/nats-design.md §4: "allowed nothing"; real permissions come entirely from the
# auth callout's per-connection response), so relaxing its file mode costs nothing security-
# relevant. Every other *.creds file here stays 0600 root:root, untouched. Needed because
# apps/api's container runs as a non-root "bun" user (apps/api/Dockerfile) to serve it to
# browsers via GET /api/nats/connect, and 01-bootstrap-auth.sh (fixed, never modified) writes
# every creds file 0600 root:root -- see apps/docs/src/content/docs/engineering/nats-changes.md.
cp "$OUT/sentinel.creds" "$OUT/sentinel-readable.creds"
chmod 0644 "$OUT/sentinel-readable.creds"
echo "wrote world-readable $OUT/sentinel-readable.creds"

export_service_sk
export_api_creds
export_lns_creds
export_browser_key
export_default_sentinel
migrate_api_d34
migrate_api_d36
migrate_api_d48
