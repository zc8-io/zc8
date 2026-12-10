---
title: Going live on a domain
description: DNS, the public address and HTTPS — the only things that change between a LAN install and a public one.
---

Nothing in the code changes between a LAN install and a public one — only DNS and two values.

1. **DNS**: `zc8.example.edu.br` → the machine (one-machine install) or the ingress (Kubernetes).
2. **The public address**:
   - one machine: `PUBLIC_URL=https://zc8.example.edu.br` and `SITE_ADDRESS=zc8.example.edu.br` in `.env`;
   - Kubernetes: `publicUrl` and `ingress.host` in the values.
3. **Ports 80 and 443** reachable for Let's Encrypt; Caddy (one machine) or cert-manager (Kubernetes)
   gets the certificate.

Everything follows from the public address: sign-in's base URL and trusted origins, Secure cookies,
links in e-mails, the NATS token issuer, browsers' live connection at `wss://<host>/nats`, camera share
links, and these docs at `https://<host>/docs`. The web image finds the API on its own origin (`/api`),
so one image serves any domain.

## Organizations on their own domain

An organization can use its own domain (white label): it verifies the domain in its administration, and
the edge serves the same paths on it, with `/` opening that organization's home. On one machine,
`infra/edge/Caddyfile.example` shows on-demand certificates for verified domains.

## Checklist

- [ ] `https://<host>/` opens, certificate valid
- [ ] sign-in works and the session survives a reload (cookies are Secure on HTTPS)
- [ ] live data updates (the browser's `/nats` WebSocket connects)
- [ ] an invitation e-mail arrives with a link to `https://<host>/...`
- [ ] `https://<host>/docs` opens these docs
