#!/usr/bin/env bash
set -euo pipefail

# Cross-compile Linger's shared Go core (mobile/cmd/liblingercore) into
# mobile/ios/Frameworks/LingerCore.xcframework for native SwiftUI iOS targets.
#
# Uses the identical 5-symbol C ABI (linger_start, linger_dispatch,
# linger_snapshot, linger_stop, linger_free) and statically embeds SQLite3 +
# FTS5 via CGo github.com/mattn/go-sqlite3 (-tags sqlite_fts5).
#
# Usage:
#   ./mobile/scripts/build-ios-corebridge.sh              # device + simulator (default)
#   ./mobile/scripts/build-ios-corebridge.sh simulator    # fast inner-loop iOS Simulator slice
#   ./mobile/scripts/build-ios-corebridge.sh device       # physical iOS arm64 slice only
#   MIN_IOS_VERSION=17.0 ./mobile/scripts/build-ios-corebridge.sh all

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_XCFRAMEWORK="${LINGER_IOS_XCFRAMEWORK_OUT:-${MOBILE_DIR}/ios/Frameworks/LingerCore.xcframework}"
MIN_IOS="${MIN_IOS_VERSION:-17.0}"
MODE="${1:-all}"

case "${MODE}" in
  all | simulator | device) ;;
  *)
    echo "Usage: $0 [all|simulator|device]" >&2
    exit 2
    ;;
esac

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: build-ios-corebridge.sh requires macOS with Xcode command-line tools." >&2
  exit 1
fi

# Prevent Homebrew/mise GOROOT version mismatch when GOROOT points at a different Go installation.
if [[ -n "${GOROOT:-}" ]]; then
  GO_BIN_PATH="$(command -v go || true)"
  if [[ -n "${GO_BIN_PATH}" && "${GO_BIN_PATH}" != "${GOROOT}/bin/go" ]]; then
    unset GOROOT
  fi
fi

check_ios_go_deps() {
  echo "==> Checking GOOS=ios dependency graph for ./cmd/liblingercore..."
  python3 - "${MOBILE_DIR}" <<'PY'
import os, subprocess, sys

mobile_dir = sys.argv[1]
env = dict(os.environ, GOOS="ios", GOARCH="arm64", CGO_ENABLED="1")
res = subprocess.run(
    ["go", "list", "-tags", "sqlite_fts5", "-f", '{{join .Deps "\\n"}}', "./cmd/liblingercore"],
    cwd=mobile_dir,
    env=env,
    capture_output=True,
    text=True,
)
if res.returncode != 0:
    sys.exit(f"ERROR: go list failed for GOOS=ios ./cmd/liblingercore:\n{res.stderr}")
deps = res.stdout.splitlines()
if "github.com/mattn/go-sqlite3" not in deps:
    sys.exit("ERROR: iOS ./cmd/liblingercore must embed CGo github.com/mattn/go-sqlite3 under -tags sqlite_fts5")
modernc = [d for d in deps if d.startswith("modernc.org/")]
if modernc:
    sys.exit(f"ERROR: iOS ./cmd/liblingercore leaks modernc.org deps: {modernc[:8]}")
forbidden = ("github.com/egoist/mygo", "livekit/server-sdk-go", "pion/webrtc", "ebitengine/purego", "opus")
leaks = [d for d in deps if any(f in d for f in forbidden)]
if leaks:
    sys.exit(f"ERROR: iOS ./cmd/liblingercore leaks forbidden deps: {leaks[:8]}")
print(f"OK: iOS dependency graph verified ({len(deps)} packages, static CGo SQLite3 + FTS5)")
PY
}

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/linger-ios-core.XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT

write_modulemap() {
  local headers_dir="$1"
  cat >"${headers_dir}/module.modulemap" <<'EOF'
module LingerCore {
    header "liblingercore.h"
    link "resolv"
    link framework "CoreFoundation"
    link framework "Security"
    link framework "SystemConfiguration"
    export *
}
EOF
}

verify_slice() {
  local archive="$1"
  local expected_platform="$2"
  local expected_minos="$3"

  echo "==> Verifying ${archive} (platform=${expected_platform}, minos=${expected_minos})..."

  # Verify all 5 required C ABI symbols are exported.
  local exported
  exported="$(nm -gU "${archive}")"
  local sym
  for sym in _linger_start _linger_dispatch _linger_snapshot _linger_stop _linger_free; do
    if ! grep -Eq "(^|[[:space:]])${sym}$" <<<"${exported}"; then
      echo "ERROR: ${archive} is missing exported symbol ${sym}" >&2
      exit 1
    fi
  done

  # Verify SQLite3 + FTS5 is statically embedded: every undefined _sqlite3_* symbol
  # referenced by any .o member must be defined by another member in this archive.
  python3 - "${archive}" <<'PY'
import subprocess, sys

archive = sys.argv[1]
defined = set()
undef = set()
for line in subprocess.check_output(["nm", "-gU", archive], text=True).splitlines():
    parts = line.split()
    if parts:
        defined.add(parts[-1])
for line in subprocess.check_output(["nm", "-u", archive], text=True).splitlines():
    parts = line.split()
    if parts:
        sym = parts[-1]
        if sym.startswith("_sqlite3_"):
            undef.add(sym)

if "_sqlite3_open_v2" not in defined:
    sys.exit(f"ERROR: {archive} does not export embedded _sqlite3_open_v2 from mattn/go-sqlite3")
external_sqlite = sorted(undef - defined)
if external_sqlite:
    sys.exit(f"ERROR: {archive} has unresolved external SQLite refs: {external_sqlite[:8]}")
PY

  # Verify Mach-O LC_BUILD_VERSION platform tag on go.o and CGo objects inside the archive.
  local inspect_dir="${WORK_DIR}/inspect-${expected_platform}"
  mkdir -p "${inspect_dir}"
  (cd "${inspect_dir}" && ar x "${archive}" go.o)
  local build_info
  build_info="$(vtool -show-build "${inspect_dir}/go.o")"
  if ! grep -Eq "platform[[:space:]]+${expected_platform}$" <<<"${build_info}"; then
    echo "ERROR: ${archive} go.o has unexpected Mach-O platform (expected ${expected_platform}):" >&2
    printf '%s\n' "${build_info}" >&2
    exit 1
  fi
  if ! grep -Eq "minos[[:space:]]+${expected_minos}" <<<"${build_info}"; then
    echo "ERROR: ${archive} go.o minos mismatch (expected ${expected_minos}):" >&2
    printf '%s\n' "${build_info}" >&2
    exit 1
  fi

  local size_bytes
  size_bytes="$(wc -c <"${archive}" | tr -d ' ')"
  echo "OK: ${archive} (${size_bytes} bytes, platform=${expected_platform}, minos=${expected_minos}, 5 C ABI symbols, static SQLite3+FTS5)"
}

build_slice() {
  local slice_name="$1"
  local sdk_name="$2"
  local target_triple="$3"
  local expected_platform="$4"

  local sdk_path clang_bin cc_wrapper slice_dir headers_dir archive_path header_path
  sdk_path="$(xcrun --sdk "${sdk_name}" --show-sdk-path)"
  clang_bin="$(xcrun --sdk "${sdk_name}" --find clang)"
  slice_dir="${WORK_DIR}/${slice_name}"
  headers_dir="${slice_dir}/Headers"
  mkdir -p "${headers_dir}"

  cc_wrapper="${WORK_DIR}/cc-${slice_name}.sh"
  cat >"${cc_wrapper}" <<EOF
#!/usr/bin/env bash
exec "${clang_bin}" -target "${target_triple}" -isysroot "${sdk_path}" "\$@"
EOF
  chmod +x "${cc_wrapper}"

  archive_path="${slice_dir}/liblingercore.a"
  header_path="${slice_dir}/liblingercore.h"

  echo "==> Building liblingercore.a (${slice_name}, target=${target_triple})..."
  (
    cd "${MOBILE_DIR}"
    GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" \
      GOOS=ios \
      GOARCH=arm64 \
      CGO_ENABLED=1 \
      CC="${cc_wrapper}" \
      CXX="${cc_wrapper}" \
      CGO_CFLAGS="-Os -DSQLITE_TEMP_STORE=3 -DSQLITE_ENABLE_FTS5" \
      CGO_LDFLAGS="-target ${target_triple} -isysroot ${sdk_path}" \
      go build \
        -trimpath \
        -tags sqlite_fts5 \
        -buildmode=c-archive \
        -ldflags "-s -w" \
        -o "${archive_path}" \
        ./cmd/liblingercore
  )

  if [[ ! -s "${archive_path}" || ! -s "${header_path}" ]]; then
    echo "ERROR: Missing build output for ${slice_name}: ${archive_path} / ${header_path}" >&2
    exit 1
  fi

  mv "${header_path}" "${headers_dir}/liblingercore.h"
  write_modulemap "${headers_dir}"
  verify_slice "${archive_path}" "${expected_platform}" "${MIN_IOS}"
}

check_ios_go_deps

XCFW_ARGS=()
if [[ "${MODE}" == "all" || "${MODE}" == "device" ]]; then
  build_slice "ios-arm64" "iphoneos" "arm64-apple-ios${MIN_IOS}" "IOS"
  XCFW_ARGS+=(-library "${WORK_DIR}/ios-arm64/liblingercore.a" -headers "${WORK_DIR}/ios-arm64/Headers")
fi
if [[ "${MODE}" == "all" || "${MODE}" == "simulator" ]]; then
  build_slice "ios-arm64-simulator" "iphonesimulator" "arm64-apple-ios${MIN_IOS}-simulator" "IOSSIMULATOR"
  XCFW_ARGS+=(-library "${WORK_DIR}/ios-arm64-simulator/liblingercore.a" -headers "${WORK_DIR}/ios-arm64-simulator/Headers")
fi

mkdir -p "$(dirname "${OUT_XCFRAMEWORK}")"
rm -rf "${OUT_XCFRAMEWORK}"

echo "==> Packaging ${OUT_XCFRAMEWORK}..."
xcodebuild -create-xcframework "${XCFW_ARGS[@]}" -output "${OUT_XCFRAMEWORK}" >/dev/null

if [[ ! -f "${OUT_XCFRAMEWORK}/Info.plist" ]]; then
  echo "ERROR: Failed to generate ${OUT_XCFRAMEWORK}/Info.plist" >&2
  exit 1
fi

echo "OK: Built ${OUT_XCFRAMEWORK} (mode=${MODE}, min_ios=${MIN_IOS})"
ls -lh "${OUT_XCFRAMEWORK}"
