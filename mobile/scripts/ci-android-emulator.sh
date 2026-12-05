#!/usr/bin/env bash
set -euo pipefail

# Boot a headless KVM-accelerated Android x86_64 emulator on Linux CI runners
# (ubuntu-latest), wait for full boot + PackageManager readiness, execute the
# given command after `--`, and tear down the emulator cleanly on exit.
#
# Usage:
#   mobile/scripts/ci-android-emulator.sh [options] -- <command> [args...]

AVD_NAME="${ANDROID_E2E_AVD_NAME:-linger-api34-x86_64}"
SYSTEM_IMAGE="${ANDROID_E2E_SYSTEM_IMAGE:-system-images;android-34;aosp_atd;x86_64}"
ABI="${ANDROID_E2E_ABI:-}"
TAG="${ANDROID_E2E_TAG:-}"
DEVICE_PROFILE="${ANDROID_E2E_DEVICE:-pixel_6}"
BOOT_TIMEOUT="${ANDROID_E2E_BOOT_TIMEOUT:-300}"
ARTIFACTS_DIR="${ANDROID_E2E_ARTIFACTS_DIR:-mobile/.artifacts/android-e2e}"
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: ci-android-emulator.sh [options] -- <command> [args...]

Options:
  --avd-name <name>         AVD name (default: linger-api34-x86_64)
  --system-image <pkg>      sdkmanager system image package (default: system-images;android-34;aosp_atd;x86_64)
  --abi <abi>               AVD ABI (default: derived from --system-image)
  --tag <tag>               AVD system image tag (default: derived from --system-image)
  --device <profile>        avdmanager hardware profile (default: pixel_6)
  --boot-timeout <seconds>  Emulator boot timeout in seconds (default: 300)
  --artifacts-dir <dir>     Directory to store emulator.log (default: mobile/.artifacts/android-e2e)
  --dry-run                 Validate options and print the planned emulator command without booting
  -h, --help                Show this help message
EOF
}

require_arg() {
  if [[ $# -lt 2 || -z "$2" ]]; then
    echo "ci-android-emulator.sh: option $1 requires a value" >&2
    exit 2
  fi
}

while (($# > 0)); do
  case "$1" in
    --avd-name)
      require_arg "$@"
      AVD_NAME="$2"
      shift 2
      ;;
    --system-image)
      require_arg "$@"
      SYSTEM_IMAGE="$2"
      shift 2
      ;;
    --abi)
      require_arg "$@"
      ABI="$2"
      shift 2
      ;;
    --tag)
      require_arg "$@"
      TAG="$2"
      shift 2
      ;;
    --device)
      require_arg "$@"
      DEVICE_PROFILE="$2"
      shift 2
      ;;
    --boot-timeout)
      require_arg "$@"
      BOOT_TIMEOUT="$2"
      shift 2
      ;;
    --artifacts-dir)
      require_arg "$@"
      ARTIFACTS_DIR="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    *)
      echo "ci-android-emulator.sh: unknown option: $1 (pass '-- <command>' before the target command)" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if (($# == 0)); then
  echo "ci-android-emulator.sh: missing target command after '--'" >&2
  usage >&2
  exit 2
fi

if ! [[ "$BOOT_TIMEOUT" =~ ^[0-9]+$ ]] || ((BOOT_TIMEOUT <= 0)); then
  echo "ci-android-emulator.sh: --boot-timeout must be a positive integer (got '$BOOT_TIMEOUT')" >&2
  exit 2
fi

# Derive default tag and ABI from the system-image package id (system-images;<api>;<tag>;<abi>)
# when not explicitly overridden, so switching between default and aosp_atd stays consistent.
IFS=';' read -r _sys_prefix _sys_api _sys_tag _sys_abi <<<"$SYSTEM_IMAGE"
if [[ -z "$TAG" ]]; then
  TAG="${_sys_tag:-default}"
fi
if [[ -z "$ABI" ]]; then
  ABI="${_sys_abi:-x86_64}"
fi

EMULATOR_ARGS=(
  -avd "$AVD_NAME"
  -no-window
  -no-audio
  -no-boot-anim
  -gpu swiftshader_indirect
  -no-snapshot-save
  -camera-back emulated
  -camera-front emulated
  -wipe-data
)

if [[ "$DRY_RUN" == true ]]; then
  echo "[ci-android-emulator] dry-run"
  echo "  avd_name:      ${AVD_NAME}"
  echo "  system_image:  ${SYSTEM_IMAGE}"
  echo "  abi/tag:       ${ABI}/${TAG}"
  echo "  device:        ${DEVICE_PROFILE}"
  echo "  boot_timeout:  ${BOOT_TIMEOUT}s"
  echo "  artifacts_dir: ${ARTIFACTS_DIR}"
  echo "  emulator_cmd:  emulator ${EMULATOR_ARGS[*]}"
  echo "  target_cmd:    $*"
  exit 0
fi

SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/usr/local/lib/android/sdk}}"
export ANDROID_HOME="$SDK_ROOT"
export ANDROID_SDK_ROOT="$SDK_ROOT"
export ANDROID_USER_HOME="${ANDROID_USER_HOME:-${HOME}/.android}"
export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-${ANDROID_USER_HOME}/avd}"
export PATH="${SDK_ROOT}/emulator:${SDK_ROOT}/platform-tools:${SDK_ROOT}/cmdline-tools/latest/bin:${PATH}"

for bin in avdmanager emulator adb; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "ci-android-emulator.sh: required tool '$bin' not found under SDK '${SDK_ROOT}'" >&2
    exit 1
  fi
done

if [[ "$(uname -s)" == "Linux" ]]; then
  if [[ ! -e /dev/kvm ]]; then
    echo "ci-android-emulator.sh: /dev/kvm is unavailable on this Linux host; hardware acceleration is required for x86_64 emulator" >&2
    exit 1
  fi
  if [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
    echo "ci-android-emulator.sh: /dev/kvm is not readable/writable by $(id -un); enable kvm group/udev permissions first" >&2
    exit 1
  fi
fi

mkdir -p "$ANDROID_USER_HOME" "$ANDROID_AVD_HOME" "$ARTIFACTS_DIR"
EMULATOR_LOG="${ARTIFACTS_DIR}/emulator.log"
AVD_INI="${ANDROID_AVD_HOME}/${AVD_NAME}.ini"
AVD_DIR="${ANDROID_AVD_HOME}/${AVD_NAME}.avd"

ensure_avd_prop() {
  local file="$1"
  local key="$2"
  local value="$3"
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    local tmp="${file}.tmp"
    awk -v k="$key" -v v="$value" 'index($0, k "=") == 1 { print k "=" v; next } { print }' "$file" >"$tmp"
    mv "$tmp" "$file"
  else
    printf '%s=%s\n' "$key" "$value" >>"$file"
  fi
}

echo "[ci-android-emulator] creating fresh AVD '${AVD_NAME}' (${SYSTEM_IMAGE}, device=${DEVICE_PROFILE}, avd_home=${ANDROID_AVD_HOME})"
echo "no" | avdmanager create avd \
  --force \
  --name "$AVD_NAME" \
  --package "$SYSTEM_IMAGE" \
  --device "$DEVICE_PROFILE" \
  --tag "$TAG" \
  --abi "$ABI"

if [[ ! -f "$AVD_INI" || ! -f "${AVD_DIR}/config.ini" ]]; then
  echo "ci-android-emulator.sh: AVD '${AVD_NAME}' was not created under '${ANDROID_AVD_HOME}'" >&2
  echo "--- avdmanager list avd ---" >&2
  avdmanager list avd >&2 || true
  echo "--- emulator -list-avds ---" >&2
  emulator -list-avds >&2 || true
  echo "--- ls -la ${ANDROID_AVD_HOME} ---" >&2
  ls -la "$ANDROID_AVD_HOME" >&2 || true
  exit 1
fi

ensure_avd_prop "${AVD_DIR}/config.ini" "hw.camera.back" "emulated"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.camera.front" "emulated"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.keyboard" "yes"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.cpu.ncore" "4"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.ramSize" "4096"
ensure_avd_prop "${AVD_DIR}/config.ini" "disk.dataPartition.size" "2048M"
ensure_avd_prop "${AVD_DIR}/config.ini" "fastboot.forceColdBoot" "yes"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.gpu.enabled" "yes"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.gpu.mode" "swiftshader_indirect"
# Use a compact phone display (360x720 dp @ 160dpi = 360x720 px, ~10x fewer
# pixels than pixel_6's 1080x2400 and 2.25x fewer than 540x1080 @ 240dpi) while
# keeping the exact same 360x720 dp mobile layout geometry so CPU-bound
# SwiftShader finishes cold-launch frames well inside Android's 5s ANR budget.
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.lcd.width" "360"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.lcd.height" "720"
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.lcd.density" "160"
ensure_avd_prop "${AVD_DIR}/config.ini" "skin.name" "360x720"
ensure_avd_prop "${AVD_DIR}/config.ini" "skin.path" "_no_skin"
ensure_avd_prop "${AVD_DIR}/config.ini" "skin.dynamic" "yes"

echo "[ci-android-emulator] AVD config summary:"
grep -E '^(hw\.(lcd|cpu|ram|gpu|camera)|skin\.|disk\.dataPartition|fastboot\.)' "${AVD_DIR}/config.ini" || true

EMU_PID=""
cleanup() {
  local rc=$?
  echo "[ci-android-emulator] shutting down emulator..."
  adb emu kill >/dev/null 2>&1 || true
  if [[ -n "$EMU_PID" ]] && kill -0 "$EMU_PID" >/dev/null 2>&1; then
    kill "$EMU_PID" >/dev/null 2>&1 || true
    wait "$EMU_PID" >/dev/null 2>&1 || true
  fi
  exit "$rc"
}
trap cleanup EXIT

adb start-server
echo "[ci-android-emulator] launching emulator (log: ${EMULATOR_LOG})"
emulator "${EMULATOR_ARGS[@]}" >"$EMULATOR_LOG" 2>&1 &
EMU_PID=$!

deadline=$((SECONDS + BOOT_TIMEOUT))
booted=false
while ((SECONDS < deadline)); do
  if ! kill -0 "$EMU_PID" >/dev/null 2>&1; then
    echo "ci-android-emulator.sh: emulator process exited prematurely:" >&2
    tail -n 60 "$EMULATOR_LOG" >&2 || true
    exit 1
  fi
  if [[ "$(adb get-state 2>/dev/null || true)" == "device" ]]; then
    boot_completed="$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r\n' || true)"
    if [[ "$boot_completed" == "1" ]]; then
      if adb shell pm path android >/dev/null 2>&1; then
        booted=true
        break
      fi
    fi
  fi
  sleep 2
done

if [[ "$booted" != true ]]; then
  echo "ci-android-emulator.sh: emulator failed to finish booting within ${BOOT_TIMEOUT}s" >&2
  adb devices -l >&2 || true
  tail -n 80 "$EMULATOR_LOG" >&2 || true
  exit 1
fi

echo "[ci-android-emulator] emulator booted cleanly"
adb devices -l
adb shell wm dismiss-keyguard >/dev/null 2>&1 || true
adb shell input keyevent 82 >/dev/null 2>&1 || true
adb shell settings put global window_animation_scale 0 >/dev/null 2>&1 || true
adb shell settings put global transition_animation_scale 0 >/dev/null 2>&1 || true
adb shell settings put global animator_duration_scale 0 >/dev/null 2>&1 || true

# Wait for boot animation to stop and initial first-boot CPU/GPU burst (SystemUI,
# fakesystemapp, PackageManager dexopt) to truly settle before launching the app.
# Checking both 1-minute loadavg and instantaneous runnable thread count across two
# consecutive polls avoids launching right into a post-boot burst when load1 is still
# ramping up.
settle_deadline=$((SECONDS + 45))
quiet_streak=0
while ((SECONDS < settle_deadline)); do
  bootanim="$(adb shell getprop init.svc.bootanim 2>/dev/null | tr -d '\r\n' || true)"
  load_line="$(adb shell cat /proc/loadavg 2>/dev/null | tr -d '\r\n' || true)"
  load1="$(printf '%s\n' "$load_line" | awk '{print $1}')"
  runnable="$(printf '%s\n' "$load_line" | awk '{split($4, a, "/"); print a[1]}')"
  if [[ -z "$bootanim" || "$bootanim" == "stopped" ]]; then
    if [[ -n "$load1" && -n "$runnable" ]] && awk -v l="$load1" -v r="$runnable" 'BEGIN { exit !(l < 1.5 && r <= 3) }'; then
      quiet_streak=$((quiet_streak + 1))
      if ((quiet_streak >= 2)); then
        echo "[ci-android-emulator] post-boot system settled (load1=${load1}, runnable=${runnable})"
        break
      fi
    else
      quiet_streak=0
    fi
  else
    quiet_streak=0
  fi
  sleep 2
done
echo "[ci-android-emulator] pre-test loadavg: $(adb shell cat /proc/loadavg 2>/dev/null | tr -d '\r\n' || true)"

echo "[ci-android-emulator] executing: $*"
rc=0
"$@" || rc=$?
if ((rc != 0)); then
  # Capture ANR traces if any were recorded so CI artifacts include thread stacks.
  anr_file="$(adb shell 'ls -1t /data/anr 2>/dev/null | head -n 1' 2>/dev/null | tr -d '\r\n' || true)"
  if [[ -n "$anr_file" ]]; then
    adb shell "head -n 300 /data/anr/${anr_file}" >"${ARTIFACTS_DIR}/anr-trace.txt" 2>/dev/null || true
  fi
  if [[ ! -s "${ARTIFACTS_DIR}/anr-trace.txt" ]]; then
    adb shell "dumpsys dropbox --print data_app_anr" >"${ARTIFACTS_DIR}/anr-trace.txt" 2>/dev/null || true
  fi
fi
exit "$rc"
