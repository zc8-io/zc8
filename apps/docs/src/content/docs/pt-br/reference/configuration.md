---
title: Configuração
description: O que fica no ambiente (duas variáveis) e o que é configurado no app web.
---

## O ambiente: duas variáveis

| Variável | O quê |
| --- | --- |
| `DATABASE_URL` | conexão do PostgreSQL para a API |
| `SECRETS_KEY` | decifra os segredos guardados no banco (senha do SMTP, chaves de API, tokens de integração). Nunca é guardada no próprio banco |

Opcional, uma vez: `ZC8_ADMIN_EMAIL` / `ZC8_ADMIN_PASSWORD` criam o administrador da plataforma em uma
primeira subida automática. Para testes: `MAIL_DISABLED=true` (e `EMAIL_HOST=` definido mas vazio) impede
um processo de enviar e-mail.

## No app web

| Onde | Quem | O quê |
| --- | --- | --- |
| `/admin` › **Configurações** | administradores da plataforma | URL pública, SMTP, chave de mapas padrão, endereços e chaves do NATS, URL do Prometheus, DJI Pilot 2, URL do OCPP, servidores TURN/ICE, cobrança |
| `/{org}/admin` › **Login e chaves** | proprietários/administradores da organização | o login próprio da organização (Microsoft Entra ID / Google / OIDC), login por senha ligado ou não, SSO obrigatório, entrada automática por domínio de e-mail, sua própria chave de mapas |
| `/{org}/admin` › **Integrações** | proprietários/administradores da organização | o InfluxDB da organização (leitura/escrita), MQTT, webhooks, network servers LoRaWAN (ChirpStack, ThingPark), gateways de vídeo |

Segredos digitados ali são criptografados com a `SECRETS_KEY` antes de serem guardados.

## Primeira subida

Com o banco vazio a API registra `[setup] ... setup code XXXX-XXXX-XXXX`. Abra `{PUBLIC_URL}/setup`, digite
o código e crie o administrador da plataforma. O segredo de assinatura do login é gerado e guardado
criptografado no banco.

## Migrando uma instalação antiga

Uma instalação configurada por variáveis de ambiente as move para o banco uma vez com
`bun scripts/import-env-settings.ts` (em `apps/api`; mostra as chaves copiadas, nunca os valores). As
variáveis antigas continuam funcionando como reserva até serem removidas.
