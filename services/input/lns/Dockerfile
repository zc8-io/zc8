# syntax=docker/dockerfile:1
#
# Build context is the monorepo root:
#   docker build -f services/input/lns/Dockerfile -t telemetry-services-input-lns .
# Minimal go.work: only the local modules this
# service imports (go-parse to learn which sensor types an uplink
# carried, go-infra/secrets for the MQTT passwords apps/api encrypted, go-infra/nats + go-proto for
# LNS_FORWARD=nats).
ARG BUILDER_IMAGE=golang:1.24-alpine

FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
# Cross-compile for the target (linux/arm64 for a Raspberry Pi) on the build machine itself.
ARG TARGETARCH
RUN apk add --no-cache ca-certificates tzdata && update-ca-certificates
ENV GOTOOLCHAIN=auto
ENV USER=appuser
ENV UID=10001
RUN adduser --disabled-password --gecos "" --home "/nonexistent" --shell "/sbin/nologin" --no-create-home --uid "${UID}" "${USER}"
WORKDIR /build

COPY packages/go-parse packages/go-parse
COPY packages/go-infra/secrets packages/go-infra/secrets
COPY packages/go-infra/nats packages/go-infra/nats
COPY packages/go-proto packages/go-proto
COPY services/input/lns services/input/lns
COPY go.work.sum go.work.sum
RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-parse\n\t./packages/go-infra/secrets\n\t./packages/go-infra/nats\n\t./packages/go-proto\n\t./services/input/lns\n)\n' > go.work
WORKDIR /build/services/input/lns
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -ldflags='-w -s' -o /go/bin/lns ./cmd/lns/

FROM scratch
COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /etc/passwd /etc/passwd
COPY --from=builder /etc/group /etc/group
COPY --from=builder /go/bin/lns /go/bin/lns
USER appuser:appuser
# DATABASE_URL + SECRETS_KEY at runtime (apps/api's database and key); INFRA_CONFIG_FILE only
# when uplinks should be forwarded to the infra broker for services/input/mqtt. Mount infra.json
# as a whole directory, never subPath (same rule as the other services).
ENV INFRA_CONFIG_FILE=/etc/lns/infra.json
ENTRYPOINT ["/go/bin/lns"]
