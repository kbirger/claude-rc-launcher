#!/usr/bin/env bash
# Builds the release binaries into dist/: the Linux server, the command-line client for each platform, the Windows
# node and its installer zip, the installers and SHA256SUMS. Environment: RELEASE_VERSION, read by scripts/version.ts.
set -eo pipefail

mkdir -p dist
version="$(bun scripts/version.ts)"
for target in x64 arm64; do
  bun build --compile --target=bun-linux-$target --define "BUILD_VERSION=\"$version\"" server/src/index.ts \
    --outfile dist/claude-rc-launcher-linux-$target
done
# The command-line client runs on laptops, so it is built for more platforms than the server.
for target in linux-x64 linux-arm64 darwin-x64 darwin-arm64 windows-x64; do
  ext=""; [ "$target" = "windows-x64" ] && ext=".exe"
  bun build --compile --target=bun-$target --define "BUILD_VERSION=\"$version\"" cli/src/index.ts \
    --outfile dist/claude-rc-$target$ext
done
# The Windows node. install.ps1 needs the files next to it, so they travel together as one zip.
bun build --compile --target=bun-windows-x64 --define "BUILD_VERSION=\"$version\"" server/src/index.win.ts \
  --outfile dist/claude-rc-launcher-win-x64.exe
(cd deploy/windows && zip -q -j ../../dist/claude-rc-launcher-win-installer.zip \
  install.ps1 claude-rc-launcher.xml claude-rc-launcher-run.ps1 node.config.example.toml)
# The one-line installer: `irm .../releases/latest/download/install.ps1 | iex`. It fetches the zip above.
cp deploy/windows/install.ps1 dist/install.ps1
cp install-cli.sh dist/install-cli.sh
# The sudo helper, a small static Go program for the Linux nodes.
for arch in amd64:x64 arm64:arm64; do
  CGO_ENABLED=0 GOOS=linux GOARCH=${arch%%:*} go -C elevate build -trimpath -ldflags "-s -w -X main.version=$version" \
    -o ../dist/claude-rc-elevate-linux-${arch##*:} .
done
# The same helper for the Windows nodes: the elevate service of install.ps1 -Sudo. install.ps1 and the node update
# download it by this name.
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go -C elevate build -trimpath -ldflags "-s -w -X main.version=$version" \
  -o ../dist/claude-rc-elevate.exe .
# The authentik blueprint of the sudo approval and the values that the update check expects, made from one model.
bun scripts/authentik/gen-blueprint.ts dist
(cd dist && sha256sum * > SHA256SUMS)
