# The public docs on their own (DECISIONS.md D68): what zc8.io/docs serves. The website (github.com/zc8-io/website)
# answers "/" on zc8.io and the edge there sends /docs* to this image. Every app instance also carries its own copy
# in the web image (apps/web/Dockerfile), matching its version.
# Build from the REPO ROOT:  docker build -f apps/docs/Dockerfile -t zc8/docs:local .
FROM --platform=$BUILDPLATFORM node:22-alpine AS base
RUN npm install -g pnpm@11.12.0 turbo@2.11.7

FROM base AS pruner
WORKDIR /app
COPY . .
RUN turbo prune docs --docker

FROM base AS installer
WORKDIR /app
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
# zc8's version (D87): shown next to the logo; a release build's ZC8_VERSION wins
COPY VERSION ./VERSION
# canonical links and sitemap point here, whatever host serves the copy
ARG DOCS_SITE=https://zc8.io
ENV DOCS_SITE=$DOCS_SITE
# the served files' version stamp (files/VERSION, manifest.json): the release being built
ARG ZC8_VERSION=dev
ENV ZC8_VERSION=$ZC8_VERSION
RUN pnpm turbo build --filter=docs

FROM nginx:1.29-alpine AS runner
COPY --from=installer /app/apps/docs/dist /usr/share/nginx/html/docs
COPY apps/docs/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
