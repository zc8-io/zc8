---
title: "Guia de montagem da plataforma"
description: "Cada passo para montar a plataforma Kubernetes do zero, em ordem: nós, Ceph, operadores, PostgreSQL, Prometheus, NATS, ingress, backups."
---

Registro passo a passo de como a plataforma com estado do cluster de ${DOMAIN} foi montada: armazenamento
Rook-Ceph, PostgreSQL (CloudNativePG), Prometheus, NATS + JetStream atrás do Kong, e a cadeia de backup (Garage
no ${ADMIN_HOST} → SharePoint). Cada passo lista os comandos e a verificação que prova que funcionou, na ordem
usada. Seguir de cima a baixo reconstrói a plataforma em um cluster novo.

Runbooks detalhados de cada serviço (cada opção explicada, solução de problemas, restaurações):

| Runbook | Caminho |
| --- | --- |
| PostgreSQL | `k8s/_storage/pg-pool/README.md` |
| NATS | `k8s/_storage/nats/README.md` |
| Backups externos | `k8s/_storage/offsite/README.md` |
| Visão geral de armazenamento, agendamento e crontab | `k8s/_storage/README.md` |
| Prometheus | `k8s/_monitoring/README.md` |

`k8s/` = `${K8S_DIR}` no `${ADMIN_HOST}`.

---

## Conteúdo

0. [Visão geral](#0-visão-geral)
1. [Pré-requisitos](#1-pré-requisitos)
2. [Nós: sincronia de relógio e espaço em disco](#2-nós-sincronia-de-relógio-e-espaço-em-disco)
3. [Armazenamento: pools Ceph e StorageClasses](#3-armazenamento-pools-ceph-e-storageclasses)
4. [Operadores: cert-manager, CloudNativePG, Barman Cloud](#4-operadores-cert-manager-cloudnativepg-barman-cloud)
5. [Garage no ${ADMIN_HOST} (destino de backup)](#5-garage-no-admin_host-destino-de-backup)
6. [PostgreSQL pg-main](#6-postgresql-pg-main)
7. [Prometheus (kube-prometheus-stack)](#7-prometheus-kube-prometheus-stack)
8. [NATS + JetStream](#8-nats--jetstream)
9. [Kong: acesso público ao NATS](#9-kong-acesso-público-ao-nats)
10. [Streams do NATS, network policy, backups, clientes](#10-streams-do-nats-network-policy-backups-clientes)
11. [Cópia externa para o SharePoint](#11-cópia-externa-para-o-sharepoint)
12. [Agendamento noturno, crontab e logs](#12-agendamento-noturno-crontab-e-logs)
13. [Lista de verificação](#13-lista-de-verificação)
14. [Incidentes e lições aprendidas](#14-incidentes-e-lições-aprendidas)
15. [Ainda a fazer](#15-ainda-a-fazer)
16. [Inventário de segredos](#16-inventário-de-segredos)
17. [Outra instância (nuvem ou cluster novo)](#17-outra-instância-nuvem-ou-cluster-novo)
18. [Índice de arquivos](#18-índice-de-arquivos)

---

## 0. Visão geral

### O que roda onde

| Componente | Onde | Versão | Para quê |
| --- | --- | --- | --- |
| Kubernetes (Kubespray) | 3 control planes + 4 workers | inventário `prod-v2.31.0` | o cluster |
| Rook-Ceph | OSDs nos workers 1–3 (120 GiB de SSD bruto) | 1.19 | armazenamento em bloco |
| cert-manager | `cert-manager` | Helm | certificados (plugin Barman, CA interna do NATS) |
| CloudNativePG + plugin Barman Cloud | `cnpg-system` | 1.30 | operador do Postgres e backups em S3 |
| PostgreSQL `pg-main` | `postgres` | PostgreSQL 18 | primário + 2 réplicas síncronas, pooler PgBouncer |
| kube-prometheus-stack (`kps`) | `monitoring` | chart 92.21.2 | Prometheus, Alertmanager, node-exporter |
| NATS `nats` | `nats` | chart 2.15.2, NATS 2.15.2 | 3 servidores, JetStream R3, autenticação operator/JWT |
| Kong (`kong-ingress`) | `kong-ingress` | chart `kong/ingress` 0.12.0 (Kong 3.6) | ingress Gateway API; WebSocket do NATS + TLS passthrough |
| Istio | `istio-system` | revisão `1-28-0` | malha para alguns apps (não para o `nats`) |
| Grafana `grafana-prod` | `prod-monitoring` | chart grafana-10.5.15 | dashboards públicos de IoT (${GRAFANA_HOST}); vai ler o Prometheus |
| Garage | `${ADMIN_HOST}` (Docker) | — | destino de backup S3 para Postgres e NATS |
| SharePoint `${OFFSITE_FOLDER}` | Microsoft 365 | rclone ≥ 1.68 | cópia externa criptografada |

### Nós (sub-rede `${NODE_SUBNET}`)

| Nó | IP | Papel |
| --- | --- | --- |
| k8s-control-plane-1 | ${CP1_IP} | control plane, fonte de hora do cluster |
| k8s-control-plane-2 | ${CP2_IP} | control plane |
| k8s-control-plane-3 | ${CP3_IP} | control plane |
| k8s-worker-1 | ${WORKER1_IP} | worker, OSD do Ceph + mon |
| k8s-worker-2 | ${WORKER2_IP} | worker, OSD do Ceph + mon |
| k8s-worker-3 | ${WORKER3_IP} | worker, OSD do Ceph + mon |
| k8s-worker-4 | ${WORKER4_IP} | worker (sem discos do Ceph; monta volumes Ceph pela rede) |
| ${ADMIN_HOST} | ${ADMIN_HOST_IP} | máquina de administração (`kubectl`, `helm`, `nsc`) e Garage |

Outros endereços: LoadBalancer do proxy do Kong `${INGRESS_LB_IP}`; NodeLocal DNS `169.254.25.10`; Service do
CoreDNS `10.233.0.3`.

**A capacidade é apertada.** Os workers têm ~1,4 núcleo e ~7 GiB cada; os workers 1–3 rodam com 89–96% das
reservas de memória (Ceph + Postgres + NATS). Os control planes (3 GiB) têm taint. Toda carga nova precisa
declarar reservas pequenas; o worker-4 é onde há espaço.

### Fluxo de dados e de backup

```
dispositivos ──▶ Kong (${ZC8_HOST}) ──▶ NATS (JetStream R3, Ceph nats-pool) ──▶ serviços do zc8 ──▶ Postgres / InfluxDB
                                                                   │
Postgres ─Barman: WAL contínuo + base diária 20:00─▶ Garage pg-backups   (7 d)  ─┐
NATS ─CronJob 23:30───────────────────────────────▶ Garage nats-backups (14 d) ─┼─ 00:00 offsite-backup.sh ─▶ SharePoint (30 d)
Chaves do NATS (${ADMIN_HOST}) ─age, quando mudam─────▶ _storage/nats/backups ───────┘
```

### Organização das pastas no ${ADMIN_HOST}

```
k8s/
  README.md              este guia
  _storage/
    README.md            visão geral de agendamento, crontab e logs
    .gitignore           chaves, credenciais, backups e logs ficam fora do Git
    pg-pool/             Postgres: YAML, pg-healthcheck.sh, runbook
    nats/                kit do NATS: values, manifestos, scripts, runbook
      .nsc/ out/           chaves e credenciais do NATS (secretas, nunca no Git)
      backups/             cópias de .nsc + out criptografadas com age (nunca no Git)
    offsite/             offsite-backup.sh + runbook
    logs/                logs noturnos + logrotate.conf
  _monitoring/           Prometheus: values, armazenamento, runbook
```

---

## 1. Pré-requisitos

**No ${ADMIN_HOST} (máquina de administração):**

| Ferramenta | Versão / nota |
| --- | --- |
| `kubectl` | kubeconfig de admin do cluster |
| `helm` + plugin `helm-diff` | `helm plugin install https://github.com/databus23/helm-diff --verify=false` |
| `krew` + `kubectl cnpg` | `kubectl krew install cnpg` |
| `jq`, `openssl`, `curl` | |
| `nsc` | ≥ 2.15: `curl -sSfL https://raw.githubusercontent.com/nats-io/nsc/main/install.sh \| sh -s -- -t v2.15.0` |
| `age` | `sudo apt install -y age` |
| `rclone` | ≥ 1.68 do rclone.org: `curl https://rclone.org/install.sh \| sudo bash` |
| Docker | para o Garage; `sudo usermod -aG docker $USER` |

**Saúde do cluster antes de tudo:**

```bash
kubectl get nodes -o wide                                                  # todos Ready
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status        # HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df
kubectl describe nodes | grep -A8 'Allocated resources'                    # espaço restante por nó
```

> **zsh:** coloque entre aspas qualquer argumento com `[*]` (ex. `-o 'custom-columns=...'`).

---

## 2. Nós: sincronia de relógio e espaço em disco

Os monitores do Ceph precisam de relógios a menos de 50 ms; o `systemd-timesyncd` derivava até 240 ms.

**chrony no k8s-control-plane-1 (fonte de hora da sub-rede):**

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
sudo tee /etc/chrony/conf.d/local-server.conf <<'EOF'
local stratum 10
allow ${NODE_SUBNET}
EOF
sudo systemctl restart chrony
```

**chrony em todos os outros nós e no ${ADMIN_HOST}:**

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
echo "server ${CP1_IP} iburst prefer" | sudo tee /etc/chrony/sources.d/cluster.sources
sudo systemctl restart chrony
```

**Espaço em disco** (os mons do Ceph avisam abaixo de 30% livres no disco raiz):

```bash
sudo crictl rmi --prune
sudo journalctl --vacuum-size=200M
sudo sed -i 's/^#\?SystemMaxUse=.*/SystemMaxUse=200M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald
sudo vgs && sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv     # se VFree > 0
```

**Verificação:** `chronyc tracking` (`Leap status: Normal`) em cada nó; `ceph time-sync-status` e
`ceph status` → `HEALTH_OK`.

**Rook:** o driver CSI do CephFS foi desligado (nenhum CephFilesystem existe; ele reservava recursos):
`ROOK_CSI_ENABLE_CEPHFS: "false"` no `rook-ceph-operator-config`. No próximo `helm upgrade` do Rook acrescente
`--set csi.enableCephfsDriver=false`.

---

## 3. Armazenamento: pools Ceph e StorageClasses

Um pool por serviço com estado, cada um com a sua StorageClass. Serviços que replicam os próprios dados
(Postgres ×3, NATS R3) ou cujos dados podem ser reconstruídos (métricas) usam 2 cópias no Ceph.

| Pool | Cópias | Cota | StorageClass | Usado por | Arquivo |
| --- | --- | --- | --- | --- | --- |
| `replicapool` | 3 | — | `rook-ceph-block` | cargas já existentes | (padrão do Rook) |
| `pg-pool` | 2 | — | `rook-ceph-block-pg` | dados + WAL do Postgres | `_storage/pg-pool/pg-storage.yaml` |
| `nats-pool` | 2 | 16Gi | `rook-ceph-block-nats` | NATS JetStream | `_storage/nats/00-nats-storage.yaml` |
| `monitoring-pool` | 2 | 12Gi | `rook-ceph-block-monitoring` | Prometheus | `_monitoring/00-monitoring-storage.yaml` |

Todas as StorageClasses compartilham as mesmas configurações: CSI RBD, `ext4` (o xfs pode travar ao lado dos
OSDs), `reclaimPolicy: Retain` (os dados sobrevivem a um PVC apagado por engano), `allowVolumeExpansion: true`,
`volumeBindingMode: WaitForFirstConsumer` (um PVC fica `Pending` até o pod dele ser agendado — normal).

```bash
kubectl apply -f _storage/pg-pool/pg-storage.yaml
kubectl apply -f "$DOCS/files/kubernetes/nats/00-nats-storage.yaml"
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
kubectl -n rook-ceph get cephblockpool                 # todos PHASE Ready
kubectl get storageclass
```

---

## 4. Operadores: cert-manager, CloudNativePG, Barman Cloud

```bash
helm repo add jetstack https://charts.jetstack.io
helm upgrade --install cert-manager jetstack/cert-manager \
  --namespace cert-manager --create-namespace --version <pinned> --set crds.enabled=true

helm repo add cnpg https://cloudnative-pg.github.io/charts
helm upgrade --install cnpg cnpg/cloudnative-pg --namespace cnpg-system --create-namespace --version <pinned>
kubectl krew install cnpg

kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/<VERSION>/manifest.yaml
kubectl -n cnpg-system get pods                         # operador e barman-cloud Running
```

Sempre passe o `--version` (o que o `helm list -A` mostra) nas atualizações: uma atualização sem versão fixada
puxa o chart mais novo.

---

## 5. Garage no ${ADMIN_HOST} (destino de backup)

Tudo no ${ADMIN_HOST}. O Garage precisa ficar no ar: se o Postgres não conseguir arquivar o WAL, os volumes de
WAL de 2Gi enchem e o Postgres para de aceitar escritas.

```bash
sudo mkdir -p /srv/garage/meta /srv/garage/data
sudo tee /etc/garage.toml >/dev/null <<EOF
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "lmdb"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
EOF
sudo chmod 600 /etc/garage.toml

docker run -d --name garage --restart unless-stopped --network host \
  -v /etc/garage.toml:/etc/garage.toml:ro \
  -v /srv/garage/meta:/var/lib/garage/meta -v /srv/garage/data:/var/lib/garage/data \
  dxflrs/garage:<version>

alias garage="docker exec -ti garage /garage"
garage status                                           # ID do nó
garage layout assign -z home -c 5G <node-id>
garage layout apply --version 1
```

**Buckets e chaves** (o que o Garage guarda hoje):

```bash
garage bucket create pg-backups;   garage bucket set-quotas pg-backups   --max-size 2GiB
garage bucket create nats-backups; garage bucket set-quotas nats-backups --max-size 512MiB

garage key create pg-backup-key                         # anote o Key ID + a Secret key a cada vez
garage bucket allow --read --write --owner pg-backups   --key pg-backup-key
garage key create nats-backup-key
garage bucket allow --read --write --owner nats-backups --key nats-backup-key
garage key create offsite-reader                        # só leitura, para o script da cópia externa
garage bucket allow --read pg-backups   --key offsite-reader
garage bucket allow --read nats-backups --key offsite-reader
```

| Bucket | Cota | Chave de escrita | Chave de leitura |
| --- | --- | --- | --- |
| `pg-backups` | 2GiB | `pg-backup-key` (Barman do CNPG) | `offsite-reader` |
| `nats-backups` | 512MiB | `nats-backup-key` (CronJob do NATS) | `offsite-reader` |

**Firewall:** só os workers alcançam a porta S3 (o Garage roda com a rede da máquina, então o `ufw` vale):

```bash
for ip in ${WORKER1_IP} ${WORKER2_IP} ${WORKER3_IP} ${WORKER4_IP}; do
  sudo ufw allow from $ip to any port 3900 proto tcp
done
```

**Verificação:** `garage bucket info pg-backups` e `garage bucket info nats-backups` listam as chaves deles.
Endpoint para todo cliente: `http://${ADMIN_HOST_IP}:3900`, região `us-east-1`, estilo de caminho.

---

## 6. PostgreSQL pg-main

Detalhes e YAML completo: `_storage/pg-pool/README.md`. Em ordem:

**6.1 Ligar ao Garage** — Secret `pg-backup-creds` (chaves `ACCESS_KEY_ID`, `ACCESS_SECRET_KEY`) e
ObjectStore `pg-backup-store`:

```bash
kubectl create namespace postgres
kubectl -n postgres create secret generic pg-backup-creds \
  --from-literal=ACCESS_KEY_ID=<pg-backup-key id> --from-literal=ACCESS_SECRET_KEY=<secret>
kubectl apply -f _storage/pg-pool/pg-objectstore.yaml
#   destinationPath s3://pg-backups/pg-main, endpointURL http://${ADMIN_HOST_IP}:3900,
#   gzip para dados e WAL, retentionPolicy 7d
```

**6.2 Cluster** — `pg-cluster.yaml`: 3 instâncias (uma por worker), PostgreSQL 18, 5Gi de dados + 2Gi de WAL
em `rook-ceph-block-pg`, replicação síncrona, plugin Barman para arquivar o WAL, papéis gerenciados.

```bash
kubectl apply -f _storage/pg-pool/pg-cluster.yaml
kubectl cnpg status pg-main -n postgres                  # 3 prontas, standby síncrono, arquivamento OK
```

**6.3 Backup base diário** — `pg-scheduled-backup.yaml`, ScheduledBackup `pg-main-daily`,
`schedule: "0 0 23 * * *"` (6 campos, UTC → 20:00 em São Paulo), `method: plugin`,
`backupOwnerReference: self`, `immediate: true`. O WAL é arquivado continuamente, então a recuperação funciona
para qualquer momento dos últimos 7 dias; backups base diários mantêm as restaurações curtas.

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-scheduled-backup.yaml"
kubectl -n postgres delete scheduledbackups.postgresql.cnpg.io pg-main-weekly --ignore-not-found
kubectl -n postgres get scheduledbackups.postgresql.cnpg.io     # só pg-main-daily
kubectl -n postgres get backups.postgresql.cnpg.io              # o mais novo: completed
```

O cluster rodava primeiro o `pg-main-weekly` (domingos às 03:00). Apagá-lo também removeu os objetos `Backup`
dele do `kubectl get backups` (`backupOwnerReference: self`); os dados de backup no Garage não são tocados e
continuam restauráveis.

**6.4 Pooler** — `pg-pooler.yaml`: PgBouncer `pg-main-pooler-rw`, 2 instâncias, modo transação,
`default_pool_size: 20`. As aplicações se conectam em `pg-main-pooler-rw.postgres.svc:5432`.

**6.5 Bancos e usuários** — declarados em YAML: Secret da senha (tipo basic-auth, `username` = nome do papel,
rótulo `cnpg.io/reload=true`), papel em `managed.roles` do `pg-cluster.yaml`, recurso `Database`.

| Banco | Dono | Secret das credenciais |
| --- | --- | --- |
| `platform` | `platform` | `pg-main-app` (criado pelo CNPG) |
| `iot` | `iot` | `pg-iot-user` |

**6.6 Teste de restauração** (a cada 3 meses) — `pg-restore-test.yaml` inicia um cluster de 1 instância a
partir do object store; confira uma tabela de marcação; apague-o.

**Verificação:** `kubectl cnpg status pg-main -n postgres` mostra 3 instâncias, replicação por streaming,
arquivamento do WAL funcionando e uma janela de recuperação.

---

## 7. Prometheus (kube-prometheus-stack)

Instalado **antes do NATS**, porque o PodMonitor do chart do NATS precisa das CRDs do Prometheus Operator.
Namespace `monitoring` (dados de operação), separado do `prod-monitoring` (o Grafana público de IoT).

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update
helm upgrade --install kps prometheus-community/kube-prometheus-stack -n monitoring \
  --create-namespace --version 92.21.2 -f _monitoring/values-kps.yaml --wait --timeout 10m
```

O que o `values-kps.yaml` define:

| Configuração | Valor | Por quê |
| --- | --- | --- |
| `fullnameOverride` | `kps` | Service `kps-prometheus.monitoring.svc:9090` |
| `crds.upgradeJob.enabled` | `true`, busybox `1.37.0` | as CRDs são atualizadas automaticamente nas atualizações do chart |
| `grafana.enabled` | `false` | o `grafana-prod` já existe |
| `kubeEtcd`, `kubeScheduler`, `kubeControllerManager`, `kubeProxy` | desligados, com as regras deles | o Kubespray os liga a 127.0.0.1: inalcançáveis, alertariam para sempre |
| `*SelectorNilUsesHelmValues` | `false` | monitores de todo namespace são pegos |
| retenção | `7d` / `7GB` em um PVC de 10Gi (`rook-ceph-block-monitoring`, `discard`) | era 15d / 8GB até dez 2026 (runbook de monitoramento §2.3) |
| `scrapeInterval` | `30s` | |
| Recursos do Prometheus | 100m de CPU, 1Gi / 2Gi de memória | o worker-4 tinha só ~170m de CPU livres (200m ficava Pending) |
| afinidade | prefere o `k8s-worker-4` (não exige) | o único nó com espaço |

**Verificação:**

```bash
kubectl -n monitoring get pods -o wide        # prometheus + alertmanager no worker-4; node-exporter nos 7 nós
kubectl -n monitoring get pvc                 # 10Gi Bound
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'sum by (job) (up) / count by (job) (up)'
#   apiserver, coredns, kubelet, kube-state-metrics, node-exporter, kps-* → todos 1
```

A imagem do Prometheus não tem `wget`/`curl`; use o `promtool` como acima.

---

## 8. NATS + JetStream

Detalhes: `_storage/nats/README.md`. Todos os comandos rodam em `k8s/_storage/nats`.

### 8.1 Namespace (fora do Istio)

```bash
kubectl create namespace nats
kubectl label namespace nats istio-injection=disabled istio.io/dataplane-mode=none --overwrite
```

O NATS tem mTLS, autenticação por subject e métricas próprios; uma malha acrescentaria latência a cada escrita
replicada e quebraria o TLS passthrough do Kong.

### 8.2 Bootstrap da autenticação (operator / JWT)

```bash
./01-bootstrap-auth.sh            # confere nsc >= 2.15, jq, comm; pergunta antes de escrever
```

Ele cria, em `.nsc/` (chaves) e `out/` (credenciais):
- o operador `zc8` com conta de sistema, chaves de assinatura obrigatórias; servidor de contas
  `tls://${ZC8_HOST}:4222`;
- as contas `SYS`, `AUTH` (auth callout + sentinela), `APP` (todos os dados; inquilinos isolados por `{org}`
  nos subjects); limites da APP: 12GiB de disco, 1GiB de memória, 2GiB por stream, 50 streams, 1000
  consumidores, 20000 conexões;
- as chaves de assinatura com escopo `device`, `member`, `orgadmin`, `public`, cujas permissões vêm das tags do
  usuário (`org:`, `team:`, `device:`, `dash:`);
- os usuários de serviço `parser`, `dispatcher`, `outputs`, `api`, `adapters`, `admin`; os usuários da AUTH
  `auth-service` e `sentinel`; a chave curve (xkey) do callout;
- `out/values-auth.yaml` (JWT do operador, conta de sistema, pré-carga do resolver — público, pode ser
  commitado). Todo o resto em `out/` e todo o `.nsc/` é secreto.

Carregue os Secrets que o chart e o nats-box usam (§5 do README do kit), pelo menos `nats-admin-creds` e
`nats-sys-creds`, depois faça o primeiro backup das chaves (§10.5).

### 8.3 TLS

A porta 4222 apresenta **dois certificados, escolhidos por SNI** (handshake TLS primeiro):

| Nome que o cliente usa | Certificado | Origem |
| --- | --- | --- |
| `${ZC8_HOST}` (dispositivos, de fora) | público `*.${DOMAIN}` (Thawte/DigiCert) | Secret `nats-public-tls`, renovado à mão todo ano |
| `nats.nats.svc` (dentro do cluster) | interno, CA `zc8-nats-ca` | cert-manager, `02-tls.yaml` |

As rotas entre servidores usam TLS mútuo com a CA interna.

```bash
curl -fsSL "$DOCS/files/kubernetes/nats/02-tls.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
#   ClusterIssuer selfsigned-bootstrap → Certificate nats-ca (CA de 10 anos) → Issuer nats-ca-issuer
#   → Certificate nats-server-tls (90d, renova 30d antes) com SANs nats, nats.nats,
#     nats.nats.svc, nats.nats.svc.cluster.local, *.nats-headless[.nats[.svc[.cluster.local]]]
kubectl -n nats get certificate                          # Ready

# certificado público, copiado do certificado https do Kong (o mesmo *.${DOMAIN})
./renew-public-cert.sh                                   # escreve nats/nats-public-tls; confere host + par de chaves
shred -u privkey.pem                                     # se um arquivo de chave foi extraído
```

O certificado público atual vence em **27 de dez de 2026**; renove-o com o `*.${DOMAIN}` dos sites
(`renew-public-cert.sh`, depois o reloader o pega sem reiniciar).

### 8.4 Instalação com Helm

```bash
helm repo add nats https://nats-io.github.io/k8s/helm/charts/
helm upgrade --install nats nats/nats -n nats --version 2.15.2 \
  -f values-nats.yaml -f out/values-auth.yaml
kubectl -n nats get pods -o wide                         # nats-0/1/2 3/3 em nós diferentes
```

O que o `values-nats.yaml` define:

| Área | Configuração |
| --- | --- |
| Imagem / recursos | `nats:2.15.2-alpine`; requests 100m / 512Mi, limite 1Gi; `GOMEMLIMIT=900MiB` (reduzido para o nats-2 poder ser agendado) |
| Porta de clientes 4222 | TLS ligado, `handshake_first`, lista `certs` com os dois certificados (`cert_file`/`key_file` do chart removidos pelo `tls.patch` — o NATS rejeita as duas formas juntas) |
| Reloader | argumentos extras para observar os arquivos do certificado público (o chart só observa `cert_file`/`key_file`) |
| Cluster | 3 réplicas, rotas com mTLS (`verify: true`) |
| JetStream | armazenamento em arquivo de 4Gi em um PVC de 5Gi (`rook-ceph-block-nats`), armazenamento em memória de 256Mi |
| Resolver | full, `/data/resolver`, `interval: 2m`, `timeout: 1.9s` |
| WebSocket 4223 | sem TLS (o Kong termina), sem compressão, sem verificação de origem |
| Limites | `max_payload` 1MB, `max_connections` 20000, `write_deadline` 10s, ping 30s × 2 |
| Atualizações | lame duck com 10s de carência / 30s; distribuição de topologia um por nó (DoNotSchedule); PDB |
| Service | timeouts do Kong: conexão 5s, leitura/escrita 180s |
| Métricas | `promExporter` na 7777, `podMonitor.enabled: true` |
| nats-box | 0.20.1, contextos `default` (admin) e `sys`, TLS primeiro com a CA interna, URL `nats.nats.svc` |

**Verificação:**

```bash
kubectl -n nats exec deploy/nats-box -- nats --context sys server list        # 3 servidores, JetStream sim
kubectl -n nats exec deploy/nats-box -- nats --context sys server check connection
kubectl -n nats port-forward svc/nats 14222:4222 &
openssl s_client -connect 127.0.0.1:14222 -servername ${ZC8_HOST}   </dev/null 2>/dev/null | openssl x509 -noout -subject -issuer -enddate
openssl s_client -connect 127.0.0.1:14222 -servername nats.nats.svc </dev/null 2>/dev/null | openssl x509 -noout -issuer -ext subjectAltName
kill %1
#   ${ZC8_HOST} → CN *.${DOMAIN} (Thawte);  nats.nats.svc → emissor zc8-nats-ca com os SANs do Service
```

Um cluster novo elege o líder meta do JetStream só depois que os 3 servidores iniciaram uma vez ("no meta
leader" com 2 de 3 é esperado).

**Nome dentro do cluster:** os clientes sempre usam `tls://nats.nats.svc:4222`. Nunca faça nomes `*.${DOMAIN}`
resolverem dentro do cluster com reescritas do CoreDNS/NodeLocal DNS (§14).

---

## 9. Kong: acesso público ao NATS

Um nome público por instância, `${ZC8_HOST}` (a infraestrutura só consegue criar nomes `*.${DOMAIN}` de um nível):

| URL | Caminho pelo Kong |
| --- | --- |
| `https://${ZC8_HOST}/` | site (ainda não publicado → 404) |
| `wss://${ZC8_HOST}/nats` | HTTPRoute no listener `https` existente → WebSocket do NATS 4223 (padrão para navegadores e dispositivos) |
| `tls://${ZC8_HOST}:4222` | TLS passthrough por SNI → NATS 4222 (TCP bruto opcional) |

**9.1 Ligar o listener de stream do Kong** (o chart do Helm vinha com `KONG_STREAM_LISTEN=off`):

```bash
helm get values kong-ingress -n kong-ingress -o yaml > kong-ingress-values-before.yaml
helm diff upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  --reuse-values -f 04-kong-helm-values.yaml
helm upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  --reuse-values -f 04-kong-helm-values.yaml
kubectl -n kong-ingress get svc kong-ingress-gateway-proxy      # porta 4222 presente
```

`04-kong-helm-values.yaml`: env do controller `feature_gates: "GatewayAlpha=true"` (TLSRoute); entrada `stream`
do proxy para a 4222 com `parameters: [ssl]`.

**9.2 Listener do Gateway** — script idempotente; acrescenta o `nats-tcp` (4222, TLS Passthrough, hostname
`${ZC8_HOST}`, TLSRoutes do namespace `nats`) e remove o antigo `nats-wss`; nunca toca em `http`/`https`;
pergunta antes de aplicar:

```bash
PUBLIC_HOST=${ZC8_HOST} ./04-kong-gateway-update.sh
kubectl -n kong-ingress get gateway kic-gateway-api \
  -o jsonpath='{range .spec.listeners[*]}{.name}{"\t"}{.port}{"\t"}{.hostname}{"\n"}{end}'
#   http 80 / https 443 / nats-tcp 4222 ${ZC8_HOST}
```

**9.3 Rotas** — TLSRoute `nats/nats` (v1alpha2: as CRDs da Gateway API do cluster são a v1.1.0
experimental), HTTPRoute `kong-ingress/nats-ws` (`/nats` em `${ZC8_HOST}`, `iot.${DOMAIN}`,
`apps.${DOMAIN}`), ReferenceGrant no `nats`:

```bash
kubectl apply -f 04-kong-routes.yaml
kubectl -n nats get tlsroute nats -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status}{"\n"}{end}'
kubectl -n kong-ingress get httproute nats-ws -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status}{"\n"}{end}'
#   Accepted=True, Programmed=True (o Kong não informa ResolvedRefs para TLSRoutes)
```

**9.4 De ponta a ponta pelo Kong** (o DNS público de `${ZC8_HOST}` ainda não foi criado, então force o IP do
Kong):

```bash
curl -s -o /dev/null -w '%{http_code}\n' --http1.1 --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://${ZC8_HOST}/nats          # 101
openssl s_client -connect ${INGRESS_LB_IP}:4222 -servername ${ZC8_HOST} </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -enddate                                            # *.${DOMAIN}
```

**9.5 URL do servidor de contas do nsc:**

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }
n edit operator --account-jwt-server-url tls://${ZC8_HOST}:4222
```

O `nsc push` precisa que `${ZC8_HOST}` resolva no ${ADMIN_HOST} (DNS público, ou temporariamente
`${INGRESS_LB_IP} ${ZC8_HOST}` no `/etc/hosts`).

---

## 10. Streams do NATS, network policy, backups, clientes

### 10.1 Streams e KV

Criados pela operação, nunca pelo código da aplicação:

```bash
kubectl -n nats exec -i deploy/nats-box -- sh -s < 03-streams.sh     # idempotente
kubectl -n nats exec deploy/nats-box -- nats stream ls --all
kubectl -n nats exec deploy/nats-box -- nats kv ls
```

| Stream | Subjects | Armazenamento | Limites |
| --- | --- | --- | --- |
| `INGEST`* | `ingest.>` | arquivo R3 | 48h / 1GiB, dedup 2m — toda entrada como chegou |
| `DATA` | `telemetry.data.>` | arquivo R3 | 72h / 2GiB, dedup 30s, direct get |
| `COMMANDS` | `commands.>` | arquivo R3 | 1h / 64MiB, TTL por mensagem, dedup 2m |
| `SVC` | `svc.>` | memória R1 | 5m, 1 por subject |
| KV `LAST` / `GAPS` | — | memória R3 / arquivo R3 | 128MiB / 64MiB |

\* **A produção tem hoje o `RAW` (`telemetry.raw.>`) em vez do `INGEST`.** A troca (troca de stream + novas
permissões de serviço, verificada 45/45 em uma cópia local) está em `_storage/nats/CHANGES-2026-11-ingest.md`,
para aplicar quando os serviços do zc8 estiverem prontos.

### 10.2 Network policy

```bash
kubectl apply -f "$DOCS/files/kubernetes/nats/05-networkpolicy.yaml"
```

Deny de entrada por padrão, depois: 4222 aberta (TLS + autenticação a protegem), 4223 só a partir do
`kong-ingress`, 6222 só entre pods do NATS, 8222/7777 a partir de `nats` e `monitoring`.

**Verifique logo depois:** `server list` (3 servidores), o `curl` de WebSocket do §9.4 (101) e
`promtool query instant http://localhost:9090 'up{namespace="nats"}'` (3 × 1).
Reversão: `kubectl delete -f 05-networkpolicy.yaml`.

### 10.3 Métricas

`promExporter.podMonitor.enabled: true` no `values-nats.yaml` (revisão 4 do Helm):

```bash
helm diff upgrade nats nats/nats -n nats --version 2.15.2 -f values-nats.yaml -f out/values-auth.yaml   # só um PodMonitor
helm upgrade nats nats/nats -n nats --version 2.15.2 -f values-nats.yaml -f out/values-auth.yaml
```

### 10.4 Backup noturno do NATS para o Garage

```bash
kubectl -n nats create secret generic nats-backup-garage \
  --from-literal=ACCESS_KEY_ID=<nats-backup-key id> --from-literal=SECRET_ACCESS_KEY=<secret>
curl -fsSL "$DOCS/files/kubernetes/nats/06-backup.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
kubectl -n nats create job --from=cronjob/nats-backup nats-backup-check
kubectl -n nats wait --for=condition=complete job/nats-backup-check --timeout=180s
kubectl -n nats logs job/nats-backup-check -c upload                      # linhas "Copied (new)"
kubectl -n nats delete job nats-backup-check
```

CronJob `nats-backup`: `schedule: "30 23 * * *"`, `timeZone: America/Sao_Paulo`. Snapshot do KV GAPS, a
configuração de cada stream, informações da conta → `nats-backups/cluster/<timestamp>/` (rclone para
`http://${ADMIN_HOST_IP}:3900`), 14 dias mantidos. Ele precisa dos streams antes (senão `stream not found (10059)`).

### 10.5 Backups das chaves do NATS

`.nsc` + `out` são empacotados e criptografados com **age** para a chave pública
`age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3`; a chave privada fica só no gerenciador de senhas.

```bash
cd k8s/_storage/nats            # precisa rodar aqui: em outro lugar o tar não empacota nada (arquivo de ~245 bytes)
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
ls -l backups/                  # vários KB
```

O `offsite-backup.sh` (§11) faz isso automaticamente toda noite quando as chaves mudaram.

### 10.6 Namespaces clientes

Cada namespace cujos pods se conectam ao NATS recebe a CA interna e o próprio usuário NATS:

```bash
kubectl -n nats get secret nats-ca -o jsonpath='{.data.ca\.crt}' | base64 -d > nats-ca.crt
for ns in zc8 campus-apps; do
  kubectl -n "$ns" create configmap nats-ca --from-file=ca.crt=nats-ca.crt --dry-run=client -o yaml | kubectl apply -f -
done
```

Teste a partir de um namespace sem usuário NATS — **"Authorization Violation" = aprovado** (DNS, TLS e CA
funcionam; só o login é recusado):

```bash
kubectl -n campus-apps run nats-test --rm -i --restart=Never --image=natsio/nats-box:0.20.1 \
  --overrides='{"spec":{"volumes":[{"name":"ca","configMap":{"name":"nats-ca"}}],"containers":[{"name":"nats-test","image":"natsio/nats-box:0.20.1","command":["sh","-c","nats --server tls://nats.nats.svc:4222 --tlsca /ca/ca.crt --tlsfirst rtt 2>&1; true"],"volumeMounts":[{"name":"ca","mountPath":"/ca"}]}]}}'
```

As aplicações se conectam em `tls://nats.nats.svc:4222` (TLS primeiro, CA `/etc/nats-ca/ca.crt`, creds de um
Secret). Istio: o Istio deste cluster é instalado por revisão, então só `istio.io/rev=1-28-0` injeta sidecars;
`istio-injection=enabled` (como no `campus-apps`) não faz nada.

### 10.7 Health check do NATS

```bash
cd k8s/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh; echo "exit=$?"
```

Verifica o cluster meta, JetStream, KV, pods, volumes, cota do Ceph, os dois certificados, TCP bruto e
WebSocket pelo Kong, rotas do Kong, último backup (≤ 36h), auth callout (pulado até ser publicado). Primeira
execução (9 de nov de 2026): tudo OK, exit 0. `${ZC8_HOST}` precisa resolver para o Kong no ${ADMIN_HOST}.

---

## 11. Cópia externa para o SharePoint

O Garage e o ${ADMIN_HOST} são uma máquina só; a cópia externa protege contra perdê-la. Detalhes e restaurações:
`_storage/offsite/README.md`.

**11.1 Remote `sp` do rclone (SharePoint)** — o ${ADMIN_HOST} não tem navegador, então faça o login por um túnel SSH:

```bash
rclone authorize "onedrive"                                   # ${ADMIN_HOST}: mostra um link e espera
ssh -L 53682:127.0.0.1:53682 ${ADMIN_USER}@${ADMIN_HOST_IP}       # notebook: túnel; abra o link lá
rclone config     # n → sp → onedrive → client id/secret vazios → global → avançado n →
                  # navegador n → cole o token → "Sharepoint site URL" → site do Time → Documents
rclone mkdir sp:${OFFSITE_FOLDER}
rclone lsd sp:
```

**11.2 Remote de criptografia `spc`** sobre `sp:${OFFSITE_FOLDER}`: `crypt`, `filename_encryption = off`,
`directory_name_encryption = false` (nomes legíveis no Teams com `.bin` acrescentado; conteúdos criptografados),
duas senhas geradas **guardadas no gerenciador de senhas**.

```bash
rclone config show spc          # type crypt, remote sp:${OFFSITE_FOLDER}, filename_encryption off
```

**11.3 Chave somente leitura do Garage** para o script, em `~/.config/offsite-backup.env` (600):

```
GARAGE_ACCESS_KEY_ID=<offsite-reader id>
GARAGE_SECRET_ACCESS_KEY=<secret>
```

**11.4 O script** — `_storage/offsite/offsite-backup.sh`:
1. backup das chaves do NATS em `_storage/nats/backups/` se `.nsc`/`out` mudaram (verificação por hash);
2. `rclone copy garage:pg-backups spc:pg-backups` e `garage:nats-backups spc:nats-backups` — só copia, nunca
   espelha exclusões; falha se um bucket estiver vazio ou ilegível;
3. copia o backup de chaves mais novo para `spc:nsc` (recusa arquivos com menos de 1 KB);
4. apaga os arquivos externos com mais de 30 dias; exit 0/1/2; trava contra execuções sobrepostas.

```bash
cd k8s/_storage/offsite
DRY_RUN=1 ./offsite-backup.sh; echo "exit=$?"
./offsite-backup.sh; echo "exit=$?"
rclone lsd spc:                                      # pg-backups, nats-backups, nsc
```

Nunca renomeie nem edite arquivos naquela pasta do SharePoint pelo Teams; restaure só por `rclone … spc:`.

---

## 12. Agendamento noturno, crontab e logs

| Horário (São Paulo) | Job | Definido em |
| --- | --- | --- |
| contínuo | WAL do Postgres → Garage | CNPG |
| 20:00 | Backup base do Postgres → Garage | `pg-scheduled-backup.yaml` (23:00 UTC) |
| 23:30 | Backup do NATS → Garage | `06-backup.yaml` |
| 00:00 | cópia externa → SharePoint (+ backup das chaves se mudaram) | crontab |
| 00:30 / 00:35 | health checks do NATS / Postgres | crontab |
| 01:00, dia 1º do mês | rotação de logs | crontab |

**Crontab** (`crontab -e` como ${ADMIN_USER}):

```
# --- backups e verificações do k8s (${ADMIN_HOST}) ---
PATH=/usr/local/bin:/usr/bin:/bin
K=${K8S_DIR}
L=${K8S_DIR}/_storage/logs

0 0 * * * $K/_storage/offsite/offsite-backup.sh >> $L/offsite-backup.log 2>&1
30 0 * * * cd $K/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh >> $L/nats-healthcheck.log 2>&1
35 0 * * * cd $K/_storage/pg-pool && ./pg-healthcheck.sh >> $L/pg-healthcheck.log 2>&1
0 1 1 * * /usr/sbin/logrotate -s $L/.logrotate.state $L/logrotate.conf
```

O `PATH` é necessário porque o padrão do cron não tem `/usr/local/bin` (`kubectl`). O cron não expande uma
variável dentro de outra, então o `L` é escrito por inteiro.

**`_storage/logs/logrotate.conf`:** mensal, 12 gerações, comprimido, `copytruncate`.

**`_storage/.gitignore`:**

```
nats/.nsc/
nats/out/*
!nats/out/values-auth.yaml
nats/backups/
logs/*
!logs/logrotate.conf
```

**Conferência da manhã:**

```bash
grep -h -E 'WARN|FAIL|done:' $L/offsite-backup.log | tail -5
grep -h -E 'WARN|FAIL' $L/nats-healthcheck.log $L/pg-healthcheck.log | tail
kubectl -n postgres get backups.postgresql.cnpg.io | tail -3
kubectl -n nats get jobs | tail -3
```

---

## 13. Lista de verificação

O que foi verificado neste cluster (nov 2026):

| Verificação | Resultado |
| --- | --- |
| Ceph `HEALTH_OK`, relógios sincronizados | ✔ |
| `pg-main` com 3 instâncias, réplica síncrona, arquivamento do WAL, janela de recuperação | ✔ |
| Todos os jobs do Prometheus no ar (apiserver, coredns, kubelet, kube-state-metrics, node-exporter, kps-*) | ✔ |
| NATS com 3 servidores, JetStream em todos, rotas no ar | ✔ |
| SNI: `${ZC8_HOST}` → `*.${DOMAIN}`; `nats.nats.svc` → `zc8-nats-ca` | ✔ |
| Teste de namespace cliente (`zc8`, `campus-apps`): "Authorization Violation" | ✔ |
| Listeners do Kong http/https/nats-tcp, rotas Accepted/Programmed | ✔ |
| `wss://${ZC8_HOST}/nats` → 101; `tls://…:4222` → `*.${DOMAIN}` | ✔ |
| Streams + KV criados; network policy aplicada sem quebrar caminhos | ✔ |
| O job de backup do NATS enviou para `nats-backups/cluster/` | ✔ |
| Métricas do NATS (`up{namespace="nats"}` = 3 × 1) | ✔ |
| `nats-healthcheck.sh` tudo OK, exit 0 | ✔ |
| Cópia externa: o `spc:` tem `pg-backups`, `nats-backups`, `nsc` | ✔ |
| Backup das chaves do NATS ≥ 1 KB (17 KB) | ✔ |
| Suíte de permissões em uma cópia local, projeto com INGEST | 45/45 ✔ |

---

## 14. Incidentes e lições aprendidas

| Sintoma | Causa | Solução |
| --- | --- | --- |
| Postgres / nats-2 `Pending`, "Insufficient memory" | workers 1–3 totalmente reservados | reservas menores (NATS 100m/512Mi); CSI do CephFS desligado |
| "no meta leader" com 2 de 3 servidores NATS | um cluster novo precisa dos 3 iniciados uma vez | agende o terceiro servidor |
| **O DNS de todos os pods falhou** (`lookup … on 169.254.25.10:53: server misbehaving`) — 5 de nov de 2026 | CoreDNS em crash loop: uma linha `bind 169.254.25.10` tinha entrado no Corefile dele (`bind: cannot assign requested address`) enquanto a antiga reescrita de `${NATS_HOST}` era removida | salve o ConfigMap, remova o bloco com esse `bind`, `kubectl -n kube-system rollout restart deploy/coredns`. Depois de toda execução do Kubespray: `kubectl -n kube-system get cm coredns -o jsonpath='{.data.Corefile}' \| grep -nE 'bind\|rewrite'` não pode mostrar nada |
| Reescrita DNS de `${NATS_HOST}` para clientes dentro do cluster | erro de projeto | clientes dentro do cluster usam o nome do Service `nats.nats.svc` (certificado próprio por SNI); reescrita removida |
| Kong `nats-tcp` "no Kong listen with the requested protocol" | padrão do chart `KONG_STREAM_LISTEN=off` | listener de stream no `04-kong-helm-values.yaml` (revisão 2 do Kong) |
| TLSRoute `v1` rejeitada | As CRDs da Gateway API v1.1.0 só têm `v1alpha2` | use `v1alpha2` |
| Reaplicar o patch JSON do listener: "Duplicate value" | não idempotente | substituído pelo `04-kong-gateway-update.sh` |
| Erro de verificação no `helm plugin install` | plugin sem assinatura | `--verify=false` |
| Certificado público no NATS vencido (dez 2025) | não renovado | `renew-public-cert.sh` a partir do certificado do Kong (agora 27 de dez de 2026) |
| O NATS rejeita a configuração com `cert_file` e `certs` | o chart define `cert_file` | o `tls.patch` o remove; os argumentos do reloader observam os arquivos públicos |
| openssl pelo Kong recusado antes do passo 9.2 | listener ainda no hostname antigo | teste o NATS direto com `port-forward` primeiro |
| Pod de teste openssl termina "Error" em silêncio | o nats-box não tem `openssl` | teste com `nats … --tlsfirst rtt` |
| Job de backup: `stream not found (10059)` | streams ainda não criados | §10.1 primeiro; pause com `suspend: true` enquanto isso |
| `kubectl wait` deu timeout no job de backup | ele falhou (o wait só espera sucesso) | leia o log logo depois de criar o job |
| Backup de chaves com 245 bytes | `tar` rodado fora de `_storage/nats` | rode da pasta do kit; o script recusa < 1 KB |
| Prometheus `Pending`: "1 Insufficient cpu, 3 Insufficient memory" | o worker-4 tinha ~170m de CPU livres | request de 100m de CPU |
| `exec: "wget": not found` no Prometheus | a imagem não tem wget | `promtool query instant` |
| `istio-injection=enabled` mas sem sidecars | Istio instalado por revisão, sem padrão | `istio.io/rev=1-28-0` se sidecars forem desejados |
| Pastas do SharePoint mostradas como caracteres CJK | `filename_encryption = standard` + `base32768` | `filename_encryption = off` (conteúdos continuam criptografados) |
| `rclone authorize`: `xdg-open` não encontrado | sem navegador no ${ADMIN_HOST} | túnel SSH para a porta 53682 |
| `zsh: no matches found` | o zsh expandindo `[*]` ou um padrão de arquivo ausente | coloque os argumentos entre aspas; `cd` para a pasta certa |

---

## 15. Ainda a fazer

| Item | Quem / onde |
| --- | --- |
| DNS público `${ZC8_HOST}` → Kong `${INGRESS_LB_IP}` (e NAT para a 4222 só se o TCP bruto for oferecido) | equipe de rede |
| Renovar o `*.${DOMAIN}` antes de **27 de dez de 2026**: Kong + `renew-public-cert.sh` para o NATS | admin |
| Descobrir o que acrescentou o `bind` ao CoreDNS; remover as configurações antigas de DNS do Kubespray para `${NATS_HOST}` (`grep -rnE 'coredns_rewrite_block\|nodelocaldns_external_zones\|coredns_external_zones\|nats\.<seu-domínio>' <inventory>`) | admin |
| Reduzir o limite de "latest base backup" no `pg-healthcheck.sh` de 8 para 2 dias | admin |
| Aplicar o `pg-podmonitor.yaml` (confira os rótulos dos pods antes) | admin |
| Grafana: organização "Ops", fonte de dados `http://kps-prometheus.monitoring.svc:9090`, dashboards 1860, 2279, 15757, 20417 | admin |
| Regras de alerta da cadeia de backup (o receiver de e-mail está feito: runbook de monitoramento §6) | admin |
| Métricas do Ceph e do Kong (Rook `monitoring.enabled`, plugin Prometheus do Kong) | admin |
| Troca para o INGEST: `_storage/nats/CHANGES-2026-11-ingest.md` (troca de stream, novas permissões do `nsc`, novas creds) | quando os serviços do zc8 forem publicados |
| Serviços do zc8: callout `nats-auth`, parser, adaptadores, upload, dispatcher, saídas ([Projeto do NATS](/docs/pt-br/engineering/nats-design/) no repositório do zc8) | desenvolvimento |
| Testes de restauração a cada 3 meses: Postgres, GAPS do NATS, chaves do NATS, a partir do SharePoint | admin |
| Redundância do Garage (mais nós) ou disco maior; depois aumentar o `retentionPolicy` | depois |

---

## 16. Inventário de segredos

| Segredo | Onde | Necessário para |
| --- | --- | --- |
| chave privada do age (`AGE-SECRET-KEY-1…`) | só no gerenciador de senhas | abrir os backups das chaves do NATS |
| senha + salt do `spc` | gerenciador de senhas (+ ofuscado no `rclone.conf` do ${ADMIN_HOST}) | ler a cópia externa |
| `rpc_secret` do Garage | gerenciador de senhas + `/etc/garage.toml` | reconstruir o Garage |
| `.nsc/`, `out/` do NATS | `_storage/nats` no ${ADMIN_HOST} (+ backups criptografados) | gerenciar contas e usuários do NATS |
| token do SharePoint | `~/.config/rclone/rclone.conf` no ${ADMIN_HOST} | envios externos (entre de novo se revogado) |
| chaves do Garage `pg-backup-key`, `nats-backup-key`, `offsite-reader` | Secrets do Kubernetes / `~/.config/offsite-backup.env` | backups |
| senhas do Postgres | Secrets do Kubernetes + gerenciador de senhas | aplicações |
| chave privada do `*.${DOMAIN}` | Secret do Kong, `nats/nats-public-tls`; arquivos extraídos destruídos | TLS público |

Nunca no Git: `.nsc/`, `out/*` (exceto `values-auth.yaml`), `backups/`, logs, arquivos `.env`, chaves de
certificado. Confira com `git status --short` antes de todo commit.

---

## 17. Outra instância (nuvem ou cluster novo)

| Peça | ${DOMAIN} | Em outro lugar (ex. zc8.io atrás da Cloudflare, AWS) |
| --- | --- | --- |
| Armazenamento | pools Ceph por serviço | armazenamento em bloco do provedor (`gp3`…): defina a StorageClass nos values; dispense os arquivos de pool |
| Destino de backup | Garage no ${ADMIN_HOST} | qualquer S3 (AWS S3, R2, B2): troque endpoint, bucket, Secret |
| Externo | SharePoint via rclone | segunda região / replicação de bucket com versionamento ou object lock |
| Postgres | CNPG como acima | o mesmo; dimensione os recursos para os nós |
| Autenticação do NATS | operador no ${ADMIN_HOST} | **um operador novo por instância**; nunca compartilhe chaves |
| TLS público | `*.${DOMAIN}` à mão | cert-manager + Let's Encrypt no `nats-public-tls`, ou só wss |
| Acesso público | Kong: wss na 443 + passthrough na 4222 | a Cloudflare faz proxy de `wss://<host>/nats`; TCP bruto só por um nome só-DNS (ex. `nats.zc8.io`) em um load balancer TCP |
| Monitoramento | kube-prometheus-stack | o mesmo chart ou Prometheus gerenciado; mantenha os PodMonitors |

Ordem em um cluster novo: §1 → §2 → §3 → §4 → §5 → §6 → §7 → §8 → §9 → §10 → §11 → §12, depois as
verificações do §13.

---

## 18. Índice de arquivos

| Arquivo | Seção | Para quê |
| --- | --- | --- |
| `_storage/pg-pool/pg-storage.yaml` | 3 | Pool Ceph `pg-pool` + StorageClass |
| `_storage/pg-pool/pg-objectstore.yaml` | 6.1 | ObjectStore do Barman → Garage |
| `_storage/pg-pool/pg-cluster.yaml` | 6.2 | Cluster Postgres `pg-main` + papéis |
| `_storage/pg-pool/pg-scheduled-backup.yaml` | 6.3 | backup base diário `pg-main-daily` |
| `_storage/pg-pool/pg-pooler.yaml` | 6.4 | pooler PgBouncer |
| `_storage/pg-pool/pg-db-*.yaml` | 6.5 | bancos |
| `_storage/pg-pool/pg-restore-test.yaml` | 6.6 | cluster de teste de restauração |
| `_storage/pg-pool/pg-podmonitor.yaml` | 15 | métricas do Postgres (a aplicar) |
| `_storage/pg-pool/pg-healthcheck.sh` | 12 | health check do Postgres |
| `_monitoring/00-monitoring-storage.yaml` | 3 | Pool Ceph `monitoring-pool` + StorageClass |
| `_monitoring/values-kps.yaml` | 7 | values do kube-prometheus-stack |
| `_storage/nats/00-nats-storage.yaml` | 3 | Pool Ceph `nats-pool` + StorageClass |
| `_storage/nats/01-bootstrap-auth.sh` | 8.2 | operador, contas, chaves, usuários |
| `_storage/nats/02-tls.yaml` | 8.3 | CA interna + certificado do servidor |
| `_storage/nats/renew-public-cert.sh` | 8.3 | carregar/renovar o `*.${DOMAIN}` para o NATS |
| `_storage/nats/values-nats.yaml` | 8.4 | values do Helm do NATS |
| `_storage/nats/04-kong-helm-values.yaml` | 9.1 | listener de stream do Kong + GatewayAlpha |
| `_storage/nats/04-kong-gateway-update.sh` | 9.2 | listener `nats-tcp` |
| `_storage/nats/04-kong-routes.yaml` | 9.3 | TLSRoute, HTTPRoute `/nats`, ReferenceGrant |
| `_storage/nats/03-streams.sh` | 10.1 | streams e KV |
| `_storage/nats/05-networkpolicy.yaml` | 10.2 | network policy do NATS |
| `_storage/nats/06-backup.yaml` | 10.4 | CronJob de backup noturno do NATS |
| `_storage/nats/nats-healthcheck.sh` | 10.7 | health check do NATS |
| `_storage/nats/CHANGES-2026-11-ingest.md` | 10.1 | troca pendente para o INGEST |
| `_storage/nats/test/`, `reference/` | — | ensaio local com 3 nós e testes de permissão; auth callout de referência |
| `_storage/offsite/offsite-backup.sh` | 11 | cópia externa + backups das chaves |
| `_storage/logs/logrotate.conf` | 12 | rotação de logs |
| `_storage/.gitignore` | 12 | mantém segredos e logs fora do Git |

Arquivos antigos do kit que não são mais usados (apague se existirem): `00-storageclass.sh`, `02-streams.sh`
(agora `03-streams.sh`), `03-verify.sh`, `04-external-service.yaml`, `04-kong-listeners.json`,
`07-haproxy-nats.cfg`.

**Fora do pacote de docs (`k8s-docs.zip`); mantenha as cópias no ${ADMIN_HOST}**, que são as que o cluster roda:
o YAML do Postgres exceto `pg-scheduled-backup.yaml` e `pg-podmonitor.yaml`, `pg-healthcheck.sh`,
`values-nats.yaml` (ou exporte os values publicados: `helm get values nats -n nats -o yaml`),
`nats-healthcheck.sh`, `renew-public-cert.sh`, os três arquivos `04-kong-*` e a pasta `test/` do NATS.
