#!/bin/sh
# LingerX Desktop one-line installer for macOS (Apple Silicon) and Linux (x86_64).
# Usage: curl -fsSL https://lingerx.oldwinter.top/install.sh | sh
#
# Environment variables:
#   LINGERX_RELEASES_URL  Metadata host (default: https://lingerx.oldwinter.top)
#   LINGERX_MIRROR_URL    Optional HTTPS mirror prefix for GitHub downloads
#   LINGERX_VERSION       Optional pinned semver (e.g. 0.13.0 or v0.13.0)
#   LINGERX_INSTALL_DIR   Optional custom installation path
#   LINGERX_DRY_RUN       Set to 1 to print the verified install plan without writing

set -eu

RELEASES_URL="${LINGERX_RELEASES_URL:-https://lingerx.oldwinter.top}"
MIRROR_URL="${LINGERX_MIRROR_URL:-}"
PINNED_VERSION="${LINGERX_VERSION:-}"
CUSTOM_INSTALL_DIR="${LINGERX_INSTALL_DIR:-}"
DRY_RUN="${LINGERX_DRY_RUN:-0}"
SKIP_INTEGRATION="${LINGERX_SKIP_INTEGRATION:-0}"
WORK_DIR=""

log_info() {
  printf '[lingerx] %s\n' "$1"
}

log_warn() {
  printf '[lingerx] warning: %s\n' "$1" >&2
}

die() {
  printf '[lingerx] error: %s\n' "$1" >&2
  exit 1
}

cleanup() {
  if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}

trap cleanup EXIT INT TERM

# 1. Detect Windows POSIX shells (Git Bash / MSYS / MINGW / CYGWIN) early.
OS_NAME="$(uname -s 2>/dev/null || printf 'unknown')"
case "$OS_NAME" in
  MINGW* | MSYS* | CYGWIN*)
    printf '%s\n' \
      'Detected a Windows POSIX shell (Git Bash / MSYS2 / Cygwin).' \
      'Please run the native Windows PowerShell installer instead:' \
      '' \
      '  powershell -c "irm https://lingerx.oldwinter.top/install.ps1 | iex"' \
      '' >&2
    exit 1
    ;;
esac

# 2. Validate required minimal POSIX tools (zero dependency on jq or python).
for req_cmd in curl tar mktemp sed tr awk; do
  command -v "$req_cmd" >/dev/null 2>&1 || die "Required tool not found: $req_cmd"
done

if command -v shasum >/dev/null 2>&1; then
  SHA256_TOOL="shasum"
elif command -v sha256sum >/dev/null 2>&1; then
  SHA256_TOOL="sha256sum"
else
  die "Required SHA-256 tool not found (need shasum or sha256sum)"
fi

is_loopback_http() {
  case "$1" in
    http://127.0.0.1 | http://127.0.0.1:* | http://127.0.0.1/* | \
      http://localhost | http://localhost:* | http://localhost/*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

validate_url_chars() {
  url_val="$1"
  [ -n "$url_val" ] || return 1

  # Strict fail-closed whitelist: only [A-Za-z0-9._:/-] is permitted.
  # Blocks every ASCII control byte (CR, LF, TAB, VT, FF, etc.), whitespace,
  # embedded credentials (@), and shell/URL metacharacters. The trailing
  # sentinel keeps command substitution from stripping trailing LF bytes.
  disallowed="$(printf '%s' "$url_val" | LC_ALL=C tr -d 'A-Za-z0-9._:/-'; printf 'x')"
  [ "$disallowed" = "x" ] || return 1

  no_scheme="${url_val#*://}"
  case "$no_scheme" in
    "" | /* | *..*)
      return 1
      ;;
  esac

  authority="${no_scheme%%/*}"
  case "$authority" in
    *:*)
      host="${authority%%:*}"
      port="${authority#*:}"
      case "$port" in
        "" | 0* | *[!0-9]* | ??????*)
          return 1
          ;;
      esac
      if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
        return 1
      fi
      ;;
    *)
      host="$authority"
      ;;
  esac

  case "$host" in
    "" | .* | *. | -* | *- | *_* | *:*)
      return 1
      ;;
  esac

  return 0
}

strip_trailing_slashes() {
  s="$1"
  while :; do
    case "$s" in
      */) s="${s%/}" ;;
      *) break ;;
    esac
  done
  printf '%s' "$s"
}

extract_url_host() {
  no_scheme="${1#*://}"
  authority="${no_scheme%%/*}"
  printf '%s' "$authority"
}

# Validate LINGERX_RELEASES_URL before normalizing (HTTPS required; loopback HTTP allowed for local tests).
ALLOW_LOOPBACK_HTTP=0
case "$RELEASES_URL" in
  https://*)
    validate_url_chars "$RELEASES_URL" || die "Invalid LINGERX_RELEASES_URL: $RELEASES_URL"
    ;;
  http://*)
    if is_loopback_http "$RELEASES_URL" && validate_url_chars "$RELEASES_URL"; then
      ALLOW_LOOPBACK_HTTP=1
    else
      die "LINGERX_RELEASES_URL must use https:// (got: $RELEASES_URL)"
    fi
    ;;
  *)
    die "LINGERX_RELEASES_URL must start with https:// (got: $RELEASES_URL)"
    ;;
esac
RELEASES_URL="$(strip_trailing_slashes "$RELEASES_URL")"

# Validate optional LINGERX_MIRROR_URL before normalizing (strictly https:// only; fail-closed).
if [ -n "$MIRROR_URL" ]; then
  case "$MIRROR_URL" in
    https://*)
      validate_url_chars "$MIRROR_URL" || die "Invalid LINGERX_MIRROR_URL (control bytes, traversal, or unsafe characters rejected): $MIRROR_URL"
      ;;
    *)
      die "LINGERX_MIRROR_URL must use https:// (refusing insecure mirror: $MIRROR_URL)"
      ;;
  esac
  MIRROR_URL="$(strip_trailing_slashes "$MIRROR_URL")"
fi

# Validate optional LINGERX_VERSION against strict semver grammar.
METADATA_URL="${RELEASES_URL}/latest.json"
if [ -n "$PINNED_VERSION" ]; then
  CLEAN_VERSION="${PINNED_VERSION#v}"
  disallowed_ver="$(printf '%s' "$CLEAN_VERSION" | LC_ALL=C tr -d '0-9A-Za-z.-'; printf 'x')"
  if [ "$disallowed_ver" != "x" ] || ! printf '%s\n' "$CLEAN_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$'; then
    die "Invalid LINGERX_VERSION (expected semver like 0.13.0 or v0.13.0): $PINNED_VERSION"
  fi
  case "$CLEAN_VERSION" in
    *..*)
      die "Invalid LINGERX_VERSION: $PINNED_VERSION"
      ;;
  esac
  METADATA_URL="${RELEASES_URL}/latest.json?version=v${CLEAN_VERSION}"
fi

# 3. Detect OS & architecture (with macOS Rosetta 2 guard).
ARCH_NAME="$(uname -m 2>/dev/null || printf 'unknown')"
case "$OS_NAME" in
  Darwin)
    case "$ARCH_NAME" in
      arm64 | aarch64)
        TARGET="macos-aarch64"
        ;;
      x86_64)
        HW_ARM64="$(sysctl -n hw.optional.arm64 2>/dev/null || printf '0')"
        PROC_TRANSLATED="$(sysctl -n sysctl.proc_translated 2>/dev/null || printf '0')"
        if [ "$HW_ARM64" = "1" ] || [ "$PROC_TRANSLATED" = "1" ]; then
          log_info "Detected Apple Silicon under Rosetta 2; selecting native macos-aarch64 build."
          TARGET="macos-aarch64"
        else
          printf '%s\n' \
            'LingerX Desktop for macOS requires Apple Silicon (M1 or newer, macOS 14.0+).' \
            'Intel Macs are not supported by the desktop package; please use Docker Compose:' \
            '  https://docs.heylinger.com/install/docker-compose' >&2
          exit 1
        fi
        ;;
      *)
        die "Unsupported macOS architecture: $ARCH_NAME"
        ;;
    esac
    ;;
  Linux)
    case "$ARCH_NAME" in
      x86_64 | amd64)
        TARGET="linux-x86_64"
        ;;
      *)
        die "Unsupported Linux architecture: $ARCH_NAME (LingerX Desktop currently ships linux-x86_64)"
        ;;
    esac
    ;;
  *)
    die "Unsupported operating system: $OS_NAME"
    ;;
esac

# 4. Determine target installation directory.
DRY_RUN_LOWER="$(printf '%s' "$DRY_RUN" | tr '[:upper:]' '[:lower:]')"
IS_DRY_RUN=0
if [ "$DRY_RUN_LOWER" = "1" ] || [ "$DRY_RUN_LOWER" = "true" ] || [ "$DRY_RUN_LOWER" = "yes" ]; then
  IS_DRY_RUN=1
fi

is_dir_writable() {
  probe_dir="$1"
  [ -d "$probe_dir" ] || return 1
  if [ "$IS_DRY_RUN" -eq 1 ]; then
    [ -w "$probe_dir" ]
    return $?
  fi
  probe_file="$(mktemp "${probe_dir}/.lingerx-write-probe.XXXXXX" 2>/dev/null)" || return 1
  rm -f "$probe_file"
  return 0
}

if [ -n "$CUSTOM_INSTALL_DIR" ]; then
  if [ "$TARGET" = "macos-aarch64" ]; then
    # Keep the root slash for validation, and preserve spaces in bundle names.
    while [ "$CUSTOM_INSTALL_DIR" != "/" ] && [ "${CUSTOM_INSTALL_DIR%/}" != "$CUSTOM_INSTALL_DIR" ]; do
      CUSTOM_INSTALL_DIR="${CUSTOM_INSTALL_DIR%/}"
    done
  fi
  case "$CUSTOM_INSTALL_DIR" in
    "/" | "." | "..")
      die "Refusing unsafe LINGERX_INSTALL_DIR: $CUSTOM_INSTALL_DIR"
      ;;
  esac
  if [ "$TARGET" = "macos-aarch64" ]; then
    case "$CUSTOM_INSTALL_DIR" in
      *.app) INSTALL_DIR="$CUSTOM_INSTALL_DIR" ;;
      *) INSTALL_DIR="$CUSTOM_INSTALL_DIR/LingerX.app" ;;
    esac
  else
    INSTALL_DIR="${CUSTOM_INSTALL_DIR%/}"
  fi
elif [ "$TARGET" = "macos-aarch64" ]; then
  if is_dir_writable "/Applications"; then
    INSTALL_DIR="/Applications/LingerX.app"
  else
    [ -n "${HOME:-}" ] || die "HOME is not set and /Applications is not writable"
    INSTALL_DIR="${HOME}/Applications/LingerX.app"
  fi
else
  [ -n "${HOME:-}" ] || die "HOME is not set"
  INSTALL_DIR="${HOME}/.local/share/lingerx"
fi

# 5. Fetch verified flat metadata from /latest.json into memory and parse without jq.
curl_fetch_stdout() {
  src_url="$1"
  if [ "$ALLOW_LOOPBACK_HTTP" -eq 1 ] && is_loopback_http "$src_url"; then
    curl -fsSL --retry 3 --retry-delay 1 "$src_url"
  else
    curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 "$src_url"
  fi
}

curl_fetch_file() {
  src_url="$1"
  dst_file="$2"
  if [ "$ALLOW_LOOPBACK_HTTP" -eq 1 ] && is_loopback_http "$src_url"; then
    curl -fsSL --retry 3 --retry-delay 1 --output "$dst_file" "$src_url"
  else
    curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 --output "$dst_file" "$src_url"
  fi
}

log_info "Fetching release metadata from $(extract_url_host "$METADATA_URL") ..."
METADATA_JSON="$(curl_fetch_stdout "$METADATA_URL")" || die "Failed to fetch release metadata from $METADATA_URL"

json_get_string() {
  printf '%s\n' "$1" | sed -n 's/.*[{,][[:space:]]*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'
}

json_get_number() {
  printf '%s\n' "$1" | sed -n 's/.*[{,][[:space:]]*"'"$2"'"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*[,}].*/\1/p'
}

FLAT_JSON="$(printf '%s' "$METADATA_JSON" | tr -d '\r\n')"
TARGET_KEY="$(printf '%s' "$TARGET" | tr '-' '_')"
VERSION="$(json_get_string "$FLAT_JSON" "version")"

[ -n "$VERSION" ] || die "Failed to parse version from release metadata"

if ! printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$'; then
  die "Release metadata returned invalid version: $VERSION"
fi

if [ -n "$PINNED_VERSION" ] && [ "$VERSION" != "$CLEAN_VERSION" ]; then
  die "Requested v$CLEAN_VERSION but release metadata returned v$VERSION"
fi

ASSET_URL="$(json_get_string "$FLAT_JSON" "${TARGET_KEY}_url")"
EXPECTED_SHA256="$(json_get_string "$FLAT_JSON" "${TARGET_KEY}_sha256" | tr '[:upper:]' '[:lower:]')"
ASSET_SIZE="$(json_get_number "$FLAT_JSON" "${TARGET_KEY}_size")"

[ -n "$ASSET_URL" ] || die "Release metadata missing ${TARGET_KEY}_url for $TARGET"
if ! printf '%s\n' "$EXPECTED_SHA256" | grep -Eq '^[0-9a-f]{64}$'; then
  die "Release metadata missing valid SHA-256 digest for $TARGET"
fi

case "$ASSET_URL" in
  https://*)
    validate_url_chars "$ASSET_URL" || die "Unsafe asset URL in metadata: $ASSET_URL"
    ;;
  http://*)
    if [ "$ALLOW_LOOPBACK_HTTP" -eq 1 ] && is_loopback_http "$ASSET_URL" && validate_url_chars "$ASSET_URL"; then
      :
    else
      die "Refusing non-HTTPS asset URL: $ASSET_URL"
    fi
    ;;
  *)
    die "Refusing unsupported asset URL scheme: $ASSET_URL"
    ;;
esac

# Apply optional HTTPS mirror prefix to GitHub download URLs.
DOWNLOAD_URL="$ASSET_URL"
if [ -n "$MIRROR_URL" ]; then
  case "$ASSET_URL" in
    https://github.com/*)
      DOWNLOAD_URL="${MIRROR_URL}/${ASSET_URL}"
      ;;
  esac
fi

DOWNLOAD_HOST="$(extract_url_host "$DOWNLOAD_URL")"
if [ -n "$MIRROR_URL" ]; then
  log_info "Mirror active; download host: $DOWNLOAD_HOST"
fi

# 6. Support transparent dry-run with zero disk writes.
if [ "$IS_DRY_RUN" -eq 1 ]; then
  printf '%s\n' \
    "LingerX install plan (dry run - no files will be modified):" \
    "  Version:      v${VERSION}" \
    "  Target:       ${TARGET}" \
    "  Download URL: ${DOWNLOAD_URL}" \
    "  Download host:${DOWNLOAD_HOST}" \
    "  Size (bytes): ${ASSET_SIZE:-unknown}" \
    "  SHA-256:      ${EXPECTED_SHA256}" \
    "  Install path: ${INSTALL_DIR}" \
    "  User data:    ${HOME:-~}/.lingerx (preserved untouched)"
  exit 0
fi

# 7. Create isolated mktemp dir only after dry-run check, download archive, and fail-closed on SHA-256 mismatch.
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lingerx-install.XXXXXX")"
ARCHIVE_FILE="${WORK_DIR}/lingerx-package.tar.gz"
log_info "Downloading LingerX v${VERSION} (${TARGET}) from ${DOWNLOAD_HOST} ..."
curl_fetch_file "$DOWNLOAD_URL" "$ARCHIVE_FILE" || die "Failed to download archive from $DOWNLOAD_URL"

if [ "$SHA256_TOOL" = "shasum" ]; then
  ACTUAL_SHA256="$(shasum -a 256 "$ARCHIVE_FILE" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
else
  ACTUAL_SHA256="$(sha256sum "$ARCHIVE_FILE" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
fi

if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  die "SHA-256 verification failed (expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA256}); aborting without installing"
fi
log_info "SHA-256 verified (${ACTUAL_SHA256})."

# 8. Inspect archive entries before extraction to reject path traversal.
ENTRIES_FILE="${WORK_DIR}/entries.txt"
tar -tzf "$ARCHIVE_FILE" >"$ENTRIES_FILE" || die "Archive is corrupt or not a valid .tar.gz"
[ -s "$ENTRIES_FILE" ] || die "Archive is empty"

while IFS= read -r entry; do
  case "$entry" in
    /* | ".." | ../* | */.. | */../* | *\\*)
      die "Refusing archive with unsafe entry path: $entry"
      ;;
  esac
done <"$ENTRIES_FILE"

EXTRACT_DIR="${WORK_DIR}/extract"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE_FILE" -C "$EXTRACT_DIR" || die "Failed to extract archive"

# 9. Platform-specific verification, atomic swap, and desktop integration.
if [ "$TARGET" = "macos-aarch64" ]; then
  STAGED_APP=""
  if [ -d "${EXTRACT_DIR}/LingerX.app" ]; then
    STAGED_APP="${EXTRACT_DIR}/LingerX.app"
  else
    for candidate in "${EXTRACT_DIR}"/*/LingerX.app; do
      if [ -d "$candidate" ]; then
        STAGED_APP="$candidate"
        break
      fi
    done
  fi
  [ -n "$STAGED_APP" ] && [ -f "${STAGED_APP}/Contents/Info.plist" ] || \
    die "Archive does not contain a valid LingerX.app bundle"

  # Verify Developer ID signature when present; never re-sign or alter Info.plist
  # so macOS TCC privacy permissions stay intact across upgrades.
  if command -v codesign >/dev/null 2>&1; then
    SIGN_INFO="$(codesign -dvv "$STAGED_APP" 2>&1 || true)"
    if printf '%s\n' "$SIGN_INFO" | grep -q 'Authority=Developer ID Application:'; then
      log_info "Verifying Apple Developer ID signature ..."
      codesign --verify --deep --strict "$STAGED_APP" || \
        die "macOS code signature verification failed"
    fi
  fi

  PARENT_DIR="$(dirname "$INSTALL_DIR")"
  mkdir -p "$PARENT_DIR"
  STAGE_SIBLING="${PARENT_DIR}/.LingerX.app.new.$$"
  BACKUP_SIBLING="${PARENT_DIR}/.LingerX.app.old.$$"
  rm -rf "$STAGE_SIBLING" "$BACKUP_SIBLING"

  if command -v ditto >/dev/null 2>&1; then
    ditto "$STAGED_APP" "$STAGE_SIBLING"
  else
    cp -pR "$STAGED_APP" "$STAGE_SIBLING"
  fi

  if [ -e "$INSTALL_DIR" ]; then
    mv "$INSTALL_DIR" "$BACKUP_SIBLING"
  fi
  if ! mv "$STAGE_SIBLING" "$INSTALL_DIR"; then
    rm -rf "$STAGE_SIBLING"
    if [ -e "$BACKUP_SIBLING" ]; then
      mv "$BACKUP_SIBLING" "$INSTALL_DIR" || true
    fi
    die "Failed to atomically swap ${INSTALL_DIR}"
  fi
  rm -rf "$BACKUP_SIBLING"

  if [ "$SKIP_INTEGRATION" != "1" ]; then
    LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
    if [ -x "$LSREGISTER" ]; then
      "$LSREGISTER" -f "$INSTALL_DIR" >/dev/null 2>&1 || true
    fi
  fi

  # Optional ~/.local/bin/lingerx symlink when a CLI/app executable exists.
  if [ -n "${HOME:-}" ]; then
    MAC_BIN=""
    for bin_cand in \
      "${INSTALL_DIR}/Contents/Resources/cli/lingerx" \
      "${INSTALL_DIR}/Contents/MacOS/LingerX" \
      "${INSTALL_DIR}/Contents/MacOS/lingerx"; do
      if [ -f "$bin_cand" ] && [ -x "$bin_cand" ]; then
        MAC_BIN="$bin_cand"
        break
      fi
    done
    if [ -n "$MAC_BIN" ]; then
      mkdir -p "${HOME}/.local/bin"
      ln -sf "$MAC_BIN" "${HOME}/.local/bin/lingerx"
    fi
  fi

  log_info "Installed LingerX v${VERSION} to ${INSTALL_DIR} (user data in ~/.lingerx preserved)."
  log_info "Launch with: open -a \"${INSTALL_DIR}\""
else
  # Linux x86_64: support either flat archive or single top-level directory.
  STAGED_ROOT=""
  BIN_NAME=""
  for cand_bin in lingerx linger; do
    if [ -f "${EXTRACT_DIR}/${cand_bin}" ]; then
      STAGED_ROOT="$EXTRACT_DIR"
      BIN_NAME="$cand_bin"
      break
    fi
  done
  if [ -z "$STAGED_ROOT" ]; then
    for subdir in "${EXTRACT_DIR}"/*; do
      [ -d "$subdir" ] || continue
      for cand_bin in lingerx linger; do
        if [ -f "${subdir}/${cand_bin}" ]; then
          STAGED_ROOT="$subdir"
          BIN_NAME="$cand_bin"
          break
        fi
      done
      [ -n "$STAGED_ROOT" ] && break
    done
  fi
  [ -n "$STAGED_ROOT" ] && [ -n "$BIN_NAME" ] || \
    die "Archive does not contain a LingerX Linux executable"

  chmod +x "${STAGED_ROOT}/${BIN_NAME}" 2>/dev/null || true

  PARENT_DIR="$(dirname "$INSTALL_DIR")"
  mkdir -p "$PARENT_DIR"
  STAGE_SIBLING="${INSTALL_DIR}.new.$$"
  BACKUP_SIBLING="${INSTALL_DIR}.old.$$"
  rm -rf "$STAGE_SIBLING" "$BACKUP_SIBLING"

  cp -pR "$STAGED_ROOT" "$STAGE_SIBLING"

  if [ -e "$INSTALL_DIR" ]; then
    mv "$INSTALL_DIR" "$BACKUP_SIBLING"
  fi
  if ! mv "$STAGE_SIBLING" "$INSTALL_DIR"; then
    rm -rf "$STAGE_SIBLING"
    if [ -e "$BACKUP_SIBLING" ]; then
      mv "$BACKUP_SIBLING" "$INSTALL_DIR" || true
    fi
    die "Failed to atomically swap ${INSTALL_DIR}"
  fi
  rm -rf "$BACKUP_SIBLING"

  EXEC_PATH="${INSTALL_DIR}/${BIN_NAME}"
  if [ -n "${HOME:-}" ]; then
    mkdir -p "${HOME}/.local/bin"
    ln -sf "$EXEC_PATH" "${HOME}/.local/bin/lingerx"

    ICON_TARGET="lingerx"
    if [ -f "${INSTALL_DIR}/resources/icon.png" ]; then
      ICON_DIR="${HOME}/.local/share/icons/hicolor/256x256/apps"
      mkdir -p "$ICON_DIR"
      cp -f "${INSTALL_DIR}/resources/icon.png" "${ICON_DIR}/lingerx.png"
      ICON_TARGET="${ICON_DIR}/lingerx.png"
    fi

    APPS_DIR="${HOME}/.local/share/applications"
    mkdir -p "$APPS_DIR"
    DESKTOP_TMP="${APPS_DIR}/.lingerx.desktop.new.$$"
    cat >"$DESKTOP_TMP" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=LingerX
GenericName=Local AI Workspace
Comment=Privacy-first local AI workspace (v${VERSION})
Exec="${EXEC_PATH}" %U
Icon=${ICON_TARGET}
Terminal=false
Categories=Utility;Development;
StartupWMClass=LingerX
MimeType=x-scheme-handler/lingerx;x-scheme-handler/linger;
EOF
    chmod 644 "$DESKTOP_TMP"
    mv "$DESKTOP_TMP" "${APPS_DIR}/lingerx.desktop"

    if [ "$SKIP_INTEGRATION" != "1" ]; then
      if command -v update-desktop-database >/dev/null 2>&1; then
        update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true
      fi
      if command -v gtk-update-icon-cache >/dev/null 2>&1; then
        gtk-update-icon-cache -f -t "${HOME}/.local/share/icons/hicolor" >/dev/null 2>&1 || true
      fi
      if command -v dbus-send >/dev/null 2>&1; then
        dbus-send --session --type=signal /KIconLoader org.kde.KIconLoader.iconChanged int32:0 >/dev/null 2>&1 || true
      fi
    fi
  fi

  log_info "Installed LingerX v${VERSION} to ${INSTALL_DIR} (user data in ~/.lingerx preserved)."
  log_info "Launch with: lingerx (or ${EXEC_PATH})"
fi
