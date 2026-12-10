#!/bin/sh
# Builds zctv-agent release files for remote updates (DECISIONS.md D77): Linux amd64 / arm64 / armv7
# binaries and manifest.json (version, SHA-256 of each). Host them anywhere zc8's API can fetch -- a
# bucket, a release page, the docs site -- and set the manifest's URL in Administration > Settings
# ("tv.agentManifestUrl"). "Update agent" then sends each agent the file for its platform; the agent
# downloads it through the API and checks the SHA-256 before running it.
#   ./release.sh [out-dir]      (default dist/)
set -eu
cd "$(dirname "$0")"
VERSION=$(sed -n 's/^const version = "\(.*\)"/\1/p' main.go)
OUT=${1:-dist}
mkdir -p "$OUT"
files=""
for target in linux/amd64 linux/arm64 linux/arm/v7; do
  os=${target%%/*}; rest=${target#*/}; arch=${rest%%/*}; arm=""
  [ "$arch" = arm ] && arm=7
  name="zctv-agent-$VERSION-$os-$arch${arm:+v$arm}"
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch GOARM=$arm GOWORK=off go build -trimpath -ldflags='-w -s' -o "$OUT/$name" .
  sum=$(shasum -a 256 "$OUT/$name" 2>/dev/null | cut -d' ' -f1 || sha256sum "$OUT/$name" | cut -d' ' -f1)
  platform="$os/$arch${arm:+v$arm}"
  files="$files${files:+,}\"$platform\":{\"url\":\"$name\",\"sha256\":\"$sum\"}"
  echo "$platform  $name  $sum"
done
printf '{"version":"%s","files":{%s}}\n' "$VERSION" "$files" > "$OUT/manifest.json"
echo "wrote $OUT/manifest.json (version $VERSION)"
