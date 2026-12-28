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
  '\Ahttps://[A-Za-z0-9._:/-]+\z' \
  'windows_x86_64_url' \
  'windows_x86_64_sha256' \
  'windows_x86_64_size' \
  'LingerX.lnk' \
  'Uninstall\LingerX'; do
  grep -Fq "$token" "$INSTALL_PS1" || fail "install.ps1 missing required token: $token"
done
if grep -E '^[[:space:]]*exit([[:space:]]|$)' "$INSTALL_PS1" >/dev/null 2>&1; then
  fail "install.ps1 must use throw instead of top-level exit"
fi
python3 - "$INSTALL_PS1" "$INSTALL_SH" <<'PY' || fail "zero-disk dry-run static ordering check failed"
import re, sys

ps1_lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
dry_start = next((i for i, l in enumerate(ps1_lines) if "if ($isDryRun)" in l), -1)
assert dry_start != -1, "install.ps1 missing if ($isDryRun)"
dry_ret = next((i for i in range(dry_start + 1, len(ps1_lines)) if re.match(r"^\s*return\s*$", ps1_lines[i])), -1)
assert dry_ret != -1, "install.ps1 missing return inside if ($isDryRun)"

for idx, line in enumerate(ps1_lines[:dry_ret], start=1):
    assert "New-Item -ItemType Directory" not in line, f"install.ps1 line {idx}: New-Item -ItemType Directory appears before dry-run return"
    assert not re.search(r"(^|\s)-o(\s|$)", line), f"install.ps1 line {idx}: curl -o appears before dry-run return"

ps1_text = "\n".join(ps1_lines)
assert not re.search(r"-o\s+\$metadataFile|-o\s+.*latest\.json", ps1_text, re.IGNORECASE), "install.ps1 must not write latest.json to disk via curl -o"
assert any("New-Item -ItemType Directory" in l for l in ps1_lines[dry_ret + 1:]), "install.ps1 missing New-Item -ItemType Directory after dry-run return"
assert "if ($workDir -and (Test-Path -LiteralPath $workDir))" in ps1_text, "install.ps1 finally block must guard $workDir"

# Strip PowerShell <# ... #> multi-line block comments first, then single-line
# # comments outside string literals & here-strings, so commenting out $cmdWrapper,
# WriteAllText, or $uninstallLines with either comment form fails the check.
def strip_ps1_comments(src: str) -> str:
    out = []
    i, n = 0, len(src)
    in_single = False
    in_double = False
    in_here_single = False
    in_here_double = False
    in_block = False
    while i < n:
        ch = src[i]
        nxt = src[i + 1] if i + 1 < n else ""
        if in_block:
            if ch == "#" and nxt == ">":
                in_block = False
                i += 2
                continue
            if ch == "\n":
                out.append("\n")
            i += 1
            continue
        if in_here_single:
            out.append(ch)
            if ch == "\n" and src[i + 1:i + 3] == "'@":
                out.append("'@")
                in_here_single = False
                i += 3
                continue
            i += 1
            continue
        if in_here_double:
            out.append(ch)
            if ch == "\n" and src[i + 1:i + 3] == '"@':
                out.append('"@')
                in_here_double = False
                i += 3
                continue
            i += 1
            continue
        if in_single:
            out.append(ch)
            if ch == "'":
                if nxt == "'":
                    out.append(nxt)
                    i += 2
                    continue
                in_single = False
            i += 1
            continue
        if in_double:
            out.append(ch)
            if ch == "`" and i + 1 < n:
                out.append(nxt)
                i += 2
                continue
            if ch == '"':
                if nxt == '"':
                    out.append(nxt)
                    i += 2
                    continue
                in_double = False
            i += 1
            continue
        if ch == "<" and nxt == "#":
            in_block = True
            i += 2
            continue
        if ch == "#":
            while i < n and src[i] != "\n":
                i += 1
            continue
        if ch == "@" and nxt == "'" and (i + 2 < n and src[i + 2] == "\n"):
            in_here_single = True
            out.append("@'\n")
            i += 3
            continue
        if ch == "@" and nxt == '"' and (i + 2 < n and src[i + 2] == "\n"):
            in_here_double = True
            out.append('@"\n')
            i += 3
            continue
        if ch == "'":
            in_single = True
            out.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            out.append(ch)
            i += 1
            continue
        out.append(ch)
        i += 1
    assert not in_block, "unterminated PowerShell <# ... #> block comment"
    return "".join(out)

# Self-check: verify both <# ... #> block comments and # line comments hide commented code.
assert "WriteAllText" not in strip_ps1_comments("<#\n[System.IO.File]::WriteAllText('a','b')\n#>\n")
assert "WriteAllText" not in strip_ps1_comments("# [System.IO.File]::WriteAllText('a','b')\n")

active_ps1_text = strip_ps1_comments(ps1_text)
cmd_wrapper_matches = re.findall(r'^\s*\$cmdWrapper\s*=\s*"([^\n]+)"\s*$', active_ps1_text, re.MULTILINE)
assert len(cmd_wrapper_matches) == 1, f"expected exactly one active $cmdWrapper assignment, found {len(cmd_wrapper_matches)}"
expected_cmd_wrapper_ps = '@echo off`r`nsetlocal DisableDelayedExpansion`r`n`"%~dp0..\\resources\\computer\\linger-computer-daemon.exe`" cli %*`r`n'
assert cmd_wrapper_matches[0] == expected_cmd_wrapper_ps, f"unexpected $cmdWrapper literal: {cmd_wrapper_matches[0]!r}"
assert all(0x20 <= ord(ch) <= 0x7E for ch in cmd_wrapper_matches[0]), "$cmdWrapper must be strictly 7-bit ASCII"
for cmd_name in ("lingerx.cmd", "linger.cmd"):
    write_re = re.compile(
        rf"^\s*\[System\.IO\.File\]::WriteAllText\(\(Join-Path \$binDir '{re.escape(cmd_name)}'\), \$cmdWrapper, \[System\.Text\.Encoding\]::ASCII\)\s*$",
        re.MULTILINE,
    )
    matches = write_re.findall(active_ps1_text)
    assert len(matches) == 1, f"install.ps1 must have exactly one active pure-ASCII WriteAllText statement for {cmd_name}, found {len(matches)}"

uninstall_match = re.search(r'^\s*\$uninstallLines\s*=\s*@\((.*?)\n\s*\)', active_ps1_text, re.DOTALL | re.MULTILINE)
assert uninstall_match is not None, "install.ps1 missing active $uninstallLines block"
assert re.search(r"^\s*'setlocal DisableDelayedExpansion',\s*$", uninstall_match.group(1), re.MULTILINE), "$uninstallLines must contain active DisableDelayedExpansion line"

sh_lines = open(sys.argv[2], encoding="utf-8").read().splitlines()
sh_dry_start = next((i for i, l in enumerate(sh_lines) if 'if [ "$IS_DRY_RUN" -eq 1 ]; then' in l), -1)
assert sh_dry_start != -1, "install.sh missing dry-run branch"
sh_dry_exit = next((i for i in range(sh_dry_start + 1, len(sh_lines)) if re.match(r"^\s*exit 0\s*$", sh_lines[i])), -1)
assert sh_dry_exit != -1, "install.sh missing exit 0 inside dry-run branch"
for idx, line in enumerate(sh_lines[:sh_dry_exit], start=1):
    assert "mktemp -d" not in line, f"install.sh line {idx}: mktemp -d appears before dry-run exit 0"
assert any("mktemp -d" in l for l in sh_lines[sh_dry_exit + 1:]), "install.sh missing mktemp -d after dry-run exit 0"
PY
pass "install.ps1 & install.sh structural, safety & zero-disk dry-run ordering checks"

# 3. Build isolated mock release archives and launch ephemeral local HTTP server
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lingerx-install-test.XXXXXX")"
WWW_DIR="${WORK_DIR}/www"
mkdir -p "${WWW_DIR}/files" "${WWW_DIR}/bad-hash" "${WWW_DIR}/traversal" "${WWW_DIR}/upgrade" "${WWW_DIR}/minified"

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
  "public_key_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "macos_aarch64_file": "LingerX-${ver}-macos-arm64.app.tar.gz",
  "macos_aarch64_url": "${mac_url}",
  "macos_aarch64_sha256": "${mac_sha}",
  "macos_aarch64_size": ${mac_sz},
  "linux_x86_64_file": "LingerX-${ver}-linux-x64.tar.gz",
  "linux_x86_64_url": "${lin_url}",
  "linux_x86_64_sha256": "${lin_sha}",
  "linux_x86_64_size": ${lin_sz},
  "windows_x86_64_file": "LingerX-${ver}-windows-x64-portable.zip",
  "windows_x86_64_url": "${BASE_URL}/files/unused.zip",
  "windows_x86_64_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "windows_x86_64_size": 123
}
EOF
}

write_minified_latest_json() {
  out_json="$1"
  ver="$2"
  mac_url="$3"
  mac_sha="$4"
  mac_sz="$5"
  lin_url="$6"
  lin_sha="$7"
  lin_sz="$8"
  printf '{"version":"%s","tag":"v%s","release_url":"https://github.com/oldwinter/linger/releases/tag/v%s","public_key_sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","macos_aarch64_file":"LingerX-%s-macos-arm64.app.tar.gz","macos_aarch64_url":"%s","macos_aarch64_sha256":"%s","macos_aarch64_size":%s,"linux_x86_64_file":"LingerX-%s-linux-x64.tar.gz","linux_x86_64_url":"%s","linux_x86_64_sha256":"%s","linux_x86_64_size":%s,"windows_x86_64_file":"LingerX-%s-windows-x64-portable.zip","windows_x86_64_url":"%s/files/unused.zip","windows_x86_64_sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","windows_x86_64_size":123}\n' \
    "$ver" "$ver" "$ver" "$ver" "$mac_url" "$mac_sha" "$mac_sz" "$ver" "$lin_url" "$lin_sha" "$lin_sz" "$ver" "$BASE_URL" >"$out_json"
}

write_latest_json "${WWW_DIR}/latest.json" "0.13.0" \
  "${BASE_URL}/files/LingerX-0.13.0-macos-arm64.app.tar.gz" "$MAC_V1_SHA" "$MAC_V1_SIZE" \
  "${BASE_URL}/files/LingerX-0.13.0-linux-x64.tar.gz" "$LINUX_V1_SHA" "$LINUX_V1_SIZE"

write_minified_latest_json "${WWW_DIR}/minified/latest.json" "0.13.0" \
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

# 4. Dry-run test: prints full plan, writes ZERO files/temp dirs (multi-line & minified flat JSON)
DRY_TARGET="${WORK_DIR}/dry-target"
DRY_TMPDIR="${WORK_DIR}/dry-tmpdir"
SHIM_NO_MKTEMP="${WORK_DIR}/shim-no-mktemp"
mkdir -p "$DRY_TMPDIR" "$SHIM_NO_MKTEMP"
cat >"${SHIM_NO_MKTEMP}/mktemp" <<'EOF'
#!/bin/sh
printf 'mktemp must not be invoked during dry-run\n' >&2
exit 99
EOF
chmod +x "${SHIM_NO_MKTEMP}/mktemp"
chmod 555 "$DRY_TMPDIR"

DRY_OUT="$(PATH="${SHIM_NO_MKTEMP}:${PATH}" TMPDIR="$DRY_TMPDIR" HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_INSTALL_DIR="$DRY_TARGET" LINGERX_DRY_RUN=1 LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH")"
printf '%s\n' "$DRY_OUT" | grep -q 'dry run' || fail "Dry run did not announce dry run mode"
printf '%s\n' "$DRY_OUT" | grep -q 'v0.13.0' || fail "Dry run missing version"
printf '%s\n' "$DRY_OUT" | grep -q 'SHA-256:' || fail "Dry run missing SHA-256"
[ ! -e "$DRY_TARGET" ] || fail "Dry run must not create install target"
[ -z "$(ls -A "$DRY_TMPDIR")" ] || fail "Dry run must not create any files or directories in TMPDIR"

# Also verify default install-dir detection (without LINGERX_INSTALL_DIR) writes nothing during dry-run.
DRY_DEFAULT_OUT="$(PATH="${SHIM_NO_MKTEMP}:${PATH}" TMPDIR="$DRY_TMPDIR" HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_DRY_RUN=1 LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH")"
printf '%s\n' "$DRY_DEFAULT_OUT" | grep -q 'v0.13.0' || fail "Default-dir dry run missing version"
[ -z "$(ls -A "$DRY_TMPDIR")" ] || fail "Default-dir dry run must not create any files or directories in TMPDIR"

MIN_OUT="$(PATH="${SHIM_NO_MKTEMP}:${PATH}" TMPDIR="$DRY_TMPDIR" HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/minified" LINGERX_INSTALL_DIR="$DRY_TARGET" LINGERX_DRY_RUN=1 LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH")"
printf '%s\n' "$MIN_OUT" | grep -q 'v0.13.0' || fail "Minified flat latest.json dry run missing version"
printf '%s\n' "$MIN_OUT" | grep -q 'SHA-256:' || fail "Minified flat latest.json dry run missing SHA-256"
[ ! -e "$DRY_TARGET" ] || fail "Minified dry run must not create install target"
[ -z "$(ls -A "$DRY_TMPDIR")" ] || fail "Minified dry run must not create any files or directories in TMPDIR"
chmod 755 "$DRY_TMPDIR"
pass "dry-run parses both multi-line and single-line flat latest.json with zero TMPDIR or disk writes"

# Static mirrors may ignore the version query and return their latest release.
HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_VERSION=0.13.0 LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >/dev/null || fail "Matching release pin rejected"
if HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_VERSION=v0.12.0 LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >"$WORK_DIR/pin.log" 2>&1; then
  fail "Unexpectedly accepted a different version from the mirror"
fi
grep -Fq 'Requested v0.12.0 but release metadata returned v0.13.0' "$WORK_DIR/pin.log" || fail "Missing pin mismatch reason"
pass "release metadata must match the requested version"

# 5. Tampered SHA-256 fail-closed rejection
BAD_TARGET="${WORK_DIR}/bad-hash-target"
BAD_ERR="${WORK_DIR}/bad-hash.err"
if HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/bad-hash" LINGERX_INSTALL_DIR="$BAD_TARGET" LINGERX_SKIP_INTEGRATION=1 sh "$INSTALL_SH" >/dev/null 2>"$BAD_ERR"; then
  fail "Tampered SHA-256 unexpectedly succeeded"
fi
grep -q 'SHA-256 verification failed' "$BAD_ERR" || fail "Expected SHA-256 mismatch error"
[ ! -e "$BAD_TARGET" ] || fail "Failed SHA-256 must not create install target"
pass "tampered SHA-256 rejected fail-closed"

# 6. Strict LINGERX_MIRROR_URL & LINGERX_RELEASES_URL fail-closed validation
assert_mirror_rejected() {
  label="$1"
  bad_mirror="$2"
  err_file="${WORK_DIR}/mirror-bad.err"
  if HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_MIRROR_URL="$bad_mirror" LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >/dev/null 2>"$err_file"; then
    fail "LINGERX_MIRROR_URL unexpectedly accepted (${label})"
  fi
}

assert_releases_rejected() {
  label="$1"
  bad_releases="$2"
  err_file="${WORK_DIR}/releases-bad.err"
  if HOME="$TEST_HOME" LINGERX_RELEASES_URL="$bad_releases" LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >/dev/null 2>"$err_file"; then
    fail "LINGERX_RELEASES_URL unexpectedly accepted (${label})"
  fi
}

MIRROR_ERR="${WORK_DIR}/mirror.err"
if HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" LINGERX_MIRROR_URL="http://insecure.example.com" LINGERX_DRY_RUN=1 sh "$INSTALL_SH" >/dev/null 2>"$MIRROR_ERR"; then
  fail "Insecure HTTP mirror unexpectedly succeeded"
fi
grep -q 'must use https://' "$MIRROR_ERR" || fail "Expected HTTPS-only mirror error"

# Reject ASCII control bytes (CR, VT, FF, LF embedded/trailing, TAB) and whitespace
CR_CHAR="$(printf '\r')"
VT_CHAR="$(printf '\013')"
FF_CHAR="$(printf '\014')"
TAB_CHAR="$(printf '\t')"
LF_URL="$(printf 'https://mirror.example.cn\nhttps://evil.example.com')"
# Preserve trailing LF via python3 exec for exact env byte delivery (shell $() strips trailing LF)
python3 - "$INSTALL_SH" "$TEST_HOME" "$BASE_URL" <<'PY' || fail "LINGERX_MIRROR_URL with trailing LF unexpectedly accepted"
import os, subprocess, sys
env = dict(os.environ, HOME=sys.argv[2], LINGERX_RELEASES_URL=sys.argv[3], LINGERX_MIRROR_URL="https://mirror.example.cn\n", LINGERX_DRY_RUN="1")
rc = subprocess.call(["sh", sys.argv[1]], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
sys.exit(0 if rc != 0 else 1)
PY
python3 - "$INSTALL_SH" "$TEST_HOME" "$BASE_URL" <<'PY' || fail "LINGERX_RELEASES_URL with trailing LF unexpectedly accepted"
import os, subprocess, sys
env = dict(os.environ, HOME=sys.argv[2], LINGERX_RELEASES_URL=sys.argv[3] + "\n", LINGERX_DRY_RUN="1")
rc = subprocess.call(["sh", sys.argv[1]], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
sys.exit(0 if rc != 0 else 1)
PY

assert_mirror_rejected "CR control byte" "https://mirror.example.cn${CR_CHAR}"
assert_mirror_rejected "embedded CR" "https://mirror.example.cn/a${CR_CHAR}b"
assert_mirror_rejected "VT control byte" "https://mirror.example.cn${VT_CHAR}"
assert_mirror_rejected "FF control byte" "https://mirror.example.cn${FF_CHAR}"
assert_mirror_rejected "embedded LF" "$LF_URL"
assert_mirror_rejected "TAB control byte" "https://mirror.example.cn${TAB_CHAR}"
assert_mirror_rejected "space character" "https://mirror.example.cn/my mirror"
assert_mirror_rejected "semicolon" 'https://mirror.example.cn;id'
assert_mirror_rejected "backticks" 'https://mirror.example.cn/`id`'
assert_mirror_rejected "command substitution" 'https://mirror.example.cn/$(id)'
assert_mirror_rejected "pipe" 'https://mirror.example.cn|cat'
assert_mirror_rejected "ampersand" 'https://mirror.example.cn&id'
assert_mirror_rejected "single quote" "https://mirror.example.cn/a'b"
assert_mirror_rejected "double quote" 'https://mirror.example.cn/a"b'
assert_mirror_rejected "backslash" 'https://mirror.example.cn\evil'
assert_mirror_rejected "angle brackets" 'https://mirror.example.cn/<x>'
assert_mirror_rejected "wildcard" 'https://mirror.example.cn/*'
assert_mirror_rejected "query string" 'https://mirror.example.cn/?a=1'
assert_mirror_rejected "brackets" 'https://mirror.example.cn/[a]'
assert_mirror_rejected "braces" 'https://mirror.example.cn/{a}'
assert_mirror_rejected "hash fragment" 'https://mirror.example.cn/#frag'
assert_mirror_rejected "embedded userinfo" 'https://user:pass@mirror.example.cn'
assert_mirror_rejected "ftp scheme" 'ftp://mirror.example.cn'
assert_mirror_rejected "path traversal segment" 'https://mirror.example.cn/../evil'
assert_mirror_rejected "trailing path traversal" 'https://mirror.example.cn/..'
assert_mirror_rejected "empty host" 'https://'
assert_mirror_rejected "slash-only host" 'https:///path'

assert_releases_rejected "CR in releases URL" "${BASE_URL}${CR_CHAR}"
assert_releases_rejected "VT in releases URL" "${BASE_URL}${VT_CHAR}"
assert_releases_rejected "FF in releases URL" "${BASE_URL}${FF_CHAR}"
assert_releases_rejected "semicolon in releases URL" "${BASE_URL};id"
assert_releases_rejected "command substitution in releases URL" "${BASE_URL}/\$(id)"
assert_releases_rejected "path traversal in releases URL" "${BASE_URL}/../evil"
assert_releases_rejected "non-loopback HTTP releases URL" "http://example.com"

mkdir -p "${WWW_DIR}/gh-mirror"
write_latest_json "${WWW_DIR}/gh-mirror/latest.json" "0.13.0" \
  "https://github.com/oldwinter/linger/releases/download/v0.13.0/LingerX-0.13.0-macos-arm64.app.tar.gz" "$MAC_V1_SHA" "$MAC_V1_SIZE" \
  "https://github.com/oldwinter/linger/releases/download/v0.13.0/LingerX-0.13.0-linux-x64.tar.gz" "$LINUX_V1_SHA" "$LINUX_V1_SIZE"
MIRROR_OUT="$(HOME="$TEST_HOME" LINGERX_RELEASES_URL="${BASE_URL}/gh-mirror" LINGERX_MIRROR_URL="https://mirror.example.cn:8443/proxy/" LINGERX_DRY_RUN=1 sh "$INSTALL_SH")"
printf '%s\n' "$MIRROR_OUT" | grep -q 'mirror.example.cn:8443' || fail "HTTPS mirror did not report mirror host"
printf '%s\n' "$MIRROR_OUT" | grep -q 'https://mirror.example.cn:8443/proxy/https://github.com/oldwinter/linger/releases/download/v0.13.0/' || fail "HTTPS mirror did not rewrite GitHub asset URL"
pass "LINGERX_MIRROR_URL & LINGERX_RELEASES_URL enforce strict whitelist fail-closed and rewrite valid HTTPS mirrors"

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

# A bundle path from shell completion can have one or more trailing slashes.
macos_plan() {
  PATH="${SHIM_ROSETTA}:${PATH}" HOME="$TEST_HOME" LINGERX_RELEASES_URL="$BASE_URL" \
    LINGERX_INSTALL_DIR="$1" LINGERX_DRY_RUN=1 sh "$INSTALL_SH"
}

for suffix in "" "/" "//"; do
  normal_plan="$(macos_plan "$TEST_HOME/My Apps$suffix")"
  printf '%s\n' "$normal_plan" | grep -Fxq "  Install path: $TEST_HOME/My Apps/LingerX.app" || fail "Incorrect macOS directory plan for suffix '$suffix'"
  bundle_plan="$(macos_plan "$TEST_HOME/My Apps/Custom Name.app$suffix")"
  printf '%s\n' "$bundle_plan" | grep -Fxq "  Install path: $TEST_HOME/My Apps/Custom Name.app" || fail "Nested macOS bundle for suffix '$suffix'"
done
for invalid_dir in / // . ./ .. ../; do
  if rejected_plan="$(macos_plan "$invalid_dir" 2>&1)"; then
    fail "Unexpectedly accepted macOS destination '$invalid_dir'"
  fi
  printf '%s\n' "$rejected_plan" | grep -Fq 'Refusing unsafe LINGERX_INSTALL_DIR' || fail "Wrong rejection for '$invalid_dir'"
done
pass "macOS directory and bundle plans normalize trailing slashes and reject root and dot paths"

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
