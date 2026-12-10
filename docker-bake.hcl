// Every zc8 image, for amd64 servers/VMs and arm64 Raspberry Pis (DECISIONS.md D48):
//   docker buildx bake -f docker-bake.hcl                 # all, local platform, --load-able
//   REGISTRY=ghcr.io/zc8-io VERSION=1.4.0 docker buildx bake -f docker-bake.hcl --push release
// Go services cross-compile (no emulation); the web bundle builds once; only the API's runtime
// dependencies install per architecture.
variable "REGISTRY" { default = "zc8" }
variable "VERSION" { default = "dev" }
// The release workflow builds each architecture on its own native runner and tags it VERSION-amd64 / VERSION-arm64,
// then joins them into VERSION (docker buildx imagetools create): arm64 under QEMU took over 6 hours.
variable "TAG_SUFFIX" { default = "" }

function "tags" {
  params = [name]
  result = ["${REGISTRY}/${name}:${VERSION}${TAG_SUFFIX}"]
}

group "default" { targets = ["api", "web", "docs", "edge", "services", "rtmp-ingest"] }
// Multi-arch, pushed to a registry (a multi-platform image can't be --load'ed into one daemon).
group "release" { targets = ["api-release", "web-release", "docs-release", "edge-release", "services-release", "nats-bootstrap-release", "rtmp-ingest-release"] }

target "_common" {
  context = "."
  args    = { ZC8_VERSION = VERSION }   # docs: files/VERSION + manifest.json say which release they belong to
}
target "_release" {
  platforms = ["linux/amd64", "linux/arm64"]
}

target "api" {
  inherits   = ["_common"]
  dockerfile = "apps/api/Dockerfile"
  tags       = tags("api")
}
target "web" {
  inherits   = ["_common"]
  dockerfile = "apps/web/Dockerfile"
  tags       = tags("web")
}
// The public docs alone, for zc8.io/docs (D68); the web image carries its own copy at /docs
target "docs" {
  inherits   = ["_common"]
  dockerfile = "apps/docs/Dockerfile"
  tags       = tags("docs")
}
// The whole Go pipeline in one image (single machine: deploy/node)
target "edge" {
  inherits   = ["_common"]
  dockerfile = "services/edge/Dockerfile"
  tags       = tags("edge")
}
// One image per Go service (k8s: deploy/helm, each scales on its own)
target "services" {
  inherits = ["_common"]
  name     = svc.name
  matrix = {
    svc = [
      { name = "parser", file = "services/parser/Dockerfile" },
      { name = "data-influxdb3", file = "services/output/data-influxdb3/Dockerfile" },
      { name = "push", file = "services/output/push/Dockerfile" },
      { name = "lake", file = "services/output/lake/Dockerfile" },
      { name = "dispatcher", file = "services/dispatcher/Dockerfile" },
      { name = "http-adapter", file = "services/input/http/Dockerfile" },
      { name = "upload", file = "services/input/upload/Dockerfile" },
      { name = "lns", file = "services/input/lns/Dockerfile" },
      { name = "ocpp", file = "services/input/ocpp/Dockerfile" },
      { name = "nats-auth", file = "services/nats-auth/Dockerfile" },
      { name = "zctv-agent", file = "services/zctv-agent/Dockerfile" },
      { name = "zc-agent", file = "services/zc-agent/Dockerfile" },
    ]
  }
  dockerfile = svc.file
  tags       = tags(svc.name)
}
// RTMP ingest beside each video gateway (D66; Helm media.rtmpIngest)
target "rtmp-ingest" {
  context = "infra/rtmp-ingest"
  tags    = tags("rtmp-ingest")
}
target "rtmp-ingest-release" {
  inherits = ["rtmp-ingest", "_release"]
}
target "nats-bootstrap" {
  context = "infra/docker/nats-bootstrap"
  tags    = tags("nats-bootstrap")
}

target "api-release" {
  inherits = ["api", "_release"]
}
target "web-release" {
  inherits = ["web", "_release"]
}
target "docs-release" {
  inherits = ["docs", "_release"]
}
target "edge-release" {
  inherits = ["edge", "_release"]
}
target "nats-bootstrap-release" {
  inherits = ["nats-bootstrap", "_release"]
}
target "services-release" {
  name     = "${svc}-release"
  matrix   = { svc = ["parser", "data-influxdb3", "push", "lake", "dispatcher", "http-adapter", "upload", "lns", "ocpp", "nats-auth", "zctv-agent", "zc-agent"] }
  inherits = [svc, "_release"]
}
