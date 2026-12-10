# Production image for apps/web (Vite + TanStack Router SPA).
#
# Build from the REPO ROOT (this is a pnpm/turbo workspace, so apps/web needs the root
# lockfile + packages/zc8-{assets,types} to resolve) -- same monorepo-pruning shape
# the earlier standalone web app's own Dockerfile used before this app was merged in:
#   docker build -f apps/web/Dockerfile \
#     --build-arg VITE_API_URL=http://localhost:3333 \
#     --build-arg VITE_NATS_URL=ws://localhost:4223 \
#     --build-arg VITE_GOOGLE_MAP_ID=... \
#     -t telemetry-apps-web:local .
# (infra/docker/docker-compose.yaml does this automatically.)

# The bundle is static files: build it on the build machine's own platform, only nginx is per-arch.
FROM --platform=$BUILDPLATFORM node:22-alpine AS base
RUN npm install -g pnpm@11.12.0 turbo@2.11.7

# --- Prune the monorepo down to what `web` actually needs ---
FROM base AS pruner
WORKDIR /app
COPY . .
# web + the public docs (apps/docs, Astro), served by the same nginx under /docs (D67)
RUN turbo prune web docs --docker

# --- Install deps and build ---
FROM base AS installer
WORKDIR /app
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile

COPY --from=pruner /app/out/full/ .
# zc8's version (D87): shown next to the logo; a release build's ZC8_VERSION wins
COPY VERSION ./VERSION

# VITE_* vars are inlined into the client bundle at build time, so they have to be build args,
# not runtime environment. GOOGLE_MAPS_API_KEY is deliberately NOT here -- it stays a runtime
# env var on apps/api and reaches the browser via GET /config (apps/api/src/index.ts), so
# rotating it never requires rebuilding this image.
ARG VITE_API_URL
ARG VITE_NATS_URL
ARG VITE_GOOGLE_MAP_ID
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_NATS_URL=$VITE_NATS_URL
ENV VITE_GOOGLE_MAP_ID=$VITE_GOOGLE_MAP_ID

# The docs' canonical links point to zc8.io/docs (D68); this copy matches the instance's version.
ARG DOCS_SITE=https://zc8.io
ENV DOCS_SITE=$DOCS_SITE
# the served files' version stamp (files/VERSION, manifest.json): the release being built
ARG ZC8_VERSION=dev
ENV ZC8_VERSION=$ZC8_VERSION
RUN pnpm turbo build --filter=web --filter=docs

# --- Lean runtime image: nginx serving the static build + proxying /maps/data,/maps/export ---

FROM nginx:1.29-alpine AS runner
COPY --from=installer /app/apps/web/dist /usr/share/nginx/html
COPY --from=installer /app/apps/docs/dist /usr/share/nginx/html/docs
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
