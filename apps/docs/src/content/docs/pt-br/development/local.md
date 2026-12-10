---
title: Desenvolvimento local
description: Rode a plataforma inteira na sua máquina com Docker Compose, e a API e o app web com hot reload.
---

O desenvolvimento local é **sempre Docker Compose**. A infraestrutura e todos os serviços Go rodam em
contêineres exatamente como em produção; os dois apps que você mais altera (API e web) rodam na sua
máquina com hot reload, contra essa stack.

## 1. Pré-requisitos

| Ferramenta | Versão | Para quê |
| --- | --- | --- |
| Docker Desktop, ou Docker Engine + Compose v2 | recente | a stack |
| Bun | 1.3 | roda a API, seus scripts e testes |
| Node.js + pnpm | Node 22+, pnpm 11 | instalação do workspace, app web, docs |
| Go | 1.26 | só para alterar ou testar os serviços Go |
| Git | — | |

No macOS, dê ao Docker pelo menos **6 GB de memória**: três nós NATS, InfluxDB e os serviços Go rodam
juntos.

## 2. Baixe o código e instale

```bash
git clone <url-do-repositorio> zc8 && cd zc8
pnpm install                     # todos os workspaces: apps/api, apps/web, apps/docs, packages/*
cp .env.example .env             # raiz: compartilhado pelo Compose e pelo `pnpm dev`
cp apps/api/.env.example apps/api/.env
```

Em `apps/api/.env` defina `DATABASE_URL` (próximo passo) e uma `SECRETS_KEY`:

```bash
openssl rand -base64 32          # cole como SECRETS_KEY; guarde-a: ela decifra os segredos salvos no banco
```

Para desenvolvimento, defina também `MAIL_DISABLED=true`, para que nenhum processo envie e-mail de verdade;
os links aparecem no log da API.

## Um comando

Depois dos passos 1–2, na raiz do repositório:

```bash
pnpm dev
```

Ele sobe a stack (acrescentando o PostgreSQL de desenvolvimento só se nada escuta na porta 5432), roda as
migrações e depois a API, o app web e as docs com hot reload. Uma stack que já está rodando fica como está.
Opções: `DEV_PROFILES="media observability" pnpm dev` acrescenta perfis do Compose, `DEV_BUILD=1 pnpm dev`
reconstrói as imagens depois de mudar um serviço Go, `pnpm dev:apps` sobe só os apps, `pnpm dev:down` para a
stack e `pnpm dev:logs` acompanha os logs. Os passos 3–6 abaixo são o que ele faz, um a um.

## 3. PostgreSQL

A API da stack acessa o PostgreSQL 18 na porta 5432 da sua máquina (banco `iot`, usuário `iot`). Se você
ainda não tem um ali, suba o do arquivo Compose de desenvolvimento:

```bash
cd infra/docker
docker compose --profile postgres up -d postgres    # PostgreSQL 18, dados no volume telemetry_postgres_data
```

`DATABASE_URL=postgres://iot:iot@localhost:5432/iot` em `apps/api/.env`; os contêineres acessam o mesmo
banco como `host.docker.internal:5432`. Já tem um Postgres na 5432? Use-o com o mesmo banco e usuário, ou
rode este em outra porta: `DEV_POSTGRES_PORT=5433` em `infra/docker/.env` (os contêineres seguem) e a
mesma porta na `DATABASE_URL` de `apps/api/.env`.

## 4. Suba a stack

```bash
cd infra/docker
docker compose up -d --build                          # núcleo (acrescente --profile postgres se usa o do passo 3): NATS ×3, auth, parser, adaptadores, saídas, InfluxDB, edge, API, web
docker compose --profile media up -d                  # + câmeras e drones: MediaMTX, entrada RTMP, zctv-agent
docker compose --profile observability up -d          # + Prometheus :9090, Grafana :3002
# também opcional: --profile tools (InfluxDB 3 Explorer :8888)
docker compose ps                                     # tudo "running" / "healthy"
```

A primeira subida gera o operador, as contas e as chaves do NATS e cria os streams do JetStream.

## 5. Esquema do banco

```bash
cd apps/api
bun scripts/migrate.ts           # todos os esquemas + segurança por linha; pode rodar de novo sem problema
```

## 6. Rode os apps com hot reload

```bash
# terminal 1
cd apps/api && bun run dev       # http://localhost:3333, reinicia ao salvar
# terminal 2
cd apps/web && pnpm dev          # http://localhost:3000, hot module reload
# opcional, terminal 3
cd apps/docs && pnpm dev         # http://localhost:4321/docs
```

Ou os três de uma vez: `pnpm dev:apps` (o Turborepo roda o `dev` de cada app; `pnpm dev` também sobe a stack).

O servidor de desenvolvimento web encaminha `/api`, `/nats` e `/docs`, então `http://<seu-IP-na-LAN>:3000`
também funciona de um celular na mesma rede.

## 7. Primeiro login

Na primeira subida com o banco vazio, a API imprime uma linha como
`[setup] ... setup code XXXX-XXXX-XXXX`. Abra `http://localhost:3000/setup`, digite o código e crie o
administrador da plataforma. Depois crie uma organização em `/admin`.

## Valores só de desenvolvimento

O arquivo Compose de desenvolvimento não é endurecido, de propósito. Estes valores existem só nele e nunca
podem chegar a um arquivo de produção:

- senhas fixas (`iot`/`iot` do PostgreSQL, chaves de desenvolvimento do Garage);
- as identidades de teste do NATS (`infra/nats-auth-dev`) que o serviço de autenticação usa sem banco;
- uma chave fixa de assinatura do navegador (`ba-dev.priv.pem`);
- HTTP simples e origens `http://localhost`;
- `LEGACY_DATA_ORG` e a URL do banco legado da CIPA (dados anteriores ao multi-inquilino).

Os arquivos de produção (`deploy/node`, `deploy/helm/zc8`) geram ou exigem seus próprios segredos.

## Portas

| Porta | Serviço |
| --- | --- |
| 80 | edge: web, `/api`, `/nats` (a entrada parecida com produção) |
| 3000 | servidor de desenvolvimento web (Vite) |
| 3001 | contêiner web (imagem construída) |
| 3333 | servidor de desenvolvimento da API |
| 4321 | servidor de desenvolvimento das docs |
| 5432 | PostgreSQL (`--profile postgres`) |
| 4222 / 4223 | NATS cliente / WebSocket (nó 1) |
| 1883 | MQTT para o NATS (network servers) |
| 8181 | InfluxDB 3 |
| 8888 | InfluxDB 3 Explorer |
| 8889 / 8890 / 1935 | MediaMTX WebRTC / LL-HLS, entrada RTMP (perfil `media`) |
| 9090 / 3002 | Prometheus / Grafana (perfil `observability`) |

## Testes e verificações

```bash
cd apps/api && bun test                       # API
cd apps/web && npx tsc -p tsconfig.app.json   # checagem de tipos do web (tsc -p . não checa nada)
cd services/parser && go test ./...           # qualquer módulo Go; o go.work na raiz liga todos
pnpm lint && pnpm typecheck                   # o workspace inteiro pelo Turborepo
```

Testes que tocam o banco ou o e-mail rodam com `EMAIL_HOST=` (vazio) e `MAIL_DISABLED=true`.

## Parar e zerar

```bash
cd infra/docker
docker compose stop                 # mantém os dados
docker compose down                 # remove os contêineres, mantém os volumes
docker compose down -v              # remove os volumes também: streams do NATS, dados do InfluxDB, chaves geradas
```
