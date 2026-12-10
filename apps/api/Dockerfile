# syntax=docker/dockerfile:1
#
# Build context is the monorepo root (not this directory):
#   docker build -f apps/api/Dockerfile -t telemetry-apps-api .
# pnpm is the workspace's package manager (root pnpm-lock.yaml; packages/zc8-{assets,types}
# via workspace:*), so this image installs with pnpm exactly like apps/web's -- the old per-app
# bun.lock drifted from package.json and could no longer install (apps/docs/src/content/docs/engineering/decisions.md D30).
# Bun is only the runtime.
#
# Stages:
#   pruner    — `turbo prune api --docker`: just the api + its workspace deps + a pruned lockfile.
#   deps      — full install (dev deps included) and `tsc --noEmit` as a build-time gate.
#   prod-deps — production-only install for the final image.
#   release   — bun runtime, prod node_modules, sources, non-root user.

FROM node:22-alpine AS base
RUN npm install -g pnpm@11.12.0 turbo@2.11.7

FROM base AS pruner
WORKDIR /app
COPY . .
RUN turbo prune api --docker

FROM base AS deps
WORKDIR /app
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
RUN cd apps/api && pnpm run typecheck

FROM base AS prod-deps
WORKDIR /app
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile --prod

FROM oven/bun:1-alpine AS release
ENV NODE_ENV=production
WORKDIR /usr/src/app
COPY --from=prod-deps /app/ .
COPY --from=pruner /app/out/full/apps/api/src apps/api/src
COPY --from=pruner /app/out/full/apps/api/drizzle apps/api/drizzle
COPY --from=pruner /app/out/full/apps/api/scripts apps/api/scripts
# Read (as text) by scripts/migrate.ts: which migration folder belongs to which tracking table.
COPY --from=pruner /app/out/full/apps/api/drizzle.config.ts /app/out/full/apps/api/drizzle.*.config.ts apps/api/
COPY --from=pruner /app/out/full/packages/zc8-assets/src packages/zc8-assets/src
COPY --from=pruner /app/out/full/packages/zc8-types/src packages/zc8-types/src
WORKDIR /usr/src/app/apps/api

# infra.json is deliberately NOT copied in (see .dockerignore and the token-security warning in
# README.md): a fixed, well-known path baked in here, the file itself mounted at runtime (k8s Secret
# volume as a whole directory, never subPath). src/config.ts re-reads it every
# INFRA_CONFIG_REFRESH_SEC and fails fast at startup if it's missing.
ENV INFRA_CONFIG_FILE=/etc/api/infra.json
USER bun
# D89: the lake reader's DuckDB extensions, installed at build time (~/.duckdb) so pods need no internet to read the lake.
RUN bun -e 'const { DuckDBInstance } = await import("@duckdb/node-api"); const c = await (await DuckDBInstance.create(":memory:")).connect(); for (const e of ["iceberg", "httpfs", "avro"]) await c.run(`INSTALL ${e}`); console.log("duckdb extensions installed");'
EXPOSE 3333/tcp
# MIGRATE_ON_START=true (appliance installs: Raspberry Pi, single VM -- DECISIONS.md D48): apply
# pending migrations + row-level security first, and refuse to start if that fails. On k8s leave it
# unset and run `bun scripts/migrate.ts` as a Job before rolling the API out (several replicas
# starting at once must not migrate concurrently).
ENTRYPOINT ["sh", "-c", "if [ \"$MIGRATE_ON_START\" = true ]; then bun scripts/migrate.ts || exit 1; fi; exec bun run src/index.ts"]
