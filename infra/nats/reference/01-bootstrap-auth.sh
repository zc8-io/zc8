#!/usr/bin/env bash
# zc8 NATS auth bootstrap — operator (decentralized JWT) mode. Run ONCE, on an admin machine.
#
#   operator zc8
#   SYS   system account (ops, server reports, `nsc push`)             user: sys
#   AUTH  auth callout + sentinel                                      users: auth-service, sentinel
#   APP   all platform data; tenants isolated by {org} in subjects     users: one per service + admin
#
# Callout-issued users (devices, browsers, public dashboards) are signed with SCOPED
# signing keys of APP. The permissions live in the account JWT, filled per user from
# JWT tags (org:, team:, device:, dash:). Even a buggy callout cannot grant more than
# its role allows.
#
# Outputs in ./out:
#   values-auth.yaml   -> helm -f (JWTs only, public)
#   everything else    -> SECRETS: load into k8s, then encrypted backup (README §12)
#
# Requires on this machine (not on the cluster): bash, nsc >= 2.15, jq, coreutils.
set -euo pipefail

NSC_MIN=2.15.0
need() { command -v "$1" >/dev/null 2>&1; }
missing=0
if ! need nsc; then
  missing=1
  cat >&2 <<'MSG'
nsc not found. It is NATS's CLI for operators/accounts/users (separate from kubectl).
Install it on this admin machine, then re-run:

  # Linux or macOS, official installer, pinned version:
  curl -sSfL https://raw.githubusercontent.com/nats-io/nsc/main/install.sh | sh -s -- -t v2.15.0
  #   (installs to ~/.nsccli/bin; add it to PATH as the installer prints)

  # or manually (pick linux-amd64 | linux-arm64 | darwin-arm64 | darwin-amd64):
  curl -sSfLO https://github.com/nats-io/nsc/releases/download/v2.15.0/nsc-linux-amd64.zip
  unzip nsc-linux-amd64.zip && sudo install -m 0755 nsc /usr/local/bin/nsc

  # or macOS with Homebrew:
  brew tap nats-io/nats-tools && brew install nats-io/nats-tools/nsc

  nsc --version     # must print 2.15.0 or newer
MSG
fi
if ! need jq; then missing=1; echo "jq not found: sudo apt install -y jq   (macOS: brew install jq)" >&2; fi
if ! need comm; then missing=1; echo "comm not found: install coreutils" >&2; fi
[ $missing = 0 ] || exit 1

have=$(nsc --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
if [ "$(printf '%s\n%s\n' "$NSC_MIN" "${have:-0.0.0}" | sort -V | head -1)" != "$NSC_MIN" ]; then
  echo "nsc $have is too old: need >= $NSC_MIN (scoped signing keys, auth callout with xkey)." >&2
  exit 1
fi

D=${NSC_DIR:-$PWD/.nsc}
OUT=${OUT:-$PWD/out}
OPERATOR=${OPERATOR:-zc8}
ACCOUNT_SERVER=${ACCOUNT_SERVER:-tls://zc8.example.com:4222}   # used later by `nsc push` from the admin machine (public cert)

n() { nsc --config-dir "$D/config" --data-dir "$D/stores" --keystore-dir "$D/keys" "$@"; }
sub() { n describe "$@" --json | jq -r '.sub'; }
seed_of() { find "$D/keys" -name "$1.nk" -exec cat {} \; ; }
sks() { n describe account --name "$1" --json | jq -r '.nats.signing_keys // [] | map(if type=="object" then .key else . end) | .[]' | sort; }
new_sk() { local before; before=$(sks "$1")
           n edit account --name "$1" --sk generate >/dev/null 2>&1
           comm -13 <(echo "$before") <(sks "$1"); }   # the one key that wasn't there before

if [ -d "$D/stores/$OPERATOR" ]; then
  echo "Operator $OPERATOR already exists in $D — refusing to overwrite." >&2; exit 1
fi
mkdir -p "$D" "$OUT"; chmod 700 "$D" "$OUT"

# ── Operator + SYS ───────────────────────────────────────────────────────────
n add operator --name "$OPERATOR" --sys --generate-signing-key
n edit operator --require-signing-keys --account-jwt-server-url "$ACCOUNT_SERVER"

# ── AUTH ─────────────────────────────────────────────────────────────────────
n add account --name AUTH
AUTH_SK=$(new_sk AUTH)

# ── APP: limits ──────────────────────────────────────────────────────────────
n add account --name APP
n edit account --name APP \
  --js-disk-storage 12GiB --js-mem-storage 1GiB \
  --js-max-disk-stream 2GiB --js-max-mem-stream 256MiB \
  --js-streams 50 --js-consumer 1000 \
  --conns 20000

# APP plain signing key: services + admin (permissions are in each user JWT)
APP_SK=$(new_sk APP)

# ── APP scoped signing keys, one per callout role ───────────────────────────
# device: publish only its own ingest subject, receive only its own commands,
#         answer each command request once.
DEV_SK=$(new_sk APP)
n edit signing-key --account APP --sk "$DEV_SK" --role device \
  --allow-pub 'ingest.{{tag(org)}}.{{tag(device)}}' \
  --allow-sub 'cmd.{{tag(org)}}.{{tag(device)}}' \
  --allow-pub-response=1 \
  --subs 4 --payload 65536

# member: teams of ONE org (the dashboard's active org) + org-visible + public
MEMBER_SK=$(new_sk APP)
n edit signing-key --account APP --sk "$MEMBER_SK" --role member \
  --allow-sub 'rt.{{tag(org)}}.{{tag(team)}}.>' \
  --allow-sub 'rt.{{tag(org)}}.*.o.>' \
  --allow-sub 'rt.{{tag(org)}}.*.p.>' \
  --allow-sub 'rt.*.*.p.>' \
  --allow-sub '_INBOX.>' \
  --deny-pub '>' \
  --subs 50 --payload 4096

# admin: everything live in its org + public
ORGADMIN_SK=$(new_sk APP)
n edit signing-key --account APP --sk "$ORGADMIN_SK" --role orgadmin \
  --allow-sub 'rt.{{tag(org)}}.>' \
  --allow-sub 'rt.*.*.p.>' \
  --allow-sub '_INBOX.>' \
  --deny-pub '>' \
  --subs 50 --payload 4096

# public dashboard visitor (no login, revocable share token)
PUBLIC_SK=$(new_sk APP)
n edit signing-key --account APP --sk "$PUBLIC_SK" --role public \
  --allow-sub 'pub.{{tag(dash)}}.>' \
  --deny-pub '>' \
  --subs 10 --payload 1024

# ── Service users (least privilege, long-lived creds files) ─────────────────
JS='$JS.API.>'
n add user --account APP --name admin -K "$APP_SK"
# parser: durable consumer on INGEST; writes DATA, live subjects, LAST/GAPS
n add user --account APP --name parser -K "$APP_SK" \
  --allow-sub '_INBOX.>' \
  --allow-pub 'data.>,rt.>,pub.>,evt.>,$KV.LAST.>,$KV.GAPS.>,$JS.ACK.INGEST.>,svc.parser.>,'"$JS"
n add user --account APP --name dispatcher -K "$APP_SK" \
  --allow-sub 'evt.>,_INBOX.>' \
  --allow-pub 'cmd.>,$JS.ACK.COMMANDS.>,svc.dispatcher.>,'"$JS"
n add user --account APP --name outputs -K "$APP_SK" \
  --allow-sub '_INBOX.>' \
  --allow-pub '$JS.ACK.DATA.>,svc.outputs.>,'"$JS"
# api: + rt.> (WebLab device rigs follow their ESP32's live points, DECISIONS.md D36)
#      + api.> (the replicas' own bus: shared live state, so apps/api scales out, D48)
#      + dji.cmd.> (live video commands for the DJI bridge, D54)
#      + ocpp.cmd.> (EV charger commands for the CSMS, request-reply, D60)
#      + ingest.> (video gateways' readings of cameras/recorders -- reachable, events -- relayed from
#        the gateway agent, D71)
#      + zctv agents (D74): their heartbeats/readings/config requests in (zctv.*.hb, zctv.*.rd,
#        zctvapi.>), their config out (zctv.*.config) and commands to them (zcmd.>, request-reply)
#      + sites (D84): zc-agent heartbeats/events/config requests in (site.*.hb, site.*.evt, siteapi.>),
#        their desired state out (site.*.cfg) and commands to them (scmd.>, request-reply)
n add user --account APP --name api -K "$APP_SK" \
  --allow-sub '_INBOX.>,rt.>,api.>,zctv.*.hb,zctv.*.rd,zctvapi.>,site.*.hb,site.*.evt,siteapi.>' \
  --allow-pub 'commands.>,$KV.LAST.>,$KV.GAPS.>,svc.api.>,api.>,dji.cmd.>,ocpp.cmd.>,ingest.>,zcmd.>,zctv.*.config,scmd.>,site.*.cfg,'"$JS"
# adapters: MQTT/HTTP/gRPC inputs and the SD-card upload worker. Publish into INGEST and
# wait for the JetStream ack (reply on _INBOX); no stream management.
# + D53: services/input/lns (same user) reads network-server messages from LNS (consumer "lns")
#   and publishes downlinks for ThingPark's MQTT session on lns.*.*.down.>.
# + D54: services/input/lns's DJI bridge reads DJI Pilot 2's Cloud API topics (thing.>, sys.>)
#   and answers on the reply/service topics of each controller; + dji.cmd.> (live video commands
#   from apps/api, relayed to the controller).
# + D60: services/input/ocpp (the CSMS, same user) publishes chargers' meter values to ingest and
#   answers apps/api's charger commands on ocpp.cmd.> (--allow-pub-response).
n add user --account APP --name adapters -K "$APP_SK" --allow-pub-response \
  --allow-sub '_INBOX.>,thing.>,sys.>,dji.cmd.>,ocpp.cmd.>' \
  --allow-pub 'ingest.>,svc.adapters.>,lns.*.*.down.>,$JS.API.CONSUMER.INFO.LNS.lns,$JS.API.CONSUMER.MSG.NEXT.LNS.lns,$JS.ACK.LNS.lns.>,thing.product.*.services,thing.product.*.events_reply,thing.product.*.requests_reply,thing.product.*.property.set,sys.product.*.status_reply'

n add user --account AUTH --name auth-service -K "$AUTH_SK"
# Sentinel: presented by devices/browsers with their token. Grants nothing alone.
n add user --account AUTH --name sentinel -K "$AUTH_SK" --deny-pubsub ">" --bearer

# ── Auth callout (encrypted requests: xkey) ─────────────────────────────────
n edit authcallout --account AUTH \
  --auth-user "$(sub user --account AUTH --name auth-service)" \
  --allowed-account "$(sub account --name APP)" \
  --curve generate
XKEY_PUB=$(n describe account --name AUTH --json | jq -r '.nats.authorization.xkey')

# ── Export creds / keys ─────────────────────────────────────────────────────
n generate creds --account SYS --name sys > "$OUT/sys.creds"
for u in admin parser dispatcher outputs api adapters; do
  n generate creds --account APP --name "$u" > "$OUT/$u.creds"
done
n generate creds --account AUTH --name auth-service > "$OUT/auth-service.creds"
n generate creds --account AUTH --name sentinel     > "$OUT/sentinel.creds"

# For the callout service (nats-auth):
seed_of "$AUTH_SK"      > "$OUT/auth-signing.nk"      # signs authorization_response
seed_of "$XKEY_PUB"     > "$OUT/auth-xkey.nk"         # decrypts requests / encrypts replies
seed_of "$DEV_SK"       > "$OUT/sk-device.nk"
seed_of "$MEMBER_SK"    > "$OUT/sk-member.nk"
seed_of "$ORGADMIN_SK"  > "$OUT/sk-orgadmin.nk"
seed_of "$PUBLIC_SK"    > "$OUT/sk-public.nk"
sub account --name APP  > "$OUT/app-account.pub"
sub account --name AUTH > "$OUT/auth-account.pub"
chmod 600 "$OUT"/*

# ── Helm values: operator + preloaded accounts ──────────────────────────────
raw() { n describe "$@" --raw | grep -v -- '-----' | tr -d '\n'; }
SYS_ID=$(sub account --name SYS); AUTH_ID=$(sub account --name AUTH); APP_ID=$(sub account --name APP)
cat > "$OUT/values-auth.yaml" <<EOF
# Generated by 01-bootstrap-auth.sh — JWTs are public (signed, no private keys).
# Later account changes go through \`nsc push\`, never through this file.
config:
  merge:
    operator: $(raw operator)
    system_account: $SYS_ID
    resolver_preload:
      $SYS_ID: $(raw account --name SYS)
      $AUTH_ID: $(raw account --name AUTH)
      $APP_ID: $(raw account --name APP)
EOF

echo
echo "SYS=$SYS_ID  AUTH=$AUTH_ID  APP=$APP_ID"
echo "Helm values: $OUT/values-auth.yaml    Secrets: $OUT (see README §5 and §12)"
