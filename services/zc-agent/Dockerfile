# syntax=docker/dockerfile:1
#
# Build context is the monorepo root:
#   docker build -f services/zc-agent/Dockerfile -t zc8-zc-agent .
# The site agent (D84). Runs on docker:cli: it applies releases with the site's own `docker compose`
# (COMPOSE_DIR mounted at the same path) through the docker socket.
ARG BUILDER_IMAGE=golang:1.26-alpine

FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
ARG TARGETARCH
ARG VERSION=dev
WORKDIR /build
COPY packages/go-update ./packages/go-update
COPY services/zc-agent ./services/zc-agent
WORKDIR /build/services/zc-agent
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH GOWORK=off go build -ldflags="-w -s -X main.version=${VERSION}" -o /go/bin/zc-agent .

FROM docker:28.5.1-cli
COPY --from=builder /go/bin/zc-agent /usr/local/bin/zc-agent
# STATE_DIR: the site key (site.nk), enrollment, release and update state -- a volume
VOLUME /var/lib/zc-agent
ENTRYPOINT ["/usr/local/bin/zc-agent"]
