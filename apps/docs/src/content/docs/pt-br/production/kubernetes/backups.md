---
title: "Backups e jobs noturnos"
description: "A cadeia de backup do cluster para o Garage e uma cópia externa criptografada, o agendamento noturno, o crontab, os logs e a conferência da manhã."
---

:::tip[Arquivos desta página]
Servidos em `$DOCS/files/backups/` ([todos os arquivos](/docs/pt-br/reference/files/)). Carregue seus [valores do site](/docs/pt-br/production/kubernetes/site-values/) uma vez; `zc8_fetch backups` baixa esta pasta com eles preenchidos, e as linhas `kubectl apply -f` abaixo já apontam para os arquivos servidos.
:::

Visão geral dos serviços com estado no cluster, para onde vão os backups deles, e os jobs noturnos no
`${ADMIN_HOST}` que os copiam e conferem. Cada serviço tem o próprio runbook; esta página os amarra.

`k8s/` = `${K8S_DIR}` no
${ADMIN_HOST} (`${ADMIN_HOST_IP}`), a máquina de administração que também roda o Garage.

## Conteúdo

1. [Organização](#1-organização)
2. [A cadeia de backup](#2-a-cadeia-de-backup)
3. [Agendamento noturno](#3-agendamento-noturno)
4. [Crontab no ${ADMIN_HOST}](#4-crontab-no-admin_host)
5. [Logs e rotação](#5-logs-e-rotação)
6. [Conferência da manhã](#6-conferência-da-manhã)
7. [O que nunca vai para o Git](#7-o-que-nunca-vai-para-o-git)
8. [Instalando tudo do zero](#8-instalando-tudo-do-zero)

---

## 1. Organização

```
k8s/
  _storage/
    README.md            esta página
    .gitignore           chaves, credenciais, backups e logs ficam fora do Git
    pg-pool/             PostgreSQL pg-main (CNPG): runbook, YAML, pg-healthcheck.sh
    nats/                NATS + JetStream: runbook, values, scripts, nats-healthcheck.sh
      .nsc/ out/           chaves e credenciais do NATS (secretas, só locais)
      backups/             cópias de .nsc + out criptografadas com age (só locais)
    offsite/             offsite-backup.sh: Garage → SharePoint, criptografado
    logs/                logs dos jobs noturnos + logrotate.conf
  _monitoring/           Prometheus (kube-prometheus-stack): runbook, values
```

| Runbook | Cobre |
| --- | --- |
| `pg-pool/README.md` | Pool Ceph, CNPG, Barman, configuração do Garage, backups base diários, teste de restauração, usuários e bancos |
| `nats/README.md` | NATS em HA, autenticação, TLS, Kong, streams, network policy, backups do NATS, clientes |
| `offsite/README.md` | rclone para o SharePoint, criptografia, restaurações quando o Garage ou o ${ADMIN_HOST} se perde |
| `../_monitoring/README.md` | Prometheus, acesso ao Grafana, alertas |

## 2. A cadeia de backup

```
                          no cluster                           ${ADMIN_HOST}                    fora do local
Postgres pg-main ── Barman: WAL contínuo ────────────▶ ┐
                 ── backup base diário 20:00 ────────▶ ├ Garage pg-backups (7 d) ─┐
NATS            ── CronJob nats-backup 23:30 ───────▶ ┘ Garage nats-backups (14 d)┼─ offsite-backup.sh 00:00 ─▶ SharePoint
Chaves do NATS (${ADMIN_HOST}) ── quando mudam, criptografadas com age ──▶ _storage/nats/backups ┘   ${OFFSITE_FOLDER} (30 d)
```

| O quê | Feito por | Primeira cópia | Cópia externa |
| --- | --- | --- | --- |
| Backups base + WAL do Postgres | plugin Barman do CNPG (cluster) | Garage `pg-backups`, 7 dias, recuperação a um ponto no tempo | `spc:pg-backups`, 30 dias |
| GAPS do NATS + configurações dos streams | CronJob `nats-backup` (cluster) | Garage `nats-backups`, 14 dias | `spc:nats-backups`, 30 dias |
| Chaves do NATS `.nsc` + `out` | `offsite-backup.sh` passo 0 (${ADMIN_HOST}) | `nats/backups/*.age` | `spc:nsc` |

Os dados do Postgres e do NATS chegam ao Garage pela rede, a partir do cluster: pods do Kubernetes não
conseguem escrever em uma pasta do ${ADMIN_HOST}, e nem precisam. O Garage *é* o disco do ${ADMIN_HOST},
e é por isso que a cópia externa importa.

## 3. Agendamento noturno

A ordem importa: cada passo usa o que o anterior produziu.

| Horário (São Paulo) | Job | Onde é definido |
| --- | --- | --- |
| contínuo | WAL do Postgres → Garage | CNPG (`pg-pool/pg-objectstore.yaml`) |
| 20:00 | Backup base do Postgres → Garage | `pg-pool/pg-scheduled-backup.yaml` (`0 0 23 * * *`, UTC) |
| 23:30 | Backup do NATS → Garage | `nats/06-backup.yaml` (`30 23 * * *`, hora local dos nós deste cluster) |
| 00:00 | cópia externa → SharePoint (+ backup das chaves do NATS se mudaram) | crontab |
| 00:30 | health check do NATS | crontab |
| 00:35 | health check do Postgres | crontab |
| 01:00, dia 1º do mês | rotação de logs | crontab |

Os agendamentos do CNPG rodam em UTC; CronJobs do Kubernetes usam o fuso do controller, a menos que
`timeZone` esteja definido (`06-backup.yaml` define `America/Sao_Paulo`).

## 4. Crontab no ${ADMIN_HOST}

Edite com `crontab -e` (guardado em `/var/spool/cron/crontabs/${ADMIN_USER}`; nunca edite esse arquivo
diretamente). Mostre com `crontab -l`.

```
# --- backups e verificações do k8s (${ADMIN_HOST}) ---
PATH=/usr/local/bin:/usr/bin:/bin
K=${K8S_DIR}
L=${K8S_DIR}/_storage/logs

# 00:00  cópia externa Garage → SharePoint (depois do Postgres 20:00 e do NATS 23:30)
0 0 * * * $K/_storage/offsite/offsite-backup.sh >> $L/offsite-backup.log 2>&1

# 00:30 / 00:35  health checks (${ZC8_HOST} precisa resolver para o Kong no ${ADMIN_HOST})
30 0 * * * cd $K/_storage/nats && PUBLIC_HOST=${ZC8_HOST} ./nats-healthcheck.sh >> $L/nats-healthcheck.log 2>&1
35 0 * * * cd $K/_storage/pg-pool && ./pg-healthcheck.sh >> $L/pg-healthcheck.log 2>&1

# 01:00 no dia 1º  rotaciona os logs acima
0 1 1 * * /usr/sbin/logrotate -s $L/.logrotate.state $L/logrotate.conf
```

- `PATH`: o cron começa com um mínimo; o `kubectl` fica em `/usr/local/bin`.
- O cron não expande uma variável dentro da definição de outra, então o `L` é escrito por inteiro.
- Todo script sai com `0` OK, `1` avisos, `2` falhas. Com o Alertmanager tendo um receiver
  (`../_monitoring/README.md`), as falhas podem notificar em vez de esperar em um log.

Para testar uma linha, rode o comando dela à mão. Para mudar os horários, mantenha a ordem do §3.

## 5. Logs e rotação

Todos os logs noturnos ficam em `_storage/logs/`. O `logrotate.conf` mantém 12 gerações mensais, comprimidas
(`copytruncate`, então o cron continua escrevendo no mesmo arquivo).

```bash
L=${K8S_DIR}/_storage/logs
/usr/sbin/logrotate -d -s $L/.logrotate.state $L/logrotate.conf   # simulação
ls -l $L
```

Movendo a partir do `$HOME` (onde ficavam os primeiros logs e scripts):

```bash
K=${K8S_DIR}
mkdir -p $K/_storage/logs
mv ~/*healthcheck.log ~/offsite-backup.log $K/_storage/logs/ 2>/dev/null
mv ~/pg-healthcheck.sh $K/_storage/pg-pool/ 2>/dev/null       # confira os caminhos dele: grep -n 'HOME\|/home/'
mv ~/nats-healthcheck.sh $K/_storage/nats/ 2>/dev/null
```

## 6. Conferência da manhã

```bash
L=${K8S_DIR}/_storage/logs
grep -h -E 'WARN|FAIL|done:' $L/offsite-backup.log | tail -5
grep -h -E 'WARN|FAIL' $L/nats-healthcheck.log $L/pg-healthcheck.log | tail
kubectl -n postgres get backups.postgresql.cnpg.io | tail -3          # o mais novo: completed
kubectl -n nats get jobs | tail -3                                     # o nats-backup mais novo: Complete
rclone size spc:                                                       # total fora do local
```

## 7. O que nunca vai para o Git

O `_storage/.gitignore` cobre isso; confira antes de todo commit com
`git status --short _storage`.

| Item | Por quê |
| --- | --- |
| `nats/.nsc/`, `nats/out/*` (exceto `values-auth.yaml`) | chaves mestras e credenciais de serviço do NATS |
| `nats/backups/` | criptografados, mas ainda são as chaves |
| `logs/*` (exceto `logrotate.conf`) | saída da máquina |
| `~/.config/offsite-backup.env`, `~/.config/rclone/rclone.conf` | já fora do repositório |
| Chaves privadas de certificados (`privkey.pem`) | destruídas depois do uso (`nats/README.md` §6.2) |

Senhas e chaves que precisam sobreviver à perda do ${ADMIN_HOST} ficam no gerenciador de senhas:
a chave privada do age, as duas senhas do `spc` e o `rpc_secret` do Garage.

## 8. Instalando tudo do zero

A ordem usada neste cluster, e a que se deve seguir em um novo (em outro provedor, troque o Ceph pelo
armazenamento em bloco dele e o Garage pelo S3 dele — cada runbook tem uma seção "outra instância"):

| # | Passo | Runbook |
| --- | --- | --- |
| 1 | Nós: chrony, espaço em disco, Rook-Ceph saudável | `pg-pool` §2, §15 |
| 2 | cert-manager | `pg-pool` §4 |
| 3 | Garage no ${ADMIN_HOST}: `pg-backups`, `nats-backups`, chaves, firewall | `pg-pool` §5, `nats` §12.1 |
| 4 | Postgres: armazenamento, CNPG + Barman, ObjectStore, cluster, backups diários, pooler, teste de restauração | `pg-pool` §3–10 |
| 5 | Prometheus (antes do NATS: o PodMonitor dele precisa das CRDs) | `../_monitoring` |
| 6 | NATS: armazenamento, autenticação, segredos, TLS, Helm, Kong, streams, network policy, job de backup | `nats` §3–12 |
| 7 | Cópia externa: rclone, `sp`, `spc`, chave só de leitura, primeira execução | `offsite` §2–3 |
| 8 | Crontab e rotação de logs | esta página §4–5 |
| 9 | Organização Ops do Grafana, dashboards; PodMonitor do Postgres | `../_monitoring`, `pg-pool` §18 |
| 10 | Testes de restauração (Postgres, GAPS do NATS, chaves do NATS, a partir do SharePoint) | `pg-pool` §10, `offsite` §5 |
