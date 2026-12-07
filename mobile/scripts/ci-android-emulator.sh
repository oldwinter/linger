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
ADB_CMD_TIMEOUT="${ANDROID_E2E_ADB_TIMEOUT:-10}"
ADB_START_SERVER_TIMEOUT="${ANDROID_E2E_ADB_START_SERVER_TIMEOUT:-15}"
EMU_GRACEFUL_TIMEOUT="${ANDROID_E2E_EMU_GRACEFUL_TIMEOUT:-10}"
EMU_KILL_GRACE_SECONDS="${ANDROID_E2E_EMU_KILL_GRACE_SECONDS:-5}"
ADB_KILL_SERVER_TIMEOUT="${ANDROID_E2E_ADB_KILL_SERVER_TIMEOUT:-5}"
SKIP_KVM_CHECK="${ANDROID_E2E_SKIP_KVM_CHECK:-0}"
GPU_MODE="${ANDROID_E2E_GPU_MODE:-swangle}"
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

for timeout_var in ADB_CMD_TIMEOUT ADB_START_SERVER_TIMEOUT EMU_GRACEFUL_TIMEOUT EMU_KILL_GRACE_SECONDS ADB_KILL_SERVER_TIMEOUT; do
  timeout_val="${!timeout_var}"
  if ! [[ "$timeout_val" =~ ^[0-9]+$ ]] || ((timeout_val <= 0)); then
    echo "ci-android-emulator.sh: ${timeout_var} must be a positive integer (got '${timeout_val}')" >&2
    exit 2
  fi
done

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
  -gpu "$GPU_MODE"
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

if [[ "$(uname -s)" == "Linux" && "$SKIP_KVM_CHECK" != "1" ]]; then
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
# Use ANGLE backed by Vulkan SwiftShader (swangle) instead of the deprecated
# legacy SwiftShader 4.0.0.1 GLES translator (swiftshader_indirect), which has
# silent GLES 3.0 transparent-black draw bugs and 20-35s shader JIT stalls on
# Linux x86_64 headless CI runners.
ensure_avd_prop "${AVD_DIR}/config.ini" "hw.gpu.mode" "$GPU_MODE"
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

run_with_timeout() {
  local seconds="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout -k 2s "${seconds}s" "$@"
    return $?
  fi
  if command -v gtimeout >/dev/null 2>&1; then
    gtimeout -k 2s "${seconds}s" "$@"
    return $?
  fi
  "$@" &
  local cmd_pid=$!
  (
    sleep "$seconds" &
    local sleep_pid=$!
    trap 'kill "$sleep_pid" >/dev/null 2>&1 || true; exit 0' TERM INT
    wait "$sleep_pid" >/dev/null 2>&1 || true
    kill -TERM "$cmd_pid" >/dev/null 2>&1 || true
    sleep 1
    kill -KILL "$cmd_pid" >/dev/null 2>&1 || true
  ) >/dev/null 2>&1 </dev/null &
  local watchdog_pid=$!
  local status=0
  wait "$cmd_pid" || status=$?
  kill "$watchdog_pid" >/dev/null 2>&1 || true
  wait "$watchdog_pid" >/dev/null 2>&1 || true
  return "$status"
}

adb_timeout() {
  local seconds="$ADB_CMD_TIMEOUT"
  if [[ $# -ge 2 && "$1" == "--timeout" ]]; then
    seconds="$2"
    shift 2
  fi
  run_with_timeout "$seconds" adb "$@"
}

pid_is_alive() {
  local pid="$1"
  kill -0 "$pid" >/dev/null 2>&1 || return 1
  if [[ -r "/proc/${pid}/stat" ]]; then
    local stat_line stat_rest state
    # Guard against TOCTOU exit right after SIGKILL under set -e.
    stat_line="$(cat "/proc/${pid}/stat" 2>/dev/null || true)"
    [[ -n "$stat_line" ]] || return 1
    stat_rest="${stat_line##*) }"
    state="${stat_rest%% *}"
    if [[ "$state" == "Z" ]]; then
      return 1
    fi
  fi
  return 0
}

EMU_PID=""
CLEANUP_DONE=false
cleanup() {
  local rc=$?
  if [[ "$CLEANUP_DONE" == true ]]; then
    exit "$rc"
  fi
  CLEANUP_DONE=true
  trap - EXIT INT TERM
  echo "[ci-android-emulator] shutting down emulator..."
  if [[ -n "$EMU_PID" ]]; then
    adb_timeout --timeout "$EMU_GRACEFUL_TIMEOUT" emu kill >/dev/null 2>&1 || true
    if pid_is_alive "$EMU_PID"; then
      if command -v pkill >/dev/null 2>&1; then
        pkill -TERM -P "$EMU_PID" >/dev/null 2>&1 || true
      fi
      kill "$EMU_PID" >/dev/null 2>&1 || true
      local kill_deadline=$((SECONDS + EMU_KILL_GRACE_SECONDS))
      while pid_is_alive "$EMU_PID" && ((SECONDS < kill_deadline)); do
        sleep 0.2 2>/dev/null || sleep 1
      done
      if pid_is_alive "$EMU_PID"; then
        echo "[ci-android-emulator] emulator pid ${EMU_PID} did not exit within ${EMU_KILL_GRACE_SECONDS}s after SIGTERM; sending SIGKILL..." >&2
        if command -v pkill >/dev/null 2>&1; then
          pkill -KILL -P "$EMU_PID" >/dev/null 2>&1 || true
        fi
        kill -9 "$EMU_PID" >/dev/null 2>&1 || true
        local reap_deadline=$((SECONDS + 2))
        while pid_is_alive "$EMU_PID" && ((SECONDS < reap_deadline)); do
          sleep 0.2 2>/dev/null || sleep 1
        done
      fi
    fi
    # Never issue an unbounded wait while the emulator process is still alive.
    if ! pid_is_alive "$EMU_PID"; then
      wait "$EMU_PID" >/dev/null 2>&1 || true
    fi
  fi
  adb_timeout --timeout "$ADB_KILL_SERVER_TIMEOUT" kill-server >/dev/null 2>&1 || true
  exit "$rc"
}
trap 'exit 130' INT
trap 'exit 143' TERM
trap cleanup EXIT

adb_timeout --timeout "$ADB_START_SERVER_TIMEOUT" start-server
echo "[ci-android-emulator] launching emulator (log: ${EMULATOR_LOG})"
emulator "${EMULATOR_ARGS[@]}" >"$EMULATOR_LOG" 2>&1 &
EMU_PID=$!

deadline=$((SECONDS + BOOT_TIMEOUT))
booted=false
while ((SECONDS < deadline)); do
  if ! pid_is_alive "$EMU_PID"; then
    echo "ci-android-emulator.sh: emulator process exited prematurely:" >&2
    tail -n 60 "$EMULATOR_LOG" >&2 || true
    exit 1
  fi
  if [[ "$(adb_timeout get-state 2>/dev/null || true)" == "device" ]]; then
    boot_completed="$(adb_timeout shell getprop sys.boot_completed 2>/dev/null | tr -d '\r\n' || true)"
    if [[ "$boot_completed" == "1" ]]; then
      if adb_timeout shell pm path android >/dev/null 2>&1; then
        booted=true
        break
      fi
    fi
  fi
  sleep 2
done

if [[ "$booted" != true ]]; then
  echo "ci-android-emulator.sh: emulator failed to finish booting within ${BOOT_TIMEOUT}s" >&2
  adb_timeout devices -l >&2 || true
  tail -n 80 "$EMULATOR_LOG" >&2 || true
  exit 1
fi

echo "[ci-android-emulator] emulator booted cleanly"
adb_timeout devices -l || true
adb_timeout shell wm dismiss-keyguard >/dev/null 2>&1 || true
adb_timeout shell input keyevent 82 >/dev/null 2>&1 || true
adb_timeout shell settings put global window_animation_scale 0 >/dev/null 2>&1 || true
adb_timeout shell settings put global transition_animation_scale 0 >/dev/null 2>&1 || true
adb_timeout shell settings put global animator_duration_scale 0 >/dev/null 2>&1 || true

# Wait for boot animation to stop and initial first-boot CPU/GPU burst (SystemUI,
# fakesystemapp, PackageManager dexopt) to truly settle before launching the app.
# Checking both 1-minute loadavg and instantaneous runnable thread count across two
# consecutive polls avoids launching right into a post-boot burst when load1 is still
# ramping up.
settle_deadline=$((SECONDS + 45))
quiet_streak=0
while ((SECONDS < settle_deadline)); do
  bootanim="$(adb_timeout shell getprop init.svc.bootanim 2>/dev/null | tr -d '\r\n' || true)"
  load_line="$(adb_timeout shell cat /proc/loadavg 2>/dev/null | tr -d '\r\n' || true)"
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
echo "[ci-android-emulator] pre-test loadavg: $(adb_timeout shell cat /proc/loadavg 2>/dev/null | tr -d '\r\n' || true)"

echo "[ci-android-emulator] executing: $*"
rc=0
"$@" || rc=$?
if ((rc != 0)); then
  # Capture ANR traces if any were recorded so CI artifacts include thread stacks.
  anr_file="$(adb_timeout shell 'ls -1t /data/anr 2>/dev/null | head -n 1' 2>/dev/null | tr -d '\r\n' || true)"
  if [[ -n "$anr_file" ]]; then
    adb_timeout shell "head -n 300 /data/anr/${anr_file}" >"${ARTIFACTS_DIR}/anr-trace.txt" 2>/dev/null || true
  fi
  if [[ ! -s "${ARTIFACTS_DIR}/anr-trace.txt" ]]; then
    adb_timeout shell "dumpsys dropbox --print data_app_anr" >"${ARTIFACTS_DIR}/anr-trace.txt" 2>/dev/null || true
  fi
fi
exit "$rc"
