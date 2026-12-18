#!/usr/bin/env bash
set -euo pipefail

os=$1
cpu=$2
binary="packages/coding-agent/binaries/omp-$os-$cpu"
root=$(mktemp -d "$RUNNER_TEMP/omp-preview.XXXXXX")
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/package/bin"
install -m 0755 "$binary" "$root/package/bin/omp"
cat > "$root/package/package.json" <<EOF
{
  "name": "@oh-my-pi/pi-coding-agent-app-viewport",
  "version": "$PREVIEW_VERSION",
  "description": "Oh My Pi app viewport backend preview for $os $cpu",
  "license": "MIT",
  "os": ["$os"],
  "cpu": ["$cpu"],
  "bin": { "omp": "bin/omp" }
}
EOF
COPYFILE_DISABLE=1 tar -czf "packages/coding-agent/binaries/omp-app-viewport-$os-$cpu.tgz" -C "$root" package
