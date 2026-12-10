---
title: "NATS + JetStream"
description: "The NATS runbook: storage, auth bootstrap, TLS, Helm install, public access through Kong, streams, network policy, backups, upgrades."
---

:::tip[Files for this page]
Served at `$DOCS/files/kubernetes/nats/` ([all files](/docs/reference/files/)). Load your [site values](/docs/production/kubernetes/site-values/) once; `zc8_fetch kubernetes/nats` downloads this folder with them filled in, and `kubectl apply -f` lines below already point at the served files.
:::

Tutorial and runbook for the `nats` cluster that carries zc8's device ingest, live
dashboards, commands and JetStream buffers. Same storage and backup pattern as the
`pg-main` PostgreSQL runbook (`../pg-pool/README.md`). Every value below is the one in
use on this cluster.

**Status (Nov 2026):** installed on the ${DOMAIN} cluster — chart `nats-2.15.2`, Helm
revision 4; streams, network policy, nightly backup, off-site copy, metrics and the daily
health check all running. Not deployed yet: the zc8 services (`nats-auth` callout,
parser, dispatcher, outputs, api) and public DNS for `${ZC8_HOST}`.

**Where things live** (on `${ADMIN_HOST}`, the admin and backup host):

| Path | Content |
| --- | --- |
| `k8s/_storage/nats/` | this kit (manifests, values, scripts) — in Git |
| `k8s/_storage/nats/.nsc/`, `out/` | NATS keys and service credentials — **never in Git** |
| `k8s/_storage/nats/backups/` | age-encrypted copies of `.nsc` + `out` — never in Git |
| `k8s/_storage/offsite/` | Garage → SharePoint copy (`../offsite/README.md`) |
| `k8s/_storage/logs/` | logs of the daily jobs (`../README.md`) |
| `k8s/_monitoring/` | Prometheus (`../../_monitoring/README.md`) |

`k8s/` = `${K8S_DIR}`.

## Contents

1. [Architecture](#1-architecture)
2. [Prerequisites and health checks](#2-prerequisites-and-health-checks)
3. [Storage: Ceph pool and StorageClass](#3-storage-ceph-pool-and-storageclass)
4. [Auth bootstrap: operator, accounts, role keys](#4-auth-bootstrap)
5. [Secrets into Kubernetes](#5-secrets-into-kubernetes)
6. [TLS](#6-tls)
7. [Install NATS with Helm](#7-install-nats-with-helm)
8. [Public access through Kong](#8-public-access-through-kong)
9. [Streams and KV](#9-streams-and-kv)
10. [NetworkPolicy](#10-networkpolicy)
11. [Verify and failover test](#11-verify-and-failover-test)
12. [Backups to Garage](#12-backups-to-garage)
13. [Connecting clients](#13-connecting-clients)
14. [Upgrades](#14-upgrades)
15. [Growing the volumes](#15-growing-the-volumes)
16. [Tenants, revocation and key rotation](#16-tenants-revocation-and-key-rotation)
17. [Health check and metrics](#17-health-check-and-metrics)
18. [Troubleshooting and lessons learned](#18-troubleshooting-and-lessons-learned)
19. [Another instance: cloud (zc8.io) or a fresh cluster](#19-another-instance-cloud-zc8io-or-a-fresh-cluster)
20. [File index](#20-file-index)

---

## 1. Architecture

| Component | Runs on | Purpose |
| --- | --- | --- |
| NATS 2.15.2 (chart `nats-2.15.2`) | Kubernetes, `nats`, one server per worker | Core messaging + JetStream (R3) |
| nats-box | Kubernetes, `nats` | Ops shell (admin + sys contexts) |
| Ceph pool `nats-pool` (size 2, 16Gi quota) | Rook-Ceph | JetStream volumes |
| Public certificate `*.${DOMAIN}` | Secret `nats-public-tls` (renewed by hand yearly) | TLS on the client port 4222, end to end |
| cert-manager CA `nats-ca` | Kubernetes, `nats` | Internal certificate: mutual TLS between servers + in-cluster clients on `nats.nats.svc` |
| Kong (Helm release `kong-ingress`, Gateway API) | Kubernetes, `kong-ingress` | `wss://${ZC8_HOST}/nats` on its https listener; `${ZC8_HOST}:4222` TLS passthrough |
| `nats-auth` (auth callout, zc8 service) | Kubernetes, `zc8`, 2 replicas | Logs in devices, users and public dashboards |
| Garage `nats-backups` bucket | `${ADMIN_HOST}` | Nightly backup of GAPS + stream configs (23:30) |
| SharePoint `${OFFSITE_FOLDER}` | Microsoft 365 | Encrypted off-site copy of Garage + the `nsc` keys (00:00) |
| Prometheus (`kube-prometheus-stack`) | Kubernetes, `monitoring` | Scrapes the NATS exporter (PodMonitor), 7 days of metrics |

**Access** — the zc8 instance origin is `${ZC8_HOST}` (plus white-label hosts); NATS is a
path on it, never a separate public name:

```
Browsers + devices (default) ─wss://${ZC8_HOST}/nats──▶ Kong :443  https listener, HTTPRoute /nats ─▶ NATS :4223
Devices (optional direct)    ─tls://${ZC8_HOST}:4222──▶ Kong :4222 TLSRoute, Passthrough ─────────▶ NATS :4222 (*.${DOMAIN})
Website                      ─https://${ZC8_HOST}/───▶ Kong :443  your web app routes
In-cluster services          ─tls://nats.nats.svc:4222 (Service name, internal certificate, no Kong hop)─▶ NATS :4222
NATS ◀── mutual TLS, internal nats-ca ──▶ NATS                                                      (routes :6222)
```

Every instance follows the same contract: `https://<host>/` web, `/api` API, `wss://<host>/nats`
NATS. Devices and web clients get these URLs from configuration/provisioning, never hardcoded.

**Data flow and subjects** (IDs are UUIDv7 as 32 hex chars, no dashes):

```
ESP32 ──plain publish──▶ ingest.{org}.{device}                INGEST (stored, 48h)  device: only here
adapters (MQTT/HTTP/gRPC/upload) ─publish+ack─▶ ingest.…      guaranteed before they ack upstream
INGEST ──durable consumer "parser"──▶ parser
parser ─JS────▶ telemetry.data.{org}.{team}.{device}          DATA  (decoded, 72h)
       ─core──▶ rt.{org}.{team}.{vis}.{device}                live dashboards, vis = t|o|p
       ─core──▶ pub.{dashboard}.{widget}                      public dashboards
API ───JS────▶ commands.{org}.{device}                        COMMANDS (TTL per command)
dispatcher ─request──▶ cmd.{org}.{device} ──reply──▶          ESP32 acks once
```

**Accounts** (operator mode, `nsc`): `SYS` (ops), `AUTH` (callout + sentinel), `APP`
(all data; tenants isolated by `{org}` in every subject).

**Who gets what** — enforced by scoped signing keys in the `APP` account JWT, so even a
faulty callout cannot widen it:

| Role | Login | Subscribe | Publish |
| --- | --- | --- | --- |
| device | sentinel + `zd1_{device}_{secret}` | `cmd.{org}.{device}` | `ingest.{org}.{device}`, one reply per command |
| member | sentinel + Better Auth JWT | `rt.{org}.{team}.>` per team, `rt.{org}.*.o.>`, `rt.{org}.*.p.>`, `rt.*.*.p.>` | nothing |
| orgadmin | sentinel + Better Auth JWT | `rt.{org}.>`, `rt.*.*.p.>` | nothing |
| public | sentinel + `zp1_{shareToken}` | `pub.{dashboard}.>` | nothing |
| services | own `.creds` file each | per service (§4) | per service |

**Sizing.** 3 × 5Gi JetStream volumes on a size-2 pool: at most 30GB raw Ceph. With
`pg-main` (42GB) the total is 72GB of 120GB raw, under the 70% warning line. JetStream
itself stops at 4Gi per server (`max_file_store`) before a volume can fill.

**Backups.** Streams are short buffers by design (1h–72h); history lives in InfluxDB3.
What must survive is backed up: GAPS + stream configs nightly to Garage (§12.2), the
`nsc` keys on ${ADMIN_HOST} (§12.3), and both copied off site to SharePoint every night (§12.4).

---

## 2. Prerequisites and health checks

Tools on the admin machine (`${ADMIN_HOST}`): `kubectl`, `helm` with the `helm-diff` plugin,
`jq`, `openssl`, `nsc` ≥ 2.15, `age`, `rclone` ≥ 1.68 (from rclone.org, not the distro
package). The `nats` CLI is only needed for local tests: in the cluster, use the one in
nats-box. Already in the cluster: Rook-Ceph, cert-manager, Kong, Prometheus.

```bash
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status     # HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df         # raw used + 30GB < ~70%
kubectl -n cert-manager get pods                                         # Running
kubectl describe nodes -l '!node-role.kubernetes.io/control-plane' | grep -A6 'Allocated resources'
#   each NATS pod requests 100m CPU / 512Mi memory (limit 1Gi): workers 1-3 need that much free
kubectl -n kube-system get pods | grep -E 'calico|cilium'                # NetworkPolicy needs one of these

# Kong (Helm release kong-ingress): chart version, Gateway, TLSRoute CRD versions
helm list -n kong-ingress
kubectl -n kong-ingress get gateway
kubectl get crd tlsroutes.gateway.networking.k8s.io \
  -o jsonpath='{.spec.versions[*].name} {.metadata.annotations.gateway\.networking\.k8s\.io/bundle-version}{"\n"}'
kubectl -n kube-system get ds nodelocaldns -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'   # NodeLocal DNSCache (Kubespray)
```

---

## 3. Storage: Ceph pool and StorageClass

JetStream keeps 3 copies (R3), so its Ceph pool keeps only 2 — the same rule as `pg-pool`.

```bash
kubectl apply -f "$DOCS/files/kubernetes/nats/00-nats-storage.yaml"
kubectl -n rook-ceph get cephblockpool nats-pool      # PHASE: Ready
```

`ext4`, `Retain` and `WaitForFirstConsumer` for the same reasons as in the Postgres
runbook. The pool quota (16Gi) is a hard ceiling: Ceph refuses NATS writes past it
instead of filling the cluster. To delete a retained NATS volume, use the Postgres
runbook's procedure with `rbd rm nats-pool/<image>`.

---

## 4. Auth bootstrap

Run **once**, on the admin machine (the one where you run `kubectl` is fine). `nsc` is
NATS's CLI for operators, accounts and users. It is not part of kubectl or the chart, so
install it first; the script stops with these same instructions if it is missing or older
than 2.15:

```bash
curl -sSfL https://raw.githubusercontent.com/nats-io/nsc/main/install.sh | sh -s -- -t v2.15.0
export PATH="$HOME/.nsccli/bin:$PATH"      # and add it to ~/.bashrc / ~/.zshrc as the installer prints
nsc --version                               # nsc version 2.15.0
sudo apt install -y jq                      # if missing

./01-bootstrap-auth.sh          # creates ./.nsc (keys) and ./out (creds + values)
```

Keys are created on this machine on purpose, never inside the cluster: whoever holds
`./.nsc` can mint any account or user.

What it creates:

| Item | Detail |
| --- | --- |
| Operator `zc8` | requires signing keys; account server `tls://${ZC8_HOST}:4222` (where `nsc push` sends account updates, through Kong) |
| Account `APP` limits | 12GiB disk, 1GiB memory, 2GiB per stream, 50 streams, 1000 consumers, 20000 connections |
| Scoped keys `device`, `member`, `orgadmin`, `public` | permissions from user tags `org:`, `team:`, `device:`, `dash:` |
| Service users | `parser`, `dispatcher`, `outputs`, `api`, `adapters`, `admin` (least privilege below) |
| Callout | on `AUTH`, issues users into `APP`, requests encrypted (xkey) |

| Service | Subscribe | Publish |
| --- | --- | --- |
| parser | `_INBOX.>` | `telemetry.>`, `rt.>`, `pub.>`, `evt.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `$JS.ACK.INGEST.>`, `svc.parser.>`, `$JS.API.>` |
| dispatcher | `evt.>`, `_INBOX.>` | `cmd.>`, `$JS.ACK.COMMANDS.>`, `svc.dispatcher.>`, `$JS.API.>` |
| outputs | `_INBOX.>` | `$JS.ACK.DATA.>`, `svc.outputs.>`, `$JS.API.>` |
| api | `_INBOX.>` | `commands.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `svc.api.>`, `$JS.API.>` |
| adapters | `_INBOX.>` | `ingest.>`, `svc.adapters.>` (MQTT/HTTP/gRPC inputs and the SD-card upload; no stream management) |

`out/values-auth.yaml` contains only JWTs (public, fine in Git). **Everything else in
`out/` and all of `./.nsc` is secret**: load it (§5), back it up (§12.3), never commit it.

---

## 5. Secrets into Kubernetes

```bash
kubectl create namespace nats
kubectl label namespace nats istio-injection=disabled istio.io/dataplane-mode=none   # never in the mesh (§18)
kubectl -n nats create secret generic nats-admin-creds --from-file=nats.creds=out/admin.creds
kubectl -n nats create secret generic nats-sys-creds   --from-file=nats.creds=out/sys.creds

kubectl create namespace zc8 --dry-run=client -o yaml | kubectl apply -f -
for s in parser dispatcher outputs api; do
  kubectl -n zc8 create secret generic nats-$s-creds --from-file=nats.creds=out/$s.creds
done

# The auth callout (nats-auth service)
kubectl -n zc8 create secret generic nats-auth \
  --from-file=auth-service.creds=out/auth-service.creds \
  --from-file=auth-signing.nk=out/auth-signing.nk \
  --from-file=auth-xkey.nk=out/auth-xkey.nk \
  --from-file=sk-device.nk=out/sk-device.nk \
  --from-file=sk-member.nk=out/sk-member.nk \
  --from-file=sk-orgadmin.nk=out/sk-orgadmin.nk \
  --from-file=sk-public.nk=out/sk-public.nk \
  --from-file=app-account.pub=out/app-account.pub \
  --from-file=auth-account.pub=out/auth-account.pub
```

`out/sentinel.creds` is **not** secret (it grants nothing on its own): it ships with the
web app and the ESP32 firmware.

In-cluster clients verify NATS with the internal CA. Once §6.1 has created it, copy it
into each client namespace (a 10-year CA, so this is rarely repeated):

```bash
kubectl -n nats get secret nats-ca -o jsonpath='{.data.ca\.crt}' | base64 -d > nats-ca.crt
for ns in zc8 campus-apps; do      # every namespace whose pods connect to NATS
  kubectl -n "$ns" create configmap nats-ca --from-file=ca.crt=nats-ca.crt --dry-run=client -o yaml | kubectl apply -f -
done
```

Test from any client namespace, without a NATS user (proves DNS, TLS and the CA; only
the login is refused):

```bash
kubectl -n campus-apps run nats-test --rm -i --restart=Never --image=natsio/nats-box:0.20.1 \
  --overrides='{"spec":{"volumes":[{"name":"ca","configMap":{"name":"nats-ca"}}],"containers":[{"name":"nats-test","image":"natsio/nats-box:0.20.1","command":["sh","-c","nats --server tls://nats.nats.svc:4222 --tlsca /ca/ca.crt --tlsfirst rtt 2>&1; true"],"volumeMounts":[{"name":"ca","mountPath":"/ca"}]}]}}'
#   "Authorization Violation" = pass (TLS and CA fine, no user given)
#   "x509: certificate signed by unknown authority" = wrong CA in the ConfigMap
```

**A NATS user per application.** Each app gets its own least-privilege user, never
`admin` or another service's. Example: read-only live data for apps in
`campus-apps` (no `nsc push` needed — users aren't stored on the server):

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }
APP_SK=$(n describe account APP --json | jq -r '.nats.signing_keys[] | select(type=="string")')
n add user --account APP --name apps -K "$APP_SK" --allow-sub 'rt.>,_INBOX.>' --deny-pub '>'
n generate creds --account APP --name apps > out/apps.creds
kubectl -n campus-apps create secret generic nats-apps-creds \
  --from-file=nats.creds=out/apps.creds
```

**Istio in client namespaces.** This cluster's Istio is installed by revision
(`istiod-1-28-0`, no default revision), so only the label `istio.io/rev=1-28-0` injects
sidecars; `istio-injection=enabled` does nothing (that's why `campus-apps` has no
sidecars). If an app does get a sidecar, NATS still works — TLS-first means the client
speaks first, so the sidecar passes it as plain TCP; if not, add the pod annotation
`traffic.sidecar.istio.io/excludeOutboundPorts: "4222"`.

The `*.${DOMAIN}` certificate for devices is loaded in §6.2.

---

## 6. TLS

Two independent certificates:

| Where | Certificate | Who verifies it | Renewal |
| --- | --- | --- | --- |
| Client port 4222, name `${ZC8_HOST}` | public `*.${DOMAIN}` (Secret `nats-public-tls`) | devices (Kong passthrough) — normal public roots | by hand, yearly (§6.2) |
| Client port 4222, name `nats.nats.svc` | internal `nats-server-tls` | in-cluster services, nats-box, backup job — trusting `nats-ca` | cert-manager, automatic |
| `wss://<host>/nats` (443) | Kong's own `https` certificate (your sites' `*.${DOMAIN}`) | browsers and devices | with your other sites |
| Routes 6222 | internal `nats-server-tls` | the other NATS servers only (mutual TLS) | cert-manager, automatic |

NATS picks the certificate on port 4222 by the name the client asks for (TLS SNI). A
client that sends no name gets the public one. Tested: each name gets its certificate, a
client trusting the wrong CA is refused, and a renewed certificate is served after the
reloader's signal without a restart.

Both are reloaded in place: the chart's reloader sidecar sees the Secret's files change
and NATS picks up the new certificate without a restart.

### 6.1 Internal CA for the routes

```bash
curl -fsSL "$DOCS/files/kubernetes/nats/02-tls.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
kubectl -n nats get certificate          # nats-ca and nats-server-tls READY: True
```

A server whose certificate doesn't chain to `nats-ca` is refused ("certificate signed by
unknown authority") and never joins the cluster.

### 6.2 Public certificate (install now, renew yearly)

NATS's client port presents the same `*.${DOMAIN}` certificate as your sites. Take the
current one from the Secret Kong already uses on its `https` listener:

```bash
kubectl -n kong-ingress get gateway kic-gateway-api \
  -o jsonpath='{range .spec.listeners[*]}{.name}{" "}{.tls.certificateRefs[*].name}{"\n"}{end}'
kubectl -n kong-ingress get secret <https-secret> -o jsonpath='{.data.tls\.crt}' | base64 -d > fullchain.pem
kubectl -n kong-ingress get secret <https-secret> -o jsonpath='{.data.tls\.key}' | base64 -d > privkey.pem

./renew-public-cert.sh fullchain.pem privkey.pem
shred -u privkey.pem
# while ${ZC8_HOST}:4222 isn't reachable from where you are, verify through Kong's IP:
openssl s_client -connect ${INGRESS_LB_IP}:4222 -servername ${ZC8_HOST} </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -enddate
```

The script checks the certificate covers `${ZC8_HOST}` and matches the
key, warns if the intermediate is missing (the ESP32 trusts only root certificates), writes
`nats/nats-public-tls`, and waits until NATS serves it. **Renew it together with your sites**
(the current one expires Dec 27, 2026); the daily health check warns 30 days before. The
`wss://` path needs nothing here: it uses Kong's certificate, renewed with your sites.

---

## 7. Install NATS with Helm

```bash
helm repo add nats https://nats-io.github.io/k8s/helm/charts/
helm repo update

# Review the generated config first (look at nats.conf):
helm template nats nats/nats -n nats --version 2.15.2 \
  -f values-nats.yaml -f out/values-auth.yaml | less

helm upgrade --install nats nats/nats -n nats --version 2.15.2 \
  -f values-nats.yaml -f out/values-auth.yaml
kubectl -n nats rollout status statefulset/nats
kubectl -n nats get pods -o wide        # nats-0/1/2 on three different workers
kubectl -n nats get pvc                 # 3 × Bound on rook-ceph-block-nats
```

Nothing in `values-nats.yaml` needs filling in; every value is final for this cluster.
To apply a changed values file to the running cluster, preview with `helm diff upgrade`
(same arguments), then run the same `helm upgrade`: it rolls one server at a time.

`promExporter.podMonitor.enabled: true` creates a PodMonitor, which needs Prometheus
Operator's CRDs: install `_monitoring` first, or set it to `false` on a cluster without it.

What the values do, in short: pinned chart and image; TLS-first client port with the
public certificate and mTLS routes on the internal CA; JetStream on `rook-ceph-block-nats` capped at 4Gi; account resolver on the same
volume; WebSocket on 4223 (no origin list: logins are tokens, and white-label hosts need no NATS change); 30s server pings (detects dead devices and
dropped NATs in about a minute); one pod per worker; disruption budget; lame-duck
shutdown; no CPU limit and `GOMEMLIMIT` at 90% of memory; Prometheus exporter on 7777;
Kong timeouts of 3 minutes on the `nats` Service (Kong's default 60s would cut idle
connections).

### 7.1 In-cluster name: the Service, never a DNS rewrite

In-cluster clients connect to the Kubernetes Service, `tls://nats.nats.svc:4222`, and NATS
answers that name with its internal certificate. Public names (`*.${DOMAIN}`) are for
devices and browsers outside; never make them resolve inside the cluster with CoreDNS or
NodeLocal DNS rewrites. An earlier version of this kit did; on Nov 5, 2026, while that
rewrite was being removed, CoreDNS was found crash-looping because its config had gained a
`bind 169.254.25.10` line (what added it is not yet identified — §18, §7.2 step 13).

After any Kubespray run, check that CoreDNS's config has no `bind` line and that CoreDNS
is up (Prometheus's `coredns` job also shows it):

```bash
kubectl -n kube-system get cm coredns -o jsonpath='{.data.Corefile}' | grep -nE 'bind|rewrite'   # nothing
kubectl -n kube-system get pods -l k8s-app=kube-dns                                               # 1/1 Running
```

### 7.2 Migration log (Nov 5–6, 2026)

How the running cluster moved from the first version of this kit (one certificate on 4222,
`${NATS_HOST}` everywhere, a DNS rewrite) to this one. Kept for reference; a fresh
install doesn't need it.

| # | Step | Result / note |
| --- | --- | --- |
| 1 | `kubectl apply -f 02-tls.yaml` (internal certificate gains the Service names) | SANs `nats`, `nats.nats.svc`, … confirmed |
| 2–3 | `helm diff` / `helm upgrade` (two certificates on 4222 by SNI) | revision 3 |
| 4 | `nats --context sys server list` from nats-box | first failed: CoreDNS crash-looping (§18), fixed, then 3 servers |
| 5 | Certificates via `port-forward svc/nats` + openssl | `${ZC8_HOST}` → `*.${DOMAIN}` (Thawte); `nats.nats.svc` → `zc8-nats-ca`. Kong can't be used for this before step 9 |
| 6 | `nats-ca` ConfigMap in `zc8` and `campus-apps` | test pod: "Authorization Violation" = TLS OK |
| 7 | Backup job | failed with "stream not found" until §9 created `KV_GAPS`; fine after |
| 8 | DNS rewrite removal | already gone after the CoreDNS fix |
| 9–10 | Kong listener (`04-kong-gateway-update.sh`) and routes | `nats-tcp` on `${ZC8_HOST}`, `nats-wss` removed; routes Accepted/Programmed |
| 11 | End-to-end via Kong's IP | wss `101`, website `404` (no site on ${ZC8_HOST} yet), 4222 `*.${DOMAIN}` |
| 12 | `nsc edit operator --account-jwt-server-url tls://${ZC8_HOST}:4222` | done |
| 13 | Kubespray inventory DNS settings | to check (and find what added the CoreDNS `bind` line) |
| — | Then §9 streams, §12 backups, §10 network policy, PodMonitor (revision 4), §17 health check | all OK |

Outside the cluster (network team): public DNS **`${ZC8_HOST}` → Kong**; NAT for TCP 4222
only if the optional raw TCP path is offered. `${NATS_HOST}` needs no DNS record at all.

---

## 8. Public access through Kong

This cluster's Kong is the Helm release **`kong-ingress`** (chart `kong/ingress` 0.12.0:
Kong 3.6 + Kong Ingress Controller 3.1, Gateway `kong-ingress/kic-gateway-api`, proxy
Service `kong-ingress-gateway-proxy` at `${INGRESS_LB_IP}`). Gateway API CRDs are v1.1.0
experimental, so TLSRoute is `v1alpha2`.

```
wss://${ZC8_HOST}/nats  listener https (existing)  ─▶ HTTPRoute kong-ingress/nats-ws, PathPrefix /nats ─▶ nats:4223
${ZC8_HOST}:4222        listener nats-tcp, TLS Passthrough ─▶ TLSRoute nats/nats ─▶ nats:4222
```

The `/nats` route attaches to your existing `https` listener and its certificate, so
every host routed to Kong (`${ZC8_HOST}`, `iot.${DOMAIN}`, `apps.${DOMAIN}`, …) can
reach NATS on its own origin. Adding a white-label host = one line in
`04-kong-routes.yaml`; NATS never changes.

**Why passthrough on 4222:** Kong's TCP routes can terminate TLS only by forwarding
plain TCP to the backend. With passthrough, device keys and session tokens stay
encrypted all the way to NATS. It works because the client port is TLS-first: the first
bytes are a TLS ClientHello carrying `${ZC8_HOST}` as SNI, which Kong reads to route.

**Why wss is the default for devices too:** port 443 passes every firewall, needs no extra
DNS record or NAT rule, and works the same through Cloudflare on zc8.io. The cost is
~1% framing. Kong terminates TLS for it; NATS's WebSocket port accepts connections only
from Kong's namespace (§10). Login and permissions are identical on both transports.

Everything that must be true for `wss://${ZC8_HOST}/nats` and `${ZC8_HOST}:4222` to work:

| # | Requirement | Done by |
| --- | --- | --- |
| 1 | Kong listens for TLS streams on 4222 | 8.1 (Helm values) |
| 2 | `kong-ingress-gateway-proxy` exposes 4222 | 8.1 (same values) |
| 3 | The controller reads TLSRoutes (`GatewayAlpha`) | 8.1 (same values) |
| 4 | Gateway listener `nats-tcp` on `${ZC8_HOST}` Programmed | 8.2 |
| 5 | TLSRoute (v1alpha2) + HTTPRoute `/nats` Accepted | 8.3 |
| 6 | Public DNS `${ZC8_HOST}` → Kong (as for your other sites) | network team |
| 7 | *Only for the optional raw TCP:* firewall/NAT forwards **TCP 4222** to `${INGRESS_LB_IP}` | network team |
| 8 | NATS serves the current `*.${DOMAIN}` certificate | §6.2 |

### 8.1 Kong Helm values (careful upgrade)

Change only Kong's stream listener and one controller flag; everything else in the release
stays as it is. Pin the **same chart version** so nothing else moves.

```bash
helm repo add kong https://charts.konghq.com && helm repo update

# Backup of what is set today (keep it with this kit)
helm get values kong-ingress -n kong-ingress -o yaml > kong-ingress-values-before.yaml
cat kong-ingress-values-before.yaml
#   If it already has gateway.proxy.stream or controller.ingressController.env.feature_gates,
#   copy those entries into 04-kong-helm-values.yaml first (lists replace, they don't merge).

# Preview: exactly what will change (install the diff plugin once)
helm plugin install https://github.com/databus23/helm-diff
helm diff upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  -f kong-ingress-values-before.yaml -f 04-kong-helm-values.yaml
```

Expected diff — only these:

- `kong-ingress-gateway` Deployment: `KONG_STREAM_LISTEN` from `off` to
  `0.0.0.0:4222 ssl, [::]:4222 ssl`, plus a container port `stream-4222`;
- `kong-ingress-gateway-proxy` Service: a new port `4222`;
- `kong-ingress-controller` Deployment: new env `CONTROLLER_FEATURE_GATES=GatewayAlpha=true`.

If the diff shows anything else, stop and check it before applying. Regenerated
certificates for the admin API are possible on a re-render and harmless; anything else
is worth a second look. Then:

```bash
helm upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  -f kong-ingress-values-before.yaml -f 04-kong-helm-values.yaml
kubectl -n kong-ingress rollout status deploy/kong-ingress-gateway
kubectl -n kong-ingress rollout status deploy/kong-ingress-controller
kubectl -n kong-ingress get svc kong-ingress-gateway-proxy        # PORT(S) now include 4222
```

Kong's proxy has one replica: the rollout starts the new pod before stopping the old
one, so traffic for your other sites continues; still, prefer a quiet moment.

### 8.2 Gateway listener

```bash
./04-kong-gateway-update.sh
```

The script reads your Gateway, shows the exact JSON patch and asks before applying. It is
idempotent and works on both shapes:

- **fresh Gateway:** adds `nats-tcp` (4222, TLS Passthrough, `${ZC8_HOST}`);
- **the old layout** (`nats-tcp` on `${NATS_HOST}` + a `nats-wss` listener, as this
  cluster had until §7.2): changes `nats-tcp`'s hostname to `${ZC8_HOST}` and removes
  `nats-wss`. Each change is guarded by a JSON-patch `test` on the listener name, so it can
  never touch `http` or `https`.

`PUBLIC_HOST=<name> ./04-kong-gateway-update.sh` for another instance's name.

Afterwards: `http True / https True / nats-tcp True`.

### 8.3 Routes

```bash
kubectl apply -f 04-kong-routes.yaml                               # TLSRoute, HTTPRoute /nats, ReferenceGrant
kubectl -n nats get tlsroute nats \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
kubectl -n kong-ingress get httproute nats-ws \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
#   both Accepted=True and Programmed=True (Kong doesn't report ResolvedRefs for TLSRoutes)
```

The HTTPRoute lives in `kong-ingress` so it can use the existing `https` listener (which
accepts routes from its own namespace); the ReferenceGrant in `nats` lets it reach the
`nats` Service. Make sure your web app never uses `/nats` for itself.

### 8.4 Checks

```bash
# WebSocket path (works as soon as ${ZC8_HOST} resolves to Kong; 101 = upgrade accepted)
curl -s -o /dev/null -w '%{http_code}\n' --http1.1 --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://${ZC8_HOST}/nats
# the website itself is untouched
curl -s -o /dev/null -w '%{http_code}\n' --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} https://${ZC8_HOST}/
# optional raw TCP, via Kong's IP (NATS's own certificate, served through passthrough)
openssl s_client -connect ${INGRESS_LB_IP}:4222 -servername ${ZC8_HOST} </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -enddate
```

**Later, when Kong moves to newer Helm releases:** keep `04-kong-helm-values.yaml` in your
values. After upgrading the Gateway API CRDs to v1.5+ and Kong to a version that reads
TLSRoute v1, change the TLSRoute `apiVersion` to `gateway.networking.k8s.io/v1`; the
Kong Operator (if you switch to it) opens stream ports by itself and makes 8.1
unnecessary.

**Cloud instance (zc8.io) — same contract:** `wss://app.zc8.io/nats` goes through
Cloudflare's proxy like the website. Cloudflare can't carry raw TCP on 4222 (except its
paid Spectrum), so if the cloud offers it, it is a separate **DNS-only** name such as
`nats.zc8.io` pointing at an AWS Network Load Balancer with TLS passthrough.

---

## 9. Streams and KV

```bash
kubectl -n nats exec -i deploy/nats-box -- sh -s < 03-streams.sh
```

| Name | Subjects | Storage | Retention | Notes |
| --- | --- | --- | --- | --- |
| INGEST | `ingest.>` | file R3 | 48h / 1GiB | every input as received (replaced RAW, Nov 2026); dedup 2m on `Nats-Msg-Id = {device}-{seq}` or the envelope ULID; S2; read by the durable consumer `parser` |
| DATA | `telemetry.data.>` | file R3 | 72h / 2GiB | S2, direct get for API backfill |
| COMMANDS | `commands.>` | file R3 | 1h / 64MiB | per-message TTL (`Nats-TTL`), dedup 2m on command id |
| SVC | `svc.>` | memory R1 | 5m, last per subject | service heartbeats |
| KV LAST | `{org}.{device}` | memory R3 | 128MiB | last values, first paint |
| KV GAPS | `{org}.{device}` | file R3 | 64MiB | missing ranges → ESP32 backfill |

`03-streams.sh` is the source of truth: change a stream with `nats stream edit`, then
update the script in the same commit. Services **bind** to these streams and never create
or reconfigure them.

---

## 10. NetworkPolicy

```bash
kubectl apply -f "$DOCS/files/kubernetes/nats/05-networkpolicy.yaml"
kubectl -n nats get networkpolicy
```

Default deny, then: 4222 open (TLS + auth protect it; Kong passthrough and in-cluster
services use it), 4223 (`wss://…/nats`) **only from `kong-ingress`**, 6222 only between NATS
pods, 8222/7777 only from this namespace and `monitoring` (Prometheus).

Check right after applying — the three paths a wrong rule would break:

```bash
kubectl -n nats exec deploy/nats-box -- nats --context sys server list        # 3 servers (4222 + 6222)
curl -s -o /dev/null -w '%{http_code}\n' --http1.1 --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://${ZC8_HOST}/nats    # 101 (Kong → 4223)
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'up{namespace="nats"}'          # 3 × "=> 1" (7777)
```

Rollback: `kubectl delete -f 05-networkpolicy.yaml`.

---

## 11. Verify and failover test

```bash
PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh                  # all OK, exit 0
kubectl -n nats exec deploy/nats-box -- nats --context sys server list    # 3 servers, TLS
kubectl -n nats exec deploy/nats-box -- nats stream ls

# Failover: delete one server while watching
kubectl -n nats delete pod nats-1
PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh                  # FAIL while it restarts, then OK

# Performance on this Ceph pool (decides Ceph vs local disks)
kubectl -n nats exec deploy/nats-box -- nats bench js pub sync perf.test \
  --replicas 3 --msgs 20000 --size 256 --create --purge
```

What was proven before this runbook was written (local 3-node cluster with this exact
configuration, `test/`; HAProxy played Kong's role for the passthrough/wss test):

| Test | Result |
| --- | --- |
| `test_grants.py`: every role in §1 — allowed and denied subjects, rejections (bad secret, inactive device, revoked share, expired / wrong-audience JWT, wrong org, anonymous), commands via request-reply, instant "no responders" for offline devices, command dedup and TTL expiry, 2 callout replicas, over-granting callout refused | 39/39 |
| `test_public.py`: device over `wss://${ZC8_HOST}/nats` and over `tls://${ZC8_HOST}:4222` (publish + command round trip each); browser over wss; `/` still the website; NATS's own `*.${DOMAIN}` cert through passthrough; other SNI names refused | 7/7 |
| Server with a certificate from another CA tries to join | refused, never becomes a route |
| Port 4222 certificate by name (SNI) | `${ZC8_HOST}` → public `*.${DOMAIN}`; `nats.nats.svc` → internal; no name → public; wrong CA refused |
| Public certificate replaced + reload signal (what the reloader sends) | new certificate served by the same process; internal one unchanged |
| `test_rolling.py`: rolling restart of all 3 servers (lame duck) under continuous R3 writes | 5,780 acked, 5,780 stored, 0 lost |
| Server kill + restart | streams keep serving; restarted server catches up |
| GAPS backup + restore | data and R3 config restored |
| Tenant account added with `nsc push` | live on all servers, no restart |
| Manifests (`kubeconform`, incl. Ceph, cert-manager and Gateway API v1 CRDs) | 11/11 valid; listener patch applies next to an existing HTTPS listener |

---

## 12. Backups to Garage

```
NATS (cluster) ─CronJob nats-backup 23:30─▶ Garage nats-backups ─┐
NATS keys (${ADMIN_HOST}) ─age, when changed────▶ _storage/nats/backups ─┼─ offsite-backup.sh 00:00 ─▶ SharePoint
Postgres (cluster) ─Barman, continuous─────▶ Garage pg-backups ───┘
```

The full chain, schedule and restore paths are in `../README.md` and `../offsite/README.md`.

### 12.1 Bucket on ${ADMIN_HOST}

Garage runs on ${ADMIN_HOST} (`http://${ADMIN_HOST_IP}:3900`, the same endpoint as Postgres's
`pg-backup-store`):

```bash
alias garage="docker exec -ti garage /garage"
garage bucket create nats-backups
garage bucket set-quotas nats-backups --max-size 512MiB
garage key create nats-backup-key                     # note Key ID and Secret key
garage bucket allow --read --write --owner nats-backups --key nats-backup-key
garage bucket info nats-backups                       # nats-backup-key listed with RWO
```

The Garage layout capacity must cover `pg-backups` (2GiB quota) + `nats-backups` (512MiB).

### 12.2 Nightly job in the cluster

```bash
kubectl -n nats create secret generic nats-backup-garage \
  --from-literal=ACCESS_KEY_ID=<id> --from-literal=SECRET_ACCESS_KEY=<secret>
curl -fsSL "$DOCS/files/kubernetes/nats/06-backup.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
kubectl -n nats create job --from=cronjob/nats-backup nats-backup-check   # test now
kubectl -n nats wait --for=condition=complete job/nats-backup-check --timeout=180s
kubectl -n nats logs job/nats-backup-check -c upload                     # "Copied (new)" lines
kubectl -n nats delete job nats-backup-check
```

The job connects to `tls://nats.nats.svc:4222` with the internal CA. Daily at **23:30**:
snapshot of KV GAPS, every stream's config, account info →
`nats-backups/cluster/<timestamp>/`, 14 days kept in Garage (30 days off site).

- It needs the streams (§9) first: before them it fails with `stream not found (10059)`.
  To pause it: `kubectl -n nats patch cronjob nats-backup -p '{"spec":{"suspend":true}}'`.
- A failed job's pod is deleted quickly; to read its log, recreate the job and run
  `kubectl -n nats logs -l job-name=nats-backup-check -c snapshot` within a few seconds.
- The warning *"nats stream backup is deprecated, use nats backup stream"* is harmless:
  the image is pinned (nats-box 0.20.1), so the command can't disappear on its own.
- "Config file rclone.conf not found" in the upload log is normal (configured by env).

Restore GAPS (from nats-box, or any machine with the creds and CA):

```bash
rclone copy garage:nats-backups/cluster/<timestamp>/KV_GAPS ./KV_GAPS
nats stream rm KV_GAPS          # only if it exists and is broken
nats stream restore ./KV_GAPS
```

### 12.3 The nsc keys (most important backup)

Without `.nsc` you cannot add tenants, rotate keys or recover the accounts. Backups of
`.nsc` + `out` are encrypted with **age** to your public key and kept in `backups/`.
`offsite-backup.sh` creates a new one automatically each night **when anything changed**
(it hashes the files), so no manual step is needed after `nsc` changes. By hand:

```bash
cd k8s/_storage/nats
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
ls -l backups/                      # several KB; a few hundred bytes means it ran in the wrong folder
```

Run it from this folder: started elsewhere, `tar` finds nothing and the file is empty
(~245 bytes). The script refuses files under 1 KB for that reason.

The age **private** key (`AGE-SECRET-KEY-1…`) lives only in your password manager. To
restore: put it in a file for a moment, then
`age -d -i key.txt backups/zc8-nsc-….tar.gz.age | tar xzf -` and `shred -u key.txt`.
Creating a key pair, once: `age-keygen -o key.txt` (prints the public key `age1…`).

### 12.4 Off-site copy

Every night at 00:00, `../offsite/offsite-backup.sh` copies `nats-backups`, `pg-backups`
and the newest key backup to SharePoint, encrypted by rclone. Setup, checks and restores:
`../offsite/README.md`.

---

## 13. Connecting clients

| Client | URL | Credentials |
| --- | --- | --- |
| Services in the cluster | `tls://nats.nats.svc:4222`, trusting `nats-ca` (ConfigMap) | `nats-<service>-creds` Secret |
| Devices (default) | `wss://${ZC8_HOST}/nats` | sentinel JWT + `zd1_` token |
| Devices (optional direct) | `tls://${ZC8_HOST}:4222` (TLS-first) | sentinel JWT + `zd1_` token |
| Browsers (nats.ws) | `wss://<page's own host>/nats` | sentinel JWT + Better Auth JWT |
| Public dashboards | `wss://<page's own host>/nats` | sentinel JWT + `zp1_` token |

The broker URL is **configuration, never code**: the web app derives `wss://<its host>/nats`
from where it is served; devices receive theirs at provisioning (`wss://` or `tls://`
scheme picks the transport). The same firmware build then works on ${ZC8_HOST}, zc8.io
and any white-label instance.

- **Go:** `nats.Connect("tls://nats.nats.svc:4222", nats.UserCredentials(path), nats.RootCAs("/etc/nats-ca/ca.crt"), nats.TLSHandshakeFirst())`.
- **Node / Bun (nats.js):** `connect({ servers: "tls://nats.nats.svc:4222", tls: { handshakeFirst: true, caFile: "/etc/nats-ca/ca.crt" }, authenticator: credsAuthenticator(...) })`.
- Mount the `nats-ca` ConfigMap at `/etc/nats-ca` and the creds Secret in each Deployment.
- **ESP32, WebSocket (default):** `esp_websocket_client` with `uri = "wss://${ZC8_HOST}/nats"`,
  `crt_bundle_attach` (ESP-IDF bundle). Send NATS protocol bytes as **binary** frames; after
  the server's `INFO`, send
  `CONNECT {"verbose":false,"pedantic":false,"jwt":"<sentinel JWT>","auth_token":"zd1_<device>_<secret>","name":"<device>"}`
  then `SUB cmd.{org}.{device} 1`. One frame may carry several NATS messages and one message
  may span frames: keep a small parse buffer.
- **ESP32, raw TCP (optional):** `esp-tls` to `${ZC8_HOST}:4222` with `crt_bundle_attach` and
  `common_name = "${ZC8_HOST}"` (sets SNI, which Kong needs); the same CONNECT/SUB right
  after the handshake.
- **Both:** a client PING every 30–60s, reconnect with backoff plus random jitter (1–30s).
- **Browsers:** `wsconnect({ servers: `wss://${location.host}/nats`, authenticator })`, the
  authenticator returning a fresh Better Auth JWT on every reconnect (session ≤ 15 min).
- **Better Auth JWT requirements:** EdDSA, `aud: "nats"`, `iss` = your app URL, claim
  `activeOrganizationId`. The callout verifies against Better Auth's JWKS and reads roles
  and teams from Postgres (cached ~60s).

---

## 14. Upgrades

Rehearse first, then roll one server at a time:

```bash
# 1. read the NATS server and chart release notes for the next version
# 2. rehearse on the local copy of production with the NEW nats-server binary first in PATH
#    (needs: nats-server, nats CLI, openssl, haproxy as Kong stand-in;
#     pip: nats-py nkeys pynacl pyjwt[crypto] cryptography pyyaml aiohttp;
#     /etc/hosts: 127.0.0.1 ${ZC8_HOST} nats.nats.svc)
test/local-cluster.sh
nats context select zc8-admin && sh 03-streams.sh
python3 test/test_grants.py && python3 test/test_rolling.py
test/gateway-standin.sh && python3 test/test_public.py && test/gateway-standin.sh stop
test/local-cluster.sh stop
# 3. bump BOTH the chart --version and container.image.tag in values-nats.yaml
helm upgrade nats nats/nats -n nats --version <next> -f values-nats.yaml -f out/values-auth.yaml
kubectl -n nats rollout status statefulset/nats
./nats-healthcheck.sh
```

- One minor version at a time; never skip.
- The StatefulSet replaces one pod at a time; lame duck moves clients to the other two
  servers first, and the disruption budget keeps quorum.
- What never needs a values change: new tenants (§16), stream changes (§9), certificate
  renewals (§6), service credentials (§16), Kong upgrades or reinstalls (§8).
- Keep zc8's local `docker-compose` on the same NATS version as the cluster.

---

## 15. Growing the volumes

`pvc.size` cannot be changed through Helm (Kubernetes forbids editing a StatefulSet's
volume templates). To grow from 5Gi to e.g. 8Gi:

```bash
for i in 0 1 2; do
  kubectl -n nats patch pvc nats-js-nats-$i -p '{"spec":{"resources":{"requests":{"storage":"8Gi"}}}}'
done
kubectl -n nats get pvc -w                       # CAPACITY becomes 8Gi (online RBD resize)
kubectl -n nats delete statefulset nats --cascade=orphan    # pods keep running
# values-nats.yaml: pvc.size 8Gi, maxSize 6.4Gi; 00-nats-storage.yaml: quota 26Gi
kubectl apply -f "$DOCS/files/kubernetes/nats/00-nats-storage.yaml"
helm upgrade nats nats/nats -n nats --version 2.15.2 -f values-nats.yaml -f out/values-auth.yaml
```

Recheck the Ceph budget (§1) before growing.

---

## 16. Tenants, revocation and key rotation

**Pushing account changes (`nsc push`)** goes to the operator's account server URL,
`tls://${ZC8_HOST}:4222` (through Kong, public certificate). An operator created by an
earlier version of the bootstrap has `${NATS_HOST}` there: pass the URL explicitly,
`nsc push --account-jwt-server-url tls://${ZC8_HOST}:4222 ...`, or update it once with
`nsc edit operator --account-jwt-server-url tls://${ZC8_HOST}:4222`.

**Revoke a device:** mark it inactive in Postgres (new logins fail at once), then drop
its live connection:

```bash
kubectl -n nats exec deploy/nats-box -- nats --context sys server request connections \
  --filter-account <APP-account-id> | grep -B2 -A20 'dev:<device-id>'     # note cid + server id
kubectl -n nats exec deploy/nats-box -- nats --context sys server request kick <cid> <server-id>
```

**Revoke a public link:** delete or rotate its share token; visitors drop within 1h, or kick.

**Remove a user from a team:** takes effect at their next token refresh (≤ 15 min).

**Rotate a service credential:**

```bash
nsc revocations add-user --account APP --name parser && nsc push --account APP
nsc add user ... (same flags as in 01-bootstrap-auth.sh) && nsc generate creds ...
kubectl -n zc8 create secret generic nats-parser-creds --from-file=nats.creds=parser.creds \
  --dry-run=client -o yaml | kubectl apply -f -
```

**Dedicated account for a tenant** (only when a tenant needs its own NATS clients or
streams): create the account, import `rt.{org}.>` / `telemetry.data.{org}.>` from `APP`
and export `ingest.{org}.>` back, add it to the callout's `--allowed-account`, then
`nsc push`. Subjects keep `{org}`, so no device or dashboard changes.

After any of these: back up `.nsc` (§12.3).

---

## 17. Health check and metrics

### 17.1 Daily health check

`nats-healthcheck.sh` runs every night from ${ADMIN_HOST}'s crontab (`../README.md`):

```
30 0 * * * cd $K/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh >> $L/nats-healthcheck.log 2>&1
```

Exit code: `0` all OK, `1` warnings, `2` failures. The public checks connect to
`$PUBLIC_HOST`, which must resolve to Kong (`${INGRESS_LB_IP}`) on ${ADMIN_HOST} — through public
DNS, or an `/etc/hosts` line until DNS exists.

| Check | Acts when |
| --- | --- |
| JetStream meta cluster | fewer than 3 peers, lagging or not seen for 10s |
| JetStream account | stream replicas unhealthy; storage or memory at 70% (warn) / 85% (fail) |
| KV LAST, GAPS | bucket unavailable |
| Pods | fewer than 3 ready |
| Volumes | 80% / 90% full |
| Ceph `nats-pool` | 70% / 85% of its quota |
| Route certificate (cert-manager) | not Ready, or expiring within 14 days |
| Public certificate `nats-public-tls` | expires within 30 days (warn) / 14 days (fail) |
| `${ZC8_HOST}:4222` | no TLS handshake, or serves a different certificate than the Secret |
| `wss://${ZC8_HOST}/nats` | WebSocket upgrade not answered with 101 |
| Kong TLSRoute `nats/nats`, HTTPRoute `kong-ingress/nats-ws` | not Accepted |
| Backup | no success in 36h |
| Auth callout `nats-auth` | fewer than 2 replicas ready (skipped until it is deployed) |

First run on this cluster (Nov 9, 2026): every check OK, exit 0; public certificate 48
days left — renew it with the sites' `*.${DOMAIN}` before Dec 27 (§6.2).

### 17.2 Metrics (Prometheus)

`values-nats.yaml` turns on the chart's PodMonitor, so Prometheus (namespace
`monitoring`, `../../_monitoring/README.md`) scrapes the exporter on port 7777 of each
server every 30 seconds. Check:

```bash
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'up{namespace="nats"}'      # 3 × "=> 1"
```

Useful queries: `nats_varz_connections`, `rate(nats_varz_in_msgs[5m])`,
`nats_varz_jetstream_stats_storage`, `nats_server_jetstream_disabled`. In Grafana
(Ops organization), import dashboard **2279** (NATS Server Dashboard).

---

## 18. Troubleshooting and lessons learned

| Symptom | Cause | Fix |
| --- | --- | --- |
| `nats.conf` parse error near `1.9s` | durations passed unquoted (`<< 1.9s >>`) | leave durations as plain strings in values |
| New install: pods 2/3, logs "JetStream has not established contact with a meta leader" | a brand-new cluster elects its first leader only after all 3 servers have started once | get the 3rd pod scheduled; after that, one server down is fine |
| `nats-N` Pending: "Insufficient memory/cpu", "untolerated taint" | workers 1-3 full (Ceph + Postgres), control planes tainted; the one-per-node rule keeps 2 NATS off worker-4 | lower requests (values: 100m / 512Mi) or free memory on a worker; never relax the spread rule |
| `./01-bootstrap-auth.sh`: "nsc not found" | nsc is a separate CLI | install it (§4); the script prints the commands |
| `nsc push` fails with a certificate error | account server URL not matching the public cert | it is `tls://${ZC8_HOST}:4222`; older operators: pass `--account-jwt-server-url` (§16) |
| `nsc edit signing-key` → "signing-key not found" | `--allow-pub-response 1` (value taken as an argument) | `--allow-pub-response=1` |
| `nsc --js-max-bytes-required` has no effect | no-op in nsc 2.11 and 2.15 | per-stream caps `--js-max-disk-stream` / `--js-max-mem-stream` |
| Every callout login rejected: "scoped users require no permissions or limits set" | callout put permissions in a user JWT signed by a scoped key | send only `tags`; the scope supplies permissions |
| Logins fail intermittently after a deploy | old callout replicas still in the queue group with stale config | drain on SIGTERM; one Deployment, rolling update |
| Callout logins all fail | reply was a bare user JWT | reply must be an `authorization_response` wrapping it (see `reference/`) |
| Python/OpenSSL 3 client: "CA cert does not include key usage" | hand-made CA without `keyUsage` | cert-manager CAs are fine; for test CAs add `keyCertSign` |
| Parser consumer lag grows in INGEST | parser down or too slow | add parser replicas (they share the durable consumer `parser`); INGEST keeps 48h / 1GiB, then drops the oldest |
| Health check `stream` mode reports "not mirrored" | `nats server check stream` is for mirrors/sources | use `server check jetstream` (in the script) |
| Renewal script: "still serves another certificate" right after "Secrets updated" | `${ZC8_HOST}` not resolvable on the admin machine yet | check via Kong's IP (`NATS_ENDPOINT=${INGRESS_LB_IP}:4222`); the reloader log shows the reload |
| `verify error: certificate has expired` on 4222 | an old `*.${DOMAIN}` was loaded | load the current one from Kong's `https` Secret (§6.2) |
| Devices fail TLS with "unknown issuer" after renewal | `fullchain.pem` without the intermediate | renew again with the full chain (§6.2 script warns) |
| In-cluster client: "certificate is valid for *.${DOMAIN}, not nats.nats.svc" | NATS still runs the single-certificate values, or `02-tls.yaml` without the Service names | §7.2 steps 1–2 |
| In-cluster client: "unable to get local issuer certificate" | client trusts public roots instead of `nats-ca` | mount the `nats-ca` ConfigMap and point the client at it (§5, §13) |
| nats.conf error "cannot combine 'cert_file' option with 'certs' option" | the chart's single-cert lines left in place | keep the `patch` that removes `cert_file`/`key_file` in `values-nats.yaml` |
| Gateway listener `nats-tcp`: "no Kong listen with the requested protocol is configured" | Kong has no stream listener on 4222 (`KONG_STREAM_LISTEN=off`) | Helm values `gateway.proxy.stream` (§8.1) |
| `kubectl apply` of the TLSRoute fails / `tlsroute nats` NotFound | CRDs v1.1.0 only have TLSRoute `v1alpha2` | `apiVersion: gateway.networking.k8s.io/v1alpha2` (kit default) |
| TLSRoute exists but is never Accepted | controller ignores alpha routes | `feature_gates: GatewayAlpha=true` (§8.1) |
| zsh: `no matches found: custom-columns=...[*]...` | zsh expands `[*]` | quote the argument: `-o 'custom-columns=...'` |
| `${ZC8_HOST}:4222` resets immediately | SNI missing (client connected by IP) or listener not Programmed | connect by name (`-servername` / `common_name`); check §8.2 |
| Browsers or devices disconnect every 60s | Kong default timeouts | Service annotations in `values-nats.yaml` (3 min) |
| Considering Istio for `nats` | NATS already has mTLS, per-subject auth and metrics; a mesh adds latency on every R3 write, breaks lame-duck ordering on upgrades and conflicts with Kong passthrough | keep the namespace out (§5); meshed clients still connect; exclude port 4222 on the parser: `traffic.sidecar.istio.io/excludeOutboundPorts: "4222"` |
| `wss://<host>/nats` returns the website or 404 | host not in the `nats-ws` HTTPRoute, or the web app also claims `/nats` | add the host to `04-kong-routes.yaml`; keep `/nats` free in the app |
| `wss://…/nats` refused with 502/503 | NetworkPolicy namespace for 4223 wrong, or ReferenceGrant missing | §10, `04-kong-routes.yaml` |
| `./04-kong-gateway-update.sh` patch fails on `test` | listener order changed between read and patch | run it again (it re-reads the Gateway) |
| `nats: error: dial tcp: lookup nats… on 169.254.25.10:53: server misbehaving` | cluster DNS down: the node cache answers SERVFAIL because CoreDNS is not running | `kubectl -n kube-system get pods -l k8s-app=kube-dns`; fix CoreDNS first (next row) |
| CoreDNS `CrashLoopBackOff`: `listen tcp 169.254.25.10:53: bind: cannot assign requested address` | a `bind 169.254.25.10` (NodeLocal DNS's address) ended up in CoreDNS's Corefile (Nov 5, 2026) | save the ConfigMap, remove the block with that `bind`, `kubectl -n kube-system rollout restart deploy/coredns`; check after every Kubespray run (§7.1) |
| openssl test in a nats-box pod exits with "Error" and no output | nats-box has no `openssl` | test with `nats … --tlsca … --tlsfirst rtt` (§5); "Authorization Violation" = TLS OK |
| Backup job fails at once, `stream not found (10059)` | KV `GAPS` not created yet | run §9 first |
| `kubectl wait --for=condition=complete` times out on the backup job | the job failed (wait only waits for success) | read the pod log right after creating the job (§12.2) |
| Key backup file of ~245 bytes | `tar` run outside `_storage/nats`, so it packed nothing | run it from the kit folder (§12.3) |
| Namespace labelled `istio-injection=enabled` but pods have no sidecar | Istio installed by revision without a default | expected here; sidecars need `istio.io/rev=1-28-0` (§5) |
| `helm upgrade` fails: no matches for kind `PodMonitor` | Prometheus Operator CRDs missing | install `_monitoring` first, or `promExporter.podMonitor.enabled: false` |

---

## 19. Another instance: cloud (zc8.io) or a fresh cluster

The kit is the same everywhere; only names, storage and certificates change. In order:

| Step | ${DOMAIN} (this cluster) | Another cluster / cloud |
| --- | --- | --- |
| Storage (§3) | Ceph pool `nats-pool` + `rook-ceph-block-nats` | the provider's block storage (e.g. AWS `gp3`): set `storageClassName` in `values-nats.yaml`; drop `00-nats-storage.yaml` |
| Auth (§4) | `.nsc` on ${ADMIN_HOST} | a **new operator per instance** (`ACCOUNT_SERVER=tls://<host>:4222 ./01-bootstrap-auth.sh`) — instances never share keys |
| Internal TLS (§6.1) | cert-manager CA `nats-ca` | same file, unchanged |
| Public TLS (§6.2) | `*.${DOMAIN}` by hand, yearly | cert-manager + Let's Encrypt for the instance's name, into `nats-public-tls`; or skip raw TCP and use wss only |
| NATS (§7) | `values-nats.yaml` | same values; override storage class and node spread if nodes differ |
| Public access (§8) | Kong: wss on 443 + TLS passthrough on 4222 | behind Cloudflare: `wss://<host>/nats` through the proxy like the website; raw TCP only via a **DNS-only** name (e.g. `nats.zc8.io`) on a TCP load balancer with TLS passthrough — Cloudflare's proxy can't carry it |
| Streams (§9), NetworkPolicy (§10) | as is | as is (set Kong's/ingress namespace and the monitoring namespace in `05-networkpolicy.yaml`) |
| Backups (§12) | Garage on ${ADMIN_HOST} + SharePoint | `06-backup.yaml` with any S3 endpoint (AWS S3, Cloudflare R2, Backblaze B2): change only the endpoint, region and Secret |
| Metrics (§17.2) | `_monitoring` (kube-prometheus-stack) | same chart, or the provider's managed Prometheus (keep the PodMonitor) |
| Clients (§13) | `wss://${ZC8_HOST}/nats`, `tls://nats.nats.svc:4222` | `wss://<host>/nats`; the in-cluster name is always `nats.nats.svc` |

Rehearse any of this on the local copy first (`test/`, §14).

---

## 20. File index

| File | Section | Purpose |
| --- | --- | --- |
| `00-nats-storage.yaml` | 3 | Ceph pool `nats-pool` + StorageClass `rook-ceph-block-nats` |
| `01-bootstrap-auth.sh` | 4 | Operator, accounts, role keys, service users, callout |
| `02-tls.yaml` | 6.1 | cert-manager CA + route certificate |
| `renew-public-cert.sh` | 6.2 | Install / renew the `*.${DOMAIN}` certificate on NATS's client port |
| `values-nats.yaml` | 7 | Helm values (pinned) |
| `03-streams.sh` | 9 | Streams and KV (source of truth) |
| `04-kong-helm-values.yaml` | 8.1 | Kong Helm values: stream listener 4222 + `GatewayAlpha` |
| `04-kong-gateway-update.sh` | 8.2 | Brings the Gateway's `nats-tcp` listener to the target layout (idempotent) |
| `04-kong-routes.yaml` | 8.3 | TLSRoute v1alpha2 (passthrough), HTTPRoute `/nats`, ReferenceGrant |
| `05-networkpolicy.yaml` | 10 | Ingress rules |
| `06-backup.yaml` | 12 | Nightly backup CronJob to Garage (23:30) |
| `nats-healthcheck.sh` | 17 | Daily health check (cron 00:30) |
| `backups/` | 12.3 | age-encrypted `.nsc` + `out` backups (never in Git) |
| `../offsite/offsite-backup.sh` | 12.4 | Nightly off-site copy (and automatic key backups) |
| `reference/auth_callout.py` | 13 | Reference callout the `nats-auth` service must match |
| `test/local-cluster.sh` | 11, 14 | Local 3-node copy of production |
| `test/gateway-standin.sh` | 11, 14 | Kong stand-in (SNI passthrough + `/nats` path) for local tests |
| `test/test_grants.py`, `test_public.py`, `test_rolling.py` | 11, 14 | Proof suite; rerun before every upgrade |

Secrets (never in Git): `./.nsc`, `./out/*` except `values-auth.yaml`, `backups/`, the
certificate key, and the Kubernetes Secrets created in §5, §6.2 and §12. The `.gitignore`
in this folder covers the files.
