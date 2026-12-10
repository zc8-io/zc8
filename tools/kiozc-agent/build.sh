#!/bin/sh
# Builds kiozc-agent for every supported player into dist/ (static, no cgo):
#   linux   arm (Pi 3B+, 32-bit OS), arm64 (Pi 4/5, 64-bit), amd64 (mini PCs)
#   darwin  arm64 (Apple silicon), amd64 (Intel Macs)
#   windows amd64, arm64 -- GUI subsystem: no console window when started at logon
# Usage: ./build.sh [version]
# ZC_RELEASE_KEYS (the release public keys, comma-separated) is built in: what self-update trusts (D97).
# dist/binaries-{version}.json is the "binaries" entry for the signed zc8 release manifest (tools/zc-release);
# upload dist/ where the platform setting agents.releaseBaseUrl points.
set -eu
cd "$(dirname "$0")"
VERSION="${1:-$(sed -n 's/^var Version = "\(.*\)"/\1/p' internal/agent.go)}"
LDFLAGS="-s -w -X github.com/zc8-io/zc8/tools/kiozc-agent/internal.Version=$VERSION -X github.com/zc8-io/zc8/tools/kiozc-agent/internal.ReleaseKeys=${ZC_RELEASE_KEYS:-}"
mkdir -p dist
build() { # os arch [goarm]
  out="dist/kiozc-agent-$VERSION-$1-$2${3:+v$3}"
  flags="$LDFLAGS"
  if [ "$1" = windows ]; then out="$out.exe"; flags="$flags -H=windowsgui"; fi
  CGO_ENABLED=0 GOOS=$1 GOARCH=$2 GOARM=${3:-} go build -trimpath -ldflags "$flags" -o "$out" ./cmd/kiozc-agent
  echo "$out"
  plat="$1/$2" # GOARM isn't part of the platform name (the agent reports runtime GOOS/GOARCH: linux/arm)
  sum=$(shasum -a 256 "$out" | cut -d' ' -f1)
  ENTRIES="${ENTRIES:+$ENTRIES,}\"$plat\":{\"url\":\"kiozc-agent/$(basename "$out")\",\"sha256\":\"$sum\"}"
}
ENTRIES=""
build linux arm 7
build linux arm64
build linux amd64
build darwin arm64
build darwin amd64
build windows amd64
build windows arm64
(cd dist && shasum -a 256 kiozc-agent-"$VERSION"-* > SHA256SUMS-"$VERSION")
printf '{"kiozc-agent":{%s}}\n' "$ENTRIES" > dist/binaries-"$VERSION".json
echo "dist/binaries-$VERSION.json"
