# syntax=docker/dockerfile:1
#
# Build context is the monorepo root, invoked as
# `docker build -f services/parser/Dockerfile -t telemetry-services-parser .`
# — same reasoning as services/input/mqtt/Dockerfile: a minimal go.work scoped to just this
# service's own local modules, rather than the repo's own (which `use`s every service).
ARG BUILDER_IMAGE=golang:1.26-alpine

############################
# STEP 1 build executable binary
############################
FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
# Cross-compile for the target (linux/arm64 for a Raspberry Pi) on the build machine itself.
ARG TARGETARCH

RUN apk add --no-cache ca-certificates tzdata && update-ca-certificates

WORKDIR /build

COPY packages/go-parse packages/go-parse
COPY packages/go-proto packages/go-proto
COPY packages/go-infra/nats packages/go-infra/nats
COPY packages/go-infra/postgres packages/go-infra/postgres
COPY services/parser services/parser

RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-parse\n\t./packages/go-proto\n\t./packages/go-infra/nats\n\t./packages/go-infra/postgres\n\t./services/parser\n)\n' > go.work

WORKDIR /build/services/parser

RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -ldflags='-w -s' -o /go/bin/parser .

############################
# STEP 2 minimal scratch image
############################
FROM scratch

COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/

COPY --from=builder /go/bin/parser /go/bin/parser

# Runs as root (the scratch image's only user) -- not a non-root appuser like
# services/input/mqtt/Dockerfile: NATS_CREDS is a volume-subpath mount of a file 01-bootstrap-
# auth.sh writes 0600 root:root inside the nats-keys volume (infra/nats/reference, fixed; not
# something this Dockerfile controls), and local compose has no fsGroup-equivalent to relax
# that for a non-root reader the way Kubernetes's Secret volumes do in production. nats-init
# (infra/docker/nats-init) hits the exact same constraint reading admin.creds and is likewise
# root. See apps/docs/src/content/docs/engineering/nats-changes.md.
# NATS_URL/NATS_CREDS/NATS_CA/NATS_TLS_FIRST per apps/docs/src/content/docs/engineering/nats-design.md §5; DEVICE_PROFILES is the
# stub-file gap (see internal/devices.go) until Postgres exists; PARSER_INSTANCE distinguishes
# replicas in Name("parser-<instance>") and svc.parser.<instance> heartbeats.
ENTRYPOINT ["/go/bin/parser"]
