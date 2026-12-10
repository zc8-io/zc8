---
title: O que é o zc8
description: As peças do zc8 e como os dados passam por elas.
---

O zc8 é uma plataforma de IoT multi-inquilino. Uma **organização** (um campus, uma empresa) é dona de
dispositivos, ativos e apps; **times** dentro dela recebem acesso a partes disso. Os dispositivos enviam
dados por LoRaWAN, MQTT, HTTP, NATS ou OCPP (carregadores de veículos elétricos); o zc8 decodifica uma vez,
armazena e mostra ao vivo e como histórico em apps como Mapas, Energia & Água, Prédios Inteligentes,
TVs, Drones e Quiosque. Cada app está descrito em [Apps](/docs/pt-br/apps/overview/).

## As peças

| Peça | O que faz | Feita com |
| --- | --- | --- |
| **App web** (`apps/web`) | Todas as telas: apps, administração, páginas públicas, telas de player | React, TanStack Router, Vite |
| **API** (`apps/api`) | Contas, organizações, dispositivos, configurações, tarefas em segundo plano; lê o histórico | Bun, Elysia, Drizzle, Better Auth |
| **NATS + JetStream** | A espinha dorsal de mensagens: entrada dos dispositivos, dados decodificados, atualizações ao vivo, comandos | NATS 2.x, 3 nós |
| **Serviços Go** (`services/*`) | Adaptadores de entrada (HTTP, MQTT, LoRaWAN, OCPP, uploads), o parser, saídas (InfluxDB, webhooks, MQTT), o despachante de comandos, a autenticação do NATS | Go |
| **PostgreSQL** | Tudo que não é série temporal: contas, registro, configurações, dados dos apps. Segurança por linha (RLS) por organização | PostgreSQL 18 |
| **InfluxDB 3** | Séries temporais (leituras de sensores) | InfluxDB 3 Core |
| **Edge** | A única entrada pública: `/` web, `/api`, `/nats`, `/ocpp`, `/docs` | Caddy (ou um ingress do Kubernetes) |
| **Gateway de vídeo** (opcional) | Câmeras e vídeo de drones no navegador (WebRTC, LL-HLS), entrada RTMP e SRT | MediaMTX + zctv-agent |
| **Monitoramento** (opcional) | Métricas de todos os serviços, alertas por e-mail | Prometheus, Alertmanager, Grafana |

## O caminho de uma leitura

```
dispositivo ──▶ adaptador (HTTP / MQTT / LoRaWAN / OCPP) ──▶ JetStream INGEST
                                                               │
                                                     parser (decodifica uma vez)
                                                               │
          ┌──────────────────────┬────────────────────────────┼─────────────────────────┐
          ▼                      ▼                            ▼                         ▼
   JetStream DATA          ao vivo (rt.*) para         último valor (KV)         eventos online/
          │               navegadores e TVs            por dispositivo              offline
          ▼
   saídas: InfluxDB, webhooks, MQTT
```

O navegador nunca fala com um banco de dados: ele chama a API na mesma origem (`/api`) e recebe dados ao
vivo pelo WebSocket do NATS (`/nats`) com um token de curta duração emitido pela API.

## Configuração em uma frase

O ambiente guarda apenas **`DATABASE_URL`** e **`SECRETS_KEY`**; todo o resto (URL pública, e-mail, chaves
de mapas, endereços do NATS, provedores de login, integrações) é configurado no app web e armazenado
criptografado no PostgreSQL. Veja [Configuração](/docs/pt-br/reference/configuration/).
