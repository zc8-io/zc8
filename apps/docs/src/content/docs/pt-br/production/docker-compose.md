---
title: Uma máquina (Docker Compose)
description: Instale o zc8 em um Raspberry Pi, uma VM ou um servidor de laboratório com deploy/node.
---

`deploy/node` roda a plataforma inteira em uma máquina: PostgreSQL, InfluxDB 3, um nó NATS, o pipeline Go
em um contêiner (`services/edge`), a API, o app web (com estas docs) e o Caddy como edge.

## Requisitos

- Linux 64 bits (Raspberry Pi OS 64 bits, Debian, Ubuntu) em arm64 ou amd64; 4 GB de RAM no mínimo, 8 GB
  recomendados; um SSD em vez de cartão SD.
- Docker Engine com o plugin Compose.
- Portas 80 e 443 acessíveis se ela tiver um nome público (Let's Encrypt).

## Instalação

```bash
git clone <url-do-repositorio> zc8 && cd zc8/deploy/node
cp .env.example .env
```

Edite o `.env`:

| Variável | O quê |
| --- | --- |
| `PUBLIC_URL` | o endereço que os usuários abrem, ex. `https://zc8.exemplo.edu.br` (ou `http://<ip-na-lan>` em rede local) |
| `SITE_ADDRESS` | o que o Caddy atende: `:80` para HTTP simples, ou o nome do host para HTTPS automático |
| `POSTGRES_PASSWORD` | uma senha longa e aleatória (`openssl rand -base64 24`) |
| `SECRETS_KEY` | `openssl rand -base64 32` — guarde uma cópia fora da máquina |
| `EDGE_HTTP_PORT` / `EDGE_HTTPS_PORT` | portas do edge na máquina (80 / 443) |
| `INGEST_HTTP_PORT` | porta de entrada HTTP dos dispositivos |
| `ZC8_ADMIN_EMAIL` / `ZC8_ADMIN_PASSWORD` | opcional: cria o administrador da plataforma na primeira subida (remova depois) |
| `ZC8_REGISTRY` / `ZC8_VERSION` | opcional: baixar imagens publicadas em vez de construir |

```bash
docker compose up -d                  # constrói na primeira vez, ou baixa ZC8_REGISTRY/ZC8_VERSION
docker compose logs -f api | grep -m1 'setup code'
```

Na primeira subida são geradas as chaves do NATS e a chave de assinatura do navegador, os streams são
criados (uma réplica) e a API aplica todas as migrações e a segurança por linha. Abra `PUBLIC_URL/setup`,
digite o código, crie o administrador da plataforma e depois a organização em `/admin`.

## Monitoramento

```bash
docker compose --profile observability up -d     # VictoriaMetrics + exportador do NATS
```

A API já aponta para ele (`http://metrics:8428`, 15 dias de dados), então a **Saúde da plataforma** em
`/admin` mostra todos os serviços assim que ele roda.

## Câmeras (gateway de vídeo)

O gateway de vídeo é opcional: MediaMTX, o agente dele e a entrada RTMP para os apps da DJI, os mesmos três
contêineres do Kubernetes. Os navegadores chegam a ele pelo edge, no próprio HTTPS do site.

1. No zc8, **Administração › Agentes › Agentes de TV › Adicionar agente de TV**:
   - URL WebRTC `https://<seu-zc8>/media/rtc`
   - URL HLS `https://<seu-zc8>/media/hls`
   - URL RTMP `rtmp://<endereço desta máquina>:1935` (só para drones)

   Copie o token (mostrado uma vez).
2. No `.env`:

   ```bash
   ZCTV_TOKEN=ztv1_...
   MEDIA_PUBLIC_HOSTS=203.0.113.10     # o endereço que os navegadores alcançam para a mídia WebRTC (nunca 127.0.0.1)
   ```
3. Suba-o, e abra no firewall UDP e TCP **8189** (mídia WebRTC) e TCP **1935** (RTMP):

   ```bash
   docker compose --profile media up -d
   ```

Quantas câmeras, quais formatos e quando acrescentar um gateway em outra máquina:
[Gateways de vídeo](/docs/pt-br/production/kubernetes/media/#escala-quantos-gateways-e-onde).

## Atualizando

```bash
git pull                                  # ou mude ZC8_VERSION
docker compose pull && docker compose up -d
```

As migrações rodam quando a API sobe; elas só acrescentam.

## Backups

Faça backup pelo menos do PostgreSQL toda noite, e do `.env`:

```bash
docker compose exec -T postgres pg_dumpall -U zc8 | gzip > /backup/zc8-$(date +%F).sql.gz
```

Mantenha cópias fora da máquina. Restaurar = uma instalação nova com a mesma `SECRETS_KEY`, depois
`gunzip -c dump.sql.gz | docker compose exec -T postgres psql -U zc8 -d zc8`.
