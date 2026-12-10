# syntax=docker/dockerfile:1
#
# Build context is the monorepo root, invoked as
# `docker build -f services/output/data-influxdb3/Dockerfile -t telemetry-services-output-data-influxdb3 .`
# — same minimal-go.work pattern as services/parser/Dockerfile.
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
COPY packages/go-infra/secrets packages/go-infra/secrets
COPY packages/go-integration packages/go-integration
COPY services/output/data-influxdb3 services/output/data-influxdb3

RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-proto\n\t./packages/go-infra/nats\n\t./packages/go-infra/secrets\n\t./packages/go-integration\n\t./services/output/data-influxdb3\n)\n' > go.work

WORKDIR /build/services/output/data-influxdb3

RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -ldflags='-w -s' -o /go/bin/data-influxdb3 .

############################
# STEP 2 minimal scratch image
############################
FROM scratch

COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/

COPY --from=builder /go/bin/data-influxdb3 /go/bin/data-influxdb3

# Root, not a non-root appuser -- same NATS_CREDS-volume-subpath constraint as
# services/parser/Dockerfile (see apps/docs/src/content/docs/engineering/nats-changes.md).
# NATS_URL/NATS_CREDS/NATS_CA/NATS_TLS_FIRST per apps/docs/src/content/docs/engineering/nats-design.md §5; INFLUXDB_HOST/TOKEN/
# DATABASE/BATCH_SIZE/FLUSH_INTERVAL for the sink; OUTPUT_INSTANCE distinguishes replicas.
ENTRYPOINT ["/go/bin/data-influxdb3"]
