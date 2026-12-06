#!/usr/bin/env bash
set -euo pipefail

# Unit tests for mobile/scripts/ci-android-emulator.sh verifying:
#   1. Syntax check and --dry-run option validation.
#   2. A SIGTERM-ignoring emulator process (plus child process) is escalated to
#      SIGKILL and reaped within <= 15s while preserving test exit code 0.
#   3. Hanging adb calls during ANR capture, `adb emu kill`, and `adb kill-server`
#      are bounded by adb_timeout and preserve a non-zero test exit code (rc=42).
#   4. A cooperative emulator process exits immediately without waiting for the
#      SIGTERM grace window or printing a SIGKILL escalation warning.

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET_SCRIPT="${SCRIPT_DIR}/ci-android-emulator.sh"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ci-android-emulator-test.XXXXXX")"
cleanup_tmp() {
  rm -rf "$TMP_ROOT"
}
trap cleanup_tmp EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_pid_dead() {
  local pid="$1"
  local label="$2"
  local i
  for i in 1 2 3 4 5; do
    if ! kill -0 "$pid" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.1
  done
  kill -9 "$pid" >/dev/null 2>&1 || true
  fail "${label} (pid=${pid}) was still alive after ci-android-emulator.sh exited"
}

setup_fake_sdk() {
  local case_dir="$1"
  local emu_mode="$2"
  local adb_hang_cleanup="$3"

  local sdk_dir="${case_dir}/sdk"
  local avd_home="${case_dir}/avd"
  local artifacts_dir="${case_dir}/artifacts"
  mkdir -p \
    "${sdk_dir}/cmdline-tools/latest/bin" \
    "${sdk_dir}/emulator" \
    "${sdk_dir}/platform-tools" \
    "$avd_home" \
    "$artifacts_dir"

  cat >"${sdk_dir}/cmdline-tools/latest/bin/avdmanager" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
avd_name=""
while (($# > 0)); do
  if [[ "$1" == "--name" ]]; then
    avd_name="$2"
    shift 2
  else
    shift
  fi
done
mkdir -p "${ANDROID_AVD_HOME}/${avd_name}.avd"
printf 'avd.ini.encoding=UTF-8\n' >"${ANDROID_AVD_HOME}/${avd_name}.ini"
printf 'hw.lcd.width=1080\n' >"${ANDROID_AVD_HOME}/${avd_name}.avd/config.ini"
EOF

  cat >"${sdk_dir}/emulator/emulator" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "$$" >"${TEST_EMU_PID_FILE}"
if [[ "${TEST_EMU_MODE}" == "ignore_term" ]]; then
  trap '' TERM
  (
    trap '' TERM
    while true; do
      sleep 1
    done
  ) &
  echo "$!" >"${TEST_EMU_CHILD_PID_FILE}"
  while true; do
    sleep 1
  done
else
  trap 'exit 0' TERM INT
  while true; do
    sleep 1 &
    wait $! || true
  done
fi
EOF

  cat >"${sdk_dir}/platform-tools/adb" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${TEST_ADB_LOG}"
case "${1:-}" in
  start-server)
    exit 0
    ;;
  get-state)
    echo "device"
    ;;
  devices)
    echo "List of devices attached"
    echo "emulator-5554 device"
    ;;
  emu)
    if [[ "${TEST_ADB_HANG_CLEANUP:-0}" == "1" ]]; then
      sleep 60
    fi
    exit 0
    ;;
  kill-server)
    if [[ "${TEST_ADB_HANG_CLEANUP:-0}" == "1" ]]; then
      sleep 60
    fi
    exit 0
    ;;
  shell)
    shift
    cmd="$*"
    case "$cmd" in
      "getprop sys.boot_completed")
        echo "1"
        ;;
      "pm path android")
        echo "package:/system/framework/framework-res.apk"
        ;;
      "getprop init.svc.bootanim")
        echo "stopped"
        ;;
      "cat /proc/loadavg")
        echo "0.20 0.25 0.30 1/120 456"
        ;;
      *"/data/anr"* | *"dumpsys dropbox"*)
        if [[ "${TEST_ADB_HANG_CLEANUP:-0}" == "1" ]]; then
          sleep 60
        fi
        exit 0
        ;;
      *)
        exit 0
        ;;
    esac
    ;;
  *)
    exit 0
    ;;
esac
EOF

  chmod +x \
    "${sdk_dir}/cmdline-tools/latest/bin/avdmanager" \
    "${sdk_dir}/emulator/emulator" \
    "${sdk_dir}/platform-tools/adb"
}

echo "[test] 1/4 bash -n syntax check and --dry-run validation"
bash -n "$TARGET_SCRIPT"
bash "$TARGET_SCRIPT" --dry-run -- true >/dev/null

echo "[test] 2/4 SIGTERM-ignoring emulator escalates to SIGKILL <= 15s and preserves rc=0"
case1="${TMP_ROOT}/case1"
setup_fake_sdk "$case1" "ignore_term" "0"
start_ts=$SECONDS
rc=0
ANDROID_HOME="${case1}/sdk" \
  ANDROID_SDK_ROOT="${case1}/sdk" \
  ANDROID_USER_HOME="${case1}/android-home" \
  ANDROID_AVD_HOME="${case1}/avd" \
  ANDROID_E2E_SKIP_KVM_CHECK=1 \
  TEST_EMU_MODE="ignore_term" \
  TEST_ADB_HANG_CLEANUP=0 \
  TEST_EMU_PID_FILE="${case1}/emu.pid" \
  TEST_EMU_CHILD_PID_FILE="${case1}/emu-child.pid" \
  TEST_ADB_LOG="${case1}/adb.log" \
  bash "$TARGET_SCRIPT" \
  --avd-name test-avd \
  --boot-timeout 15 \
  --artifacts-dir "${case1}/artifacts" \
  -- bash -c 'exit 0' >"${case1}/out.log" 2>&1 || rc=$?
elapsed=$((SECONDS - start_ts))
if ((rc != 0)); then
  cat "${case1}/out.log" >&2
  fail "case1 expected exit code 0, got ${rc}"
fi
if ((elapsed > 15)); then
  cat "${case1}/out.log" >&2
  fail "case1 took ${elapsed}s (expected <= 15s)"
fi
emu_pid="$(cat "${case1}/emu.pid")"
child_pid="$(cat "${case1}/emu-child.pid")"
assert_pid_dead "$emu_pid" "case1 emulator"
assert_pid_dead "$child_pid" "case1 emulator child"
grep -q '^emu kill$' "${case1}/adb.log" || fail "case1 did not invoke adb emu kill"
grep -q '^kill-server$' "${case1}/adb.log" || fail "case1 did not invoke adb kill-server"
grep -q 'sending SIGKILL' "${case1}/out.log" || fail "case1 did not escalate to SIGKILL"
echo "  PASS case1 (rc=${rc}, elapsed=${elapsed}s)"

echo "[test] 3/4 hanging adb in ANR & cleanup + SIGTERM-ignoring emulator preserves rc=42 <= 15s"
case2="${TMP_ROOT}/case2"
setup_fake_sdk "$case2" "ignore_term" "1"
start_ts=$SECONDS
rc=0
ANDROID_HOME="${case2}/sdk" \
  ANDROID_SDK_ROOT="${case2}/sdk" \
  ANDROID_USER_HOME="${case2}/android-home" \
  ANDROID_AVD_HOME="${case2}/avd" \
  ANDROID_E2E_SKIP_KVM_CHECK=1 \
  ANDROID_E2E_ADB_TIMEOUT=1 \
  ANDROID_E2E_EMU_GRACEFUL_TIMEOUT=1 \
  ANDROID_E2E_EMU_KILL_GRACE_SECONDS=2 \
  ANDROID_E2E_ADB_KILL_SERVER_TIMEOUT=1 \
  TEST_EMU_MODE="ignore_term" \
  TEST_ADB_HANG_CLEANUP=1 \
  TEST_EMU_PID_FILE="${case2}/emu.pid" \
  TEST_EMU_CHILD_PID_FILE="${case2}/emu-child.pid" \
  TEST_ADB_LOG="${case2}/adb.log" \
  bash "$TARGET_SCRIPT" \
  --avd-name test-avd \
  --boot-timeout 15 \
  --artifacts-dir "${case2}/artifacts" \
  -- bash -c 'exit 42' >"${case2}/out.log" 2>&1 || rc=$?
elapsed=$((SECONDS - start_ts))
if ((rc != 42)); then
  cat "${case2}/out.log" >&2
  fail "case2 expected exit code 42, got ${rc}"
fi
if ((elapsed > 15)); then
  cat "${case2}/out.log" >&2
  fail "case2 took ${elapsed}s (expected <= 15s)"
fi
emu_pid="$(cat "${case2}/emu.pid")"
child_pid="$(cat "${case2}/emu-child.pid")"
assert_pid_dead "$emu_pid" "case2 emulator"
assert_pid_dead "$child_pid" "case2 emulator child"
grep -q '^emu kill$' "${case2}/adb.log" || fail "case2 did not invoke adb emu kill"
grep -q '^kill-server$' "${case2}/adb.log" || fail "case2 did not invoke adb kill-server"
echo "  PASS case2 (rc=${rc}, elapsed=${elapsed}s)"

echo "[test] 4/4 cooperative emulator exits promptly without SIGKILL escalation"
case3="${TMP_ROOT}/case3"
setup_fake_sdk "$case3" "graceful" "0"
start_ts=$SECONDS
rc=0
ANDROID_HOME="${case3}/sdk" \
  ANDROID_SDK_ROOT="${case3}/sdk" \
  ANDROID_USER_HOME="${case3}/android-home" \
  ANDROID_AVD_HOME="${case3}/avd" \
  ANDROID_E2E_SKIP_KVM_CHECK=1 \
  TEST_EMU_MODE="graceful" \
  TEST_ADB_HANG_CLEANUP=0 \
  TEST_EMU_PID_FILE="${case3}/emu.pid" \
  TEST_EMU_CHILD_PID_FILE="${case3}/emu-child.pid" \
  TEST_ADB_LOG="${case3}/adb.log" \
  bash "$TARGET_SCRIPT" \
  --avd-name test-avd \
  --boot-timeout 15 \
  --artifacts-dir "${case3}/artifacts" \
  -- bash -c 'exit 0' >"${case3}/out.log" 2>&1 || rc=$?
elapsed=$((SECONDS - start_ts))
if ((rc != 0)); then
  cat "${case3}/out.log" >&2
  fail "case3 expected exit code 0, got ${rc}"
fi
if ((elapsed > 10)); then
  cat "${case3}/out.log" >&2
  fail "case3 took ${elapsed}s (expected <= 10s)"
fi
emu_pid="$(cat "${case3}/emu.pid")"
assert_pid_dead "$emu_pid" "case3 emulator"
if grep -q 'sending SIGKILL' "${case3}/out.log"; then
  cat "${case3}/out.log" >&2
  fail "case3 unexpectedly escalated cooperative emulator to SIGKILL"
fi
echo "  PASS case3 (rc=${rc}, elapsed=${elapsed}s)"

echo "ALL ci-android-emulator.sh TESTS PASSED"
