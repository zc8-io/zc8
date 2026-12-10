# One-shot: runs infra/nats/reference/01-bootstrap-auth.sh (unmodified -- it's the permission
# source of truth) into the nats-keys volume, then derives nats.conf's auth.conf from its
# out/values-auth.yaml. nsc >= 2.15 for scoped signing keys + auth callout xkey support (the
# same version floor 01-bootstrap-auth.sh itself checks for).
FROM alpine:3.22

RUN apk add --no-cache bash curl jq coreutils yq unzip ca-certificates openssl

RUN curl -sSfL https://raw.githubusercontent.com/nats-io/nsc/main/install.sh | sh -s -- -t v2.15.0 \
    && mv ~/.nsccli/bin/nsc /usr/local/bin/nsc \
    && nsc --version

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
