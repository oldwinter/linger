#!/bin/sh
# End-to-end verification suite for apps/homepage/scripts/install.sh and install.ps1.
# Runs purely locally against an ephemeral loopback HTTP server in an isolated mktemp directory.

set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
INSTALL_SH="${SCRIPT_DIR}/install.sh"
INSTALL_PS1="${SCRIPT_DIR}/install.ps1"

PASS_COUNT=0
WORK_DIR=""
SERVER_PID=""

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS %d] %s\n' "$PASS_COUNT" "$1"
}

fail() {
  printf '[FAIL] %s\n' "$1" >&2
  exit 1
}

cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "${WORK_DIR:-}" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}

trap cleanup EXIT INT TERM

# 1. POSIX sh syntax check on install.sh
sh -n "$INSTALL_SH" || fail "sh -n failed on install.sh"
pass "sh -n syntax check on install.sh"

# 2. Structural safety checks on install.ps1
for token in \
  '& {' \
  'throw ' \
  'DoNotExpandEnvironmentNames' \
  'curl.exe' \
  'System32\tar.exe' \
  'System.Security.Cryptography.SHA256' \
  'LINGERX_DRY_RUN' \
  'PROCESSOR_ARCHITEW6432' \
  'LingerX.lnk' \
  'Uninstall\LingerX'; do
  grep -Fq "$token" "$INSTALL_PS1" || fail "install.ps1 missing required token: $token"
done
if grep -E '^[[:space:]]*exit([[:space:]]|$)' "$INSTALL_PS1" >/dev/null 2>&1; then
  fail "install.ps1 must use throw instead of top-level exit"
fi
pass "install.ps1 structural & safety checks"

# 3. Build isolated mock release archives and launch ephemeral local HTTP server
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lingerx-install-test.XXXXXX")"
WWW_DIR="${WORK_DIR}/www"
mkdir -p "${WWW_DIR}/files" "${WWW_DIR}/bad-hash" "${WWW_DIR}/traversal" "${WWW_DIR}/upgrade"

# Build mock macOS .app.tar.gz (v0.13.0 and v0.13.1)
build_mac_tarball() {
  ver="$1"
  out_tar="$2"
  stage="${WORK_DIR}/mac-stage-${ver}"
  mkdir -p "${stage}/LingerX.app/Contents/MacOS"
  cat >"${stage}/LingerX.app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${ver}</string></dict></plist>
EOF
  cat >"${stage}/LingerX.app/Contents/MacOS/LingerX" <<EOF
#!/bin/sh
echo "LingerX ${ver}"
EOF
  chmod +x "${stage}/LingerX.app/Contents/MacOS/LingerX"
  tar -czf "$out_tar" -C "$stage" LingerX.app
}

# Build mock Linux .tar.gz with single top-level wrapper directory (matching packaging/linux/package.py)
build_linux_tarball() {
  ver="$1"
  out_tar="$2"
  stage="${WORK_DIR}/linux-stage-${ver}"
  root="${stage}/LingerX-${ver}-linux-x64"
  mkdir -p "${root}/resources"
  cat >"${root}/lingerx" <<EOF
#!/bin/sh
echo "LingerX Linux ${ver}"
EOF
  chmod +x "${root}/lingerx"
  printf 'PNGDATA' >"${root}/resources/icon.png"
  tar -czf "$out_tar" -C "$stage" "LingerX-${ver}-linux-x64"
}

MAC_V1="${WWW_DIR}/files/LingerX-0.13.0-macos-arm64.app.tar.gz"
MAC_V2="${WWW_DIR}/files/LingerX-0.13.1-macos-arm64.app.tar.gz"
LINUX_V1="${WWW_DIR}/files/LingerX-0.13.0-linux-x64.tar.gz"
LINUX_V2="${WWW_DIR}/files/LingerX-0.13.1-linux-x64.tar.gz"
TRAVERSAL_TAR="${WWW_DIR}/files/traversal.tar.gz"

build_mac_tarball "0.13.0" "$MAC_V1"
build_mac_tarball "0.13.1" "$MAC_V2"
build_linux_tarball "0.13.0" "$LINUX_V1"
build_linux_tarball "0.13.1" "$LINUX_V2"

# Build a malicious tar.gz containing a ../escape.txt entry using python3 tarfile
python3 - "$TRAVERSAL_TAR" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    data = b"pwned"
    info = tarfile.TarInfo(name="../escape.txt")
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
PY

sha_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

size_file() {
  wc -c <"$1" | tr -d '[:space:]'
}

MAC_V1_SHA="$(sha_file "$MAC_V1")"
MAC_V1_SIZE="$(size_file "$MAC_V1")"
MAC_V2_SHA="$(sha_file "$MAC_V2")"
MAC_V2_SIZE="$(size_file "$MAC_V2")"
LINUX_V1_SHA="$(sha_file "$LINUX_V1")"
LINUX_V1_SIZE="$(size_file "$LINUX_V1")"
LINUX_V2_SHA="$(sha_file "$LINUX_V2")"
LINUX_V2_SIZE="$(size_file "$LINUX_V2")"
TRAV_SHA="$(sha_file "$TRAVERSAL_TAR")"
TRAV_SIZE="$(size_file "$TRAVERSAL_TAR")"

PORT_FILE="${WORK_DIR}/port.txt"
python3 - "$WWW_DIR" "$PORT_FILE" <<'PY' >/dev/null 2>&1 &
import http.server, socketserver, sys, os
os.chdir(sys.argv[1])
class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
with socketserver.TCPServer(("127.0.0.1", 0), QuietHandler) as httpd:
    with open(sys.argv[2], "w", encoding="utf-8") as f:
        f.write(str(httpd.server_address[1]))
    httpd.serve_forever()
PY
SERVER_PID=$!

# Wait briefly for ephemeral port file
tries=0
while [ ! -s "$PORT_FILE" ] && [ "$tries" -lt 50 ]; do
  sleep 0.1
  tries=$((tries + 1))
done
[ -s "$PORT_FILE" ] || fail "Mock HTTP server did not start"
PORT="$(cat "$PORT_FILE")"
BASE_URL="http://127.0.0.1:${PORT}"

write_latest_json() {
  out_json="$1"
  ver="$2"
  mac_url="$3"
  mac_sha="$4"
  mac_sz="$5"
  lin_url="$6"
  lin_sha="$7"
  lin_sz="$8"
  cat >"$out_json" <<EOF
{
  "version": "${ver}",
  "tag": "v${ver}",
  "release_url": "https://github.com/oldwinter/linger/releases/tag/v${ver}",
  "targets": {
    "macos-aarch64": {"file": "LingerX-${ver}-macos-arm64.app.tar.gz", "url": "${mac_url}", "sha256": "${mac_sha}", "size": ${mac_sz}},
    "linux-x86_64": {"file": "LingerX-${ver}-linux-x64.tar.gz", "url": "${lin_url}", "sha256": "${lin_sha}", "size": ${lin_sz}},
    "windows-x86_64": {"file": "LingerX-${ver}-windows-x64-portable.zip", "url": "${BASE_URL}/files/unused.zip", "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "size": 123}
  }
}
EOF
}

write_latest_json "${WWW_DIR}/latest.json" "0.13.0" \
  "${BASE_URL}/files/LingerX-0.13.0-macos-arm64.app.tar.gz" "$MAC_V1_SHA" "$MAC_V1_SIZE" \
  "${BASE_URL}/files/LingerX-0.13.0-linux-x64.tar.gz" "$LINUX_V1_SHA" "$LINUX_V1_SIZE"

write_latest_json "${WWW_DIR}/upgrade/latest.json" "0.13.1" \
  "${BASE_URL}/files/LingerX-0.13.1-macos-arm64.app.tar.gz" "$MAC_V2_SHA" "$MAC_V2_SIZE" \
  "${BASE_URL}/files/LingerX-0.13.1-linux-x64.tar.gz" "$LINUX_V2_SHA" "$LINUX_V2_SIZE"

write_latest_json "${WWW_DIR}/bad-hash/latest.json" "0.13.0" \
  "${BASE_URL}/files/LingerX-0.13.0-macos-arm64.app.tar.gz" "0000000000000000000000000000000000000000000000000000000000000000" "$MAC_V1_SIZE" \
  "${BASE_URL}/files/LingerX-0.13.0-linux-x64.tar.gz" "0000000000000000000000000000000000000000000000000000000000000000" "$LINUX_V1_SIZE"

write_latest_json "${WWW_DIR}/traversal/latest.json" "0.13.0" \
  "${BASE_URL}/files/traversal.tar.gz" "$TRAV_SHA" "$TRAV_SIZE" \
  "${BASE_URL}/files/traversal.tar.gz" "$TRAV_SHA" "$TRAV_SIZE"

TEST_HOME="${WORK_DIR}/home"
mkdir -p "${TEST_HOME}/.lingerx"
printf 'keep-this-user-data-untouched\n' >"${TEST_HOME}/.lingerx/user-memory.md"

# 4. Dry-run test: prints full plan, writes nothing to target dir
DRY_TARGET="${WORK_DIR}/dry-target"
DRY_OUT="$(HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_INSTALL_DIR="$DRY_TARGET" LINGERX_DRY_RUN=1 LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH")"
printf '%s\n' "$DRY_OUT" | grep -q 'dry run' || fail "Dry run did not announce dry run mode"
printf '%s\n' "$DRY_OUT" | grep -q 'v0.13.0' || fail "Dry run missing version"
printf '%s\n' "$DRY_OUT" | grep -q 'SHA-256:' || fail "Dry run missing SHA-256"
[ ! -e "$DRY_TARGET" ] || fail "Dry run must not create install target"
pass "dry-run prints transparent plan and writes nothing"

# 5. Tampered SHA-256 fail-closed rejection
BAD_TARGET="${WORK_DIR}/bad-hash-target"
BAD_ERR="${WORK_DIR}/bad-hash.err"
if HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/bad-hash" LINGERX_INSTALL_DIR="$BAD_TARGET" LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH" >/dev/null 2>"$BAD_ERR"; then
  fail "Tampered SHA-256 unexpectedly succeeded"
fi
grep -q 'SHA-256 verification failed' "$BAD_ERR" || fail "Expected SHA-256 mismatch error"
[ ! -e "$BAD_TARGET" ] || fail "Failed SHA-256 must not create install target"
pass "tampered SHA-256 rejected fail-closed"

# 6. Non-HTTPS LINGERX_MIRROR_URL fail-closed rejection & valid HTTPS mirror host reporting
MIRROR_ERR="${WORK_DIR}/mirror.err"
if HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_MIRROR_URL="http://insecure.example.com" LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >/dev/null 2>"$MIRROR_ERR"; then
  fail "Insecure HTTP mirror unexpectedly succeeded"
fi
grep -q 'must use https://' "$MIRROR_ERR" || fail "Expected HTTPS-only mirror error"

mkdir -p "${WWW_DIR}/gh-mirror"
write_latest_json "${WWW_DIR}/gh-mirror/latest.json" "0.13.0" \
  "https://github.com/oldwinter/linger/releases/download/v0.13.0/LingerX-0.13.0-macos-arm64.app.tar.gz" "$MAC_V1_SHA" "$MAC_V1_SIZE" \
  "https://github.com/oldwinter/linger/releases/download/v0.13.0/LingerX-0.13.0-linux-x64.tar.gz" "$LINUX_V1_SHA" "$LINUX_V1_SIZE"
MIRROR_OUT="$(HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/gh-mirror" LINGERX_MIRROR_URL="https://mirror.example.cn" LINGERX_DRY_RUN=1 sh "$INSTALL_SH")"
printf '%s\n' "$MIRROR_OUT" | grep -q 'mirror.example.cn' || fail "HTTPS mirror did not report mirror host"
printf '%s\n' "$MIRROR_OUT" | grep -q 'https://mirror.example.cn/https://github.com/oldwinter/linger/releases/download/v0.13.0/' || fail "HTTPS mirror did not rewrite GitHub asset URL"
pass "LINGERX_MIRROR_URL rejects non-HTTPS and rewrites GitHub URLs over HTTPS"

# 7. Invalid LINGERX_VERSION rejected (anti-injection)
VER_ERR="${WORK_DIR}/ver.err"
if HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_VERSION="../evil" LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >/dev/null 2>"$VER_ERR"; then
  fail "Invalid LINGERX_VERSION unexpectedly succeeded"
fi
grep -q 'Invalid LINGERX_VERSION' "$VER_ERR" || fail "Expected invalid version error"
pass "invalid LINGERX_VERSION rejected fail-closed"

# 8. Archive path traversal rejected before extraction
TRAV_TARGET="${WORK_DIR}/trav-target"
TRAV_ERR="${WORK_DIR}/trav.err"
if HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/traversal" LINGERX_INSTALL_DIR="$TRAV_TARGET" LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH" >/dev/null 2>"$TRAV_ERR"; then
  fail "Path traversal archive unexpectedly succeeded"
fi
grep -q 'unsafe entry path' "$TRAV_ERR" || fail "Expected unsafe archive path error"
[ ! -e "$TRAV_TARGET" ] || fail "Path traversal archive must not create install target"
pass "archive path traversal rejected fail-closed"

# 9. Full isolated native installation + idempotent upgrade + user data preservation
NATIVE_TARGET="${WORK_DIR}/native-install"
HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_INSTALL_DIR="$NATIVE_TARGET" LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH" >/dev/null
HOST_OS="$(uname -s)"
if [ "$HOST_OS" = "Darwin" ]; then
  grep -q '0.13.0' "${NATIVE_TARGET}/LingerX.app/Contents/Info.plist" || fail "macOS v0.13.0 bundle missing"
  [ -L "${TEST_HOME}/.local/bin/lingerx" ] || fail "macOS ~/.local/bin/lingerx symlink missing"
  # Idempotent upgrade to v0.13.1
  HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/upgrade" LINGERX_INSTALL_DIR="$NATIVE_TARGET" LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH" >/dev/null
  grep -q '0.13.1' "${NATIVE_TARGET}/LingerX.app/Contents/Info.plist" || fail "macOS idempotent upgrade to v0.13.1 failed"
else
  [ -x "${NATIVE_TARGET}/lingerx" ] || fail "Linux v0.13.0 binary missing"
  grep -q '0.13.0' "${NATIVE_TARGET}/lingerx" || fail "Linux v0.13.0 content mismatch"
  HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/upgrade" LINGERX_INSTALL_DIR="$NATIVE_TARGET" LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH" >/dev/null
  grep -q '0.13.1' "${NATIVE_TARGET}/lingerx" || fail "Linux idempotent upgrade to v0.13.1 failed"
fi
[ "$(cat "${TEST_HOME}/.lingerx/user-memory.md")" = "keep-this-user-data-untouched" ] || fail "User data in ~/.lingerx was altered"
pass "isolated native install + idempotent upgrade preserved ~/.lingerx"

# 10. Windows Git Bash / MINGW guard
SHIM_MINGW="${WORK_DIR}/shim-mingw"
mkdir -p "$SHIM_MINGW"
cat >"${SHIM_MINGW}/uname" <<'EOF'
#!/bin/sh
printf 'MINGW64_NT-10.0\n'
EOF
chmod +x "${SHIM_MINGW}/uname"
MINGW_ERR="${WORK_DIR}/mingw.err"
if PATH="${SHIM_MINGW}:${PATH}" sh "$INSTALL_SH" >/dev/null 2>"$MINGW_ERR"; then
  fail "Git Bash guard unexpectedly succeeded"
fi
grep -Fq 'powershell -c "irm https://lingerx.oldwinter.top/install.ps1 | iex"' "$MINGW_ERR" || fail "Git Bash guard missing PowerShell guidance"
pass "Windows Git Bash / MINGW redirects user to install.ps1"

# 11. macOS Rosetta 2 detection & Intel Mac friendly rejection
SHIM_ROSETTA="${WORK_DIR}/shim-rosetta"
mkdir -p "$SHIM_ROSETTA"
cat >"${SHIM_ROSETTA}/uname" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "-m" ]; then printf 'x86_64\n'; else printf 'Darwin\n'; fi
EOF
cat >"${SHIM_ROSETTA}/sysctl" <<'EOF'
#!/bin/sh
printf '1\n'
EOF
chmod +x "${SHIM_ROSETTA}/uname" "${SHIM_ROSETTA}/sysctl"
ROSETTA_OUT="$(PATH="${SHIM_ROSETTA}:${PATH}" HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_DRY_RUN=1 sh "$INSTALL_SH")"
printf '%s\n' "$ROSETTA_OUT" | grep -q 'Target:       macos-aarch64' || fail "Rosetta 2 failed to select macos-aarch64"
pass "macOS Rosetta 2 selects macos-aarch64 accurately"

SHIM_INTEL="${WORK_DIR}/shim-intel"
mkdir -p "$SHIM_INTEL"
cp "${SHIM_ROSETTA}/uname" "${SHIM_INTEL}/uname"
cat >"${SHIM_INTEL}/sysctl" <<'EOF'
#!/bin/sh
printf '0\n'
EOF
chmod +x "${SHIM_INTEL}/sysctl"
INTEL_ERR="${WORK_DIR}/intel.err"
if PATH="${SHIM_INTEL}:${PATH}" HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >/dev/null 2>"$INTEL_ERR"; then
  fail "Intel Mac guard unexpectedly succeeded"
fi
grep -q 'Apple Silicon' "$INTEL_ERR" || fail "Intel Mac error missing friendly guidance"
pass "Intel Mac rejected with friendly Docker Compose guidance"

# 12. Linux x86_64 zero-sudo desktop integration branch (via shimmed uname)
SHIM_LINUX="${WORK_DIR}/shim-linux"
LINUX_HOME="${WORK_DIR}/linux-home"
mkdir -p "$SHIM_LINUX" "${LINUX_HOME}/.lingerx"
printf 'linux-user-data\n' >"${LINUX_HOME}/.lingerx/keep.txt"
cat >"${SHIM_LINUX}/uname" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "-m" ]; then printf 'x86_64\n'; else printf 'Linux\n'; fi
EOF
chmod +x "${SHIM_LINUX}/uname"
PATH="${SHIM_LINUX}:${PATH}" HOME="$LINUX_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH" >/dev/null
[ -x "${LINUX_HOME}/.local/share/lingerx/lingerx" ] || fail "Linux binary missing in ~/.local/share/lingerx"
[ -L "${LINUX_HOME}/.local/bin/lingerx" ] || fail "Linux ~/.local/bin/lingerx symlink missing"
[ -f "${LINUX_HOME}/.local/share/applications/lingerx.desktop" ] || fail "Linux XDG desktop entry missing"
[ -f "${LINUX_HOME}/.local/share/icons/hicolor/256x256/apps/lingerx.png" ] || fail "Linux icon missing"
[ "$(cat "${LINUX_HOME}/.lingerx/keep.txt")" = "linux-user-data" ] || fail "Linux ~/.lingerx user data was altered"
pass "Linux x86_64 zero-sudo install, XDG desktop entry, icon & symlink verified"

printf '\nAll %d installer end-to-end checks passed.\n' "$PASS_COUNT"
