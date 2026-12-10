# syntax=docker/dockerfile:1
#
# Build context is the monorepo root, invoked as
# `docker build -f services/input/http/Dockerfile -t telemetry-services-input-http .`
# — same minimal-go.work pattern as services/parser/Dockerfile and services/input/mqtt/Dockerfile.
ARG BUILDER_IMAGE=golang:1.26-alpine

############################
# STEP 1 build executable binary
############################
FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
# Cross-compile for the target (linux/arm64 for a Raspberry Pi) on the build machine itself.
ARG TARGETARCH

RUN apk add --no-cache ca-certificates tzdata && update-ca-certificates

WORKDIR /build

COPY packages/go-proto packages/go-proto
COPY packages/go-infra/nats packages/go-infra/nats
COPY packages/go-infra/postgres packages/go-infra/postgres
COPY services/input/http services/input/http

RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-proto\n\t./packages/go-infra/nats\n\t./packages/go-infra/postgres\n\t./services/input/http\n)\n' > go.work

WORKDIR /build/services/input/http

RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -ldflags='-w -s' -o /go/bin/http-adapter .

############################
# STEP 2 minimal scratch image
############################
FROM scratch

COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/

COPY --from=builder /go/bin/http-adapter /go/bin/http-adapter

# Root, not a non-root appuser -- same NATS_CREDS-volume-subpath constraint as
# services/parser/Dockerfile (see its own comment and apps/docs/src/content/docs/engineering/nats-changes.md).
# NATS_URL/NATS_CREDS/NATS_CA/NATS_TLS_FIRST per apps/docs/src/content/docs/engineering/nats-design.md §5; HTTP_ADDR defaults to
# :8080; ADAPTER_INSTANCE distinguishes replicas in Name("adapters-<instance>") and
# svc.adapters.<instance> heartbeats.
EXPOSE 8080
ENTRYPOINT ["/go/bin/http-adapter"]
