#!/usr/bin/env bash
set -euo pipefail

# Run the automated LingerX Mobile Android E2E suite against an attached USB or
# wireless Android device or a running Android Emulator.
#
# Usage:
#   mobile/scripts/android-e2e.sh [options]
#
# By default, detects the attached device's CPU ABI via adb, builds the matching
# APK with `mygo build -platform android/<arch>` if --apk is omitted, installs
# it, and runs the Go E2E suite (`go run ./cmd/android-e2e`).

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

ADB_BIN="${ADB_BIN:-adb}"
SERIAL="${ANDROID_SERIAL:-}"
APK_PATH=""
ARCH="auto"
ARTIFACTS_DIR="${MOBILE_DIR}/.artifacts/android-e2e"
STEP_TIMEOUT="30s"
RUN_TIMEOUT="6m"
SKIP_BUILD=false
SKIP_INSTALL=false
SKIP_CAMERA=false
SKIP_PAIRING=false
SKIP_TABS=false
SKIP_ROOM_CHAT=false
KEEP_APP_DATA=false
DISABLE_ANIMATIONS=false
AUTOMATION_SOCKET=""
JSON_OUTPUT=false
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: android-e2e.sh [options]

Options:
  --apk <path>               Use an existing APK instead of building one
  --serial <serial>          Target adb device serial (default: $ANDROID_SERIAL or sole device)
  --arch <auto|arm64|amd64|arm>
                             Android Go arch to build when --apk is omitted (default: auto)
  --artifacts-dir <dir>      Output directory for screenshots, XML dumps, logcat, and report.json
  --step-timeout <dur>       Per-step wait timeout (default: 30s)
  --timeout <dur>            Overall test suite timeout (default: 6m)
  --skip-build               Do not invoke `mygo build`; require --apk or existing dist APK
  --skip-install             Use the app already installed on the target device
  --skip-camera              Skip camera permission revoke/grant + Scan QR trigger check
  --skip-pairing             Skip local TLS 1.3 deep-link pairing check
  --skip-tabs                Skip 5-tab navigation verification
  --skip-room-chat           Skip Rooms sort/organization and live Room Chat send/echo verification
  --keep-app-data            Do not run `pm clear` before launching
  --disable-animations       Temporarily set Android animation scales to 0 (restored on exit)
  --automation-socket <name> Optional MyGo abstract automation socket (debuggable builds only)
  --json                     Emit final JSON report to stdout
  --dry-run                  Validate arguments and print planned steps without invoking adb/mygo
  -h, --help                 Show this help message
EOF
}

require_arg() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    echo "android-e2e.sh: option $1 requires a value" >&2
    exit 2
  fi
}

while (($# > 0)); do
  case "$1" in
    --apk)
      require_arg "$@"
      APK_PATH="$2"
      shift 2
      ;;
    --serial)
      require_arg "$@"
      SERIAL="$2"
      shift 2
      ;;
    --arch)
      require_arg "$@"
      ARCH="$2"
      shift 2
      ;;
    --artifacts-dir)
      require_arg "$@"
      ARTIFACTS_DIR="$2"
      shift 2
      ;;
    --step-timeout)
      require_arg "$@"
      STEP_TIMEOUT="$2"
      shift 2
      ;;
    --timeout)
      require_arg "$@"
      RUN_TIMEOUT="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=true
      shift
      ;;
    --skip-install)
      SKIP_INSTALL=true
      SKIP_BUILD=true
      shift
      ;;
    --skip-camera)
      SKIP_CAMERA=true
      shift
      ;;
    --skip-pairing)
      SKIP_PAIRING=true
      shift
      ;;
    --skip-tabs)
      SKIP_TABS=true
      shift
      ;;
    --skip-room-chat)
      SKIP_ROOM_CHAT=true
      shift
      ;;
    --keep-app-data)
      KEEP_APP_DATA=true
      shift
      ;;
    --disable-animations)
      DISABLE_ANIMATIONS=true
      shift
      ;;
    --automation-socket)
      require_arg "$@"
      AUTOMATION_SOCKET="$2"
      shift 2
      ;;
    --json)
      JSON_OUTPUT=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "android-e2e.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$ARCH" in
  auto | arm64 | amd64 | arm) ;;
  *)
    echo "android-e2e.sh: invalid --arch '$ARCH' (expected auto, arm64, amd64, or arm)" >&2
    exit 2
    ;;
esac

if ! command -v go >/dev/null 2>&1; then
  echo "android-e2e.sh: 'go' not found in PATH" >&2
  exit 1
fi

default_dist_apk() {
  local version=""
  if [[ -f "${MOBILE_DIR}/mygo.json" ]]; then
    version="$(sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${MOBILE_DIR}/mygo.json" | head -n 1)"
  fi
  if [[ -n "$version" ]]; then
    printf '%s/dist/android/lingerx-%s.apk\n' "${MOBILE_DIR}" "${version}"
    return
  fi
  printf '%s/dist/android/lingerx-0.1.0.apk\n' "${MOBILE_DIR}"
}

if [[ "$DRY_RUN" == true ]]; then
  if [[ -z "$APK_PATH" && "$SKIP_INSTALL" == false ]]; then
    APK_PATH="$(default_dist_apk)"
  fi
  go_args=(
    run ./cmd/android-e2e
    --dry-run
    --adb "$ADB_BIN"
    --artifacts-dir "$ARTIFACTS_DIR"
    --step-timeout "$STEP_TIMEOUT"
    --timeout "$RUN_TIMEOUT"
  )
  [[ -n "$SERIAL" ]] && go_args+=(--serial "$SERIAL")
  if [[ "$SKIP_INSTALL" == true ]]; then
    go_args+=(--skip-install)
  elif [[ -n "$APK_PATH" && -f "$APK_PATH" ]]; then
    go_args+=(--apk "$APK_PATH")
  else
    go_args+=(--skip-install)
  fi
  [[ "$SKIP_CAMERA" == true ]] && go_args+=(--skip-camera)
  [[ "$SKIP_PAIRING" == true ]] && go_args+=(--skip-pairing)
  [[ "$SKIP_TABS" == true ]] && go_args+=(--skip-tabs)
  [[ "$SKIP_ROOM_CHAT" == true ]] && go_args+=(--skip-room-chat)
  [[ "$KEEP_APP_DATA" == true ]] && go_args+=(--keep-app-data)
  [[ "$DISABLE_ANIMATIONS" == true ]] && go_args+=(--disable-animations)
  [[ -n "$AUTOMATION_SOCKET" ]] && go_args+=(--automation-socket "$AUTOMATION_SOCKET")
  echo "[android-e2e.sh] dry-run (arch=${ARCH}, skip_build=${SKIP_BUILD}, apk=${APK_PATH:-<none>})"
  (cd "$MOBILE_DIR" && go "${go_args[@]}")
  exit 0
fi

if ! command -v "$ADB_BIN" >/dev/null 2>&1; then
  echo "android-e2e.sh: '$ADB_BIN' not found in PATH (install Android platform-tools, e.g. 'brew install android-platform-tools')" >&2
  exit 1
fi

adb_cmd() {
  if [[ -n "$SERIAL" ]]; then
    "$ADB_BIN" -s "$SERIAL" "$@"
  else
    "$ADB_BIN" "$@"
  fi
}

# Resolve target serial early when unset so ABI detection and scrcpy hints use the exact device.
if [[ -z "$SERIAL" ]]; then
  online_serials=()
  while IFS= read -r line; do
    serial_col="$(printf '%s\n' "$line" | awk '$2 == "device" { print $1 }')"
    if [[ -n "$serial_col" ]]; then
      online_serials+=("$serial_col")
    fi
  done < <("$ADB_BIN" devices)

  if ((${#online_serials[@]} == 0)); then
    echo "android-e2e.sh: no online Android device or emulator found." >&2
    echo "  Connect a phone via USB/wireless adb or boot an emulator, then check 'adb devices -l'." >&2
    exit 1
  elif ((${#online_serials[@]} > 1)); then
    echo "android-e2e.sh: multiple Android devices online (${online_serials[*]}). Pass --serial <id> or set ANDROID_SERIAL." >&2
    exit 1
  fi
  SERIAL="${online_serials[0]}"
fi

if [[ -z "${CI:-}" ]]; then
  echo "[android-e2e.sh] target device: ${SERIAL} (tip: run 'scrcpy -s ${SERIAL}' in another terminal to observe live)"
fi

# Build matching-ABI APK when --apk is not explicitly given and --skip-build/--skip-install are unset.
if [[ -z "$APK_PATH" && "$SKIP_INSTALL" == false ]]; then
  APK_PATH="$(default_dist_apk)"
  if [[ "$SKIP_BUILD" == false ]]; then
    if ! command -v mygo >/dev/null 2>&1; then
      echo "android-e2e.sh: 'mygo' not found in PATH; install it or pass --apk <path> --skip-build" >&2
      exit 1
    fi
    target_arch="$ARCH"
    if [[ "$target_arch" == "auto" ]]; then
      device_abi="$(adb_cmd shell getprop ro.product.cpu.abi | tr -d '\r\n')"
      case "$device_abi" in
        arm64-v8a) target_arch="arm64" ;;
        x86_64) target_arch="amd64" ;;
        armeabi-v7a) target_arch="arm" ;;
        *)
          echo "android-e2e.sh: unsupported device ABI '${device_abi}'; pass --arch or --apk explicitly" >&2
          exit 1
          ;;
      esac
      echo "[android-e2e.sh] detected device ABI '${device_abi}' -> building platform 'android/${target_arch}'"
    fi
    (
      cd "$MOBILE_DIR"
      go mod download
      gomodcache="$(go env GOMODCACHE)"
      if [[ -d "${gomodcache}/github.com/egoist" ]]; then
        chmod -R u+w "${gomodcache}/github.com/egoist" || true
      fi
      mygo build -platform "android/${target_arch}"
    )
  fi
fi

if [[ "$SKIP_INSTALL" == false ]]; then
  if [[ ! -f "$APK_PATH" ]]; then
    echo "android-e2e.sh: APK not found at '${APK_PATH}'" >&2
    exit 1
  fi
  # Resolve absolute path so `cd "$MOBILE_DIR"` does not break relative --apk arguments.
  APK_DIR="$(cd -- "$(dirname -- "$APK_PATH")" && pwd)"
  APK_PATH="${APK_DIR}/$(basename -- "$APK_PATH")"
fi

if [[ "$ARTIFACTS_DIR" != /* ]]; then
  ARTIFACTS_DIR="$(pwd)/${ARTIFACTS_DIR}"
fi

go_args=(
  run ./cmd/android-e2e
  --adb "$ADB_BIN"
  --serial "$SERIAL"
  --artifacts-dir "$ARTIFACTS_DIR"
  --step-timeout "$STEP_TIMEOUT"
  --timeout "$RUN_TIMEOUT"
)
if [[ "$SKIP_INSTALL" == true ]]; then
  go_args+=(--skip-install)
else
  go_args+=(--apk "$APK_PATH")
fi
[[ "$SKIP_CAMERA" == true ]] && go_args+=(--skip-camera)
[[ "$SKIP_PAIRING" == true ]] && go_args+=(--skip-pairing)
[[ "$SKIP_TABS" == true ]] && go_args+=(--skip-tabs)
[[ "$SKIP_ROOM_CHAT" == true ]] && go_args+=(--skip-room-chat)
[[ "$KEEP_APP_DATA" == true ]] && go_args+=(--keep-app-data)
[[ "$DISABLE_ANIMATIONS" == true ]] && go_args+=(--disable-animations)
[[ -n "$AUTOMATION_SOCKET" ]] && go_args+=(--automation-socket "$AUTOMATION_SOCKET")
[[ "$JSON_OUTPUT" == true ]] && go_args+=(--json)

cd "$MOBILE_DIR"
exec go "${go_args[@]}"
