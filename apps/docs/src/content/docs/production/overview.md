---
title: Production overview
description: Choosing between one machine and Kubernetes, building images, and what every production install needs.
---

zc8 runs in production in two ways, from the same images:

| | [One machine (Docker Compose)](/docs/production/docker-compose/) | [Kubernetes](/docs/production/kubernetes/overview/) |
| --- | --- | --- |
| Hardware | Raspberry Pi 4/5 (arm64, 8 GB), a VM, a server | 3+ nodes, replicated storage |
| Survives a machine failure | no (back up the volumes) | yes: Postgres, NATS and storage replicated |
| Scaling | vertical | per service (API by CPU, parser by backlog) |
| HTTPS | Caddy + Let's Encrypt, built in | cert-manager or your ingress |
| Effort | one `.env`, one command | a platform: storage, operators, monitoring, backups |

Start with one machine unless you need high availability; moving later is a database restore plus
re-pointing devices to the new address.

## Images

Production uses tagged images built from a clean checkout, never images built on the server:

```bash
REGISTRY=ghcr.io/<your-org> VERSION=1.0.0 docker buildx bake -f docker-bake.hcl --push release
```

`release` builds `linux/amd64` and `linux/arm64` for `api`, `web` (which also serves these docs at
`/docs`), `docs` (the docs alone, as served at zc8.io/docs), `edge`, `nats-bootstrap` and one image per Go service. Go services cross-compile, so no
emulation is needed.

## What every install needs

1. **Two secrets in the environment**: `DATABASE_URL` and `SECRETS_KEY`
   ([Configuration](/docs/reference/configuration/)). Keep `SECRETS_KEY` somewhere safe outside the
   server: without it the secrets stored in the database can't be decrypted.
2. **A public address** (`PUBLIC_URL`) once users come from outside the LAN: see
   [Going live](/docs/production/going-live/).
3. **Backups** of PostgreSQL (and of NATS streams and InfluxDB if you keep data there long).
4. **The first admin**: on first start the API logs a setup code for `{PUBLIC_URL}/setup`, or set
   `ZC8_ADMIN_EMAIL` / `ZC8_ADMIN_PASSWORD` once for an unattended install.
5. **Monitoring with alerts** on anything that must not stop silently.
