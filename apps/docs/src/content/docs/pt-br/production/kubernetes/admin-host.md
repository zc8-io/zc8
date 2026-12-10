---
title: "Organização na máquina de administração"
description: "Onde ficam os runbooks, as chaves, os backups e os jobs noturnos na máquina de administração."
---

Runbooks dos serviços com estado no cluster Kubernetes de ${DOMAIN}. Uma pasta por ferramenta;
`platform-setup.md` é o guia que atravessa todas (cada passo, na ordem em que um cluster novo é montado).

| Pasta | Ferramenta | O que tem |
| --- | --- | --- |
| [`platform-setup.md`](/docs/pt-br/production/kubernetes/platform-setup/) | todas | Montagem passo a passo da plataforma inteira: Rook-Ceph, PostgreSQL, Prometheus, NATS atrás do Kong, backups |
| [`prometheus/`](/docs/pt-br/production/kubernetes/monitoring/) | kube-prometheus-stack | Runbook, values do Helm (`values-kps.yaml`), seu pool Ceph + StorageClass |
| [`nats/`](/docs/pt-br/production/kubernetes/nats/) | NATS + JetStream | Runbook, armazenamento, bootstrap da autenticação, TLS, streams, network policy, backup noturno, mudanças na entrada; `reference/` = auth callout + a cópia do prompt de projeto que fica no cluster |
| [`postgres/`](/docs/pt-br/production/kubernetes/postgres/) | CloudNativePG | Runbook (`README.md`, atual), o guia completo anterior (`setup-guide.md`), health check, PodMonitor, backups agendados |
| [`backups/`](/docs/pt-br/production/kubernetes/backups/) | Garage, rclone, logrotate | A cadeia de backup (cluster → Garage no ${ADMIN_HOST} → SharePoint), jobs noturnos, crontab, logs, conferência da manhã |

## Onde ficam na máquina de administração

Os runbooks são executados no **${ADMIN_HOST}** (`${ADMIN_HOST_IP}`), onde o inventário do kubespray os guarda em
`k8s/` = `${K8S_DIR}`. Os caminhos nos
runbooks (`k8s/_storage/...`, `k8s/_monitoring`) são esses caminhos da máquina:

| Neste repositório | No ${ADMIN_HOST} |
| --- | --- |
| `prometheus/` | `k8s/_monitoring/` |
| `nats/` | `k8s/_storage/nats/` |
| `postgres/` | `k8s/_storage/pg-pool/` |
| `backups/` | `k8s/_storage/` (README, `.gitignore`), `k8s/_storage/offsite/`, `k8s/_storage/logs/` |

Só no ${ADMIN_HOST} (não copiados aqui): chaves e credenciais do NATS (`.nsc/`, `out/`, `backups/`), logs dos
jobs e alguns arquivos do NATS que o runbook lista — `values-nats.yaml`, `nats-healthcheck.sh`, os arquivos
do Kong (`04-kong-*`), `renew-public-cert.sh`, `test/`. Segredos nunca vão para o Git (veja `backups/README.md` §7).

O projeto do NATS do lado da aplicação (subjects, streams, auth callout como o zc8 os usa) está em
[Projeto do NATS](/docs/pt-br/engineering/nats-design/); as decisões da plataforma, no
[Registro de decisões](/docs/pt-br/engineering/decisions/).
