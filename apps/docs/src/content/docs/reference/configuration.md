---
title: Configuration
description: What lives in the environment (two variables) and what is set in the web app.
---

## The environment: two variables

| Variable | What |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection for the API |
| `SECRETS_KEY` | decrypts the secrets stored in the database (SMTP password, API keys, integration tokens). Never stored in the database itself |

Optional, once: `ZC8_ADMIN_EMAIL` / `ZC8_ADMIN_PASSWORD` create the platform admin on an unattended
first start. For tests: `MAIL_DISABLED=true` (and `EMAIL_HOST=` set but empty) keeps a process from
sending mail.

## In the web app

| Where | Who | What |
| --- | --- | --- |
| `/admin` › **Settings** | platform admins | public URL, SMTP, default maps key, NATS addresses and keys, Prometheus URL, DJI Pilot 2, OCPP URL, TURN/ICE servers, billing |
| `/{org}/admin` › **Sign-in & keys** | organization owners/admins | the organization's own Microsoft Entra ID / Google / OIDC sign-in, password sign-in on or off, SSO required, auto-join by e-mail domain, its own maps key |
| `/{org}/admin` › **Integrations** | organization owners/admins | the organization's InfluxDB (read/write), MQTT, webhooks, LoRaWAN network servers (ChirpStack, ThingPark), video gateways |

Secrets entered there are encrypted with `SECRETS_KEY` before they are stored.

## First start

With an empty database the API logs `[setup] ... setup code XXXX-XXXX-XXXX`. Open `{PUBLIC_URL}/setup`,
enter the code, create the platform admin. The sign-in signing secret is generated and kept encrypted in
the database.

## Moving an older install

An install configured through environment variables moves them into the database once with
`bun scripts/import-env-settings.ts` (in `apps/api`; it prints the keys it copied, never values). The old
variables keep working as fallbacks until they are removed.
