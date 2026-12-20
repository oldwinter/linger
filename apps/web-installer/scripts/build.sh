#!/usr/bin/env bash
set -euo pipefail

# Cross-compiles the LingerX signed online bootstrapper (Web Installer) for
# darwin/arm64 (binary + .app + ULMO .dmg on macOS), windows/amd64 (.exe), and
# linux/amd64 (static binary), writes SHA256SUMS.txt and build-sizes.json, and
# enforces the hard <= 10 MB size gate on every deliverable.

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
app_dir="$(cd -- "$script_dir/.." && pwd)"
repo_root="$(cd -- "$app_dir/../.." && pwd)"

version="${WEB_INSTALLER_VERSION:-0.1.0}"
out_dir="${WEB_INSTALLER_OUT:-$app_dir/dist}"
max_bytes="${WEB_INSTALLER_MAX_BYTES:-10000000}"
versioned_names=false

while (($# > 0)); do
  case "$1" in
    --version)
      version="$2"
      shift 2
      ;;
    --out)
      out_dir="$2"
      shift 2
      ;;
    --max-bytes)
      max_bytes="$2"
      shift 2
      ;;
    --versioned-names)
      versioned_names=true
      shift
      ;;
    *)
      echo "Usage: $0 [--version <ver>] [--out <dir>] [--max-bytes <bytes>] [--versioned-names]" >&2
      exit 2
      ;;
  esac
done

prefix="LingerX-Installer"
if [[ "$versioned_names" == true ]]; then
  prefix="LingerX-Installer-${version}"
fi

# Pin to go.mod's toolchain when host Go differs and caller did not override.
if [[ -z "${GOTOOLCHAIN:-}" || "${GOTOOLCHAIN:-}" == "auto" ]]; then
  pinned_tc="$(sed -n 's/^toolchain //p' "$app_dir/go.mod" | head -n 1)"
  if [[ -n "$pinned_tc" ]]; then
    export GOTOOLCHAIN="$pinned_tc"
  fi
fi

mkdir -p "$out_dir"
rm -rf "$out_dir/LingerX Installer.app" "$out_dir/macos-dmg-stage" \
  "$out_dir/${prefix}-darwin-arm64" \
  "$out_dir/${prefix}-macos-arm64.dmg" \
  "$out_dir/${prefix}-windows-x64.exe" \
  "$out_dir/${prefix}-linux-x64" \
  "$out_dir/SHA256SUMS.txt" \
  "$out_dir/build-sizes.json"

ldflags="-s -w -X main.Version=${version}"

echo "web-installer: building v${version} with $(go version)"

(
  cd "$app_dir"
  CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 \
    go build -trimpath -ldflags="$ldflags" \
    -o "$out_dir/${prefix}-darwin-arm64" ./cmd/lingerx-installer &
  pid_darwin=$!

  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
    go build -trimpath -ldflags="$ldflags" \
    -o "$out_dir/${prefix}-linux-x64" ./cmd/lingerx-installer &
  pid_linux=$!

  CGO_ENABLED=0 GOOS=windows GOARCH=amd64 \
    go build -trimpath -ldflags="$ldflags" \
    -o "$out_dir/${prefix}-windows-x64.exe" ./cmd/lingerx-installer &
  pid_win=$!

  wait "$pid_darwin"
  wait "$pid_linux"
  wait "$pid_win"
)

chmod 0755 "$out_dir/${prefix}-darwin-arm64" "$out_dir/${prefix}-linux-x64"

# Assemble lightweight macOS .app bundle for the bootstrapper.
app_bundle="$out_dir/LingerX Installer.app"
mkdir -p "$app_bundle/Contents/MacOS" "$app_bundle/Contents/Resources"
cp "$out_dir/${prefix}-darwin-arm64" "$app_bundle/Contents/MacOS/LingerX-Installer"
chmod 0755 "$app_bundle/Contents/MacOS/LingerX-Installer"

icon_src="$repo_root/apps/desktop/resources/linger.icns"
icon_plist_entry=""
if [[ -f "$icon_src" ]]; then
  cp "$icon_src" "$app_bundle/Contents/Resources/linger.icns"
  icon_plist_entry="  <key>CFBundleIconFile</key>
  <string>linger.icns</string>"
fi

cat >"$app_bundle/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>LingerX Installer</string>
  <key>CFBundleExecutable</key>
  <string>LingerX-Installer</string>
  <key>CFBundleIdentifier</key>
  <string>dev.oldwinter.lingerx.web-installer</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>LingerX Installer</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
${icon_plist_entry}
</dict>
</plist>
EOF

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$app_bundle" >/dev/null 2>&1 || true
fi

# Package macOS bootstrapper into a ULMO (LZMA-compressed) DMG when hdiutil is present.
if command -v hdiutil >/dev/null 2>&1; then
  dmg_stage="$out_dir/macos-dmg-stage"
  rm -rf "$dmg_stage"
  mkdir -p "$dmg_stage"
  cp -R "$app_bundle" "$dmg_stage/"
  hdiutil create \
    -volname "LingerX Installer" \
    -srcfolder "$dmg_stage" \
    -ov \
    -format ULMO \
    "$out_dir/${prefix}-macos-arm64.dmg" >/dev/null
  rm -rf "$dmg_stage"
fi

# Compute SHA256SUMS.txt for all flat deliverable files.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

(
  cd "$out_dir"
  : >SHA256SUMS.txt
  for file in \
    "${prefix}-macos-arm64.dmg" \
    "${prefix}-darwin-arm64" \
    "${prefix}-windows-x64.exe" \
    "${prefix}-linux-x64"; do
    if [[ -f "$file" ]]; then
      printf '%s  %s\n' "$(sha256_of "$file")" "$file" >>SHA256SUMS.txt
    fi
  done
)

bash "$script_dir/size-gate.sh" --dir "$out_dir" --prefix "$prefix" --max-bytes "$max_bytes" --json-out "$out_dir/build-sizes.json"
