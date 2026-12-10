---
title: Fluxo de trabalho e dev containers
description: Como o monorepo é organizado, e por que os apps rodam na máquina em vez de em dev containers.
---

## O monorepo

| Caminho | O quê |
| --- | --- |
| `apps/api` | a API (Bun) |
| `apps/web` | o app web (React + Vite) |
| `apps/docs` | esta documentação (Astro + Starlight) |
| `packages/*` | pacotes TypeScript compartilhados e as bibliotecas Go (decodificadores, helpers do NATS) |
| `services/*` | os serviços Go |
| `tools/*` | agentes que rodam em dispositivos: players de display, PCs de laboratório, simulador de dispositivo |
| `infra/docker` | a stack Compose de **desenvolvimento** |
| `deploy/node`, `deploy/helm` | **produção**: uma máquina, Kubernetes |

O Turborepo roda tarefas nos workspaces TypeScript (`pnpm dev`, `pnpm build`, `pnpm lint`,
`pnpm typecheck`); os módulos Go compartilham um `go.work`.

## Por que não dev containers?

Dev containers (toda a toolchain dentro de um contêiner, com o editor conectado) servem bem quando uma
toolchain é difícil de instalar ou quando todos precisam de versões idênticas. No zc8 a stack já está em
contêineres, e a parte que iria para um contêiner é justamente a que mais sofre com isso:

- **Observação de arquivos.** O `--watch` do Bun e o hot reload do Vite observam milhares de arquivos. No
  macOS e no Windows um código-fonte montado por bind mount é mais lento e às vezes perde mudanças; na
  máquina, é instantâneo.
- **Três toolchains pequenas.** Bun, Node + pnpm e Go são instaladores únicos, sem dependências de sistema.
- **Nada a ganhar para os serviços.** Os serviços Go, NATS, InfluxDB e MediaMTX já rodam no Compose.

Então a regra é: **infraestrutura e serviços no Compose, os apps que você está editando na máquina.** Um
`.devcontainer` pode ser adicionado depois, para onboarding ou para Codespaces, sem mudar esta
configuração: ele subiria a mesma stack Compose e rodaria `pnpm install` lá dentro.

## Antes de dar push

```bash
pnpm lint && pnpm typecheck
cd apps/api && bun test
```

Mudanças no banco vêm com uma migração (Drizzle, em `apps/api/drizzle/<esquema>/`) e, para tabelas com id
de organização, `bun run db:rls`.
