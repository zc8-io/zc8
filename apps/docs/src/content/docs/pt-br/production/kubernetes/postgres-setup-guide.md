---
title: "PostgreSQL: primeiro guia completo de montagem"
description: "O guia anterior e mais longo de montagem do PostgreSQL (mantido pelas explicações; o runbook é o atual)."
---

:::caution[Guia anterior]
Mantido pelas explicações. Os manifestos aparecem como eram na época; os atuais estão no
[runbook do PostgreSQL](/docs/pt-br/production/kubernetes/postgres/) e servidos em `$DOCS/files/kubernetes/postgres/`.
:::

Registro passo a passo de como o serviço PostgreSQL de produção foi montado no cluster Kubernetes de
referência: CloudNativePG sobre armazenamento em bloco do Rook-Ceph, com backups contínuos para um servidor S3
Garage fora do cluster. Os passos estão na ordem a seguir para uma reconstrução, e todo valor é o que está em uso.

**Estado final alcançado (todas as verificações passando):**

- [x] Ceph `HEALTH_OK`, relógios sincronizados, discos dos monitores com folga
- [x] Cluster PostgreSQL 18 `pg-main`: 3 instâncias, uma por worker, replicação síncrona
- [x] Arquivamento contínuo do WAL + backups base semanais no Garage do `${ADMIN_HOST}`
- [x] Pooler PgBouncer para as aplicações
- [x] Failover testado, restauração a um ponto no tempo testada
- [x] Banco `iot` criado de forma declarativa e semeado (73 dispositivos)
- [x] As aplicações se conectam pelo pooler a partir de qualquer namespace
- [x] O `pg-healthcheck.sh` informa todas as verificações aprovadas

## Conteúdo

- [Arquitetura](#arquitetura)
- [Passo 0 — Pré-requisitos e saúde do cluster](#passo-0--pré-requisitos-e-saúde-do-cluster)
- [Passo 1 — Liberar recursos dos nós](#passo-1--liberar-recursos-dos-nós)
- [Passo 2 — Sincronia de relógio (chrony)](#passo-2--sincronia-de-relógio-chrony)
- [Passo 3 — Espaço em disco dos nós](#passo-3--espaço-em-disco-dos-nós)
- [Passo 4 — Pool Ceph e StorageClass para o Postgres](#passo-4--pool-ceph-e-storageclass-para-o-postgres)
- [Passo 5 — Instalar os operadores](#passo-5--instalar-os-operadores)
- [Passo 6 — Servidor de backup Garage no ${ADMIN_HOST}](#passo-6--servidor-de-backup-garage-no-admin_host)
- [Passo 7 — Ligar o cluster ao Garage](#passo-7--ligar-o-cluster-ao-garage)
- [Passo 8 — Criar o cluster Postgres](#passo-8--criar-o-cluster-postgres)
- [Passo 9 — Backups agendados](#passo-9--backups-agendados)
- [Passo 10 — Pooler de conexões](#passo-10--pooler-de-conexões)
- [Passo 11 — Teste de failover](#passo-11--teste-de-failover)
- [Passo 12 — Teste de restauração](#passo-12--teste-de-restauração)
- [Passo 13 — Health check](#passo-13--health-check)
- [Passo 14 — Criar usuários e bancos](#passo-14--criar-usuários-e-bancos)
- [Passo 15 — Carregar dados](#passo-15--carregar-dados)
- [Passo 16 — Conectar aplicações e ferramentas](#passo-16--conectar-aplicações-e-ferramentas)
- [Rotina de operação](#rotina-de-operação)
- [Solução de problemas](#solução-de-problemas)
- [Itens em aberto](#itens-em-aberto)
- [Índice de arquivos](#índice-de-arquivos)
- [Apêndice A — pg-healthcheck.sh](#apêndice-a--pg-healthchecksh)
- [Apêndice B — Health check diário com systemd](#apêndice-b--health-check-diário-com-systemd)

---

## Arquitetura

| Componente | Roda em | Para quê |
| --- | --- | --- |
| Rook-Ceph 1.19 (releases do Helm `rook-ceph`, `rook-ceph-cluster`) | Kubernetes, `rook-ceph` | Armazenamento em bloco (RBD) para todos os apps com estado |
| CloudNativePG 1.30 | Kubernetes, `cnpg-system` | Gerencia o Postgres: replicação, failover, backups |
| Plugin Barman Cloud 0.15 | Kubernetes, `cnpg-system` | Envia o WAL e os backups base para o S3 |
| Cluster Postgres `pg-main` (PostgreSQL 18) | Kubernetes, `postgres` | Primário + 2 réplicas síncronas |
| Pooler `pg-main-pooler-rw` (PgBouncer) | Kubernetes, `postgres` | Pool de conexões para as aplicações |
| Pool Ceph `pg-pool` (2 réplicas) | Rook-Ceph | Volumes do Postgres |
| Garage | `${ADMIN_HOST}` (máquina Linux de administração/backup, fora do cluster) | Destino de backup compatível com S3 |

### Inventário de nós (sub-rede `${NODE_SUBNET}`, Ubuntu 22.04, Kubernetes 1.35)

| Nó | IP | Papel |
| --- | --- | --- |
| k8s-control-plane-1 | ${CP1_IP} | Control plane; **fonte de hora do cluster** |
| k8s-control-plane-2 | ${CP2_IP} | Control plane |
| k8s-control-plane-3 | ${CP3_IP} | Control plane |
| k8s-worker-1 | ${WORKER1_IP} | Worker; OSD do Ceph, mon.b, mgr.b |
| k8s-worker-2 | ${WORKER2_IP} | Worker; OSD do Ceph, mon.c, mgr.a |
| k8s-worker-3 | ${WORKER3_IP} | Worker; OSD do Ceph, mon.a |
| k8s-worker-4 | ${WORKER4_IP} | Worker; operadores, apps |
| ${ADMIN_HOST} | fora do cluster | máquina de administração `kubectl`/`helm` e servidor de backup Garage |

### Decisões de capacidade

- Capacidade bruta do Ceph: 3 workers × 40GB = 120GB.
- Instância Postgres: 5Gi de dados + 2Gi de WAL. Três instâncias em um pool de 2 réplicas usam no máximo 42GB
  de Ceph bruto. O RBD é thin-provisioned, então o uso real é só o que o Postgres escreve (128MB na montagem).
- O Postgres já guarda 3 cópias dos dados, então o pool Ceph dele guarda 2, não 3.
- Backups: backup base semanal + WAL contínuo, retenção de 7 dias.

---

## Passo 0 — Pré-requisitos e saúde do cluster

Ferramentas de administração no `${ADMIN_HOST}`: `kubectl` (admin do cluster), `helm`, `krew`, `jq`, Docker.

```bash
kubectl get nodes -o wide
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status    # queremos HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df
uname -r    # em cada worker: 5.15 aqui, então todo o conjunto de recursos do RBD é suportado
```

> **zsh:** coloque entre aspas qualquer argumento com `[*]` (por exemplo `-o 'custom-columns=...'`); senão o
> zsh falha com `no matches found`.

---

## Passo 1 — Liberar recursos dos nós

**Por quê:** o primeiro pod do Postgres ficou `Pending` com `4 Insufficient cpu, 4 Insufficient memory`. Os
workers estavam 82–98% reservados (requests), embora o uso real fosse só 6–13% de CPU.

### 1.1 Inspecionar reservas e uso real

```bash
kubectl describe nodes | grep -E "^Name:|^  cpu |^  memory "

kubectl get pods -A -o 'custom-columns=NODE:.spec.nodeName,NS:.metadata.namespace,POD:.metadata.name,CPU:.spec.containers[*].resources.requests.cpu,MEM:.spec.containers[*].resources.requests.memory' \
  | grep worker | sort

kubectl top nodes
```

### 1.2 Desligar o driver CSI do CephFS (sem uso)

Os pods do CSI do CephFS reservavam cerca de 950m de CPU e 1,6Gi por worker do Ceph, mas nenhum
CephFilesystem existia e todo PVC usa RBD.

Confirme que o CephFS não é usado:

```bash
kubectl -n rook-ceph get cephfilesystem          # No resources found
kubectl get storageclass                         # só provisioners rbd.csi.ceph.com
kubectl get pvc -A -o 'custom-columns=NS:.metadata.namespace,NAME:.metadata.name,SC:.spec.storageClassName'
```

Desligue-o na configuração do operador e remova o recurso do driver:

```bash
kubectl -n rook-ceph patch configmap rook-ceph-operator-config \
  --type merge -p '{"data":{"ROOK_CSI_ENABLE_CEPHFS":"false"}}'
kubectl -n rook-ceph rollout restart deploy/rook-ceph-operator

# O Rook 1.19 para de criar o driver, mas não apaga um existente:
kubectl -n rook-ceph delete drivers.csi.ceph.io rook-ceph.cephfs.csi.ceph.com
```

> Apague só o driver **cephfs**. O `rook-ceph.rbd.csi.ceph.com` atende todos os volumes.

Verifique:

```bash
kubectl -n rook-ceph get drivers.csi.ceph.io     # só rook-ceph.rbd.csi.ceph.com
kubectl -n rook-ceph get pods | grep csi         # só os plugins rbd + ceph-csi-controller-manager
```

> **Nota sobre o Helm:** esta mudança não está nos values do Helm. Em qualquer `helm upgrade` futuro do
> `rook-ceph`, fixe a versão instalada e mantenha a configuração:
> `helm upgrade rook-ceph rook-release/rook-ceph -n rook-ceph --version v1.19.0 --reuse-values --set csi.enableCephfsDriver=false`.
> Nunca rode `helm upgrade` sem `--version`: ele tenta pular para o chart mais novo.

Resultado: a capacidade livre por worker passou de cerca de 150–600Mi para 1,1–2Gi, o suficiente para uma
instância Postgres em cada um de três workers.

---

## Passo 2 — Sincronia de relógio (chrony)

**Por quê:** o Ceph informou `clock skew detected on mon.a, mon.c` (até 154ms; o limite é 50ms). O
`systemd-timesyncd` mostrava `System clock synchronized: no` em todo nó: tinha perdido as respostas NTP e os
relógios derivavam livremente. Os monitores do Ceph podem perder o quórum quando o desvio cresce, o que para
todo o I/O de armazenamento.

**Projeto:** todo nó roda chrony. O `k8s-control-plane-1` sincroniza com o pool do NTP.br e serve a hora para
a sub-rede; todos os outros nós o preferem, com o pool da internet como reserva.

### 2.1 Fonte de hora: k8s-control-plane-1

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
sudo tee /etc/chrony/conf.d/local-server.conf <<'EOF'
local stratum 10
allow ${NODE_SUBNET}
EOF
sudo systemctl restart chrony
sudo ufw status      # se ativo: sudo ufw allow from ${NODE_SUBNET} to any port 123 proto udp
```

`local stratum 10` continua servindo a hora ao cluster se o NTP da internet ficar inalcançável de novo. **Não**
acrescente `cluster.sources` neste nó (ele listaria a si mesmo como fonte).

Verifique:

```bash
sudo ss -ulpn | grep ':123'                     # chronyd escutando
chronyc -n sources                              # servidores da internet, um marcado com ^*
chronyc tracking | grep -E "Reference ID|Stratum|Leap status"   # Stratum 2-3, Normal
```

### 2.2 Todos os outros nós

Rode no k8s-control-plane-2, no k8s-control-plane-3, nos quatro workers e no ${ADMIN_HOST}:

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
echo "server ${CP1_IP} iburst prefer" | sudo tee /etc/chrony/sources.d/cluster.sources
sudo systemctl restart chrony
sleep 20
hostname; chronyc -n sources; chronyc tracking | grep -E "Reference ID|System time|Leap status"
```

Esperado: `^* ${CP1_IP}`, `Leap status: Normal`, desvio em microssegundos.

### 2.3 Verificar no Ceph (espere cerca de 5 minutos)

```bash
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph time-sync-status
```

Os três monitores: `"skew": 0`, `"health": "HEALTH_OK"`.

> **Diagnosticando bloqueios de NTP:** `sudo tcpdump -ni any udp port 123 -c 30` enquanto reinicia o chrony.
> Requisições saindo sem resposta significam que a UDP 123 está bloqueada na rede. Durante a montagem ela ficou
> bloqueada por um tempo; um pedido de acesso de saída foi enviado à TI (sincronia de relógio, registries de
> contêineres, espelhos do Ubuntu, repositórios do Helm, GitHub). Desde então o NTP funciona em todos os nós.

---

## Passo 3 — Espaço em disco dos nós

**Por quê:** o Ceph informou `mons a,b are low on available space` (27–28% livres; o aviso começa abaixo de
30%). Os monitores guardam o banco deles no disco raiz do nó em `/var/lib/rook` e desligam com 5% livres.

### 3.1 Inspecionar

```bash
df -h /
sudo du -xh --max-depth=1 / 2>/dev/null | sort -h | tail -8
sudo du -sh /var/lib/containerd /var/log /var/lib/rook
sudo journalctl --disk-usage
```

Maiores consumidores por nó: imagens de contêiner 15–17GB, logs 4–6GB.

### 3.2 Limpar (rode em todo nó)

```bash
sudo crictl rmi --prune                      # imagens de contêiner sem uso
sudo journalctl --vacuum-size=200M           # logs de sistema antigos
sudo sed -i 's/^#\?SystemMaxUse=.*/SystemMaxUse=200M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald      # limita o journal de vez
df -h /
```

> Nunca apague nada dentro de `/var/lib/rook`.

Resultado no worker-2: 3,7GB de journal e 32 imagens antigas removidos, 66% → 43% usado. O Ceph voltou a
`HEALTH_OK`.

### 3.3 Correção duradoura (recomendada, veja [Itens em aberto](#itens-em-aberto))

Cada nó tem um disco de 98GB, mas o instalador do Ubuntu deu ao volume raiz só 48GB:

```bash
sudo vgs                                      # VFree 49,00g
sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv    # com o sistema rodando, sem reiniciar
df -h /                                       # ~96GB
```

---

## Passo 4 — Pool Ceph e StorageClass para o Postgres

**`pg-storage.yaml`**

```yaml file=kubernetes/postgres/pg-storage.yaml
```

| Configuração | Motivo |
| --- | --- |
| `size: 2` | O Postgres replica a si mesmo; 3 cópias no Ceph guardariam cada byte 9 vezes |
| `reclaimPolicy: Retain` | Apagar um PVC ou o cluster por engano não destrói os dados |
| `ext4` | O `xfs` pode travar quando os pods rodam nos mesmos nós dos OSDs |
| `WaitForFirstConsumer` | O volume é criado só depois que o pod dele é agendado (um PVC `Pending` com o pod não agendado é normal) |

```bash
kubectl apply -f pg-storage.yaml
kubectl -n rook-ceph get cephblockpool pg-pool        # PHASE: Ready
```

### 4.1 Testar a StorageClass

**`pg-test.yaml`**

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: pg-test
  namespace: default
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: rook-ceph-block-pg
  resources:
    requests:
      storage: 1Gi
---
apiVersion: v1
kind: Pod
metadata:
  name: pg-test
  namespace: default
spec:
  containers:
  - name: t
    image: busybox
    command: ["sh", "-c", "echo ok > /data/f && cat /data/f && sleep 3600"]
    volumeMounts: [{ name: d, mountPath: /data }]
  volumes:
  - name: d
    persistentVolumeClaim: { claimName: pg-test }
```

```bash
kubectl apply -f pg-test.yaml
kubectl logs pg-test                   # mostra: ok
kubectl delete -f pg-test.yaml
```

### 4.2 Removendo um volume retido (use sempre que um volume do Postgres for removido de propósito)

```bash
kubectl get pv | grep Released
PV=<nome-do-pv>
IMG=$(kubectl get pv $PV -o jsonpath='{.spec.csi.volumeAttributes.imageName}')
echo $IMG                              # precisa mostrar csi-vol-...; pare se estiver vazio
kubectl delete pv $PV
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- rbd rm pg-pool/$IMG
```

---

## Passo 5 — Instalar os operadores

### 5.1 cert-manager (exigido pelo plugin Barman Cloud)

```bash
helm repo add jetstack https://charts.jetstack.io
helm upgrade --install cert-manager jetstack/cert-manager \
  --namespace cert-manager --create-namespace --set crds.enabled=true
kubectl -n cert-manager get pods
```

### 5.2 CloudNativePG

```bash
helm repo add cnpg https://cloudnative-pg.github.io/charts
helm repo update
helm upgrade --install cnpg cnpg/cloudnative-pg \
  --namespace cnpg-system --create-namespace
kubectl krew install cnpg              # o plugin "kubectl cnpg"
kubectl -n cnpg-system get pods
```

### 5.3 Plugin Barman Cloud

Pegue o manifesto da versão mais recente na página de releases do GitHub `cloudnative-pg/plugin-barman-cloud`:

```bash
kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/<VERSION>/manifest.yaml
kubectl -n cnpg-system get pods        # cnpg e barman-cloud Running
```

---

## Passo 6 — Servidor de backup Garage no ${ADMIN_HOST}

**Por que Garage:** o CNPG faz backup só para armazenamento compatível com S3. A edição comunitária do MinIO não
distribui mais binários nem imagens; o Garage é pequeno, mantido e adequado a uma máquina só.

> O Garage precisa ficar no ar. Se o WAL não puder ser arquivado, ele se acumula nos volumes de WAL de 2Gi, e o
> Postgres para de aceitar escritas quando eles enchem.

Todos os comandos rodam no `${ADMIN_HOST}`.

### 6.1 Armazenamento e configuração

```bash
sudo mkdir -p /srv/garage/meta /srv/garage/data
```

**`/etc/garage.toml`**

```toml
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "lmdb"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_secret = "<saída de: openssl rand -hex 32>"

[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
```

```bash
sudo chmod 600 /etc/garage.toml
```

`s3_region = "us-east-1"` corresponde ao padrão do cliente de backup e evita erros de assinatura.

### 6.2 Rodar o Garage

A rede da máquina é usada para que as regras do `ufw` valham (o `-p` do Docker contorna o `ufw`):

```bash
docker run -d --name garage --restart unless-stopped \
  --network host \
  -v /etc/garage.toml:/etc/garage.toml:ro \
  -v /srv/garage/meta:/var/lib/garage/meta \
  -v /srv/garage/data:/var/lib/garage/data \
  dxflrs/garage:<version>
```

### 6.3 Nó, bucket e chave

```bash
alias garage="docker exec -ti garage /garage"
garage status                                        # copie o ID do nó
garage layout assign -z home -c 5G <node-id>
garage layout apply --version 1
garage bucket create pg-backups
garage bucket set-quotas pg-backups --max-size 2GiB  # mantenha abaixo do espaço livre do disco
garage key create pg-backup-key                      # anote o Key ID e a Secret key
garage bucket allow --read --write --owner pg-backups --key pg-backup-key
garage bucket info pg-backups
```

### 6.4 Firewall

```bash
for ip in ${WORKER1_IP} ${WORKER2_IP} ${WORKER3_IP} ${WORKER4_IP}; do
  sudo ufw allow from $ip to any port 3900 proto tcp
done
```

### 6.5 Deixar o usuário de administração rodar o Docker (necessário para o health check)

```bash
sudo usermod -aG docker $USER      # depois saia e entre de novo
```

---

## Passo 7 — Ligar o cluster ao Garage

```bash
kubectl create namespace postgres

kubectl run nettest --rm -it --image=busybox --restart=Never -- \
  wget -S -O- http://<${ADMIN_HOST}-ip>:3900       # qualquer resposta HTTP (até 403) = alcançável

kubectl -n postgres create secret generic pg-backup-creds \
  --from-literal=ACCESS_KEY_ID=<garage-key-id> \
  --from-literal=ACCESS_SECRET_KEY=<garage-secret-key>
```

**`pg-objectstore.yaml`** — use o IP, não um nome de host, para que o cliente use URLs de bucket no estilo de
caminho:

```yaml
apiVersion: barmancloud.cnpg.io/v1
kind: ObjectStore
metadata:
  name: pg-backup-store
  namespace: postgres
spec:
  configuration:
    destinationPath: s3://pg-backups/pg-main
    endpointURL: http://<${ADMIN_HOST}-ip>:3900
    s3Credentials:
      accessKeyId:
        name: pg-backup-creds
        key: ACCESS_KEY_ID
      secretAccessKey:
        name: pg-backup-creds
        key: ACCESS_SECRET_KEY
    wal:
      compression: gzip
    data:
      compression: gzip
  retentionPolicy: "7d"
```

```bash
kubectl apply -f pg-objectstore.yaml
```

---

## Passo 8 — Criar o cluster Postgres

**`pg-cluster.yaml`**

```yaml file=kubernetes/postgres/pg-cluster.yaml
```

| Configuração | Motivo |
| --- | --- |
| `podAntiAffinityType: required` | Cada instância em um worker diferente |
| `synchronous: any / 1` | Todo commit existe em 2 nós antes de ser confirmado |
| `250m / 768Mi` | Cabe na capacidade livre depois do Passo 1 (a primeira tentativa com 1 CPU / 4Gi não pôde ser agendada) |
| sem limite de CPU | O Postgres pode usar CPU ociosa sem ser estrangulado (o QoS mostra `Burstable`) |
| `max_connections: 100` | As apps se conectam pelo PgBouncer, então poucas conexões de servidor são necessárias |
| `managed.roles` | Acrescentado no [Passo 14](#passo-14--criar-usuários-e-bancos); deixe de fora em uma primeira instalação até o secret dele existir |

```bash
kubectl apply -f pg-cluster.yaml
kubectl -n postgres get pods -w
kubectl cnpg status pg-main -n postgres
```

**Saudável:** `Cluster in healthy state`, 3/3 prontas, dois standbys `streaming` com estado de sincronia
`quorum`, `Working WAL archiving: OK`.

Se um pod ficar `Pending`, `kubectl -n postgres describe pod <pod>` mostra por quê. Um job `initdb` pendente
mantém os recursos originais, então depois de mudá-los: `kubectl -n postgres delete cluster pg-main`, espere os
PVCs sumirem, depois aplique de novo.

---

## Passo 9 — Backups agendados

**`pg-scheduled-backup.yaml`**

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: pg-main-weekly
  namespace: postgres
spec:
  schedule: "0 0 3 * * 0"     # domingos às 03:00 (6 campos, segundos primeiro)
  backupOwnerReference: self
  cluster:
    name: pg-main
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
  immediate: true             # também faz o primeiro backup agora
```

```bash
kubectl apply -f pg-scheduled-backup.yaml
kubectl -n postgres get backups -w         # chega a: completed
kubectl cnpg status pg-main -n postgres    # agora mostra a janela de recuperação
```

---

## Passo 10 — Pooler de conexões

**`pg-pooler.yaml`**

```yaml file=kubernetes/postgres/pg-pooler.yaml
```

```bash
kubectl apply -f pg-pooler.yaml
kubectl -n postgres get pods -l cnpg.io/poolerName=pg-main-pooler-rw
```

**Regra de multi-inquilino:** no pool por transação, defina o inquilino da segurança por linha com
`SET LOCAL app.tenant_id = '...'` dentro de cada transação. Um `SET` simples fica na conexão de servidor do pool
e pode vazar para outro cliente.

---

## Passo 11 — Teste de failover

```bash
kubectl cnpg status pg-main -n postgres         # anote o primário
kubectl -n postgres delete pod <primary-pod>
kubectl cnpg status pg-main -n postgres         # um standby é promovido em segundos
```

Resultado: o `pg-main-2` virou primário; o pod apagado voltou como standby.

---

## Passo 12 — Teste de restauração

Escreva uma linha de marcação depois do backup base e force uma troca de WAL, para que o teste prove a
reaplicação do WAL (recuperação a um ponto no tempo), não só o backup base:

```bash
kubectl cnpg psql pg-main -n postgres -- -d platform -c "
SET ROLE platform;
CREATE TABLE restore_check (id int, note text, created_at timestamptz DEFAULT now());
INSERT INTO restore_check (id, note) VALUES (1, 'hello from pg-main');
RESET ROLE;
SELECT pg_switch_wal();"
```

**`pg-restore-test.yaml`**

```yaml file=kubernetes/postgres/pg-restore-test.yaml
```

```bash
kubectl apply -f pg-restore-test.yaml
kubectl cnpg status pg-restore-test -n postgres       # espere ficar saudável
kubectl cnpg psql pg-restore-test -n postgres -- -d platform -c 'SELECT * FROM restore_check;'
```

O cluster restaurado mostra uma nova timeline e `Continuous Backup not configured`; os dois estão certos para
uma restauração descartável. Ele não pode arquivar no caminho do `pg-main`. Em uma recuperação de desastre real
que substitua o `pg-main`, dê ao novo cluster o próprio `destinationPath` (por exemplo
`s3://pg-backups/pg-main-v2`).

Limpeza:

```bash
kubectl cnpg psql pg-main -n postgres -- -d platform -c 'DROP TABLE restore_check;'
kubectl delete -f pg-restore-test.yaml
# depois remova o PV Released e a imagem Ceph dele (Passo 4.2)
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- rbd ls pg-pool   # exatamente 6 imagens
```

---

## Passo 13 — Health check

O `pg-healthcheck.sh` ([Apêndice A](#apêndice-a--pg-healthchecksh)) verifica o Ceph, o Postgres, a replicação,
o uso dos volumes, os backups, o pooler, volumes que sobraram e o Garage. Rode-o no `${ADMIN_HOST}`:

```bash
sudo apt install -y jq
chmod +x pg-healthcheck.sh
./pg-healthcheck.sh
```

Resultado final desta montagem:

```
== Ceph
  OK    ceph: HEALTH_OK
  OK    Ceph raw usage 6%
== Postgres cluster pg-main
  OK    status: Cluster in healthy state
  OK    ready instances: 3/3
  OK    primary pg-main-2 accepts writes
  OK    streaming replicas: 2
  OK    synchronous standbys: 2
  OK    /var/lib/postgresql/data 1% used
  OK    /var/lib/postgresql/wal 12% used
== Backups
  OK    WAL archiving to Garage working
  OK    WALs waiting to be archived: 0
  OK    recovery window present
  OK    latest base backup completed 5d ago
== Pooler
  OK    pooler ready replicas: 2
== Storage
  OK    no leftover Released PVs
== Garage (backup host)
  OK    garage container running
  OK    /srv/garage disk 75% used
RESULT: all checks passed
```

Códigos de saída: `0` tudo OK, `1` avisos, `2` falhas. Para rodá-lo todo dia, veja o
[Apêndice B](#apêndice-b--health-check-diário-com-systemd).

---

## Passo 14 — Criar usuários e bancos

Usuários e bancos são declarados em YAML, então um cluster reconstruído os recria. Exemplo: usuário e banco `iot`.

### 14.1 Secret da senha

O `username` do secret precisa ser exatamente o nome do papel.

```bash
NEWPASS=$(openssl rand -base64 24 | tr -d '/+=')     # só letras e dígitos
kubectl -n postgres create secret generic pg-iot-user \
  --type=kubernetes.io/basic-auth \
  --from-literal=username=iot \
  --from-literal=password="$NEWPASS" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n postgres label secret pg-iot-user cnpg.io/reload=true --overwrite
echo "$NEWPASS"      # guarde em um gerenciador de senhas
```

O rótulo `cnpg.io/reload` faz o CNPG aplicar automaticamente as mudanças de senha do secret. Rode os mesmos
comandos para trocar a senha.

### 14.2 Papel

Acrescente a entrada `managed.roles` ao `pg-cluster.yaml` (mostrado no Passo 8), depois:

```bash
kubectl apply -f pg-cluster.yaml
kubectl -n postgres get cluster pg-main -o jsonpath='{.status.managedRolesStatus}{"\n"}'
```

`iot` precisa aparecer em `reconciled`; problemas aparecem em `cannotReconcile`.

### 14.3 Banco

**`pg-db-iot.yaml`**

```yaml file=kubernetes/postgres/pg-db-iot.yaml
```

```bash
kubectl apply -f pg-db-iot.yaml
kubectl -n postgres get database        # pg-main-iot  APPLIED: true
kubectl cnpg psql pg-main -n postgres -- -c '\du'
```

### Bancos em uso

| Banco | Dono | Secret das credenciais |
| --- | --- | --- |
| `platform` | `platform` | `pg-main-app` (gerado pelo CNPG) |
| `iot` | `iot` | `pg-iot-user` |

Para acrescentar outro banco, repita 14.1–14.3 com o novo nome.

---

## Passo 15 — Carregar dados

A semente do registro (the earlier API's `scripts/seed.sql`: assets, devices, sensors, device_buses,
modbus_channels) foi carregada direto no pod primário. Nenhum port-forward nem Docker local é necessário, e o
`psql` 18 do pod corresponde ao servidor. `SET ROLE iot` torna o `iot` dono de todo objeto criado.

```bash
cd api/scripts   # the earlier API repository
grep -nE "OWNER TO|CREATE EXTENSION|GRANT|REVOKE" seed.sql    # não deve mostrar nada

PRIMARY=$(kubectl -n postgres get cluster pg-main -o jsonpath='{.status.currentPrimary}')

{ echo "SET ROLE iot;"; cat seed.sql; } | kubectl -n postgres exec -i "$PRIMARY" -c postgres -- \
  psql -d iot --single-transaction -v ON_ERROR_STOP=1
```

Verifique:

```bash
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c '\dt'      # Owner: iot
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c \
  "select 'assets', count(*) from assets union all select 'devices', count(*) from devices union all select 'sensors', count(*) from sensors union all select 'device_buses', count(*) from device_buses union all select 'modbus_channels', count(*) from modbus_channels;"
```

`--single-transaction` com `ON_ERROR_STOP` significa que uma falha deixa o banco inalterado.

### Vendo e exportando dados

```bash
kubectl -n postgres exec -it "$PRIMARY" -c postgres -- psql -d iot     # \dt, \d tabela, \x, \q
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c 'select * from devices limit 20;'

for t in assets devices sensors device_buses modbus_channels; do
  kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c \
    "\copy (select * from $t) to stdout with csv header" > "$t.csv"
done
```

---

## Passo 16 — Conectar aplicações e ferramentas

### Aplicações no cluster (qualquer namespace)

```bash
DATABASE_URL=postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require
```

Guarde-a em um Secret no namespace da aplicação, não na imagem nem em um `.env` commitado:

```bash
kubectl -n <app-namespace> create secret generic iot-db \
  --from-literal=DATABASE_URL='postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require'
```

```yaml
# na especificação do contêiner do Deployment
envFrom:
- secretRef:
    name: iot-db
```

Teste de dentro do cluster (devolveu 73 dispositivos):

```bash
kubectl -n postgres run pgtest --rm -it --image=postgres:18-alpine --restart=Never -- \
  psql "postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require" \
  -c 'select count(*) from devices;'
```

### Estação de trabalho (desenvolvimento)

```bash
kubectl -n postgres port-forward svc/pg-main-rw 5432:5432      # deixe rodando
```

```bash
DATABASE_URL=postgres://iot:<password>@localhost:5432/iot?sslmode=require
```

| Situação | Use |
| --- | --- |
| Trabalho de administração e de esquema | `svc/pg-main-rw` (sempre o primário atual) |
| Porta 5432 já usada localmente | encaminhe `15432:5432`, conecte em `localhost:15432` |
| Cliente rodando dentro do Docker local | `host.docker.internal` em vez de `localhost` |
| Senha com `@ : / # %` | codifique-a na URL |

Ler uma senha do cluster sem digitá-la:

```bash
kubectl -n postgres get secret pg-iot-user -o jsonpath='{.data.password}' | base64 -d; echo
```

### VS Code

1. Instale a extensão **PostgreSQL** (`ms-ossdata.vscode-pgsql`).
2. Inicie o port-forward e acrescente uma conexão: host `localhost`, porta `5432`, banco `iot`, usuário `iot`,
   modo SSL `require`.
3. Deixe o modo de acesso do Copilot da extensão como somente leitura para bancos com dados reais.
4. Use `@pgsql` no Copilot Chat, ou o modo Agente para tarefas de vários passos.
5. Coloque o contexto do projeto para a IA em `.github/copilot-instructions.md`
   (banco, domínio, regras de inquilino, regras de migração).

---

## Rotina de operação

| Quando | Tarefa |
| --- | --- |
| Diário | `./pg-healthcheck.sh` (ou o timer do systemd do Apêndice B) |
| Semanal | O backup base roda sozinho (domingo 03:00); confira `kubectl -n postgres get backups` |
| A cada 3 meses | Teste de restauração (Passo 12) |
| Sob demanda | Aumentar um volume: suba `size`/`walStorage.size` no `pg-cluster.yaml` e aplique |
| Sob demanda | Atualização menor do Postgres: troque a tag da imagem e aplique (gradual, réplicas primeiro) |
| Antes de atualizar o Rook | Fixe o `--version`, mantenha `csi.enableCephfsDriver=false`, siga o guia de atualização do Rook uma versão menor por vez |

---

## Solução de problemas

| Sintoma | Causa | Solução |
| --- | --- | --- |
| Pod do Postgres `Pending`: "Insufficient cpu/memory" | reservas dos workers esgotadas | Passo 1; recursos menores para o Postgres |
| PVC `Pending` | Normal com `WaitForFirstConsumer` até o pod ser agendado | Corrija o agendamento do pod |
| `helm upgrade` falha por posse de recursos | Versão do chart não fixada, o Helm tentou o chart mais novo | Sempre passe o `--version` do `helm list` |
| `helm upgrade` dá timeout | `charts.rook.io` inalcançável | Tente de novo, ou aplique o patch direto no `rook-ceph-operator-config` |
| Pods do CSI do CephFS continuam depois de desligar | O Rook 1.19 não apaga um driver existente | Apague `drivers.csi.ceph.io/rook-ceph.cephfs.csi.ceph.com` |
| `clock skew detected on mon.X` | Relógios sem disciplina | Passo 2 |
| chrony `Reach 0` em toda fonte | UDP 123 bloqueada na rede | `tcpdump` para confirmar; fonte de hora local no control-plane-1 |
| `mons are low on available space` | Disco raiz com menos de 30% livres | Passo 3 |
| `cnpg status`: "unable to handle the request (pods/proxy)" | Instância ainda iniciando | Espere um minuto e tente de novo |
| Banco `APPLIED false`: "role does not exist" | Papel não reconciliado | Confira o `managedRolesStatus` |
| "username in secret does not match role" | O `username` do secret difere do nome do papel | Recrie o secret (14.1) |
| Erros de arquivamento do WAL | Garage inalcançável ou credenciais erradas | Teste de alcance (Passo 7), `ufw` no ${ADMIN_HOST}, `endpointURL` usando o IP |
| Volume de WAL enchendo | Arquivamento falhando | Restabeleça rápido o acesso ao Garage; o Postgres para de escrever quando o WAL enche |
| `zsh: no matches found` | zsh expandindo `[*]` | Coloque o argumento entre aspas |
| `permission denied: ./script.sh` | Não executável | `chmod +x` ou `bash ./script.sh` |
| Health check: "garage container not found" no ${ADMIN_HOST} | Usuário fora do grupo `docker` | Passo 6.5 |

---

## Itens em aberto

| Item | Por quê | Ação |
| --- | --- | --- |
| Estender os volumes raiz em todos os nós | Só 48GB dos 98GB usados; imagens e logs voltam a crescer | Passo 3.3 |
| Disco dedicado para `/srv/garage` | O disco do ${ADMIN_HOST} está 75% usado | Acrescente um disco, depois suba a capacidade do Garage, a cota do bucket e o `retentionPolicy` para `30d` |
| Segunda cópia dos backups | O Garage guarda uma única cópia em um disco | `rclone`/`rsync` periódico de `/srv/garage` para outra máquina |
| Senha forte para o `iot` | A senha inicial era igual ao nome de usuário | Troca do 14.1, depois atualize os secrets das apps |
| Memória dos control planes | Uso real de 87–95% nos nós de control plane | Investigar ou acrescentar RAM; o etcd fica em risco sob pressão de memória |
| Manifestos no Git | O cluster precisa ser reconstruível a partir de arquivos | Commite todo o YAML e este README; nunca commite segredos |

---

## Índice de arquivos

| Arquivo | Passo | Para quê |
| --- | --- | --- |
| `pg-storage.yaml` | 4 | Pool Ceph `pg-pool`, StorageClass `rook-ceph-block-pg` |
| `pg-test.yaml` | 4.1 | Teste da StorageClass |
| `/etc/garage.toml` (${ADMIN_HOST}) | 6 | Configuração do Garage |
| `pg-objectstore.yaml` | 7 | Destino dos backups e retenção |
| `pg-cluster.yaml` | 8, 14 | Cluster Postgres e papéis gerenciados |
| `pg-scheduled-backup.yaml` | 9 | Backup base semanal |
| `pg-pooler.yaml` | 10 | Pooler PgBouncer |
| `pg-restore-test.yaml` | 12 | Cluster temporário de restauração |
| `pg-db-iot.yaml` | 14 | Banco `iot` |
| `pg-healthcheck.sh` | 13 | Health check (Apêndice A) |
| `/etc/chrony/sources.d/*.sources`, `/etc/chrony/conf.d/local-server.conf` | 2 | Sincronia de relógio |

Segredos (criados com `kubectl`, nunca commitados): `pg-backup-creds`, `pg-iot-user`, `pg-main-app` (gerado pelo
CNPG) e o `iot-db` de cada aplicação.

---

## Apêndice A — pg-healthcheck.sh

```bash file=kubernetes/postgres/pg-healthcheck.sh
```

## Apêndice B — Health check diário com systemd

Rode no `${ADMIN_HOST}`, como o usuário cujo `~/.kube/config` alcança o cluster. Substitua `youruser` e o
caminho do script.

**`/etc/systemd/system/pg-healthcheck.service`**

```ini
[Unit]
Description=PostgreSQL and Ceph health check

[Service]
Type=oneshot
User=youruser
ExecStart=/home/youruser/bin/pg-healthcheck.sh
```

**`/etc/systemd/system/pg-healthcheck.timer`**

```ini
[Unit]
Description=Daily PostgreSQL and Ceph health check

[Timer]
OnCalendar=*-*-* 07:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pg-healthcheck.timer
sudo systemctl start pg-healthcheck.service      # roda uma vez agora
journalctl -u pg-healthcheck.service -n 40       # lê o resultado
```

Uma saída diferente de zero marca o serviço como falho em `systemctl --failed`, e qualquer monitoramento que
observe unidades do systemd pode alertar sobre isso.
