# syntax=docker/dockerfile:1
#
# Build context is the monorepo root:
#   docker build -f services/output/lake/Dockerfile -t telemetry-services-output-lake .
# Same minimal-go.work pattern as services/parser/Dockerfile.
ARG BUILDER_IMAGE=golang:1.26-alpine

FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
ARG TARGETARCH
ARG VERSION=dev
RUN apk add --no-cache ca-certificates tzdata && update-ca-certificates
WORKDIR /build
COPY packages/go-proto packages/go-proto
COPY packages/go-parse packages/go-parse
COPY packages/go-infra/nats packages/go-infra/nats
COPY packages/go-infra/secrets packages/go-infra/secrets
COPY services/output/lake services/output/lake
RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-proto\n\t./packages/go-parse\n\t./packages/go-infra/nats\n\t./packages/go-infra/secrets\n\t./services/output/lake\n)\n' > go.work
WORKDIR /build/services/output/lake
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -ldflags="-w -s -X main.version=${VERSION}" -o /go/bin/lake .

FROM scratch
COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /go/bin/lake /go/bin/lake
# Root, like the other NATS services (NATS_CREDS is a volume subpath; see nats-changes.md).
ENTRYPOINT ["/go/bin/lake"]
