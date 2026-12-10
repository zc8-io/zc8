---
title: Visão geral de produção
description: Escolher entre uma máquina e Kubernetes, construir as imagens e o que toda instalação de produção precisa.
---

O zc8 roda em produção de duas formas, com as mesmas imagens:

| | [Uma máquina (Docker Compose)](/docs/pt-br/production/docker-compose/) | [Kubernetes](/docs/pt-br/production/kubernetes/overview/) |
| --- | --- | --- |
| Hardware | Raspberry Pi 4/5 (arm64, 8 GB), uma VM, um servidor | 3+ nós, armazenamento replicado |
| Sobrevive à falha de uma máquina | não (faça backup dos volumes) | sim: Postgres, NATS e armazenamento replicados |
| Escala | vertical | por serviço (API por CPU, parser por fila) |
| HTTPS | Caddy + Let's Encrypt, embutido | cert-manager ou seu ingress |
| Esforço | um `.env`, um comando | uma plataforma: armazenamento, operadores, monitoramento, backups |

Comece com uma máquina, a menos que precise de alta disponibilidade; migrar depois é restaurar o banco e
apontar os dispositivos para o novo endereço.

## Imagens

Produção usa imagens versionadas, construídas a partir de um checkout limpo, nunca imagens construídas no
servidor:

```bash
REGISTRY=ghcr.io/<sua-org> VERSION=1.0.0 docker buildx bake -f docker-bake.hcl --push release
```

`release` constrói `linux/amd64` e `linux/arm64` para `api`, `web` (que também serve estas docs em
`/docs`), `docs` (só as docs, como servidas em zc8.io/docs), `edge`, `nats-bootstrap` e uma imagem por serviço Go. Os serviços Go fazem compilação cruzada,
sem emulação.

## O que toda instalação precisa

1. **Dois segredos no ambiente**: `DATABASE_URL` e `SECRETS_KEY`
   ([Configuração](/docs/pt-br/reference/configuration/)). Guarde a `SECRETS_KEY` em lugar seguro fora do
   servidor: sem ela os segredos salvos no banco não podem ser decifrados.
2. **Um endereço público** (`PUBLIC_URL`) quando houver usuários fora da rede local: veja
   [Publicando em um domínio](/docs/pt-br/production/going-live/).
3. **Backups** do PostgreSQL (e dos streams do NATS e do InfluxDB, se guardar dados neles por muito tempo).
4. **O primeiro administrador**: na primeira subida a API registra no log um código para
   `{PUBLIC_URL}/setup`, ou defina `ZC8_ADMIN_EMAIL` / `ZC8_ADMIN_PASSWORD` uma vez para uma instalação
   automática.
5. **Monitoramento com alertas** para tudo que não pode parar em silêncio.
