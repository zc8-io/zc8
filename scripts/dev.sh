#!/usr/bin/env bash
# One command for local development (D67): `pnpm dev` from the repository root.
#   1. the stack in Docker Compose (infra/docker): NATS ×3, every Go service, InfluxDB, edge, API/web containers
#      + the dev PostgreSQL when nothing listens on DEV_POSTGRES_PORT (default 5432)
#   2. database migrations (apps/api, idempotent)
#   3. the apps with hot reload through Turborepo: API :3333, web :3000, docs :4321
# Env: DEV_PROFILES="media observability"  extra Compose profiles (also: legacy, tools)
#      DEV_BUILD=1                         rebuild the images (after changing Go services or Dockerfiles)
#      DEV_SKIP_STACK=1                    only the apps (the stack is already up)
# Stop the stack: pnpm dev:down. Development only: never run this on a server.
set -euo pipefail
cd "$(dirname "$0")/.."

compose_env=infra/docker/.env
pg_port=${DEV_POSTGRES_PORT:-$(sed -n 's/^DEV_POSTGRES_PORT=//p' "$compose_env" 2>/dev/null | tail -1)}
pg_port=${pg_port:-5432}
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

if [ -z "${DEV_SKIP_STACK:-}" ]; then
  command -v docker >/dev/null || { echo "Docker is needed (docs: /docs/development/local/)"; exit 1; }
  profiles=()
  if listening "$pg_port"; then
    echo "[dev] PostgreSQL already on :$pg_port -- using it"
  else
    echo "[dev] no PostgreSQL on :$pg_port -- starting the dev one (--profile postgres)"
    profiles+=(--profile postgres)
  fi
  for p in ${DEV_PROFILES:-}; do profiles+=(--profile "$p"); done
  running=$(cd infra/docker && docker compose ps -q --status running 2>/dev/null | wc -l | tr -d ' ')
  if [ "$running" -gt 0 ] && [ -z "${DEV_BUILD:-}" ] && [ -z "${DEV_PROFILES:-}" ]; then
    echo "[dev] stack already running ($running containers) -- left as it is"
  else
    # keep a scaled API (docker compose up --scale api=N) instead of resetting it to one replica
    api=$(cd infra/docker && docker compose ps -q api 2>/dev/null | wc -l | tr -d ' ')
    echo "[dev] starting the stack (infra/docker)${DEV_PROFILES:+ + $DEV_PROFILES}"
    (cd infra/docker && docker compose ${profiles[@]+"${profiles[@]}"} up -d ${DEV_BUILD:+--build} --scale "api=$(( api > 0 ? api : 1 ))")
  fi

  for _ in $(seq 1 60); do listening "$pg_port" && break; sleep 1; done
  listening "$pg_port" || { echo "[dev] PostgreSQL did not come up on :$pg_port"; exit 1; }
  echo "[dev] migrations"
  (cd apps/api && bun scripts/migrate.ts | grep -E '^\[(migrate|rls)\] (done|.*error)' || true)
fi

echo "[dev] apps: API http://localhost:3333  web http://localhost:3000  docs http://localhost:4321/docs"
exec pnpm exec dotenv -e .env -- turbo run dev
