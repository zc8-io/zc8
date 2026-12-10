---
title: zc8 chart
description: Install zc8 itself on the cluster with deploy/helm/zc8.
---

`deploy/helm/zc8` installs the API, the web app (with these docs), every Go service, the migrations Job,
optional video gateways and the monitoring objects. It expects PostgreSQL, NATS and (optionally)
InfluxDB from the cluster.

## 1. Images

```bash
REGISTRY=ghcr.io/<your-org> VERSION=1.0.0 docker buildx bake -f docker-bake.hcl --push release
```

## 2. Secrets

```bash
kubectl create namespace zc8
# DATABASE_URL and SECRETS_KEY, typed, never echoed
read -rs DB && read -rs SK && kubectl -n zc8 create secret generic zc8-secrets \
  --from-literal=database-url="$DB" --from-literal=secrets-key="$SK"; unset DB SK
# NATS creds and keys from the bootstrap's out/ directory
kubectl -n zc8 create secret generic zc8-nats-keys --from-file=out/
```

`SECRETS_KEY` comes from `openssl rand -base64 32`. Keep a copy outside the cluster.

## 3. Values

```yaml
image:
  registry: ghcr.io/<your-org>
  tag: "1.0.0"
publicUrl: https://zc8.example.edu.br
ingress:
  enabled: true
  className: nginx
  host: zc8.example.edu.br
  tls: { secretName: zc8-tls }
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt
    nginx.ingress.kubernetes.io/proxy-buffering: "off"      # live streams and long-polls
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
nats:
  url: nats://nats.nats.svc:4222
  keysSecret: zc8-nats-keys
secrets:
  name: zc8-secrets
monitoring:
  podMonitors: true
  rules: true
  dashboards: true
  prometheusUrl: http://kps-prometheus.monitoring.svc:9090
```

The API scales on CPU (HPA, 2–10 replicas) and the parser on the JetStream backlog when KEDA is
installed; see the chart's `values.yaml` for every option.

## 4. Install

```bash
helm upgrade --install zc8 deploy/helm/zc8 -n zc8 -f my-values.yaml
kubectl -n zc8 get pods                                  # api, web, parser, outputs, adapters, nats-auth...
kubectl -n zc8 logs deploy/zc8-api | grep -m1 'setup code'
```

The migrations Job runs before every install and upgrade (one Job, never N replicas). Open
`{publicUrl}/setup`, enter the code, create the platform admin.

## 5. After the first sign-in

- **/admin › Settings**: public URL, mail (SMTP), maps key, NATS addresses — stored encrypted in
  PostgreSQL.
- **/admin**: create the organization and invite its owner.
- **/{org}/admin › Integrations**: the org's InfluxDB, network servers (ChirpStack, ThingPark), MQTT,
  webhooks, video gateways.

## Upgrades

```bash
helm diff upgrade zc8 deploy/helm/zc8 -n zc8 -f my-values.yaml
helm upgrade zc8 deploy/helm/zc8 -n zc8 -f my-values.yaml
```

Migrations only add; the API is stateless, so a rolling update keeps the platform up.
