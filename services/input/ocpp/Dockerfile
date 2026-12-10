# syntax=docker/dockerfile:1
#
# zc8's CSMS for OCPP 1.6J chargers (DECISIONS.md D60). Build context is the monorepo root:
#   docker build -f services/input/ocpp/Dockerfile -t telemetry-services-input-ocpp .
# Same minimal-go.work pattern as services/input/lns/Dockerfile.
ARG BUILDER_IMAGE=golang:1.24-alpine

FROM --platform=$BUILDPLATFORM ${BUILDER_IMAGE} AS builder
ARG TARGETARCH
RUN apk add --no-cache ca-certificates tzdata && update-ca-certificates
ENV GOTOOLCHAIN=auto
ENV USER=appuser
ENV UID=10001
RUN adduser --disabled-password --gecos "" --home "/nonexistent" --shell "/sbin/nologin" --no-create-home --uid "${UID}" "${USER}"
WORKDIR /build
COPY packages/go-infra/nats packages/go-infra/nats
COPY packages/go-proto packages/go-proto
COPY services/input/ocpp services/input/ocpp
COPY go.work.sum go.work.sum
RUN printf 'go 1.26.5\n\nuse (\n\t./packages/go-infra/nats\n\t./packages/go-proto\n\t./services/input/ocpp\n)\n' > go.work
WORKDIR /build/services/input/ocpp
RUN CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -ldflags='-w -s' -o /go/bin/ocpp ./cmd/ocpp/

FROM scratch
COPY --from=builder /usr/share/zoneinfo /usr/share/zoneinfo
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /etc/passwd /etc/passwd
COPY --from=builder /etc/group /etc/group
COPY --from=builder /go/bin/ocpp /go/bin/ocpp
USER appuser:appuser
EXPOSE 8180
# DATABASE_URL (apps/api's database) and NATS_URL/NATS_CREDS (the adapters user) at runtime.
ENTRYPOINT ["/go/bin/ocpp"]
