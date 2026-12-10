---
title: Ambientes
description: Desenvolvimento local versus produção, e as duas formas de rodar em produção.
---

As mesmas imagens de contêiner rodam em todo lugar; o que muda é quantas réplicas rodam e onde.

| | Desenvolvimento local | Produção: uma máquina | Produção: Kubernetes |
| --- | --- | --- | --- |
| **Para** | Alterar o código do zc8 | Um Pi, uma VM, um servidor de laboratório | Um cluster de campus ou empresa |
| **Arquivos** | `infra/docker/docker-compose.yaml` | `deploy/node/compose.yaml` + `.env` | `deploy/helm/zc8` + seus values |
| **NATS** | cluster de 3 nós (como em produção) | 1 nó | 3 nós, JetStream replicado |
| **Serviços Go** | cada um no seu contêiner | todos em um contêiner (`services/edge`) | um Deployment cada, escalados separadamente |
| **API / web** | na sua máquina, hot reload (também como contêineres) | contêineres | Deployments atrás do ingress |
| **PostgreSQL** | um Postgres 18 local | contêiner no mesmo Compose | CloudNativePG, 3 instâncias, backups |
| **HTTPS** | não (`http://localhost`) | Caddy + Let's Encrypt | cert-manager / seu ingress |
| **Monitoramento** | `--profile observability` | `--profile observability` (VictoriaMetrics) | kube-prometheus-stack + alertas |
| **Guia** | [Desenvolvimento local](/docs/pt-br/development/local/) | [Docker Compose](/docs/pt-br/production/docker-compose/) | [Kubernetes](/docs/pt-br/production/kubernetes/overview/) |

## Regras que os mantêm separados

- **Desenvolvimento local é sempre Docker Compose.** Nada nele foi feito para ser acessível pela
  internet: senhas fixas de desenvolvimento, HTTP simples, as identidades de teste do NATS.
- **Produção nunca usa o arquivo Compose de desenvolvimento.** Usa `deploy/node` (uma máquina) ou o chart
  Helm (Kubernetes), com seus próprios segredos gerados.
- **Uma máquina de desenvolvimento nunca escreve em um banco ou broker de produção.** Aponte a stack local
  só para serviços locais.
- **Imagens de produção são construídas e versionadas** (`docker buildx bake`), nunca construídas no
  servidor a partir de uma cópia com mudanças não commitadas.
