---
title: Workflow and dev containers
description: How the monorepo is organised, and why the apps run on the host instead of in dev containers.
---

## The monorepo

| Path | What |
| --- | --- |
| `apps/api` | the API (Bun) |
| `apps/web` | the web app (React + Vite) |
| `apps/docs` | this documentation (Astro + Starlight) |
| `packages/*` | shared TypeScript packages and the Go libraries (decoders, NATS helpers) |
| `services/*` | the Go services |
| `tools/*` | agents that run on devices: display players, lab PCs, device simulator |
| `infra/docker` | the **development** Compose stack |
| `deploy/node`, `deploy/helm` | **production**: one machine, Kubernetes |

Turborepo runs tasks across the TypeScript workspaces (`pnpm dev`, `pnpm build`, `pnpm lint`,
`pnpm typecheck`); Go modules share one `go.work`.

## Why not dev containers?

Dev containers (the whole toolchain inside a container, with the editor attached) are a good fit when a
toolchain is hard to install or when every contributor must have identical versions. For zc8 the stack
is already containerised, and the part that would move into a container is the part that suffers most
from it:

- **File watching.** Bun's `--watch` and Vite's hot reload watch thousands of files. On macOS and
  Windows a bind-mounted source tree is slower and sometimes misses changes; on the host they are
  instant.
- **Three small toolchains.** Bun, Node + pnpm and Go are single installers with no system
  dependencies.
- **Nothing to gain for the services.** The Go services, NATS, InfluxDB and MediaMTX already run in
  Compose.

So the rule is: **infrastructure and services in Compose, the apps you are editing on the host.** A
`.devcontainer` can be added later for onboarding or for Codespaces without changing this setup: it would
start the same Compose stack and run `pnpm install` inside.

## Before you push

```bash
pnpm lint && pnpm typecheck
cd apps/api && bun test
```

Database changes come with a migration (Drizzle, under `apps/api/drizzle/<schema>/`) and, for tables with
an organization id, `bun run db:rls`.
