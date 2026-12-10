# syntax=docker/dockerfile:1
#
# zc8-edge (DECISIONS.md D48): every Go pipeline service + the supervisor in one image, for a
# Raspberry Pi or a single VM. Build context is the monorepo root:
#   docker buildx build --platform linux/arm64,linux/amd64 -f services/edge/Dockerfile -t zc8/edge .
# Cross-compiles on the build machine's own platform (no QEMU for Go): GOARCH=$TARGETARCH.
ARG BUILDER_IMAGE=golang:1.26-alpine

FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
ARG TARGETOS=linux
ARG TARGETARCH
RUN apk add --no-cache ca-certificates tzdata && update-ca-certificates
ENV GOTOOLCHAIN=auto CGO_ENABLED=0
WORKDIR /build
COPY go.work.sum go.work.sum
COPY packages/go-parse packages/go-parse
COPY packages/go-proto packages/go-proto
COPY packages/go-infra packages/go-infra
COPY packages/go-integration packages/go-integration
COPY services/parser services/parser
COPY services/dispatcher services/dispatcher
COPY services/output/data-influxdb3 services/output/data-influxdb3
COPY services/output/push services/output/push
COPY services/input/http services/input/http
COPY services/input/upload services/input/upload
COPY services/input/lns services/input/lns
COPY services/nats-auth services/nats-auth
COPY services/edge services/edge
RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-parse\n\t./packages/go-proto\n\t./packages/go-infra/nats\n\t./packages/go-infra/postgres\n\t./packages/go-infra/secrets\n\t./packages/go-integration\n\t./services/parser\n\t./services/dispatcher\n\t./services/output/data-influxdb3\n\t./services/output/push\n\t./services/input/http\n\t./services/input/upload\n\t./services/input/lns\n\t./services/nats-auth\n\t./services/edge\n)\n' > go.work
RUN set -e; export GOOS=$TARGETOS GOARCH=$TARGETARCH; \
    go build -trimpath -ldflags='-w -s' -o /out/parser ./services/parser; \
    go build -trimpath -ldflags='-w -s' -o /out/dispatcher ./services/dispatcher; \
    go build -trimpath -ldflags='-w -s' -o /out/data-influxdb3 ./services/output/data-influxdb3; \
    go build -trimpath -ldflags='-w -s' -o /out/push ./services/output/push; \
    go build -trimpath -ldflags='-w -s' -o /out/http-adapter ./services/input/http; \
    go build -trimpath -ldflags='-w -s' -o /out/upload ./services/input/upload; \
    go build -trimpath -ldflags='-w -s' -o /out/lns ./services/input/lns/cmd/lns; \
    go build -trimpath -ldflags='-w -s' -o /out/nats-auth ./services/nats-auth; \
    go build -trimpath -ldflags='-w -s' -o /out/zc8-edge ./services/edge

FROM scratch
COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /out/ /go/bin/
# ZC8_SERVICES picks a subset; NAME__KEY sets KEY for one service (see services/edge/main.go).
ENTRYPOINT ["/go/bin/zc8-edge"]
