# syntax=docker/dockerfile:1
#
# Build context is the monorepo root:
#   docker build -f services/zctv-agent/Dockerfile -t zc8-zctv-agent .
# Its own go.mod (nats.go, x/net); no workspace packages needed.
ARG BUILDER_IMAGE=golang:1.26-alpine

FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
# Cross-compile for the target (linux/arm64 for a Raspberry Pi) on the build machine itself.
ARG TARGETARCH
RUN apk add --no-cache ca-certificates && update-ca-certificates
WORKDIR /build/services/zctv-agent
COPY services/zctv-agent ./
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH GOWORK=off go build -ldflags='-w -s' -o /go/bin/zctv-agent . \
 && mkdir -p /state/var/lib/zctv-agent /state/logs

FROM scratch
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /go/bin/zctv-agent /zctv-agent
# STATE_DIR: kept remote updates (D77; a volume keeps them across restarts); /logs: MediaMTX's shared log
COPY --from=builder --chown=65534:65534 /state/ /
USER 65534:65534
ENTRYPOINT ["/zctv-agent"]
