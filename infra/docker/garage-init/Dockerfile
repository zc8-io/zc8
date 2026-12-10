# Thin alpine + the garage CLI binary, same idea as ../nats-bootstrap/Dockerfile (nsc bundled
# into alpine): dxflrs/garage's own image is scratch-like with no shell at all, so it can't run
# a multi-step bootstrap script itself.
FROM dxflrs/garage:v1.0.1 AS garage

FROM alpine:3.20
RUN apk add --no-cache bash
COPY --from=garage /garage /garage
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
