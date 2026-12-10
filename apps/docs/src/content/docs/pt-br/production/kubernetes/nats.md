---
title: "NATS + JetStream"
description: "O runbook do NATS: armazenamento, bootstrap da autenticação, TLS, instalação com Helm, acesso público pelo Kong, streams, network policy, backups, atualizações."
---

:::tip[Arquivos desta página]
Servidos em `$DOCS/files/kubernetes/nats/` ([todos os arquivos](/docs/pt-br/reference/files/)). Carregue seus [valores do site](/docs/pt-br/production/kubernetes/site-values/) uma vez; `zc8_fetch kubernetes/nats` baixa esta pasta com eles preenchidos, e as linhas `kubectl apply -f` abaixo já apontam para os arquivos servidos.
:::

Tutorial e runbook do cluster `nats` que carrega a entrada de dispositivos do zc8, os dashboards ao vivo, os
comandos e os buffers do JetStream. Mesmo padrão de armazenamento e backup do runbook do PostgreSQL `pg-main`
(`../pg-pool/README.md`). Todo valor abaixo é o que está em uso neste cluster.

**Situação (nov 2026):** instalado no cluster de ${DOMAIN} — chart `nats-2.15.2`, revisão 4 do Helm; streams,
network policy, backup noturno, cópia externa, métricas e o health check diário, tudo rodando. Ainda não
publicados: os serviços do zc8 (callout `nats-auth`, parser, dispatcher, outputs, api) e o DNS público de
`${ZC8_HOST}`.

**Onde ficam as coisas** (no `${ADMIN_HOST}`, a máquina de administração e de backup):

| Caminho | Conteúdo |
| --- | --- |
| `k8s/_storage/nats/` | este kit (manifestos, values, scripts) — no Git |
| `k8s/_storage/nats/.nsc/`, `out/` | chaves do NATS e credenciais de serviço — **nunca no Git** |
| `k8s/_storage/nats/backups/` | cópias de `.nsc` + `out` criptografadas com age — nunca no Git |
| `k8s/_storage/offsite/` | cópia Garage → SharePoint (`../offsite/README.md`) |
| `k8s/_storage/logs/` | logs dos jobs diários (`../README.md`) |
| `k8s/_monitoring/` | Prometheus (`../../_monitoring/README.md`) |

`k8s/` = `${K8S_DIR}`.

## Conteúdo

1. [Arquitetura](#1-arquitetura)
2. [Pré-requisitos e verificações](#2-pré-requisitos-e-verificações)
3. [Armazenamento: pool Ceph e StorageClass](#3-armazenamento-pool-ceph-e-storageclass)
4. [Bootstrap da autenticação: operador, contas, chaves por papel](#4-bootstrap-da-autenticação)
5. [Segredos no Kubernetes](#5-segredos-no-kubernetes)
6. [TLS](#6-tls)
7. [Instalar o NATS com Helm](#7-instalar-o-nats-com-helm)
8. [Acesso público pelo Kong](#8-acesso-público-pelo-kong)
9. [Streams e KV](#9-streams-e-kv)
10. [NetworkPolicy](#10-networkpolicy)
11. [Verificação e teste de failover](#11-verificação-e-teste-de-failover)
12. [Backups no Garage](#12-backups-no-garage)
13. [Conectando clientes](#13-conectando-clientes)
14. [Atualizações](#14-atualizações)
15. [Aumentando os volumes](#15-aumentando-os-volumes)
16. [Inquilinos, revogação e troca de chaves](#16-inquilinos-revogação-e-troca-de-chaves)
17. [Health check e métricas](#17-health-check-e-métricas)
18. [Solução de problemas e lições aprendidas](#18-solução-de-problemas-e-lições-aprendidas)
19. [Outra instância: nuvem (zc8.io) ou um cluster novo](#19-outra-instância-nuvem-zc8io-ou-um-cluster-novo)
20. [Índice de arquivos](#20-índice-de-arquivos)

---

## 1. Arquitetura

| Componente | Roda em | Para quê |
| --- | --- | --- |
| NATS 2.15.2 (chart `nats-2.15.2`) | Kubernetes, `nats`, um servidor por worker | Mensageria core + JetStream (R3) |
| nats-box | Kubernetes, `nats` | Shell de operação (contextos admin + sys) |
| Pool Ceph `nats-pool` (tamanho 2, cota de 16Gi) | Rook-Ceph | Volumes do JetStream |
| Certificado público `*.${DOMAIN}` | Secret `nats-public-tls` (renovado à mão todo ano) | TLS na porta de clientes 4222, de ponta a ponta |
| CA `nats-ca` do cert-manager | Kubernetes, `nats` | Certificado interno: TLS mútuo entre servidores + clientes dentro do cluster em `nats.nats.svc` |
| Kong (release do Helm `kong-ingress`, Gateway API) | Kubernetes, `kong-ingress` | `wss://${ZC8_HOST}/nats` no listener https dele; TLS passthrough de `${ZC8_HOST}:4222` |
| `nats-auth` (auth callout, serviço do zc8) | Kubernetes, `zc8`, 2 réplicas | Faz o login de dispositivos, usuários e dashboards públicos |
| Bucket `nats-backups` do Garage | `${ADMIN_HOST}` | Backup noturno do GAPS + configurações dos streams (23:30) |
| SharePoint `${OFFSITE_FOLDER}` | Microsoft 365 | Cópia externa criptografada do Garage + chaves do `nsc` (00:00) |
| Prometheus (`kube-prometheus-stack`) | Kubernetes, `monitoring` | Coleta o exportador do NATS (PodMonitor), 7 dias de métricas |

**Acesso** — a origem da instância do zc8 é `${ZC8_HOST}` (mais os hosts de white label); o NATS é um caminho
nela, nunca um nome público separado:

```
Navegadores + dispositivos (padrão) ─wss://${ZC8_HOST}/nats──▶ Kong :443  listener https, HTTPRoute /nats ─▶ NATS :4223
Dispositivos (direto, opcional)     ─tls://${ZC8_HOST}:4222──▶ Kong :4222 TLSRoute, Passthrough ─────────▶ NATS :4222 (*.${DOMAIN})
Site                                ─https://${ZC8_HOST}/───▶ Kong :443  as rotas do seu app web
Serviços dentro do cluster          ─tls://nats.nats.svc:4222 (nome do Service, certificado interno, sem passar pelo Kong)─▶ NATS :4222
NATS ◀── TLS mútuo, nats-ca interna ──▶ NATS                                                        (rotas :6222)
```

Toda instância segue o mesmo contrato: `https://<host>/` web, `/api` API, `wss://<host>/nats` NATS.
Dispositivos e clientes web recebem essas URLs da configuração/provisionamento, nunca fixas no código.

**Fluxo de dados e subjects** (os IDs são UUIDv7 como 32 caracteres hex, sem hífens):

```
ESP32 ──publicação simples──▶ ingest.{org}.{device}           INGEST (guardado, 48h)  dispositivo: só aqui
adaptadores (MQTT/HTTP/gRPC/upload) ─publicação+ack─▶ ingest.… garantido antes de confirmarem para cima
INGEST ──consumidor durável "parser"──▶ parser
parser ─JS────▶ telemetry.data.{org}.{team}.{device}          DATA  (decodificado, 72h)
       ─core──▶ rt.{org}.{team}.{vis}.{device}                dashboards ao vivo, vis = t|o|p
       ─core──▶ pub.{dashboard}.{widget}                      dashboards públicos
API ───JS────▶ commands.{org}.{device}                        COMMANDS (TTL por comando)
dispatcher ─request──▶ cmd.{org}.{device} ──reply──▶          o ESP32 confirma uma vez
```

**Contas** (modo operador, `nsc`): `SYS` (operação), `AUTH` (callout + sentinela), `APP` (todos os dados;
inquilinos isolados por `{org}` em todo subject).

**Quem recebe o quê** — garantido pelas chaves de assinatura com escopo no JWT da conta `APP`, então nem um
callout com defeito consegue ampliar:

| Papel | Login | Subscribe | Publish |
| --- | --- | --- | --- |
| device | sentinela + `zd1_{device}_{secret}` | `cmd.{org}.{device}` | `ingest.{org}.{device}`, uma resposta por comando |
| member | sentinela + JWT do Better Auth | `rt.{org}.{team}.>` por time, `rt.{org}.*.o.>`, `rt.{org}.*.p.>`, `rt.*.*.p.>` | nada |
| orgadmin | sentinela + JWT do Better Auth | `rt.{org}.>`, `rt.*.*.p.>` | nada |
| public | sentinela + `zp1_{shareToken}` | `pub.{dashboard}.>` | nada |
| serviços | um arquivo `.creds` próprio cada | por serviço (§4) | por serviço |

**Dimensionamento.** 3 volumes de JetStream de 5Gi em um pool de tamanho 2: no máximo 30GB de Ceph bruto. Com o
`pg-main` (42GB) o total é 72GB dos 120GB brutos, abaixo da linha de aviso de 70%. O próprio JetStream para em
4Gi por servidor (`max_file_store`) antes de um volume poder encher.

**Backups.** Os streams são buffers curtos por projeto (1h–72h); o histórico fica no InfluxDB3. O que precisa
sobreviver tem backup: GAPS + configurações dos streams toda noite no Garage (§12.2), as chaves do `nsc` no
${ADMIN_HOST} (§12.3), e os dois copiados para fora no SharePoint toda noite (§12.4).

---

## 2. Pré-requisitos e verificações

Ferramentas na máquina de administração (`${ADMIN_HOST}`): `kubectl`, `helm` com o plugin `helm-diff`, `jq`,
`openssl`, `nsc` ≥ 2.15, `age`, `rclone` ≥ 1.68 (do rclone.org, não o pacote da distribuição). A CLI `nats` só é
necessária para testes locais: no cluster, use a do nats-box. Já no cluster: Rook-Ceph, cert-manager, Kong,
Prometheus.

```bash
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status     # HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df         # bruto usado + 30GB < ~70%
kubectl -n cert-manager get pods                                         # Running
kubectl describe nodes -l '!node-role.kubernetes.io/control-plane' | grep -A6 'Allocated resources'
#   cada pod do NATS pede 100m de CPU / 512Mi de memória (limite 1Gi): os workers 1-3 precisam disso livre
kubectl -n kube-system get pods | grep -E 'calico|cilium'                # a NetworkPolicy precisa de um destes

# Kong (release do Helm kong-ingress): versão do chart, Gateway, versões da CRD TLSRoute
helm list -n kong-ingress
kubectl -n kong-ingress get gateway
kubectl get crd tlsroutes.gateway.networking.k8s.io \
  -o jsonpath='{.spec.versions[*].name} {.metadata.annotations.gateway\.networking\.k8s\.io/bundle-version}{"\n"}'
kubectl -n kube-system get ds nodelocaldns -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'   # NodeLocal DNSCache (Kubespray)
```

---

## 3. Armazenamento: pool Ceph e StorageClass

O JetStream guarda 3 cópias (R3), então o pool Ceph dele guarda só 2 — a mesma regra do `pg-pool`.

```bash
kubectl apply -f "$DOCS/files/kubernetes/nats/00-nats-storage.yaml"
kubectl -n rook-ceph get cephblockpool nats-pool      # PHASE: Ready
```

`ext4`, `Retain` e `WaitForFirstConsumer` pelos mesmos motivos do runbook do Postgres. A cota do pool (16Gi) é
um teto rígido: o Ceph recusa as escritas do NATS além dela em vez de encher o cluster. Para apagar um volume
retido do NATS, use o procedimento do runbook do Postgres com `rbd rm nats-pool/<image>`.

---

## 4. Bootstrap da autenticação

Rode **uma vez**, na máquina de administração (a mesma em que você roda o `kubectl` serve). O `nsc` é a CLI do
NATS para operadores, contas e usuários. Ele não faz parte do kubectl nem do chart, então instale-o antes; o
script para com estas mesmas instruções se ele faltar ou for mais velho que a 2.15:

```bash
curl -sSfL https://raw.githubusercontent.com/nats-io/nsc/main/install.sh | sh -s -- -t v2.15.0
export PATH="$HOME/.nsccli/bin:$PATH"      # e acrescente ao ~/.bashrc / ~/.zshrc como o instalador mostra
nsc --version                               # nsc version 2.15.0
sudo apt install -y jq                      # se faltar

./01-bootstrap-auth.sh          # cria ./.nsc (chaves) e ./out (creds + values)
```

As chaves são criadas nesta máquina de propósito, nunca dentro do cluster: quem tem `./.nsc` pode criar
qualquer conta ou usuário.

O que ele cria:

| Item | Detalhe |
| --- | --- |
| Operador `zc8` | exige chaves de assinatura; servidor de contas `tls://${ZC8_HOST}:4222` (para onde o `nsc push` envia as atualizações de conta, pelo Kong) |
| Limites da conta `APP` | 12GiB de disco, 1GiB de memória, 2GiB por stream, 50 streams, 1000 consumidores, 20000 conexões |
| Chaves com escopo `device`, `member`, `orgadmin`, `public` | permissões a partir das tags do usuário `org:`, `team:`, `device:`, `dash:` |
| Usuários de serviço | `parser`, `dispatcher`, `outputs`, `api`, `adapters`, `admin` (privilégio mínimo abaixo) |
| Callout | na `AUTH`, emite usuários na `APP`, requisições criptografadas (xkey) |

| Serviço | Subscribe | Publish |
| --- | --- | --- |
| parser | `_INBOX.>` | `telemetry.>`, `rt.>`, `pub.>`, `evt.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `$JS.ACK.INGEST.>`, `svc.parser.>`, `$JS.API.>` |
| dispatcher | `evt.>`, `_INBOX.>` | `cmd.>`, `$JS.ACK.COMMANDS.>`, `svc.dispatcher.>`, `$JS.API.>` |
| outputs | `_INBOX.>` | `$JS.ACK.DATA.>`, `svc.outputs.>`, `$JS.API.>` |
| api | `_INBOX.>` | `commands.>`, `$KV.LAST.>`, `$KV.GAPS.>`, `svc.api.>`, `$JS.API.>` |
| adapters | `_INBOX.>` | `ingest.>`, `svc.adapters.>` (entradas MQTT/HTTP/gRPC e o upload do cartão SD; sem gerenciar streams) |

O `out/values-auth.yaml` contém só JWTs (públicos, pode ir para o Git). **Todo o resto em `out/` e todo o
`./.nsc` é secreto**: carregue-o (§5), faça backup (§12.3), nunca o commite.

---

## 5. Segredos no Kubernetes

```bash
kubectl create namespace nats
kubectl label namespace nats istio-injection=disabled istio.io/dataplane-mode=none   # nunca na malha (§18)
kubectl -n nats create secret generic nats-admin-creds --from-file=nats.creds=out/admin.creds
kubectl -n nats create secret generic nats-sys-creds   --from-file=nats.creds=out/sys.creds

kubectl create namespace zc8 --dry-run=client -o yaml | kubectl apply -f -
for s in parser dispatcher outputs api; do
  kubectl -n zc8 create secret generic nats-$s-creds --from-file=nats.creds=out/$s.creds
done

# O auth callout (serviço nats-auth)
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

O `out/sentinel.creds` **não** é secreto (sozinho não concede nada): ele vai junto com o app web e o firmware do ESP32.

Os clientes dentro do cluster verificam o NATS com a CA interna. Depois que o §6.1 a criar, copie-a para cada
namespace cliente (uma CA de 10 anos, então isso raramente se repete):

```bash
kubectl -n nats get secret nats-ca -o jsonpath='{.data.ca\.crt}' | base64 -d > nats-ca.crt
for ns in zc8 campus-apps; do      # todo namespace cujos pods se conectam ao NATS
  kubectl -n "$ns" create configmap nats-ca --from-file=ca.crt=nats-ca.crt --dry-run=client -o yaml | kubectl apply -f -
done
```

Teste a partir de qualquer namespace cliente, sem usuário NATS (prova DNS, TLS e a CA; só o login é recusado):

```bash
kubectl -n campus-apps run nats-test --rm -i --restart=Never --image=natsio/nats-box:0.20.1 \
  --overrides='{"spec":{"volumes":[{"name":"ca","configMap":{"name":"nats-ca"}}],"containers":[{"name":"nats-test","image":"natsio/nats-box:0.20.1","command":["sh","-c","nats --server tls://nats.nats.svc:4222 --tlsca /ca/ca.crt --tlsfirst rtt 2>&1; true"],"volumeMounts":[{"name":"ca","mountPath":"/ca"}]}]}}'
#   "Authorization Violation" = aprovado (TLS e CA certos, nenhum usuário informado)
#   "x509: certificate signed by unknown authority" = CA errada no ConfigMap
```

**Um usuário NATS por aplicação.** Cada app recebe o próprio usuário de privilégio mínimo, nunca o `admin` nem o
de outro serviço. Exemplo: dados ao vivo somente leitura para os apps em `campus-apps` (sem `nsc push` —
os usuários não ficam no servidor):

```bash
n() { nsc --config-dir .nsc/config --data-dir .nsc/stores --keystore-dir .nsc/keys "$@"; }
APP_SK=$(n describe account APP --json | jq -r '.nats.signing_keys[] | select(type=="string")')
n add user --account APP --name apps -K "$APP_SK" --allow-sub 'rt.>,_INBOX.>' --deny-pub '>'
n generate creds --account APP --name apps > out/apps.creds
kubectl -n campus-apps create secret generic nats-apps-creds \
  --from-file=nats.creds=out/apps.creds
```

**Istio nos namespaces clientes.** O Istio deste cluster é instalado por revisão (`istiod-1-28-0`, sem revisão
padrão), então só o rótulo `istio.io/rev=1-28-0` injeta sidecars; `istio-injection=enabled` não faz nada (é por
isso que o `campus-apps` não tem sidecars). Se um app receber um sidecar, o NATS continua funcionando — TLS
primeiro significa que o cliente fala primeiro, então o sidecar o deixa passar como TCP simples; se não, acrescente
a anotação de pod `traffic.sidecar.istio.io/excludeOutboundPorts: "4222"`.

O certificado `*.${DOMAIN}` para os dispositivos é carregado no §6.2.

---

## 6. TLS

Dois certificados independentes:

| Onde | Certificado | Quem o verifica | Renovação |
| --- | --- | --- | --- |
| Porta de clientes 4222, nome `${ZC8_HOST}` | público `*.${DOMAIN}` (Secret `nats-public-tls`) | dispositivos (passthrough do Kong) — raízes públicas normais | à mão, todo ano (§6.2) |
| Porta de clientes 4222, nome `nats.nats.svc` | interno `nats-server-tls` | serviços dentro do cluster, nats-box, job de backup — confiando na `nats-ca` | cert-manager, automática |
| `wss://<host>/nats` (443) | o próprio certificado `https` do Kong (o `*.${DOMAIN}` dos seus sites) | navegadores e dispositivos | junto com os seus outros sites |
| Rotas 6222 | interno `nats-server-tls` | só os outros servidores NATS (TLS mútuo) | cert-manager, automática |

O NATS escolhe o certificado na porta 4222 pelo nome que o cliente pede (TLS SNI). Um cliente que não envia nome
recebe o público. Testado: cada nome recebe o seu certificado, um cliente confiando na CA errada é recusado, e um
certificado renovado é servido depois do sinal do reloader sem reiniciar.

Os dois são recarregados no lugar: o sidecar reloader do chart vê os arquivos do Secret mudarem e o NATS pega o
novo certificado sem reiniciar.

### 6.1 CA interna para as rotas

```bash
curl -fsSL "$DOCS/files/kubernetes/nats/02-tls.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
kubectl -n nats get certificate          # nats-ca e nats-server-tls READY: True
```

Um servidor cujo certificado não encadeia na `nats-ca` é recusado ("certificate signed by unknown authority") e
nunca entra no cluster.

### 6.2 Certificado público (instale agora, renove todo ano)

A porta de clientes do NATS apresenta o mesmo certificado `*.${DOMAIN}` dos seus sites. Pegue o atual do Secret que
o Kong já usa no listener `https` dele:

```bash
kubectl -n kong-ingress get gateway kic-gateway-api \
  -o jsonpath='{range .spec.listeners[*]}{.name}{" "}{.tls.certificateRefs[*].name}{"\n"}{end}'
kubectl -n kong-ingress get secret <https-secret> -o jsonpath='{.data.tls\.crt}' | base64 -d > fullchain.pem
kubectl -n kong-ingress get secret <https-secret> -o jsonpath='{.data.tls\.key}' | base64 -d > privkey.pem

./renew-public-cert.sh fullchain.pem privkey.pem
shred -u privkey.pem
# enquanto ${ZC8_HOST}:4222 não for alcançável de onde você está, verifique pelo IP do Kong:
openssl s_client -connect ${INGRESS_LB_IP}:4222 -servername ${ZC8_HOST} </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -enddate
```

O script confere se o certificado cobre `${ZC8_HOST}` e corresponde à chave, avisa se o intermediário faltar (o
ESP32 só confia em certificados raiz), escreve `nats/nats-public-tls` e espera o NATS servi-lo. **Renove-o junto
com os seus sites** (o atual vence em 27 de dez de 2026); o health check diário avisa 30 dias antes. O caminho
`wss://` não precisa de nada aqui: ele usa o certificado do Kong, renovado com os seus sites.

---

## 7. Instalar o NATS com Helm

```bash
helm repo add nats https://nats-io.github.io/k8s/helm/charts/
helm repo update

# Revise antes a configuração gerada (olhe o nats.conf):
helm template nats nats/nats -n nats --version 2.15.2 \
  -f values-nats.yaml -f out/values-auth.yaml | less

helm upgrade --install nats nats/nats -n nats --version 2.15.2 \
  -f values-nats.yaml -f out/values-auth.yaml
kubectl -n nats rollout status statefulset/nats
kubectl -n nats get pods -o wide        # nats-0/1/2 em três workers diferentes
kubectl -n nats get pvc                 # 3 × Bound em rook-ceph-block-nats
```

Nada no `values-nats.yaml` precisa ser preenchido; todo valor é definitivo para este cluster. Para aplicar um
arquivo de values alterado ao cluster em execução, visualize com `helm diff upgrade` (mesmos argumentos), depois
rode o mesmo `helm upgrade`: ele reinicia um servidor por vez.

`promExporter.podMonitor.enabled: true` cria um PodMonitor, que precisa das CRDs do Prometheus Operator: instale
o `_monitoring` antes, ou coloque `false` em um cluster sem ele.

O que os values fazem, em resumo: chart e imagem fixados; porta de clientes com TLS primeiro, com o certificado
público, e rotas mTLS na CA interna; JetStream em `rook-ceph-block-nats` limitado a 4Gi; resolver de contas no
mesmo volume; WebSocket na 4223 (sem lista de origens: os logins são tokens, e os hosts de white label não exigem
mudança no NATS); pings do servidor a cada 30s (detecta dispositivos mortos e NATs derrubados em cerca de um
minuto); um pod por worker; disruption budget; desligamento em lame duck; sem limite de CPU e `GOMEMLIMIT` em 90%
da memória; exportador Prometheus na 7777; timeouts do Kong de 3 minutos no Service `nats` (os 60s padrão do Kong
cortariam conexões ociosas).

### 7.1 Nome dentro do cluster: o Service, nunca uma reescrita de DNS

Os clientes dentro do cluster se conectam ao Service do Kubernetes, `tls://nats.nats.svc:4222`, e o NATS
responde a esse nome com o certificado interno. Nomes públicos (`*.${DOMAIN}`) são para dispositivos e
navegadores de fora; nunca os faça resolver dentro do cluster com reescritas do CoreDNS ou do NodeLocal DNS. Uma
versão anterior deste kit fazia isso; em 5 de nov de 2026, enquanto essa reescrita era removida, o CoreDNS foi
encontrado em crash loop porque a configuração dele tinha ganhado uma linha `bind 169.254.25.10` (o que a
acrescentou ainda não foi identificado — §18, §7.2 passo 13).

Depois de qualquer execução do Kubespray, confira se a configuração do CoreDNS não tem linha `bind` e se o
CoreDNS está no ar (o job `coredns` do Prometheus também mostra):

```bash
kubectl -n kube-system get cm coredns -o jsonpath='{.data.Corefile}' | grep -nE 'bind|rewrite'   # nada
kubectl -n kube-system get pods -l k8s-app=kube-dns                                               # 1/1 Running
```

### 7.2 Registro da migração (5–6 de nov de 2026)

Como o cluster em execução passou da primeira versão deste kit (um certificado na 4222, `${NATS_HOST}` em todo
lugar, uma reescrita de DNS) para esta. Mantido como referência; uma instalação nova não precisa disso.

| # | Passo | Resultado / nota |
| --- | --- | --- |
| 1 | `kubectl apply -f 02-tls.yaml` (o certificado interno ganha os nomes do Service) | SANs `nats`, `nats.nats.svc`, … confirmados |
| 2–3 | `helm diff` / `helm upgrade` (dois certificados na 4222 por SNI) | revisão 3 |
| 4 | `nats --context sys server list` a partir do nats-box | primeiro falhou: CoreDNS em crash loop (§18), corrigido, depois 3 servidores |
| 5 | Certificados via `port-forward svc/nats` + openssl | `${ZC8_HOST}` → `*.${DOMAIN}` (Thawte); `nats.nats.svc` → `zc8-nats-ca`. O Kong não pode ser usado para isso antes do passo 9 |
| 6 | ConfigMap `nats-ca` em `zc8` e `campus-apps` | pod de teste: "Authorization Violation" = TLS OK |
| 7 | Job de backup | falhou com "stream not found" até o §9 criar o `KV_GAPS`; certo depois |
| 8 | Remoção da reescrita de DNS | já tinha sumido depois da correção do CoreDNS |
| 9–10 | Listener do Kong (`04-kong-gateway-update.sh`) e rotas | `nats-tcp` em `${ZC8_HOST}`, `nats-wss` removido; rotas Accepted/Programmed |
| 11 | De ponta a ponta pelo IP do Kong | wss `101`, site `404` (ainda sem site em ${ZC8_HOST}), 4222 `*.${DOMAIN}` |
| 12 | `nsc edit operator --account-jwt-server-url tls://${ZC8_HOST}:4222` | feito |
| 13 | Configurações de DNS do inventário do Kubespray | a conferir (e descobrir o que acrescentou a linha `bind` do CoreDNS) |
| — | Depois os streams do §9, backups do §12, network policy do §10, PodMonitor (revisão 4), health check do §17 | tudo OK |

Fora do cluster (equipe de rede): DNS público **`${ZC8_HOST}` → Kong**; NAT para TCP 4222 só se o caminho
opcional de TCP bruto for oferecido. `${NATS_HOST}` não precisa de registro DNS algum.

---

## 8. Acesso público pelo Kong

O Kong deste cluster é o release do Helm **`kong-ingress`** (chart `kong/ingress` 0.12.0: Kong 3.6 + Kong
Ingress Controller 3.1, Gateway `kong-ingress/kic-gateway-api`, Service do proxy `kong-ingress-gateway-proxy` em
`${INGRESS_LB_IP}`). As CRDs da Gateway API são a v1.1.0 experimental, então a TLSRoute é `v1alpha2`.

```
wss://${ZC8_HOST}/nats  listener https (existente)  ─▶ HTTPRoute kong-ingress/nats-ws, PathPrefix /nats ─▶ nats:4223
${ZC8_HOST}:4222        listener nats-tcp, TLS Passthrough ─▶ TLSRoute nats/nats ─▶ nats:4222
```

A rota `/nats` se liga ao seu listener `https` existente e ao certificado dele, então todo host roteado para o
Kong (`${ZC8_HOST}`, `iot.${DOMAIN}`, `apps.${DOMAIN}`, …) alcança o NATS na própria origem. Acrescentar um
host de white label = uma linha no `04-kong-routes.yaml`; o NATS nunca muda.

**Por que passthrough na 4222:** as rotas TCP do Kong só conseguem terminar o TLS encaminhando TCP simples ao
backend. Com passthrough, as chaves dos dispositivos e os tokens de sessão ficam criptografados até o NATS.
Funciona porque a porta de clientes é TLS primeiro: os primeiros bytes são um ClientHello TLS levando
`${ZC8_HOST}` como SNI, que o Kong lê para rotear.

**Por que o wss é o padrão também para os dispositivos:** a porta 443 passa por qualquer firewall, não precisa de
registro DNS nem regra de NAT extra, e funciona igual pela Cloudflare no zc8.io. O custo é ~1% de enquadramento.
O Kong termina o TLS dele; a porta WebSocket do NATS aceita conexões só do namespace do Kong (§10). Login e
permissões são idênticos nos dois transportes.

Tudo o que precisa ser verdade para `wss://${ZC8_HOST}/nats` e `${ZC8_HOST}:4222` funcionarem:

| # | Requisito | Feito por |
| --- | --- | --- |
| 1 | O Kong escuta streams TLS na 4222 | 8.1 (values do Helm) |
| 2 | O `kong-ingress-gateway-proxy` expõe a 4222 | 8.1 (mesmos values) |
| 3 | O controller lê TLSRoutes (`GatewayAlpha`) | 8.1 (mesmos values) |
| 4 | Listener `nats-tcp` do Gateway em `${ZC8_HOST}` Programmed | 8.2 |
| 5 | TLSRoute (v1alpha2) + HTTPRoute `/nats` Accepted | 8.3 |
| 6 | DNS público `${ZC8_HOST}` → Kong (como para os seus outros sites) | equipe de rede |
| 7 | *Só para o TCP bruto opcional:* o firewall/NAT encaminha a **TCP 4222** para `${INGRESS_LB_IP}` | equipe de rede |
| 8 | O NATS serve o certificado `*.${DOMAIN}` atual | §6.2 |

### 8.1 Values do Helm do Kong (atualização cuidadosa)

Mude só o listener de stream do Kong e um flag do controller; todo o resto do release fica como está. Fixe a
**mesma versão do chart** para que nada mais mude.

```bash
helm repo add kong https://charts.konghq.com && helm repo update

# Backup do que está definido hoje (guarde-o com este kit)
helm get values kong-ingress -n kong-ingress -o yaml > kong-ingress-values-before.yaml
cat kong-ingress-values-before.yaml
#   Se ele já tiver gateway.proxy.stream ou controller.ingressController.env.feature_gates,
#   copie essas entradas para o 04-kong-helm-values.yaml antes (listas substituem, não se fundem).

# Visualização: exatamente o que vai mudar (instale o plugin diff uma vez)
helm plugin install https://github.com/databus23/helm-diff
helm diff upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  -f kong-ingress-values-before.yaml -f 04-kong-helm-values.yaml
```

Diff esperado — só estes:

- Deployment `kong-ingress-gateway`: `KONG_STREAM_LISTEN` de `off` para `0.0.0.0:4222 ssl, [::]:4222 ssl`, mais
  uma porta de contêiner `stream-4222`;
- Service `kong-ingress-gateway-proxy`: uma porta nova `4222`;
- Deployment `kong-ingress-controller`: nova env `CONTROLLER_FEATURE_GATES=GatewayAlpha=true`.

Se o diff mostrar qualquer outra coisa, pare e confira antes de aplicar. Certificados regenerados para a API de
administração são possíveis em uma nova renderização e inofensivos; qualquer outra coisa merece uma segunda
olhada. Depois:

```bash
helm upgrade kong-ingress kong/ingress -n kong-ingress --version 0.12.0 \
  -f kong-ingress-values-before.yaml -f 04-kong-helm-values.yaml
kubectl -n kong-ingress rollout status deploy/kong-ingress-gateway
kubectl -n kong-ingress rollout status deploy/kong-ingress-controller
kubectl -n kong-ingress get svc kong-ingress-gateway-proxy        # PORT(S) agora incluem a 4222
```

O proxy do Kong tem uma réplica: a atualização inicia o pod novo antes de parar o antigo, então o tráfego dos seus
outros sites continua; ainda assim, prefira um momento tranquilo.

### 8.2 Listener do Gateway

```bash
./04-kong-gateway-update.sh
```

O script lê o seu Gateway, mostra o patch JSON exato e pergunta antes de aplicar. Ele é idempotente e funciona
nos dois formatos:

- **Gateway novo:** acrescenta o `nats-tcp` (4222, TLS Passthrough, `${ZC8_HOST}`);
- **o formato antigo** (`nats-tcp` em `${NATS_HOST}` + um listener `nats-wss`, como este cluster tinha até o
  §7.2): troca o hostname do `nats-tcp` para `${ZC8_HOST}` e remove o `nats-wss`. Cada mudança é protegida por um
  `test` de JSON patch no nome do listener, então ele nunca pode tocar em `http` ou `https`.

`PUBLIC_HOST=<nome> ./04-kong-gateway-update.sh` para o nome de outra instância.

Depois: `http True / https True / nats-tcp True`.

### 8.3 Rotas

```bash
kubectl apply -f 04-kong-routes.yaml                               # TLSRoute, HTTPRoute /nats, ReferenceGrant
kubectl -n nats get tlsroute nats \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
kubectl -n kong-ingress get httproute nats-ws \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
#   as duas Accepted=True e Programmed=True (o Kong não informa ResolvedRefs para TLSRoutes)
```

A HTTPRoute fica no `kong-ingress` para poder usar o listener `https` existente (que aceita rotas do próprio
namespace); o ReferenceGrant no `nats` permite que ela alcance o Service `nats`. Garanta que o seu app web nunca
use `/nats` para si.

### 8.4 Verificações

```bash
# Caminho WebSocket (funciona assim que ${ZC8_HOST} resolver para o Kong; 101 = upgrade aceito)
curl -s -o /dev/null -w '%{http_code}\n' --http1.1 --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://${ZC8_HOST}/nats
# o próprio site não é tocado
curl -s -o /dev/null -w '%{http_code}\n' --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} https://${ZC8_HOST}/
# TCP bruto opcional, pelo IP do Kong (o próprio certificado do NATS, servido pelo passthrough)
openssl s_client -connect ${INGRESS_LB_IP}:4222 -servername ${ZC8_HOST} </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -enddate
```

**Depois, quando o Kong passar para releases mais novos do Helm:** mantenha o `04-kong-helm-values.yaml` nos seus
values. Depois de atualizar as CRDs da Gateway API para a v1.5+ e o Kong para uma versão que leia a TLSRoute v1,
troque o `apiVersion` da TLSRoute para `gateway.networking.k8s.io/v1`; o Kong Operator (se você mudar para ele)
abre as portas de stream sozinho e torna o 8.1 desnecessário.

**Instância na nuvem (zc8.io) — mesmo contrato:** `wss://app.zc8.io/nats` passa pelo proxy da Cloudflare como o
site. A Cloudflare não carrega TCP bruto na 4222 (exceto o Spectrum, pago), então, se a nuvem oferecer isso, é um
nome **só-DNS** separado como `nats.zc8.io` apontando para um Network Load Balancer da AWS com TLS passthrough.

---

## 9. Streams e KV

```bash
kubectl -n nats exec -i deploy/nats-box -- sh -s < 03-streams.sh
```

| Nome | Subjects | Armazenamento | Retenção | Notas |
| --- | --- | --- | --- | --- |
| INGEST | `ingest.>` | arquivo R3 | 48h / 1GiB | toda entrada como chegou (substituiu o RAW, nov 2026); dedup 2m em `Nats-Msg-Id = {device}-{seq}` ou no ULID do envelope; S2; lido pelo consumidor durável `parser` |
| DATA | `telemetry.data.>` | arquivo R3 | 72h / 2GiB | S2, direct get para o backfill da API |
| COMMANDS | `commands.>` | arquivo R3 | 1h / 64MiB | TTL por mensagem (`Nats-TTL`), dedup 2m no id do comando |
| SVC | `svc.>` | memória R1 | 5m, o último por subject | heartbeats dos serviços |
| KV LAST | `{org}.{device}` | memória R3 | 128MiB | últimos valores, primeira pintura |
| KV GAPS | `{org}.{device}` | arquivo R3 | 64MiB | intervalos faltantes → backfill do ESP32 |

O `03-streams.sh` é a fonte da verdade: mude um stream com `nats stream edit`, depois atualize o script no mesmo
commit. Os serviços **se ligam** a esses streams e nunca os criam nem os reconfiguram.

---

## 10. NetworkPolicy

```bash
kubectl apply -f "$DOCS/files/kubernetes/nats/05-networkpolicy.yaml"
kubectl -n nats get networkpolicy
```

Deny por padrão, depois: 4222 aberta (TLS + autenticação a protegem; o passthrough do Kong e os serviços dentro do
cluster a usam), 4223 (`wss://…/nats`) **só a partir do `kong-ingress`**, 6222 só entre pods do NATS, 8222/7777 só
deste namespace e do `monitoring` (Prometheus).

Verifique logo depois de aplicar — os três caminhos que uma regra errada quebraria:

```bash
kubectl -n nats exec deploy/nats-box -- nats --context sys server list        # 3 servidores (4222 + 6222)
curl -s -o /dev/null -w '%{http_code}\n' --http1.1 --resolve ${ZC8_HOST}:443:${INGRESS_LB_IP} \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://${ZC8_HOST}/nats    # 101 (Kong → 4223)
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'up{namespace="nats"}'          # 3 × "=> 1" (7777)
```

Reversão: `kubectl delete -f 05-networkpolicy.yaml`.

---

## 11. Verificação e teste de failover

```bash
PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh                  # tudo OK, exit 0
kubectl -n nats exec deploy/nats-box -- nats --context sys server list    # 3 servidores, TLS
kubectl -n nats exec deploy/nats-box -- nats stream ls

# Failover: apague um servidor enquanto observa
kubectl -n nats delete pod nats-1
PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh                  # FAIL enquanto reinicia, depois OK

# Desempenho neste pool Ceph (decide entre Ceph e discos locais)
kubectl -n nats exec deploy/nats-box -- nats bench js pub sync perf.test \
  --replicas 3 --msgs 20000 --size 256 --create --purge
```

O que foi provado antes de este runbook ser escrito (cluster local de 3 nós com esta configuração exata, `test/`;
o HAProxy fez o papel do Kong no teste de passthrough/wss):

| Teste | Resultado |
| --- | --- |
| `test_grants.py`: todo papel do §1 — subjects permitidos e negados, recusas (segredo errado, dispositivo inativo, compartilhamento revogado, JWT expirado / de audiência errada, organização errada, anônimo), comandos via request-reply, "no responders" imediato para dispositivos offline, dedup e expiração de TTL de comandos, 2 réplicas do callout, callout que concede demais recusado | 39/39 |
| `test_public.py`: dispositivo por `wss://${ZC8_HOST}/nats` e por `tls://${ZC8_HOST}:4222` (publicação + ida e volta de comando em cada); navegador por wss; `/` continua sendo o site; o próprio certificado `*.${DOMAIN}` do NATS pelo passthrough; outros nomes SNI recusados | 7/7 |
| Servidor com certificado de outra CA tenta entrar | recusado, nunca vira rota |
| Certificado da porta 4222 por nome (SNI) | `${ZC8_HOST}` → público `*.${DOMAIN}`; `nats.nats.svc` → interno; sem nome → público; CA errada recusada |
| Certificado público substituído + sinal de reload (o que o reloader envia) | novo certificado servido pelo mesmo processo; o interno inalterado |
| `test_rolling.py`: reinício gradual dos 3 servidores (lame duck) sob escritas R3 contínuas | 5.780 confirmadas, 5.780 guardadas, 0 perdidas |
| Servidor morto + reiniciado | os streams continuam servindo; o servidor reiniciado alcança os outros |
| Backup + restauração do GAPS | dados e configuração R3 restaurados |
| Conta de inquilino acrescentada com `nsc push` | ativa em todos os servidores, sem reiniciar |
| Manifestos (`kubeconform`, incluindo as CRDs do Ceph, cert-manager e Gateway API v1) | 11/11 válidos; o patch do listener se aplica ao lado de um listener HTTPS existente |

---

## 12. Backups no Garage

```
NATS (cluster) ─CronJob nats-backup 23:30─▶ Garage nats-backups ─┐
Chaves do NATS (${ADMIN_HOST}) ─age, quando mudam─▶ _storage/nats/backups ─┼─ offsite-backup.sh 00:00 ─▶ SharePoint
Postgres (cluster) ─Barman, contínuo───────▶ Garage pg-backups ───┘
```

A cadeia completa, o agendamento e os caminhos de restauração estão em `../README.md` e `../offsite/README.md`.

### 12.1 Bucket no ${ADMIN_HOST}

O Garage roda no ${ADMIN_HOST} (`http://${ADMIN_HOST_IP}:3900`, o mesmo endpoint do `pg-backup-store` do Postgres):

```bash
alias garage="docker exec -ti garage /garage"
garage bucket create nats-backups
garage bucket set-quotas nats-backups --max-size 512MiB
garage key create nats-backup-key                     # anote o Key ID e a Secret key
garage bucket allow --read --write --owner nats-backups --key nats-backup-key
garage bucket info nats-backups                       # nats-backup-key listada com RWO
```

A capacidade do layout do Garage precisa cobrir o `pg-backups` (cota de 2GiB) + o `nats-backups` (512MiB).

### 12.2 Job noturno no cluster

```bash
kubectl -n nats create secret generic nats-backup-garage \
  --from-literal=ACCESS_KEY_ID=<id> --from-literal=SECRET_ACCESS_KEY=<secret>
curl -fsSL "$DOCS/files/kubernetes/nats/06-backup.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
kubectl -n nats create job --from=cronjob/nats-backup nats-backup-check   # teste agora
kubectl -n nats wait --for=condition=complete job/nats-backup-check --timeout=180s
kubectl -n nats logs job/nats-backup-check -c upload                     # linhas "Copied (new)"
kubectl -n nats delete job nats-backup-check
```

O job se conecta em `tls://nats.nats.svc:4222` com a CA interna. Todo dia às **23:30**: snapshot do KV GAPS, a
configuração de cada stream, informações da conta → `nats-backups/cluster/<timestamp>/`, 14 dias mantidos no
Garage (30 dias fora do local).

- Ele precisa dos streams (§9) antes: sem eles falha com `stream not found (10059)`.
  Para pausá-lo: `kubectl -n nats patch cronjob nats-backup -p '{"spec":{"suspend":true}}'`.
- O pod de um job que falhou é apagado rápido; para ler o log, recrie o job e rode
  `kubectl -n nats logs -l job-name=nats-backup-check -c snapshot` em poucos segundos.
- O aviso *"nats stream backup is deprecated, use nats backup stream"* é inofensivo: a imagem está fixada
  (nats-box 0.20.1), então o comando não pode sumir sozinho.
- "Config file rclone.conf not found" no log de upload é normal (configurado por env).

Restaurar o GAPS (a partir do nats-box, ou de qualquer máquina com as creds e a CA):

```bash
rclone copy garage:nats-backups/cluster/<timestamp>/KV_GAPS ./KV_GAPS
nats stream rm KV_GAPS          # só se existir e estiver quebrado
nats stream restore ./KV_GAPS
```

### 12.3 As chaves do nsc (o backup mais importante)

Sem o `.nsc` você não consegue acrescentar inquilinos, trocar chaves nem recuperar as contas. Os backups de
`.nsc` + `out` são criptografados com **age** para a sua chave pública e guardados em `backups/`. O
`offsite-backup.sh` cria um novo automaticamente toda noite **quando algo mudou** (ele calcula o hash dos
arquivos), então nenhum passo manual é necessário depois de mudanças no `nsc`. À mão:

```bash
cd k8s/_storage/nats
tar czf - .nsc out | age -r age13566dplgp8pmnjt252klw7g47r5xtd6uf07xt7nak3wjlxlx8gksem8an3 \
  > backups/zc8-nsc-$(date +%F).tar.gz.age
ls -l backups/                      # vários KB; algumas centenas de bytes significam que rodou na pasta errada
```

Rode-o a partir desta pasta: iniciado em outro lugar, o `tar` não encontra nada e o arquivo fica vazio (~245
bytes). O script recusa arquivos com menos de 1 KB por esse motivo.

A chave **privada** do age (`AGE-SECRET-KEY-1…`) fica só no seu gerenciador de senhas. Para restaurar: coloque-a
em um arquivo por um momento, depois `age -d -i key.txt backups/zc8-nsc-….tar.gz.age | tar xzf -` e
`shred -u key.txt`. Criando um par de chaves, uma vez: `age-keygen -o key.txt` (mostra a chave pública `age1…`).

### 12.4 Cópia externa

Toda noite às 00:00, o `../offsite/offsite-backup.sh` copia o `nats-backups`, o `pg-backups` e o backup de chaves
mais novo para o SharePoint, criptografados pelo rclone. Configuração, verificações e restaurações:
`../offsite/README.md`.

---

## 13. Conectando clientes

| Cliente | URL | Credenciais |
| --- | --- | --- |
| Serviços no cluster | `tls://nats.nats.svc:4222`, confiando na `nats-ca` (ConfigMap) | Secret `nats-<service>-creds` |
| Dispositivos (padrão) | `wss://${ZC8_HOST}/nats` | JWT sentinela + token `zd1_` |
| Dispositivos (direto, opcional) | `tls://${ZC8_HOST}:4222` (TLS primeiro) | JWT sentinela + token `zd1_` |
| Navegadores (nats.ws) | `wss://<o próprio host da página>/nats` | JWT sentinela + JWT do Better Auth |
| Dashboards públicos | `wss://<o próprio host da página>/nats` | JWT sentinela + token `zp1_` |

A URL do broker é **configuração, nunca código**: o app web deriva `wss://<o host dele>/nats` de onde é servido;
os dispositivos recebem a deles no provisionamento (o esquema `wss://` ou `tls://` escolhe o transporte). O mesmo
build de firmware então funciona em ${ZC8_HOST}, no zc8.io e em qualquer instância de white label.

- **Go:** `nats.Connect("tls://nats.nats.svc:4222", nats.UserCredentials(path), nats.RootCAs("/etc/nats-ca/ca.crt"), nats.TLSHandshakeFirst())`.
- **Node / Bun (nats.js):** `connect({ servers: "tls://nats.nats.svc:4222", tls: { handshakeFirst: true, caFile: "/etc/nats-ca/ca.crt" }, authenticator: credsAuthenticator(...) })`.
- Monte o ConfigMap `nats-ca` em `/etc/nats-ca` e o Secret das creds em cada Deployment.
- **ESP32, WebSocket (padrão):** `esp_websocket_client` com `uri = "wss://${ZC8_HOST}/nats"`, `crt_bundle_attach`
  (bundle do ESP-IDF). Envie os bytes do protocolo NATS como quadros **binários**; depois do `INFO` do servidor,
  envie `CONNECT {"verbose":false,"pedantic":false,"jwt":"<sentinel JWT>","auth_token":"zd1_<device>_<secret>","name":"<device>"}`
  e depois `SUB cmd.{org}.{device} 1`. Um quadro pode levar várias mensagens NATS e uma mensagem pode ocupar
  vários quadros: mantenha um pequeno buffer de análise.
- **ESP32, TCP bruto (opcional):** `esp-tls` para `${ZC8_HOST}:4222` com `crt_bundle_attach` e
  `common_name = "${ZC8_HOST}"` (define o SNI, de que o Kong precisa); o mesmo CONNECT/SUB logo depois do handshake.
- **Os dois:** um PING do cliente a cada 30–60s, reconexão com backoff mais jitter aleatório (1–30s).
- **Navegadores:** `wsconnect({ servers: `wss://${location.host}/nats`, authenticator })`, com o autenticador
  devolvendo um JWT novo do Better Auth a cada reconexão (sessão ≤ 15 min).
- **Requisitos do JWT do Better Auth:** EdDSA, `aud: "nats"`, `iss` = a URL do seu app, claim
  `activeOrganizationId`. O callout o confere contra o JWKS do Better Auth e lê papéis e times do Postgres (cache
  de ~60s).

---

## 14. Atualizações

Ensaie primeiro, depois atualize um servidor por vez:

```bash
# 1. leia as notas de versão do servidor NATS e do chart para a próxima versão
# 2. ensaie na cópia local da produção com o NOVO binário nats-server primeiro no PATH
#    (precisa de: nats-server, CLI nats, openssl, haproxy no lugar do Kong;
#     pip: nats-py nkeys pynacl pyjwt[crypto] cryptography pyyaml aiohttp;
#     /etc/hosts: 127.0.0.1 ${ZC8_HOST} nats.nats.svc)
test/local-cluster.sh
nats context select zc8-admin && sh 03-streams.sh
python3 test/test_grants.py && python3 test/test_rolling.py
test/gateway-standin.sh && python3 test/test_public.py && test/gateway-standin.sh stop
test/local-cluster.sh stop
# 3. suba OS DOIS, o --version do chart e o container.image.tag no values-nats.yaml
helm upgrade nats nats/nats -n nats --version <next> -f values-nats.yaml -f out/values-auth.yaml
kubectl -n nats rollout status statefulset/nats
./nats-healthcheck.sh
```

- Uma versão menor por vez; nunca pule.
- O StatefulSet substitui um pod por vez; o lame duck move os clientes para os outros dois servidores antes, e o
  disruption budget mantém o quórum.
- O que nunca exige mudança nos values: novos inquilinos (§16), mudanças de stream (§9), renovações de
  certificado (§6), credenciais de serviço (§16), atualizações ou reinstalações do Kong (§8).
- Mantenha o `docker-compose` local do zc8 na mesma versão do NATS que o cluster.

---

## 15. Aumentando os volumes

O `pvc.size` não pode ser mudado pelo Helm (o Kubernetes proíbe editar os templates de volume de um StatefulSet).
Para crescer de 5Gi para, por exemplo, 8Gi:

```bash
for i in 0 1 2; do
  kubectl -n nats patch pvc nats-js-nats-$i -p '{"spec":{"resources":{"requests":{"storage":"8Gi"}}}}'
done
kubectl -n nats get pvc -w                       # a CAPACITY vira 8Gi (redimensionamento RBD com o sistema rodando)
kubectl -n nats delete statefulset nats --cascade=orphan    # os pods continuam rodando
# values-nats.yaml: pvc.size 8Gi, maxSize 6.4Gi; 00-nats-storage.yaml: cota de 26Gi
kubectl apply -f "$DOCS/files/kubernetes/nats/00-nats-storage.yaml"
helm upgrade nats nats/nats -n nats --version 2.15.2 -f values-nats.yaml -f out/values-auth.yaml
```

Confira de novo o orçamento do Ceph (§1) antes de crescer.

---

## 16. Inquilinos, revogação e troca de chaves

**Enviar mudanças de conta (`nsc push`)** vai para a URL do servidor de contas do operador,
`tls://${ZC8_HOST}:4222` (pelo Kong, certificado público). Um operador criado por uma versão anterior do
bootstrap tem `${NATS_HOST}` ali: passe a URL explicitamente,
`nsc push --account-jwt-server-url tls://${ZC8_HOST}:4222 ...`, ou atualize-a uma vez com
`nsc edit operator --account-jwt-server-url tls://${ZC8_HOST}:4222`.

**Revogar um dispositivo:** marque-o como inativo no Postgres (novos logins falham na hora), depois derrube a
conexão ao vivo dele:

```bash
kubectl -n nats exec deploy/nats-box -- nats --context sys server request connections \
  --filter-account <APP-account-id> | grep -B2 -A20 'dev:<device-id>'     # anote o cid + o id do servidor
kubectl -n nats exec deploy/nats-box -- nats --context sys server request kick <cid> <server-id>
```

**Revogar um link público:** apague ou troque o token de compartilhamento dele; os visitantes caem em até 1h, ou
derrube-os.

**Tirar um usuário de um time:** vale na próxima renovação do token dele (≤ 15 min).

**Trocar uma credencial de serviço:**

```bash
nsc revocations add-user --account APP --name parser && nsc push --account APP
nsc add user ... (os mesmos flags do 01-bootstrap-auth.sh) && nsc generate creds ...
kubectl -n zc8 create secret generic nats-parser-creds --from-file=nats.creds=parser.creds \
  --dry-run=client -o yaml | kubectl apply -f -
```

**Conta dedicada para um inquilino** (só quando um inquilino precisar de clientes ou streams NATS próprios): crie
a conta, importe `rt.{org}.>` / `telemetry.data.{org}.>` da `APP` e exporte `ingest.{org}.>` de volta, acrescente-a
ao `--allowed-account` do callout, depois `nsc push`. Os subjects mantêm o `{org}`, então nenhum dispositivo nem
dashboard muda.

Depois de qualquer um destes: faça backup do `.nsc` (§12.3).

---

## 17. Health check e métricas

### 17.1 Health check diário

O `nats-healthcheck.sh` roda toda noite pelo crontab do ${ADMIN_HOST} (`../README.md`):

```
30 0 * * * cd $K/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh >> $L/nats-healthcheck.log 2>&1
```

Código de saída: `0` tudo OK, `1` avisos, `2` falhas. As verificações públicas se conectam a `$PUBLIC_HOST`, que
precisa resolver para o Kong (`${INGRESS_LB_IP}`) no ${ADMIN_HOST} — pelo DNS público, ou por uma linha no
`/etc/hosts` até o DNS existir.

| Verificação | Age quando |
| --- | --- |
| Cluster meta do JetStream | menos de 3 pares, atrasados ou não vistos por 10s |
| Conta do JetStream | réplicas de stream não saudáveis; armazenamento ou memória em 70% (aviso) / 85% (falha) |
| KV LAST, GAPS | bucket indisponível |
| Pods | menos de 3 prontos |
| Volumes | 80% / 90% cheios |
| Ceph `nats-pool` | 70% / 85% da cota |
| Certificado das rotas (cert-manager) | não Ready, ou vencendo em 14 dias |
| Certificado público `nats-public-tls` | vence em 30 dias (aviso) / 14 dias (falha) |
| `${ZC8_HOST}:4222` | sem handshake TLS, ou serve um certificado diferente do Secret |
| `wss://${ZC8_HOST}/nats` | upgrade de WebSocket não respondido com 101 |
| TLSRoute `nats/nats` do Kong, HTTPRoute `kong-ingress/nats-ws` | não Accepted |
| Backup | nenhum sucesso em 36h |
| Auth callout `nats-auth` | menos de 2 réplicas prontas (pulado até ser publicado) |

Primeira execução neste cluster (9 de nov de 2026): toda verificação OK, exit 0; certificado público com 48 dias
restantes — renove-o com o `*.${DOMAIN}` dos sites antes de 27 de dez (§6.2).

### 17.2 Métricas (Prometheus)

O `values-nats.yaml` liga o PodMonitor do chart, então o Prometheus (namespace `monitoring`,
`../../_monitoring/README.md`) coleta o exportador na porta 7777 de cada servidor a cada 30 segundos. Verifique:

```bash
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'up{namespace="nats"}'      # 3 × "=> 1"
```

Consultas úteis: `nats_varz_connections`, `rate(nats_varz_in_msgs[5m])`, `nats_varz_jetstream_stats_storage`,
`nats_server_jetstream_disabled`. No Grafana (organização Ops), importe o dashboard **2279** (NATS Server Dashboard).

---

## 18. Solução de problemas e lições aprendidas

| Sintoma | Causa | Solução |
| --- | --- | --- |
| Erro de análise do `nats.conf` perto de `1.9s` | durações passadas sem aspas (`<< 1.9s >>`) | deixe as durações como strings simples nos values |
| Instalação nova: pods 2/3, logs "JetStream has not established contact with a meta leader" | um cluster novo elege o primeiro líder só depois que os 3 servidores iniciaram uma vez | faça o 3º pod ser agendado; depois disso, um servidor fora não tem problema |
| `nats-N` Pending: "Insufficient memory/cpu", "untolerated taint" | workers 1-3 cheios (Ceph + Postgres), control planes com taint; a regra de um por nó impede 2 NATS no worker-4 | reduza as reservas (values: 100m / 512Mi) ou libere memória em um worker; nunca relaxe a regra de distribuição |
| `./01-bootstrap-auth.sh`: "nsc not found" | o nsc é uma CLI separada | instale-o (§4); o script mostra os comandos |
| `nsc push` falha com erro de certificado | URL do servidor de contas não corresponde ao certificado público | é `tls://${ZC8_HOST}:4222`; operadores antigos: passe `--account-jwt-server-url` (§16) |
| `nsc edit signing-key` → "signing-key not found" | `--allow-pub-response 1` (valor tomado como argumento) | `--allow-pub-response=1` |
| `nsc --js-max-bytes-required` não tem efeito | sem efeito no nsc 2.11 e 2.15 | limites por stream `--js-max-disk-stream` / `--js-max-mem-stream` |
| Todo login pelo callout recusado: "scoped users require no permissions or limits set" | o callout pôs permissões em um JWT de usuário assinado por uma chave com escopo | envie só as `tags`; o escopo fornece as permissões |
| Logins falham de forma intermitente depois de um deploy | réplicas antigas do callout ainda no queue group com configuração velha | drenar no SIGTERM; um Deployment, atualização gradual |
| Todos os logins pelo callout falham | a resposta era um JWT de usuário solto | a resposta precisa ser um `authorization_response` envolvendo-o (veja `reference/`) |
| Cliente Python/OpenSSL 3: "CA cert does not include key usage" | CA feita à mão sem `keyUsage` | as CAs do cert-manager estão certas; para CAs de teste acrescente `keyCertSign` |
| O atraso do consumidor do parser cresce no INGEST | parser fora ou lento demais | acrescente réplicas do parser (elas compartilham o consumidor durável `parser`); o INGEST guarda 48h / 1GiB, depois descarta as mais antigas |
| O modo `stream` do health check informa "not mirrored" | `nats server check stream` é para mirrors/sources | use `server check jetstream` (no script) |
| Script de renovação: "still serves another certificate" logo depois de "Secrets updated" | `${ZC8_HOST}` ainda não resolve na máquina de administração | confira pelo IP do Kong (`NATS_ENDPOINT=${INGRESS_LB_IP}:4222`); o log do reloader mostra o reload |
| `verify error: certificate has expired` na 4222 | um `*.${DOMAIN}` antigo foi carregado | carregue o atual do Secret `https` do Kong (§6.2) |
| Dispositivos falham no TLS com "unknown issuer" depois da renovação | `fullchain.pem` sem o intermediário | renove de novo com a cadeia completa (o script do §6.2 avisa) |
| Cliente dentro do cluster: "certificate is valid for *.${DOMAIN}, not nats.nats.svc" | o NATS ainda roda os values de um certificado só, ou o `02-tls.yaml` sem os nomes do Service | §7.2 passos 1–2 |
| Cliente dentro do cluster: "unable to get local issuer certificate" | o cliente confia nas raízes públicas em vez da `nats-ca` | monte o ConfigMap `nats-ca` e aponte o cliente para ele (§5, §13) |
| Erro no nats.conf "cannot combine 'cert_file' option with 'certs' option" | as linhas de certificado único do chart ficaram no lugar | mantenha o `patch` que remove `cert_file`/`key_file` no `values-nats.yaml` |
| Listener `nats-tcp` do Gateway: "no Kong listen with the requested protocol is configured" | o Kong não tem listener de stream na 4222 (`KONG_STREAM_LISTEN=off`) | values do Helm `gateway.proxy.stream` (§8.1) |
| O `kubectl apply` da TLSRoute falha / `tlsroute nats` NotFound | as CRDs v1.1.0 só têm a TLSRoute `v1alpha2` | `apiVersion: gateway.networking.k8s.io/v1alpha2` (padrão do kit) |
| A TLSRoute existe mas nunca é Accepted | o controller ignora rotas alfa | `feature_gates: GatewayAlpha=true` (§8.1) |
| zsh: `no matches found: custom-columns=...[*]...` | o zsh expande `[*]` | coloque o argumento entre aspas: `-o 'custom-columns=...'` |
| `${ZC8_HOST}:4222` reinicia na hora | SNI ausente (cliente conectou por IP) ou listener não Programmed | conecte pelo nome (`-servername` / `common_name`); confira o §8.2 |
| Navegadores ou dispositivos desconectam a cada 60s | timeouts padrão do Kong | anotações do Service no `values-nats.yaml` (3 min) |
| Pensando em Istio para o `nats` | o NATS já tem mTLS, autenticação por subject e métricas; uma malha acrescenta latência a cada escrita R3, quebra a ordem do lame duck nas atualizações e conflita com o passthrough do Kong | mantenha o namespace fora (§5); clientes na malha continuam se conectando; exclua a porta 4222 no parser: `traffic.sidecar.istio.io/excludeOutboundPorts: "4222"` |
| `wss://<host>/nats` devolve o site ou 404 | host fora da HTTPRoute `nats-ws`, ou o app web também reivindica `/nats` | acrescente o host ao `04-kong-routes.yaml`; mantenha `/nats` livre no app |
| `wss://…/nats` recusado com 502/503 | namespace da NetworkPolicy para a 4223 errado, ou ReferenceGrant ausente | §10, `04-kong-routes.yaml` |
| O patch do `./04-kong-gateway-update.sh` falha no `test` | a ordem dos listeners mudou entre a leitura e o patch | rode de novo (ele relê o Gateway) |
| `nats: error: dial tcp: lookup nats… on 169.254.25.10:53: server misbehaving` | DNS do cluster fora: o cache do nó responde SERVFAIL porque o CoreDNS não está rodando | `kubectl -n kube-system get pods -l k8s-app=kube-dns`; corrija o CoreDNS antes (próxima linha) |
| CoreDNS `CrashLoopBackOff`: `listen tcp 169.254.25.10:53: bind: cannot assign requested address` | um `bind 169.254.25.10` (o endereço do NodeLocal DNS) foi parar no Corefile do CoreDNS (5 de nov de 2026) | salve o ConfigMap, remova o bloco com esse `bind`, `kubectl -n kube-system rollout restart deploy/coredns`; confira depois de toda execução do Kubespray (§7.1) |
| Teste openssl em um pod nats-box sai com "Error" e sem saída | o nats-box não tem `openssl` | teste com `nats … --tlsca … --tlsfirst rtt` (§5); "Authorization Violation" = TLS OK |
| Job de backup falha na hora, `stream not found (10059)` | KV `GAPS` ainda não criado | rode o §9 antes |
| `kubectl wait --for=condition=complete` dá timeout no job de backup | o job falhou (o wait só espera sucesso) | leia o log do pod logo depois de criar o job (§12.2) |
| Arquivo de backup de chaves de ~245 bytes | `tar` rodado fora de `_storage/nats`, então não empacotou nada | rode-o a partir da pasta do kit (§12.3) |
| Namespace com o rótulo `istio-injection=enabled` mas pods sem sidecar | Istio instalado por revisão sem padrão | esperado aqui; sidecars precisam de `istio.io/rev=1-28-0` (§5) |
| `helm upgrade` falha: no matches for kind `PodMonitor` | faltam as CRDs do Prometheus Operator | instale o `_monitoring` antes, ou `promExporter.podMonitor.enabled: false` |

---

## 19. Outra instância: nuvem (zc8.io) ou um cluster novo

O kit é o mesmo em todo lugar; só nomes, armazenamento e certificados mudam. Em ordem:

| Passo | ${DOMAIN} (este cluster) | Outro cluster / nuvem |
| --- | --- | --- |
| Armazenamento (§3) | Pool Ceph `nats-pool` + `rook-ceph-block-nats` | o armazenamento em bloco do provedor (ex. AWS `gp3`): defina `storageClassName` no `values-nats.yaml`; dispense o `00-nats-storage.yaml` |
| Autenticação (§4) | `.nsc` no ${ADMIN_HOST} | um **operador novo por instância** (`ACCOUNT_SERVER=tls://<host>:4222 ./01-bootstrap-auth.sh`) — instâncias nunca compartilham chaves |
| TLS interno (§6.1) | CA `nats-ca` do cert-manager | o mesmo arquivo, sem mudança |
| TLS público (§6.2) | `*.${DOMAIN}` à mão, todo ano | cert-manager + Let's Encrypt para o nome da instância, no `nats-public-tls`; ou dispense o TCP bruto e use só wss |
| NATS (§7) | `values-nats.yaml` | os mesmos values; sobrescreva a storage class e a distribuição pelos nós se os nós forem diferentes |
| Acesso público (§8) | Kong: wss na 443 + TLS passthrough na 4222 | atrás da Cloudflare: `wss://<host>/nats` pelo proxy como o site; TCP bruto só por um nome **só-DNS** (ex. `nats.zc8.io`) em um load balancer TCP com TLS passthrough — o proxy da Cloudflare não o carrega |
| Streams (§9), NetworkPolicy (§10) | como está | como está (defina o namespace do Kong/ingress e o de monitoramento no `05-networkpolicy.yaml`) |
| Backups (§12) | Garage no ${ADMIN_HOST} + SharePoint | `06-backup.yaml` com qualquer endpoint S3 (AWS S3, Cloudflare R2, Backblaze B2): mude só o endpoint, a região e o Secret |
| Métricas (§17.2) | `_monitoring` (kube-prometheus-stack) | o mesmo chart, ou o Prometheus gerenciado do provedor (mantenha o PodMonitor) |
| Clientes (§13) | `wss://${ZC8_HOST}/nats`, `tls://nats.nats.svc:4222` | `wss://<host>/nats`; o nome dentro do cluster é sempre `nats.nats.svc` |

Ensaie qualquer parte disso na cópia local antes (`test/`, §14).

---

## 20. Índice de arquivos

| Arquivo | Seção | Para quê |
| --- | --- | --- |
| `00-nats-storage.yaml` | 3 | Pool Ceph `nats-pool` + StorageClass `rook-ceph-block-nats` |
| `01-bootstrap-auth.sh` | 4 | Operador, contas, chaves por papel, usuários de serviço, callout |
| `02-tls.yaml` | 6.1 | CA do cert-manager + certificado das rotas |
| `renew-public-cert.sh` | 6.2 | Instalar / renovar o certificado `*.${DOMAIN}` na porta de clientes do NATS |
| `values-nats.yaml` | 7 | Values do Helm (fixados) |
| `03-streams.sh` | 9 | Streams e KV (fonte da verdade) |
| `04-kong-helm-values.yaml` | 8.1 | Values do Helm do Kong: listener de stream 4222 + `GatewayAlpha` |
| `04-kong-gateway-update.sh` | 8.2 | Leva o listener `nats-tcp` do Gateway ao formato desejado (idempotente) |
| `04-kong-routes.yaml` | 8.3 | TLSRoute v1alpha2 (passthrough), HTTPRoute `/nats`, ReferenceGrant |
| `05-networkpolicy.yaml` | 10 | Regras de entrada |
| `06-backup.yaml` | 12 | CronJob de backup noturno para o Garage (23:30) |
| `nats-healthcheck.sh` | 17 | Health check diário (cron 00:30) |
| `backups/` | 12.3 | backups de `.nsc` + `out` criptografados com age (nunca no Git) |
| `../offsite/offsite-backup.sh` | 12.4 | Cópia externa noturna (e backups automáticos das chaves) |
| `reference/auth_callout.py` | 13 | Callout de referência que o serviço `nats-auth` precisa igualar |
| `test/local-cluster.sh` | 11, 14 | Cópia local da produção com 3 nós |
| `test/gateway-standin.sh` | 11, 14 | Substituto do Kong (passthrough por SNI + caminho `/nats`) para testes locais |
| `test/test_grants.py`, `test_public.py`, `test_rolling.py` | 11, 14 | Suíte de provas; rode de novo antes de toda atualização |

Segredos (nunca no Git): `./.nsc`, `./out/*` exceto `values-auth.yaml`, `backups/`, a chave do certificado e os
Secrets do Kubernetes criados no §5, §6.2 e §12. O `.gitignore` desta pasta cobre os arquivos.
