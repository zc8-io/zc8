---
title: "PostgreSQL (CloudNativePG)"
description: "O runbook do pg-pool: pool Ceph, operadores, backups no Garage, o cluster de 3 instâncias, pooler, testes de failover e restauração, health checks."
---

:::tip[Arquivos desta página]
Servidos em `$DOCS/files/kubernetes/postgres/` ([todos os arquivos](/docs/pt-br/reference/files/)). Carregue seus [valores do site](/docs/pt-br/production/kubernetes/site-values/) uma vez; `zc8_fetch kubernetes/postgres` baixa esta pasta com eles preenchidos, e as linhas `kubectl apply -f` abaixo já apontam para os arquivos servidos.
:::

Tutorial e runbook do cluster PostgreSQL `pg-main`: instalação, backups, bancos e usuários, acesso das
aplicações, health checks e as correções aplicadas nos nós do Kubernetes pelo caminho. Todo valor abaixo é o
que está em uso neste cluster.

**Onde ficam as coisas** (no `${ADMIN_HOST}`, a máquina de administração e de backup;
`k8s/` = `${K8S_DIR}`):

| Caminho | Conteúdo |
| --- | --- |
| `k8s/_storage/pg-pool/` | este runbook, os arquivos YAML e o `pg-healthcheck.sh` — no Git |
| `k8s/_storage/offsite/` | cópia noturna Garage → SharePoint (`../offsite/README.md`) |
| `k8s/_storage/logs/` | logs dos jobs noturnos (`../README.md`) |
| `k8s/_storage/nats/` | o runbook do NATS, mesmo padrão de armazenamento e backup |
| `k8s/_monitoring/` | Prometheus (`../../_monitoring/README.md`) |

## Conteúdo

1. [Arquitetura](#1-arquitetura)
2. [Pré-requisitos e verificações](#2-pré-requisitos-e-verificações)
3. [Armazenamento: pool Ceph e StorageClass](#3-armazenamento-pool-ceph-e-storageclass)
4. [Operadores: cert-manager, CloudNativePG, plugin Barman Cloud](#4-operadores)
5. [Destino dos backups: Garage na máquina de backup](#5-destino-dos-backups-garage-na-máquina-de-backup)
6. [Ligar o cluster ao Garage](#6-ligar-o-cluster-ao-garage)
7. [Criar o cluster Postgres](#7-criar-o-cluster-postgres)
8. [Backups agendados](#8-backups-agendados)
9. [Pooler de conexões](#9-pooler-de-conexões)
10. [Testes de failover e restauração](#10-testes-de-failover-e-restauração)
11. [Bancos e usuários](#11-bancos-e-usuários)
12. [Carregando dados](#12-carregando-dados)
13. [Conectando aplicações e ferramentas](#13-conectando-aplicações-e-ferramentas)
14. [Health check](#14-health-check)
15. [Manutenção dos nós: sincronia de relógio e espaço em disco](#15-manutenção-dos-nós-sincronia-de-relógio-e-espaço-em-disco)
16. [Solução de problemas e lições aprendidas](#16-solução-de-problemas-e-lições-aprendidas)
17. [Índice de arquivos](#17-índice-de-arquivos)
18. [Cópia externa e monitoramento](#18-cópia-externa-e-monitoramento)
19. [Outra instância: nuvem ou um cluster novo](#19-outra-instância-nuvem-ou-um-cluster-novo)

---

## 1. Arquitetura

| Componente | Roda em | Para quê |
| --- | --- | --- |
| Operador CloudNativePG (1.30) | Kubernetes, `cnpg-system` | Gerencia as instâncias Postgres, failover, backups |
| Plugin Barman Cloud | Kubernetes, `cnpg-system` | Envia o WAL e os backups base para o S3 |
| Cluster Postgres `pg-main` (PostgreSQL 18) | Kubernetes, `postgres`, uma instância por worker | Primário + 2 réplicas, replicação síncrona |
| Pooler PgBouncer `pg-main-pooler-rw` | Kubernetes, `postgres` | Pool de conexões para as aplicações |
| Pool Ceph `pg-pool` (tamanho 2) | Rook-Ceph 1.19 | Volumes do Postgres |
| Garage | `${ADMIN_HOST}` (`${ADMIN_HOST_IP}`, máquina Linux de backup, fora do cluster) | Destino de backup compatível com S3 |
| SharePoint `${OFFSITE_FOLDER}` | Microsoft 365 | Cópia externa criptografada do Garage, toda noite (§18) |
| Prometheus (`kube-prometheus-stack`) | Kubernetes, `monitoring` | Métricas; coleta do Postgres via `pg-podmonitor.yaml` (§18) |

**Nós** (sub-rede `${NODE_SUBNET}`):

| Nó | IP | Papel |
| --- | --- | --- |
| k8s-control-plane-1 | ${CP1_IP} | control plane, fonte de hora do cluster |
| k8s-control-plane-2 | ${CP2_IP} | control plane |
| k8s-control-plane-3 | ${CP3_IP} | control plane |
| k8s-worker-1 | ${WORKER1_IP} | worker, OSD do Ceph + mon.b |
| k8s-worker-2 | ${WORKER2_IP} | worker, OSD do Ceph + mon.c |
| k8s-worker-3 | ${WORKER3_IP} | worker, OSD do Ceph + mon.a |
| k8s-worker-4 | ${WORKER4_IP} | worker |

**Dimensionamento.** Cada instância Postgres tem um volume de dados de 5Gi e um volume de WAL de 2Gi. Três
instâncias em um pool Ceph de tamanho 2 usam no máximo 42GB de Ceph bruto dos 120GB; o RBD é
thin-provisioned, então o uso real é só o que o Postgres escreve.

**Backups.** Um backup base diário mais o arquivamento contínuo do WAL no Garage dão recuperação a qualquer
momento dos últimos 7 dias; uma cópia criptografada vai para o SharePoint toda noite e fica lá 30 dias.

```
pg-main ─WAL, contínuo──────────────┐
        ─backup base, diário 20:00──┴─▶ Garage pg-backups (7 dias) ─00:00─▶ SharePoint spc:pg-backups (30 dias)
```

---

## 2. Pré-requisitos e verificações

Ferramentas na máquina de administração: `kubectl` (admin do cluster), `helm`, `krew`, `jq`.
A máquina de backup precisa de Docker.

```bash
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph status   # espere HEALTH_OK
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph df
uname -r      # em cada worker; kernel >= 5.4 permite todos os recursos do RBD
```

> **Quem usa zsh:** coloque entre aspas qualquer argumento com `[*]`, por exemplo
> `-o 'custom-columns=...'`, ou o zsh tenta expandi-lo como padrão de nome de arquivo.

---

## 3. Armazenamento: pool Ceph e StorageClass

O Postgres replica os próprios dados 3 vezes, então o pool Ceph dele guarda só 2 cópias.

**`pg-storage.yaml`**

```yaml file=kubernetes/postgres/pg-storage.yaml
```

- `Retain` mantém os dados se um PVC ou o cluster for apagado por engano.
- `ext4`, não `xfs`: o xfs pode travar quando os pods rodam nos mesmos nós dos OSDs.
- `WaitForFirstConsumer` cria um volume só depois que o pod dele é agendado, então um PVC em `Pending`
  enquanto o pod não foi agendado é normal.

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-storage.yaml"
kubectl -n rook-ceph get cephblockpool pg-pool    # PHASE: Ready
```

### Removendo um volume retido

Com `Retain`, apagar um PVC deixa o PV (`Released`) e a imagem Ceph. Remova os dois de propósito:

```bash
PV=<nome-do-pv>
IMG=$(kubectl get pv $PV -o jsonpath='{.spec.csi.volumeAttributes.imageName}')
echo $IMG                                   # precisa mostrar csi-vol-...
kubectl delete pv $PV
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- rbd rm pg-pool/$IMG
```

`rbd ls pg-pool` deve listar exatamente seis imagens: dados + WAL das três instâncias do `pg-main`.

---

## 4. Operadores

### cert-manager (exigido pelo plugin Barman Cloud)

```bash
helm repo add jetstack https://charts.jetstack.io
helm upgrade --install cert-manager jetstack/cert-manager \
  --namespace cert-manager --create-namespace --set crds.enabled=true
```

### CloudNativePG

```bash
helm repo add cnpg https://cloudnative-pg.github.io/charts
helm repo update
helm upgrade --install cnpg cnpg/cloudnative-pg \
  --namespace cnpg-system --create-namespace
kubectl krew install cnpg          # plugin kubectl cnpg
```

### Plugin Barman Cloud

Pegue a URL do manifesto da versão mais recente na página de releases do GitHub
`cloudnative-pg/plugin-barman-cloud`:

```bash
kubectl apply -f https://github.com/cloudnative-pg/plugin-barman-cloud/releases/download/<VERSION>/manifest.yaml
kubectl -n cnpg-system get pods    # operador e barman-cloud Running
```

---

## 5. Destino dos backups: Garage na máquina de backup

O Garage precisa ficar no ar: se o WAL não puder ser arquivado, ele se acumula nos volumes de WAL de 2Gi, e o
Postgres para de aceitar escritas quando eles enchem. Todos os comandos desta seção rodam no `${ADMIN_HOST}`.

> O MinIO não é usado: a edição comunitária dele não distribui mais binários nem imagens.

**Armazenamento:**

```bash
sudo mkdir -p /srv/garage/meta /srv/garage/data
```

**`/etc/garage.toml`** (depois `sudo chmod 600 /etc/garage.toml`):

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

`us-east-1` corresponde à região padrão do cliente de backup e evita erros de assinatura.

**Suba o Garage** com a rede da máquina (o `-p` do Docker contornaria o `ufw`):

```bash
docker run -d --name garage --restart unless-stopped \
  --network host \
  -v /etc/garage.toml:/etc/garage.toml:ro \
  -v /srv/garage/meta:/var/lib/garage/meta \
  -v /srv/garage/data:/var/lib/garage/data \
  dxflrs/garage:<version>
```

**Inicialize o nó, o bucket e a chave:**

```bash
alias garage="docker exec -ti garage /garage"
garage status                                       # copie o ID do nó
garage layout assign -z home -c 5G <node-id>
garage layout apply --version 1
garage bucket create pg-backups
garage bucket set-quotas pg-backups --max-size 2GiB # mantenha abaixo do espaço livre em disco
garage key create pg-backup-key                     # anote o Key ID e a Secret key
garage bucket allow --read --write --owner pg-backups --key pg-backup-key
```

**Tudo o que o Garage guarda hoje:**

| Bucket | Cota | Chave | Acesso | Usado por |
| --- | --- | --- | --- | --- |
| `pg-backups` | 2GiB | `pg-backup-key` | leitura, escrita, dono | plugin Barman do CNPG (§6) |
| `nats-backups` | 512MiB | `nats-backup-key` | leitura, escrita, dono | CronJob do NATS (`../nats/README.md` §12) |
| `pg-backups`, `nats-backups` | — | `offsite-reader` | **só leitura** | `offsite-backup.sh` no ${ADMIN_HOST} (§18) |

A capacidade do layout (5G) precisa ficar acima da soma das cotas. `garage bucket info <bucket>` lista as
chaves e o tamanho de cada bucket.

**Firewall** (só os workers podem alcançar a porta S3; o script da cópia externa roda no próprio
${ADMIN_HOST} e não precisa de regra):

```bash
for ip in ${WORKER1_IP} ${WORKER2_IP} ${WORKER3_IP} ${WORKER4_IP}; do
  sudo ufw allow from $ip to any port 3900 proto tcp
done
```

Para rodar `docker` sem `sudo` (necessário para o health check):
`sudo usermod -aG docker $USER`, depois saia e entre de novo.

---

## 6. Ligar o cluster ao Garage

```bash
kubectl create namespace postgres
kubectl -n postgres create secret generic pg-backup-creds \
  --from-literal=ACCESS_KEY_ID=<garage-key-id> \
  --from-literal=ACCESS_SECRET_KEY=<garage-secret-key>
```

**`pg-objectstore.yaml`** — use o IP da máquina de backup, não um nome de host, para que o cliente use URLs
de bucket no estilo de caminho:

```yaml file=kubernetes/postgres/pg-objectstore.yaml
```

```bash
curl -fsSL "$DOCS/files/kubernetes/postgres/pg-objectstore.yaml" | envsubst "$SITE_VARS" | kubectl apply -f -
```

Aumente o `retentionPolicy` para `30d` quando `/srv/garage` tiver um disco dedicado maior.

---

## 7. Criar o cluster Postgres

**`pg-cluster.yaml`**

```yaml file=kubernetes/postgres/pg-cluster.yaml
```

- `podAntiAffinityType: required` põe cada instância em um worker diferente.
- Replicação síncrona: cada commit existe em dois nós antes de ser confirmado.
- Sem limite de CPU, para o Postgres poder usar a CPU ociosa sem ser estrangulado (o QoS mostra
  `Burstable`, como esperado).
- O bloco `managed.roles` é explicado na [seção 11](#11-bancos-e-usuários).

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-cluster.yaml"
kubectl -n postgres get pods -w
kubectl cnpg status pg-main -n postgres
```

Saudável significa: 3 instâncias prontas, dois standbys `streaming` em `quorum`, e
`Working WAL archiving: OK`.

---

## 8. Backups agendados

O WAL é arquivado continuamente (minutos depois de cada mudança), então a recuperação a qualquer momento
funciona seja qual for o agendamento do backup base. Um backup base **diário** mantém as restaurações curtas
(no máximo um dia de WAL para reaplicar) e limita o que um arquivo de WAL danificado pode custar. Com o
tamanho deste banco (o bucket inteiro tem ~11 MB) isso praticamente não custa nada.

**`pg-scheduled-backup.yaml`**

```yaml file=kubernetes/postgres/pg-scheduled-backup.yaml
```

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-scheduled-backup.yaml"
kubectl -n postgres get scheduledbackups.postgresql.cnpg.io   # pg-main-daily, 0 0 23 * * *
kubectl -n postgres get backups.postgresql.cnpg.io            # o mais novo chega a: completed
```

O horário segue a ordem noturna: Postgres 20:00 → NATS 23:30 → cópia externa 00:00 → health checks 00:30
(`../README.md`).

**De semanal para diário (nov 2026).** O cluster rodava primeiro o `pg-main-weekly` (domingos às 03:00).
Objetos do Kubernetes não podem ser renomeados, então o diário é criado e o semanal apagado:

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-scheduled-backup.yaml"
kubectl -n postgres delete scheduledbackups.postgresql.cnpg.io pg-main-weekly
```

Com `backupOwnerReference: self`, apagar o `pg-main-weekly` também apaga os **objetos `Backup`** que ele
criou, então eles somem do `kubectl get backups`. Os **dados de backup no Garage não são tocados** e continuam
utilizáveis: a recuperação lê o object store diretamente (§10), e o `retentionPolicy` do ObjectStore decide
quando os dados antigos saem.

O `kubectl cnpg status` mostra a janela de recuperação (primeiro e último ponto restauráveis).

---

## 9. Pooler de conexões

**`pg-pooler.yaml`**

```yaml file=kubernetes/postgres/pg-pooler.yaml
```

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-pooler.yaml"
```

**Regra de multi-inquilino:** com pool por transação, defina o inquilino da segurança por linha com
`SET LOCAL app.tenant_id = '...'` dentro de cada transação. Um `SET` simples fica preso à conexão de servidor
do pool e pode vazar para o próximo cliente.

---

## 10. Testes de failover e restauração

### Failover

```bash
kubectl cnpg status pg-main -n postgres         # anote o primário
kubectl -n postgres delete pod <primary-pod>
kubectl cnpg status pg-main -n postgres         # um standby é promovido em segundos
```

### Restauração (repita a cada 3 meses)

Escreva uma linha de marcação no `pg-main` e force uma troca de WAL, para que o teste prove a reaplicação do
WAL além do backup base:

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
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-restore-test.yaml"
kubectl cnpg status pg-restore-test -n postgres
kubectl cnpg psql pg-restore-test -n postgres -- -d platform -c 'SELECT * FROM restore_check;'
```

O cluster de restauração intencionalmente não tem configuração de backup própria. Se o próprio Garage se
perder, primeiro copie os backups de volta do SharePoint para um novo bucket do Garage
(`../offsite/README.md`, "Restaurações"), depois restaure exatamente como acima. Limpeza:

```bash
kubectl cnpg psql pg-main -n postgres -- -d platform -c 'DROP TABLE restore_check;'
kubectl delete -f pg-restore-test.yaml
# depois remova o PV Released e a imagem Ceph dele (seção 3)
```

---

## 11. Bancos e usuários

Bancos e usuários são declarados em YAML, então são recriados automaticamente se o cluster for reconstruído a
partir destes arquivos. Exemplo: usuário e banco `iot`.

**1. Secret da senha** — o `username` precisa ser exatamente o nome do papel:

```bash
NEWPASS=$(openssl rand -base64 24 | tr -d '/+=')
kubectl -n postgres create secret generic pg-iot-user \
  --type=kubernetes.io/basic-auth \
  --from-literal=username=iot \
  --from-literal=password="$NEWPASS" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n postgres label secret pg-iot-user cnpg.io/reload=true --overwrite
echo "$NEWPASS"      # guarde-a em um gerenciador de senhas
```

O rótulo `cnpg.io/reload` faz o CNPG aplicar automaticamente as mudanças de senha do secret. O mesmo comando
troca a senha depois.

**2. Papel** — o bloco `managed.roles` no `pg-cluster.yaml` (seção 7), depois:

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-cluster.yaml"
kubectl -n postgres get cluster pg-main -o jsonpath='{.status.managedRolesStatus}{"\n"}'
```

`iot` precisa aparecer em `reconciled`. Qualquer erro aparece em `cannotReconcile`.

**3. Banco** — **`pg-db-iot.yaml`**

```yaml file=kubernetes/postgres/pg-db-iot.yaml
```

```bash
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-db-iot.yaml"
kubectl -n postgres get database        # APPLIED: true
```

| Banco | Dono | Secret das credenciais |
| --- | --- | --- |
| `platform` | `platform` | `pg-main-app` (criado pelo CNPG) |
| `iot` | `iot` | `pg-iot-user` |

---

## 12. Carregando dados

Envie um arquivo SQL direto para o pod primário: sem port-forward, sem Docker local, e o `psql` 18 do pod
corresponde ao servidor. `SET ROLE iot` faz os novos objetos pertencerem ao `iot` em vez do `postgres`.

```bash
PRIMARY=$(kubectl -n postgres get cluster pg-main -o jsonpath='{.status.currentPrimary}')

{ echo "SET ROLE iot;"; cat seed.sql; } | kubectl -n postgres exec -i "$PRIMARY" -c postgres -- \
  psql -d iot --single-transaction -v ON_ERROR_STOP=1

kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c '\dt'   # Owner: iot
```

Se falhar, nada fica (transação única). Linhas com `OWNER TO <outro papel>` ou `CREATE EXTENSION` não rodam
como `iot`; confira antes com `grep -nE "OWNER TO|CREATE EXTENSION|GRANT|REVOKE" seed.sql`.

### Vendo e exportando dados

```bash
kubectl -n postgres exec -it "$PRIMARY" -c postgres -- psql -d iot     # interativo (\dt, \d tabela, \x, \q)
kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c 'select * from devices limit 20;'

for t in assets devices sensors device_buses modbus_channels; do
  kubectl -n postgres exec "$PRIMARY" -c postgres -- psql -d iot -c \
    "\copy (select * from $t) to stdout with csv header" > "$t.csv"
done
```

---

## 13. Conectando aplicações e ferramentas

### Aplicações dentro do cluster (qualquer namespace)

```
postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require
```

Guarde-a em um Secret no namespace da aplicação, não na imagem:

```bash
kubectl -n <app-namespace> create secret generic iot-db \
  --from-literal=DATABASE_URL='postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require'
```

Referencie-o no Deployment com `envFrom: - secretRef: { name: iot-db }`.

Teste de dentro do cluster:

```bash
kubectl -n postgres run pgtest --rm -it --image=postgres:18-alpine --restart=Never -- \
  psql "postgres://iot:<password>@pg-main-pooler-rw.postgres.svc:5432/iot?sslmode=require" \
  -c 'select count(*) from devices;'
```

### De uma estação de trabalho (desenvolvimento)

```bash
kubectl -n postgres port-forward svc/pg-main-rw 5432:5432       # deixe rodando
```

```
DATABASE_URL=postgres://iot:<password>@localhost:5432/iot?sslmode=require
```

- `pg-main-rw` sempre aponta para o primário atual (use-o para trabalho de administração e de esquema).
- Se a porta 5432 estiver ocupada localmente, encaminhe `15432:5432` e use `localhost:15432`.
- De dentro de um contêiner Docker local, use `host.docker.internal` em vez de `localhost`.
- Codifique na URL as senhas que contenham `@ : / # %`.

### VS Code

1. Instale a extensão **PostgreSQL** (`ms-ossdata.vscode-pgsql`).
2. Acrescente uma conexão: host `localhost`, porta `5432`, banco `iot`, usuário `iot`, modo SSL `require`
   (com o port-forward rodando).
3. Deixe o modo de acesso do Copilot da extensão como somente leitura para bancos com dados reais.
4. Use `@pgsql` no Copilot Chat, ou o modo Agente para tarefas de vários passos.
5. Coloque o contexto do projeto para a IA em `.github/copilot-instructions.md`.

---

## 14. Health check

O `pg-healthcheck.sh` verifica o Ceph, o cluster Postgres, os backups, o pooler, volumes que sobraram e o
Garage. Ele fica nesta pasta e roda toda noite no `${ADMIN_HOST}` (que tem o `kubectl` e o contêiner do
Garage), pelo crontab em `../README.md`:

```
35 0 * * * cd $K/_storage/pg-pool && ./pg-healthcheck.sh >> $L/pg-healthcheck.log 2>&1
```

À mão: `cd k8s/_storage/pg-pool && ./pg-healthcheck.sh; echo "exit=$?"`.
Código de saída: `0` tudo OK, `1` avisos, `2` falhas.

| Verificação | Age quando |
| --- | --- |
| Saúde do Ceph e uso bruto | não `HEALTH_OK`, ou uso em 70% |
| Estado do Postgres, instâncias, replicação | menos de 3 prontas, sem standby síncrono |
| Uso dos volumes de dados e de WAL | 80% cheios |
| Arquivamento do WAL, janela de recuperação | erro de arquivamento, sem backup base |
| Último backup base | mais velho que o limite do script — **reduza-o de 8 dias para 2** agora que os backups são diários |
| PVs Released | sobras ocupando espaço no Ceph |
| Contêiner e disco do Garage | parado, ou disco 80% cheio |

O que o script não consegue verificar: rode o teste de restauração (seção 10) a cada três meses. A segunda
cópia dos dados do Garage agora existe fora do local (§18); o resultado dela fica no `offsite-backup.log`.

---

## 15. Manutenção dos nós: sincronia de relógio e espaço em disco

### Sincronia de relógio (chrony)

Os monitores do Ceph exigem relógios a menos de 50ms uns dos outros. O `systemd-timesyncd` deixava os nós
derivarem até 240ms entre si, então todo nó roda o **chrony**: o `k8s-control-plane-1` sincroniza com o pool
do NTP.br e serve a hora para a sub-rede; todos os outros nós o seguem, com o pool da internet como reserva.

**No k8s-control-plane-1:**

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
sudo tee /etc/chrony/conf.d/local-server.conf <<'EOF'
local stratum 10
allow ${NODE_SUBNET}
EOF
sudo systemctl restart chrony
```

`local stratum 10` continua servindo a hora se os servidores da internet ficarem inalcançáveis.

**Em todos os outros nós** (control-plane-2/3, todos os workers, ${ADMIN_HOST}):

```bash
sudo apt install -y chrony
echo "pool br.pool.ntp.org iburst maxsources 4" | sudo tee /etc/chrony/sources.d/br-pool.sources
echo "server ${CP1_IP} iburst prefer" | sudo tee /etc/chrony/sources.d/cluster.sources
sudo systemctl restart chrony
```

**Verifique:**

```bash
hostname; chronyc -n sources; chronyc tracking | grep -E "Reference ID|System time|Leap status"
kubectl -n rook-ceph exec -it deploy/rook-ceph-tools -- ceph time-sync-status
```

Espere `^*` na fonte selecionada, `Leap status: Normal`, e todo monitor `HEALTH_OK` com desvio perto de 0.

### Espaço em disco

Os monitores do Ceph guardam os dados no disco raiz de cada nó (`/var/lib/rook`) e avisam abaixo de 30%
livres. Limpeza segura em todo nó:

```bash
sudo crictl rmi --prune                     # imagens de contêiner sem uso
sudo journalctl --vacuum-size=200M          # logs de sistema antigos
sudo sed -i 's/^#\?SystemMaxUse=.*/SystemMaxUse=200M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald     # limita o journal de vez
```

Nunca apague nada dentro de `/var/lib/rook`.

**Correção duradoura:** os discos de 98GB dos nós dão só 48GB ao volume raiz. Confira `sudo vgs`; se o
`VFree` mostrar espaço, estenda com o sistema rodando (sem reiniciar):

```bash
sudo lvextend -r -l +100%FREE /dev/ubuntu-vg/ubuntu-lv
df -h /
```

---

## 16. Solução de problemas e lições aprendidas

| Sintoma | Causa | Solução |
| --- | --- | --- |
| Pod do Postgres `Pending`, "Insufficient cpu/memory" | reservas dos workers esgotadas | Recursos do Postgres reduzidos; driver CSI do CephFS (sem uso) desligado |
| PVCs `Pending` | Normal com `WaitForFirstConsumer` até o pod ser agendado | Corrija o agendamento do pod |
| Pods do CSI do CephFS reservando recursos | Driver ligado, mas nenhum CephFilesystem existe | `ROOK_CSI_ENABLE_CEPHFS: "false"` no `rook-ceph-operator-config`, depois apague `drivers.csi.ceph.io/rook-ceph.cephfs.csi.ceph.com` |
| `helm upgrade` tenta tomar posse de recursos | Versão do chart não fixada, então o Helm puxou a mais nova | Sempre passe o `--version` que o `helm list` mostra |
| `clock skew detected on mon.X` | timesyncd derivando, respostas NTP descartadas | chrony em todos os nós (seção 15) |
| `mons are low on available space` | Discos raiz com menos de 30% livres | Limpeza de imagens, limite do journal, estender o LVM |
| Banco `APPLIED false`, "role does not exist" | Papel ainda não reconciliado | Confira o `managedRolesStatus` |
| "username in secret does not match role" | O `username` do secret difere do nome do papel | Recrie o secret com o nome exato do papel |
| `zsh: no matches found` | zsh expandindo `[*]` | Coloque o argumento entre aspas |
| `permission denied: ./script.sh` | Arquivo não executável | `chmod +x` ou rode com `bash` |
| Volume de WAL enchendo | Arquivamento do WAL falhando | Restabeleça rápido o acesso ao Garage |
| Backups base listados pelo `kubectl get backups` sumiram | o `ScheduledBackup` deles foi apagado (`backupOwnerReference: self`) | esperado; os dados continuam no Garage e restauráveis (§8) |
| O health check avisa "latest base backup older than …" logo depois da troca para diário | limite ainda configurado para semanal | reduza-o no `pg-healthcheck.sh` (§14) |
| Todo pod falha nas consultas DNS (`server misbehaving` de 169.254.25.10) | CoreDNS fora; os caches DNS dos nós respondem SERVFAIL | `kubectl -n kube-system get pods -l k8s-app=kube-dns`; veja o runbook do NATS §18 (incidente de 5 de nov de 2026) |

Notas adicionais:

- As configurações do Rook alteradas com `kubectl patch` são desconhecidas para o Helm. No próximo
  `helm upgrade` do Rook, acrescente `--set csi.enableCephfsDriver=false`.
- Depois de mudar o tamanho do disco de backup, atualize juntos a capacidade do layout do Garage, a cota do
  bucket e o `retentionPolicy`.
- Mantenha todos os arquivos YAML deste README no Git, hospedado fora da máquina de backup.
- Nunca commite segredos: as senhas ficam em Secrets do Kubernetes e no gerenciador de senhas.

---

## 17. Índice de arquivos

| Arquivo | Seção | Para quê |
| --- | --- | --- |
| `pg-storage.yaml` | 3 | Pool Ceph `pg-pool` e StorageClass `rook-ceph-block-pg` |
| `/etc/garage.toml` (${ADMIN_HOST}) | 5 | Configuração do Garage |
| `pg-objectstore.yaml` | 6 | Destino dos backups (Garage) e retenção |
| `pg-cluster.yaml` | 7, 11 | Cluster Postgres `pg-main` e papéis gerenciados |
| `pg-scheduled-backup.yaml` | 8 | Backup base diário `pg-main-daily` (23:00 UTC) |
| `pg-pooler.yaml` | 9 | Pooler PgBouncer |
| `pg-restore-test.yaml` | 10 | Cluster temporário de teste de restauração |
| `pg-db-iot.yaml` | 11 | Banco `iot` |
| `pg-healthcheck.sh` | 14 | Script de health check (cron 00:35) |
| `pg-podmonitor.yaml` | 18 | Coleta do Prometheus para o `pg-main` e o pooler |
| `../offsite/offsite-backup.sh` | 18 | Cópia externa noturna do Garage para o SharePoint |
| `/etc/chrony/...` (todos os nós) | 15 | Configuração de sincronia de relógio |

Segredos (criados com `kubectl`, nunca guardados no Git): `pg-backup-creds`, `pg-iot-user`, `pg-main-app`
(gerado pelo CNPG) e o `iot-db` de cada aplicação.

---

## 18. Cópia externa e monitoramento

### Cópia externa

O Garage e o ${ADMIN_HOST} são uma máquina só: um disco perdido levaria todos os backups com ele. Toda noite
às 00:00, o `../offsite/offsite-backup.sh` copia o `pg-backups` (e os backups do NATS) para o SharePoint,
criptografados pelo rclone com duas senhas guardadas no gerenciador de senhas. Ele só copia — um Garage
quebrado ou esvaziado não consegue apagar a cópia externa — e mantém 30 dias lá. Configuração, verificações e
restaurações: `../offsite/README.md`.

```bash
rclone ls spc:pg-backups | tail          # o que está fora (nomes legíveis, conteúdos criptografados)
grep -E 'OK|FAIL' k8s/_storage/logs/offsite-backup.log | tail
```

### Monitoramento

O Prometheus roda no namespace `monitoring` (`../../_monitoring/README.md`) e pega PodMonitors de todo
namespace. O `pg-podmonitor.yaml` coleta o exportador de métricas do CNPG de cada instância e do pooler.
**Ainda não aplicado** — confira os rótulos que ele seleciona, depois aplique:

```bash
kubectl -n postgres get pods --show-labels | grep -oE 'cnpg.io/(cluster|podRole|poolerName)=[^,]*' | sort | uniq -c
#   espere cnpg.io/cluster=pg-main, cnpg.io/podRole=instance (3) e cnpg.io/poolerName=pg-main-pooler-rw (2)
kubectl apply -f "$DOCS/files/kubernetes/postgres/pg-podmonitor.yaml"
sleep 60
kubectl -n monitoring exec sts/prometheus-kps-prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'up{namespace="postgres"}'   # 5 × "=> 1"
```

Se o `cnpg.io/podRole` não existir nesta versão do CNPG, remova essa linha do primeiro PodMonitor. Consultas
úteis: `cnpg_collector_up`, `cnpg_pg_replication_lag`, `cnpg_pg_wal_archive_status`, `cnpg_backends_total`. No
Grafana (organização Ops), importe o dashboard do CloudNativePG (ID **20417**).

---

## 19. Outra instância: nuvem ou um cluster novo

| Peça | Este cluster | Outro cluster / nuvem |
| --- | --- | --- |
| Armazenamento (§3) | Pool Ceph `pg-pool`, `rook-ceph-block-pg` | armazenamento em bloco do provedor (ex. AWS `gp3`) em `storage.storageClass` / `walStorage.storageClass`; dispense o `pg-storage.yaml` |
| Operadores (§4) | cert-manager, CNPG, plugin Barman | os mesmos três, com versões fixadas |
| Destino dos backups (§5–6) | Garage no ${ADMIN_HOST} | qualquer S3: AWS S3, Cloudflare R2, Backblaze B2 — troque `endpointURL` (remova-o para a AWS), `destinationPath` e o Secret; o resto é idêntico |
| Cópia externa (§18) | SharePoint via rclone | em um S3 de nuvem com versionamento e object lock, use replicação de bucket para uma segunda região |
| Cluster, pooler, papéis, bancos (§7–11) | como escrito | como escrito; dimensione os recursos para os nós |
| Monitoramento (§18) | kube-prometheus-stack | o mesmo chart ou o Prometheus gerenciado do provedor; mantenha o `pg-podmonitor.yaml` |

Movendo os dados daqui para um cluster novo: inicie-o com `recovery` a partir do object store deste cluster (o
cluster de restauração do §10 é exatamente isso), depois aponte as aplicações para ele.
