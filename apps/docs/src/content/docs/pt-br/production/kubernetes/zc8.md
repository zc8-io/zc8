---
title: Chart do zc8
description: Instale o próprio zc8 no cluster com deploy/helm/zc8.
---

`deploy/helm/zc8` instala a API, o app web (com estas docs), todos os serviços Go, o Job de migrações,
gateways de vídeo opcionais e os objetos de monitoramento. Ele espera PostgreSQL, NATS e (opcionalmente)
InfluxDB do cluster.

## 1. Imagens

```bash
REGISTRY=ghcr.io/<sua-org> VERSION=1.0.0 docker buildx bake -f docker-bake.hcl --push release
```

## 2. Segredos

```bash
kubectl create namespace zc8
# DATABASE_URL e SECRETS_KEY, digitados, nunca exibidos
read -rs DB && read -rs SK && kubectl -n zc8 create secret generic zc8-secrets \
  --from-literal=database-url="$DB" --from-literal=secrets-key="$SK"; unset DB SK
# creds e chaves do NATS, do diretório out/ do bootstrap
kubectl -n zc8 create secret generic zc8-nats-keys --from-file=out/
```

A `SECRETS_KEY` vem de `openssl rand -base64 32`. Guarde uma cópia fora do cluster.

## 3. Values

```yaml
image:
  registry: ghcr.io/<sua-org>
  tag: "1.0.0"
publicUrl: https://zc8.exemplo.edu.br
ingress:
  enabled: true
  className: nginx
  host: zc8.exemplo.edu.br
  tls: { secretName: zc8-tls }
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt
    nginx.ingress.kubernetes.io/proxy-buffering: "off"      # streams ao vivo e long-polls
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

A API escala por CPU (HPA, 2–10 réplicas) e o parser pela fila do JetStream quando o KEDA está instalado;
veja o `values.yaml` do chart para todas as opções.

## 4. Instalação

```bash
helm upgrade --install zc8 deploy/helm/zc8 -n zc8 -f meus-values.yaml
kubectl -n zc8 get pods                                  # api, web, parser, outputs, adapters, nats-auth...
kubectl -n zc8 logs deploy/zc8-api | grep -m1 'setup code'
```

O Job de migrações roda antes de toda instalação e atualização (um Job, nunca N réplicas). Abra
`{publicUrl}/setup`, digite o código e crie o administrador da plataforma.

## 5. Depois do primeiro login

- **/admin › Configurações**: URL pública, e-mail (SMTP), chave de mapas, endereços do NATS — guardados
  criptografados no PostgreSQL.
- **/admin**: crie a organização e convide o proprietário.
- **/{org}/admin › Integrações**: o InfluxDB da organização, network servers (ChirpStack, ThingPark),
  MQTT, webhooks, gateways de vídeo.

## Atualizações

```bash
helm diff upgrade zc8 deploy/helm/zc8 -n zc8 -f meus-values.yaml
helm upgrade zc8 deploy/helm/zc8 -n zc8 -f meus-values.yaml
```

As migrações só acrescentam; a API não guarda estado, então uma atualização gradual mantém a plataforma no
ar.
