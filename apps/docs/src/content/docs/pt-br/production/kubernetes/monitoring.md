---
title: "Monitoramento (kube-prometheus-stack)"
description: "O runbook do Prometheus: armazenamento, values do Helm, retenção de 7 dias, alertas por e-mail, Grafana, atualizações, solução de problemas."
---

:::tip[Arquivos desta página]
Servidos em `$DOCS/files/kubernetes/monitoring/` ([todos os arquivos](/docs/pt-br/reference/files/)). Carregue seus [valores do site](/docs/pt-br/production/kubernetes/site-values/) uma vez; `zc8_fetch kubernetes/monitoring` baixa esta pasta com eles preenchidos, e as linhas `kubectl apply -f` abaixo já apontam para os arquivos servidos.
:::

Métricas do cluster inteiro: nós, Kubernetes, CoreDNS, NATS e, em seguida, Postgres, Ceph e Kong. O
Prometheus coleta números a cada 30 segundos e guarda 7 dias; o Grafana os mostra; o Alertmanager manda
e-mail quando algo quebra.

**Situação (dez 2026):** instalado — chart `kube-prometheus-stack` **92.21.2**, release `kps`, namespace
`monitoring`. Todos os jobs padrão no ar, NATS coletado, 7 dias de dados, alertas por e-mail (§6). Ainda não
feito: organização Ops do Grafana, coleta de Postgres/Ceph/Kong.

`k8s/` = `${K8S_DIR}`; esta pasta é `k8s/_monitoring`, preenchida a partir dos
[arquivos servidos](/docs/pt-br/reference/files/) com `zc8_fetch kubernetes/monitoring`.

**Antes de instalar ou atualizar, rode o `check-cluster.sh`** (somente leitura): nós, onde roda o driver RBD
do Rook, espaço livre e pools do Ceph, storage classes, que monitoramento já existe e a CPU/memória já
reservadas em cada worker.

## Conteúdo

1. [O que roda onde, e por quê](#1-o-que-roda-onde-e-por-quê)
2. [Instalação](#2-instalação) (2.3: sete dias de dados, espaço devolvido ao Ceph)
3. [Verificação](#3-verificação)
4. [O que é coletado](#4-o-que-é-coletado)
5. [Vendo os dados](#5-vendo-os-dados)
6. [Alertas: quem é avisado](#6-alertas-quem-é-avisado) (5.3: alertas no Grafana)
7. [Atualizações](#7-atualizações)
8. [Solução de problemas](#8-solução-de-problemas)
9. [Outra instância: nuvem ou um cluster novo](#9-outra-instância-nuvem-ou-um-cluster-novo)
10. [Índice de arquivos](#10-índice-de-arquivos)

---

## 1. O que roda onde, e por quê

| Componente | Onde | Recursos (request / limit) |
| --- | --- | --- |
| Prometheus `prometheus-kps-prometheus-0` | `monitoring`, prefere `k8s-worker-4` | 100m de CPU, 1Gi / 2Gi de memória; volume Ceph de 10Gi |
| Alertmanager `alertmanager-kps-alertmanager-0` | idem | 10m, 48Mi / 128Mi |
| Prometheus Operator `kps-operator` | idem | 50m, 96Mi / 256Mi |
| kube-state-metrics | idem | 20m, 64Mi / 256Mi |
| node-exporter (DaemonSet) | todo nó, inclusive os control planes | 10m, 32Mi / 64Mi |
| Grafana | **não instalado aqui** — o `grafana-prod` existente em `prod-monitoring` lê o Prometheus | — |

**Por que o namespace `monitoring`, e não `prod-monitoring`.** O `prod-monitoring` guarda o produto: o
Grafana público de IoT em `${GRAFANA_HOST}`, embutido em outros sites. As métricas do cluster são dados de
operação. Namespaces separados permitem atualizar ou reinstalar um sem tocar no outro; o Grafana continua
lendo o Prometheus entre namespaces pelo nome do Service, e uma organização separada no Grafana mantém os
dashboards de operação fora do site público.

**Por que o worker-4.** Os workers 1–3 têm os discos do Ceph (um OSD cada) e carregam Ceph, Postgres e NATS:
89–96% da memória deles está reservada (conferido em 1º de dez de 2026). O worker-4 tem ~64% da memória
reservada mas pouca CPU para reservar (1340m de 1400m), daí o request de 100m de CPU do Prometheus (ele usa a
CPU ociosa além disso). Os values *preferem* o worker-4 sem exigi-lo. O worker-4 não tem discos do Ceph, mas
monta volumes Ceph RBD pela rede como qualquer nó -- o Prometheus roda lá desde nov 2026, assim como o
`nats-1` do NATS.

**Tamanho.** 7 dias de dados (§2.3; até dez 2026: 15 dias / 8 GB, que ocupavam ~9,6 GiB do pool). O volume
de 10Gi é só um teto: o Ceph RBD é thin-provisioned e, com a opção de montagem `discard`, recebe de volta os
blocos apagados, então o pool guarda o que o Prometheus realmente mantém (~6-6,5 GiB esperados para 7 dias).
Um volume não diminui no Kubernetes (um menor = apagar este e as métricas dele), e nem precisa. Cota do pool:
20Gi -> 12Gi, depois 9Gi quando os dados tiverem diminuído. O `check-cluster.sh` mostra o tamanho real do TSDB
e o número de séries.

**Particularidades do Kubespray.** etcd, kube-scheduler, kube-controller-manager e kube-proxy expõem
métricas só no `127.0.0.1` de cada nó, então os values desligam esses jobs e as regras de alerta deles em vez
de gerar alarmes falsos permanentes.

## 2. Instalação

### 2.1 Armazenamento

Pool Ceph próprio, como o `pg-pool` e o `nats-pool`: 2 cópias (as métricas podem ser coletadas de novo), cota
rígida de 12Gi (o volume de 10Gi + 2Gi; era 20Gi até 1º de dez de 2026).

```bash
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
kubectl -n rook-ceph get cephblockpool monitoring-pool      # PHASE: Ready
```

### 2.2 Helm

```bash
helm repo add prometheus-community https://prometheus-community.github.io/helm-charts
helm repo update
helm search repo prometheus-community/kube-prometheus-stack --versions | head -3

helm upgrade --install kps prometheus-community/kube-prometheus-stack -n monitoring \
  --create-namespace --version 92.21.2 -f values-kps.yaml --wait --timeout 10m
```

O que o `values-kps.yaml` define:

| Configuração | Valor | Por quê |
| --- | --- | --- |
| `fullnameOverride` | `kps` | nomes curtos: `kps-prometheus`, `kps-operator` |
| `crds.upgradeJob.enabled` | `true` (busybox fixado em `1.37.0`) | o Helm nunca atualiza CRDs; este job antes da atualização faz isso, então as atualizações não precisam de passo manual de CRD |
| `grafana.enabled` | `false` | o `grafana-prod` já existe |
| `kubeEtcd`, `kubeScheduler`, `kubeControllerManager`, `kubeProxy` | desligados (com as regras deles) | inalcançáveis no Kubespray (§1) |
| `*SelectorNilUsesHelmValues` | `false` | pega ServiceMonitors/PodMonitors/regras de **todo** namespace e chart |
| `retention` / `retentionSize` | `7d` / `7GB` | uma semana de histórico (era 15d / 8GB); 5GB era pouco: cortava o histórico para ~5,6 dias (§2.3) |
| `scrapeInterval` | `30s` | suficiente para operação; metade do armazenamento de 15s |
| afinidade | prefere `k8s-worker-4` | §1 |

### 2.3 Sete dias de dados, espaço devolvido ao Ceph (dez 2026)

De 15 dias / 8 GB para **7 dias**, e os blocos liberados devolvidos ao pool do Ceph (outros apps também o
usam). A ordem importa: o volume precisa estar montado com `discard` **antes** de os dados antigos serem
apagados, ou o espaço continua alocado no Ceph. Nada se perde além das métricas com mais de 7 dias. O
Prometheus reinicia duas vezes (uma lacuna de cerca de um minuto cada vez).

```bash
cd k8s/_monitoring
PV=$(kubectl -n monitoring get pvc prometheus-kps-prometheus-db-prometheus-kps-prometheus-0 -o jsonpath='{.spec.volumeName}')
q() { kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- promtool query instant http://localhost:9090 "$1" 2>/dev/null | sed -E 's/.*=> //' | head -1; }
ceph() { kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph "$@"; }

# 0. Antes: o que está guardado agora (anote)
ceph df | grep -E 'POOL|monitoring'
echo "blocks $(q prometheus_tsdb_storage_blocks_bytes) wal $(q prometheus_tsdb_wal_storage_size_bytes) days $(q '(time() - prometheus_tsdb_lowest_timestamp_seconds) / 86400')"

# 1. discard no volume existente (as opções de montagem do PV são editáveis), depois remonte-o
kubectl patch pv "$PV" --type merge -p '{"spec":{"mountOptions":["discard"]}}'
kubectl -n monitoring delete pod prometheus-kps-prometheus-0
kubectl -n monitoring wait --for=condition=Ready pod/prometheus-kps-prometheus-0 --timeout=5m
kubectl get pv "$PV" -o jsonpath='{.spec.mountOptions}{"\n"}'                 # ["discard"]

# 2. a StorageClass também recebe discard, para volumes criados depois (os campos dela são imutáveis:
#    apague + aplique; volumes existentes não são afetados). O mesmo apply mantém a cota do pool em 12Gi.
kubectl delete storageclass rook-ceph-block-monitoring
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
kubectl get storageclass rook-ceph-block-monitoring -o jsonpath='{.mountOptions}{"\n"}'   # ["discard"]

# 3. 7 dias (values-kps.yaml: retention 7d, retentionSize 7GB)
helm -n monitoring get values kps > /tmp/kps-before.yaml          # para voltar: helm upgrade ... -f /tmp/kps-before.yaml
helm upgrade kps prometheus-community/kube-prometheus-stack -n monitoring --version 92.21.2 -f <(curl -fsSL "$DOCS/files/kubernetes/monitoring/values-kps.yaml" | envsubst "$SITE_VARS") --wait --timeout 10m
kubectl -n monitoring get prometheus kps-prometheus -o jsonpath='{.spec.retention} {.spec.retentionSize}{"\n"}'   # 7d 7GB
# O Prometheus apaga os blocos com mais de 7 dias na próxima compactação (em até ~2 h, normalmente antes):
echo "days $(q '(time() - prometheus_tsdb_lowest_timestamp_seconds) / 86400') blocks $(q prometheus_tsdb_storage_blocks_bytes)"

# 4. blocos liberados antes do passo 1 continuam alocados no Ceph: libere-os uma vez, no nó que
#    monta o volume (hoje o worker-4). O fstrim é seguro; -a passa por todo sistema de arquivos montado.
NODE=$(kubectl -n monitoring get pod prometheus-kps-prometheus-0 -o jsonpath='{.spec.nodeName}')
ssh "$NODE" 'sudo fstrim -av'
ceph df | grep -E 'POOL|monitoring'                                # o STORED deve cair para ~6-6,5 GiB

# 5. só quando o STORED estiver abaixo de ~7 GiB: reduza a cota do pool para 9Gi (edite o maxSize no
#    00-monitoring-storage.yaml para 9Gi, depois:)
kubectl apply -f "$DOCS/files/kubernetes/monitoring/00-monitoring-storage.yaml"
ceph df detail | grep -E 'POOL|monitoring'                         # QUOTA BYTES 7 GiB
ceph health                                                        # HEALTH_OK (sem POOL_FULL)
```

Se o `ceph health` acusar um pool cheio depois do passo 5, volte o `maxSize` para `12Gi` e aplique de novo:
as escritas do Prometheus voltam assim que a cota estiver acima do que está guardado.

## 3. Verificação

Revisão completa contra os arquivos desta pasta (somente leitura; OK / DIFF / WARN por item, cada DIFF diz o
passo do §2.3 que o corrige): release do Helm, a especificação do Prometheus e os flags com que ele realmente
roda, PVC/PV e a montagem dentro do pod (discard), StorageClass, cota do pool Ceph vs guardado, posicionamento,
reinícios, dias de histórico, memória vs limite, alvos de coleta, alertas disparados, `helm diff` se o plugin
existir, receivers do Alertmanager e higiene do cluster (pods não prontos, imagens `:latest`, PVs Released que
ainda ocupam espaço no Ceph, PVCs não montados, a limpeza de dez 2026, pools do Ceph):

```bash
bash verify-kps.sh 2>&1 | tee verify.txt
```

Olhada rápida à mão:

```bash
kubectl -n monitoring get pods -o wide        # todos Running; node-exporter nos 7 nós
kubectl -n monitoring get pvc                 # 10Gi Bound em rook-ceph-block-monitoring

# todo job de coleta: 1 = todos os alvos no ar
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'sum by (job) (up) / count by (job) (up)'
```

A imagem do Prometheus não tem `wget`/`curl`; `promtool query instant` é o jeito de consultar por dentro.
Primeiro resultado neste cluster: `apiserver`, `coredns`, `kubelet`, `kube-state-metrics`, `node-exporter`,
`kps-prometheus`, `kps-operator`, `kps-alertmanager`, `nats/nats` — todos `1`.

## 4. O que é coletado

| Origem | Como | Situação |
| --- | --- | --- |
| Nós (CPU, memória, disco, rede) | node-exporter | rodando |
| Objetos do Kubernetes (pods, reinícios, Pending, PVCs) | kube-state-metrics, kubelet/cAdvisor | rodando |
| CoreDNS | ServiceMonitor do chart | rodando (uma queda como a de 5 de nov agora aparece aqui) |
| NATS (3 servidores) | PodMonitor do chart do NATS (`promExporter.podMonitor.enabled`) | rodando — `k8s/_storage/nats/README.md` §17.2 |
| Postgres `pg-main` + pooler | `k8s/_storage/pg-pool/pg-podmonitor.yaml` | a aplicar — `pg-pool/README.md` §18 |
| Ceph | Rook: `monitoring.enabled: true` no CephCluster (cria um ServiceMonitor para o mgr) | a fazer |
| Kong | plugin Prometheus do Kong + `serviceMonitor.enabled` no release `kong-ingress` | a fazer (atualização do Kong pelo Helm, com `helm diff` antes) |

A NetworkPolicy do namespace do NATS já deixa o `monitoring` alcançar as portas 7777/8222. Qualquer outro
namespace com uma política de deny por padrão precisa da mesma permissão para o Prometheus.

## 5. Vendo os dados

### 5.1 No Grafana (`grafana-prod`, ${GRAFANA_HOST})

1. **Organização Ops:** Administration → General → Organizations → New org `Ops`; troque para ela
   (menu do avatar). Os dashboards públicos de IoT ficam na organização original.
2. **Fonte de dados** (na Ops): Connections → Data sources → Add → Prometheus, URL
   `http://kps-prometheus.monitoring.svc:9090` → Save & test.
3. **Dashboards** (Dashboards → New → Import, por ID): `1860` Node Exporter Full, `2279`
   NATS Server, `15757` Kubernetes views, `20417` CloudNativePG (depois do PodMonitor do Postgres).

Se o "Save & test" não conectar, procure uma NetworkPolicy em `prod-monitoring` ou `monitoring` bloqueando
egress/ingress.

### 5.2 A própria página do Prometheus (olhada rápida, sem Grafana)

```bash
kubectl -n monitoring port-forward svc/kps-prometheus 9090:9090          # no ${ADMIN_HOST}
ssh -L 9090:127.0.0.1:9090 ${ADMIN_USER}@${ADMIN_HOST_IP}                    # no notebook
# abra http://localhost:9090 → Status → Targets, ou consulte nats_varz_connections
```

### 5.3 Alertas no Grafana

Na organização Ops do `grafana-prod`: Connections → Data sources → Add → **Alertmanager**, implementação
*Prometheus*, URL `http://kps-alertmanager.monitoring.svc:9093`. Alerting → Alert rules / Silences então
mostram os alertas do Alertmanager e permitem silenciar um durante uma manutenção. Não crie também regras de
alerta gerenciadas pelo Grafana: um caminho só (regras do Prometheus → Alertmanager) mantém toda notificação
em um lugar.

## 6. Alertas: quem é avisado

As regras do chart (nó fora, disco enchendo, pod em crash loop, PVC quase cheio, …) disparam no Alertmanager,
mas até um **receiver** ser configurado ninguém fica sabendo (o §13 do `verify-kps.sh` avisa). Um caminho de
alertas para tudo: as regras do cluster e, quando o zc8 rodar aqui com `monitoring.rules: true`, as 11 do
próprio zc8 (`deploy/helm/zc8/files/rules.yml`) passam por este mesmo Alertmanager. O Grafana só os mostra
(§5.3); não envia os seus.

Um receiver é um canal: `email_configs` (SMTP), `msteamsv2_configs` (Teams), `telegram_configs`,
`webhook_configs` (qualquer endpoint HTTP), Slack, Discord.

**Este cluster: e-mail para ${ALERT_EMAIL_TO}**, enviado pela caixa que o Grafana (`grafana-prod`,
prod-monitoring) já usa: `${SMTP_USER}` em `smtp.office365.com:587` (STARTTLS + login;
`values-kps.yaml`, `alertmanager.config`). O Microsoft 365 exige From = essa caixa. Mais pessoas: mais
linhas `to:`.

**A senha nunca vai para o arquivo nem para o terminal.** O Alertmanager só monta Secrets do próprio
namespace, então copie a única chave do Secret do Grafana para `monitoring/alertmanager-smtp`, por pipe,
nunca exibida:

```bash
kubectl -n prod-monitoring get secret | grep -i grafana          # o Secret com SMTP_USER / SMTP_PASSWORD
GS=<nome-desse-secret>
kubectl -n prod-monitoring get secret "$GS" -o jsonpath='{.data.SMTP_PASSWORD}' | base64 -d \
  | kubectl -n monitoring create secret generic alertmanager-smtp --from-file=password=/dev/stdin
kubectl -n monitoring get secret alertmanager-smtp -o jsonpath='{.data.password}' | wc -c   # > 0, não exibido
```

Quando a senha da caixa for trocada, os dois Secrets mudam: refaça a cópia depois de
`kubectl -n monitoring delete secret alertmanager-smtp`. O Alertmanager relê o arquivo a cada envio.

Aplique e teste:

```bash
helm upgrade kps prometheus-community/kube-prometheus-stack -n monitoring --version 92.21.2 -f <(curl -fsSL "$DOCS/files/kubernetes/monitoring/values-kps.yaml" | envsubst "$SITE_VARS")
kubectl -n monitoring rollout status sts/alertmanager-kps-alertmanager      # reinicia uma vez para montar o Secret
kubectl -n monitoring exec alertmanager-kps-alertmanager-0 -c alertmanager -- \
  amtool --alertmanager.url=http://localhost:9093 config routes          # null (Watchdog), email
kubectl -n monitoring exec alertmanager-kps-alertmanager-0 -c alertmanager -- \
  amtool --alertmanager.url=http://localhost:9093 alert add ZC8TestAlert severity=warning namespace=monitoring \
  --annotation='summary="test from ${ADMIN_HOST}"'                               # e-mail em ~1 min; "resolved" ~5 min depois
kubectl -n monitoring logs alertmanager-kps-alertmanager-0 -c alertmanager --since=5m | grep -i -E 'notify|error'
bash verify-kps.sh | sed -n '/=== 13/,/=== 14/p'                          # OK receivers: email
```

Se não chegar:

| Linha de log | Causa | Solução |
| --- | --- | --- |
| `open /etc/alertmanager/secrets/...: no such file` | Secret ausente ou `alertmanagerSpec.secrets` não aplicado | crie o Secret, `helm upgrade` de novo |
| `535 5.7.139 Authentication unsuccessful` | senha errada, ou SMTP AUTH desabilitado para a caixa | confira se o Grafana ainda envia; a TI reabilita o SMTP AUTH em ${SMTP_USER} |
| `554 5.2.252 SendAsDenied` | o `smtp_from` não é a caixa | mantenha From = ${SMTP_USER} |
| `dial tcp ...:587: i/o timeout` | saída na 587 bloqueada a partir do nó | a mesma saída do pod do Grafana: compare nós / network policies |

**Sem senha (alternativa): direct send do Microsoft 365.** Para o MX do tenant (`dig MX ${DOMAIN}`, ex.
`<tenant>.mail.protection.outlook.com:25`, sem login), só para destinatários @${DOMAIN}, a partir de um IP de
saída listado no SPF de ${DOMAIN} (`dig TXT ${DOMAIN}`), com a porta 25 de saída aberta. Substitua as quatro
linhas `smtp_smarthost`/`smtp_auth_*` por `smtp_smarthost: <esse MX>:25` e remova o
`alertmanagerSpec.secrets`.

**O e-mail do próprio zc8 é separado**: convites, notificações do app Alertas e entregas de relatórios são
enviados pela apps/api com as configurações de e-mail da plataforma (/admin > Configurações > E-mail:
`mail.host`, `mail.user`, `mail.password`, `mail.from`, D61), que podem apontar para a mesma caixa. Os alertas
do cluster ficam no Alertmanager de propósito: precisam chegar quando o próprio zc8 está fora do ar.

Ainda a escrever: regras para a cadeia de backup (job de backup do NATS falhou, nenhum backup base do Postgres
em 26 h).

## 7. Atualizações

```bash
helm repo update
helm search repo prometheus-community/kube-prometheus-stack --versions | head -3
# leia o UPGRADE.md do chart para cada versão maior atravessada
helm diff upgrade kps prometheus-community/kube-prometheus-stack -n monitoring \
  --version <nova> -f values-kps.yaml
helm upgrade kps prometheus-community/kube-prometheus-stack -n monitoring \
  --version <nova> -f values-kps.yaml --wait --timeout 10m
```

Atualize o `--version` neste README e no cabeçalho do `values-kps.yaml` no mesmo commit. As métricas
sobrevivem às atualizações (o volume fica).

## 8. Solução de problemas

| Sintoma | Causa | Solução |
| --- | --- | --- |
| `prometheus-kps-prometheus-0` Pending, PVC Pending "waiting for pod to be scheduled" | nenhum nó com a CPU/memória pedidas ("1 Insufficient cpu, 3 Insufficient memory") — o PVC espera o pod (`WaitForFirstConsumer`) | reduza o request (aqui CPU 200m → 100m), `helm diff`, `helm upgrade` |
| `exec: "wget": executable file not found` | a imagem do Prometheus não tem wget | `promtool query instant http://localhost:9090 '<consulta>'` |
| `up{namespace="nats"}` vazio | ainda sem PodMonitor, ou uma NetworkPolicy bloqueia a 7777 | `nats/README.md` §17.2, §10 |
| Faltam os alvos de um namespace | os rótulos do PodMonitor/ServiceMonitor não batem com os pods | `kubectl get pods --show-labels`; corrija o seletor |
| O `helm upgrade` de outro chart falha: no matches for kind `PodMonitor`/`ServiceMonitor` | esta stack não está instalada (faltam as CRDs) | instale-a antes, ou desligue o monitor daquele chart |
| Worker-4 fora: Prometheus Pending em outro lugar | workers 1–3 quase totalmente reservados (memória) | libere capacidade, ou aceite uma lacuna; as métricas no volume Ceph são mantidas |

## 9. Outra instância: nuvem ou um cluster novo

Mesmo chart e values; troque a StorageClass em `storageSpec` (sem Ceph, dispense o `00-monitoring-storage.yaml`),
substitua as afinidades de worker pelos nós daquele cluster e religue `kubeEtcd`/`kubeScheduler`/
`kubeControllerManager`/`kubeProxy` onde forem alcançáveis (ou desligados no Kubernetes gerenciado, onde o
provedor os roda). Um Prometheus gerenciado (ex. Amazon Managed Service for Prometheus, Grafana Cloud) também
funciona — mantenha os PodMonitors/ServiceMonitors para que os mesmos alvos sejam coletados.

## 10. Índice de arquivos

| Arquivo | Para quê |
| --- | --- |
| `00-monitoring-storage.yaml` | Pool Ceph `monitoring-pool` (tamanho 2, cota de 12Gi) + StorageClass `rook-ceph-block-monitoring` |
| `check-cluster.sh` | Verificação somente leitura antes de instalar (nós, driver RBD, espaço no Ceph, pools, monitoramento existente, reservas por worker) |
| `verify-kps.sh` | Revisão somente leitura do release em execução contra estes arquivos (§3) |
| `values-kps.yaml` | Values do Helm para o release `kps` (chart 92.21.2) |
