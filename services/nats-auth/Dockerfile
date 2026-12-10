# syntax=docker/dockerfile:1
#
# Build context is the monorepo root, invoked as
# `docker build -f services/nats-auth/Dockerfile -t telemetry-services-nats-auth .`
# — same minimal-go.work pattern as services/parser/Dockerfile. Phase 1/2 built and tested this
# service as a bare binary only (grants_test.go spawns it directly); this is its first
# Dockerfile, added in Phase 7 once device-sim's command tests needed it running continuously
# instead of as a per-test subprocess -- see apps/docs/src/content/docs/engineering/nats-changes.md.
ARG BUILDER_IMAGE=golang:1.26-alpine

############################
# STEP 1 build executable binary
############################
FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
# Cross-compile for the target (linux/arm64 for a Raspberry Pi) on the build machine itself.
ARG TARGETARCH

RUN apk add --no-cache ca-certificates tzdata && update-ca-certificates

WORKDIR /build

COPY packages/go-infra/postgres packages/go-infra/postgres
COPY packages/go-infra/nats packages/go-infra/nats
COPY services/nats-auth services/nats-auth

RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-infra/postgres\n\t./packages/go-infra/nats\n\t./services/nats-auth\n)\n' > go.work

WORKDIR /build/services/nats-auth

RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -ldflags='-w -s' -o /go/bin/nats-auth .

############################
# STEP 2 minimal scratch image
############################
FROM scratch

COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/

COPY --from=builder /go/bin/nats-auth /go/bin/nats-auth

# Root, not a non-root appuser -- same NATS_CREDS/key-volume-subpath constraint as
# services/parser/Dockerfile (see apps/docs/src/content/docs/engineering/nats-changes.md): AUTH_SERVICE_CREDS and every *_SEED/
# SK_*/*.pub file below are mounted from the same root:root 0600 nats-keys volume.
ENTRYPOINT ["/go/bin/nats-auth"]
