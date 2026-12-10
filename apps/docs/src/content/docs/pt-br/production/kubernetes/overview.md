---
title: Visão geral do Kubernetes
description: O que o cluster fornece, o que o chart do zc8 instala e a ordem de instalação.
---

No Kubernetes o cluster fornece a plataforma com estado (armazenamento, PostgreSQL, NATS, monitoramento) e
o chart `deploy/helm/zc8` instala o zc8 por cima dela.

## Ordem de instalação

| Passo | O quê | Guia |
| --- | --- | --- |
| 1 | Armazenamento em bloco replicado (Rook-Ceph), um pool + StorageClass por carga | [Armazenamento](/docs/pt-br/production/kubernetes/storage/) |
| 2 | cert-manager, CloudNativePG, cluster PostgreSQL com backups | [PostgreSQL](/docs/pt-br/production/kubernetes/postgres/) |
| 3 | Monitoramento: kube-prometheus-stack, alertas por e-mail | [Monitoramento](/docs/pt-br/production/kubernetes/monitoring/) |
| 4 | NATS + JetStream, 3 nós, TLS, chaves do auth callout | [NATS](/docs/pt-br/production/kubernetes/nats/) |
| 5 | zc8: API, web, serviços Go, migrações | [Chart do zc8](/docs/pt-br/production/kubernetes/zc8/) |
| 6 | Gateways de vídeo (opcional): MediaMTX + zctv-agent, entrada RTMP | [Vídeo](/docs/pt-br/production/kubernetes/media/) |
| 7 | Backups fora do cluster | [Backups](/docs/pt-br/production/kubernetes/backups/) |

O monitoramento vem antes do NATS e do zc8 porque os charts deles criam `PodMonitor`s, que precisam das
CRDs do Prometheus Operator.

## Requisitos do cluster

- Kubernetes 1.30+ com 3 nós de control plane e 3+ workers (testado em um cluster kubespray).
- Discos brutos em pelo menos 3 workers para os OSDs do Ceph (um por nó, domínio de falha = host).
- Um ingress controller (ingress-nginx ou Kong) e uma forma de alcançá-lo de fora.
- `kubectl`, `helm` 3 com o plugin `helm-diff`, em uma máquina de administração.
- Opcional: KEDA (o parser escala pela fila do JetStream), MetalLB (um IP de LoadBalancer para WebRTC em
  bare metal).

## Hábitos que evitam incidentes

- **Sempre fixe a versão dos charts** (`--version`) e mantenha os arquivos de values no Git. Um
  `helm upgrade` sem versão pula para o chart mais novo.
- **`helm diff upgrade` antes de todo `helm upgrade`.**
- **Segredos são criados com `kubectl create secret`, nunca commitados.** Use pipe
  (`... | kubectl create secret generic x --from-file=chave=/dev/stdin`) para que nunca apareçam no
  terminal nem no histórico do shell.
- **Um pool do Ceph por carga, com cota**, para que uma aplicação não encha o cluster.
- **Um script de verificação somente leitura por componente**, rodado depois de cada mudança.
