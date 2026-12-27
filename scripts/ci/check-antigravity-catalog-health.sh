#!/usr/bin/env bash
set -euo pipefail

# Read-only Antigravity model-catalog health & dead-loopback-proxy self-heal canary.
# Usage:
#   scripts/ci/check-antigravity-catalog-health.sh [--binary /path/to/linger-computer-daemon] [--skip-dead-proxy]

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DAEMON_DIR="${ROOT_DIR}/apps/computer/local-daemon"
DAEMON_BIN=""
SKIP_DEAD_PROXY=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --binary)
      if [ "$#" -lt 2 ]; then
        echo "error: --binary requires a path" >&2
        exit 2
      fi
      DAEMON_BIN="$2"
      shift 2
      ;;
    --skip-dead-proxy)
      SKIP_DEAD_PROXY=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--binary /path/to/linger-computer-daemon] [--skip-dead-proxy]"
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

run_probe() {
  if [ -n "${DAEMON_BIN}" ]; then
    "${DAEMON_BIN}" probe-runtimes --require-models --runtime antigravity
  else
    (
      cd "${DAEMON_DIR}"
      go run ./cmd/linger-computer-daemon probe-runtimes --require-models --runtime antigravity
    )
  fi
}

allocate_closed_loopback_port() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close(); print(port)'
  elif command -v node >/dev/null 2>&1; then
    node -e 'const net = require("node:net"); const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => console.log(p)); });'
  else
    echo "error: python3 or node is required to allocate an ephemeral closed port" >&2
    exit 1
  fi
}

verify_probe_json() {
  local json_payload="$1"
  local expected_dead_host="${2:-}"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "${json_payload}" "${expected_dead_host}" <<'PY'
import json, sys

payload = json.loads(sys.argv[1])
expected_dead = sys.argv[2]
runtimes = [r for r in payload.get("runtimes", []) if r.get("type") == "antigravity"]
if not runtimes:
    sys.exit("canary assertion failed: missing antigravity runtime entry")
entry = runtimes[0]
if entry.get("status") != "ready" or int(entry.get("models_count", 0)) < 1:
    sys.exit(f"canary assertion failed: antigravity not ready with models: {entry}")
if expected_dead:
    stripped = payload.get("stripped_dead_loopback_proxies") or []
    if expected_dead not in stripped:
        sys.exit(
            f"canary assertion failed: expected dead loopback proxy {expected_dead} in "
            f"stripped_dead_loopback_proxies, got {stripped}"
        )
PY
  elif command -v node >/dev/null 2>&1; then
    node -e '
const payload = JSON.parse(process.argv[1]);
const expectedDead = process.argv[2];
const entry = (payload.runtimes || []).find((r) => r.type === "antigravity");
if (!entry || entry.status !== "ready" || Number(entry.models_count || 0) < 1) {
  console.error("canary assertion failed: antigravity not ready with models:", entry);
  process.exit(1);
}
if (expectedDead) {
  const stripped = payload.stripped_dead_loopback_proxies || [];
  if (!stripped.includes(expectedDead)) {
    console.error("canary assertion failed: expected dead loopback proxy", expectedDead, "in stripped_dead_loopback_proxies:", stripped);
    process.exit(1);
  }
}
' "${json_payload}" "${expected_dead_host}"
  else
    echo "error: python3 or node is required to verify probe JSON" >&2
    exit 1
  fi
}

echo "[canary] Step 1/2: direct Antigravity catalog probe (--require-models)"
STEP1_OUT="$(run_probe)"
echo "${STEP1_OUT}"
verify_probe_json "${STEP1_OUT}"

if [ "${SKIP_DEAD_PROXY}" -eq 1 ]; then
  echo "[canary] Skipping dead loopback proxy self-heal check (--skip-dead-proxy)"
  exit 0
fi

DEAD_PORT="$(allocate_closed_loopback_port)"
DEAD_HOST="127.0.0.1:${DEAD_PORT}"
DEAD_PROXY_URL="http://linger:canary-check@${DEAD_HOST}"
echo "[canary] Step 2/2: dead loopback proxy self-heal probe (${DEAD_HOST})"
STEP2_STDERR_FILE="$(mktemp)"
trap 'rm -f "${STEP2_STDERR_FILE}"' EXIT
STEP2_OUT="$(
  LINGER_RUNTIME_HTTPS_PROXY="${DEAD_PROXY_URL}" \
  LINGER_RUNTIME_HTTP_PROXY="${DEAD_PROXY_URL}" \
    run_probe 2>"${STEP2_STDERR_FILE}"
)"
cat "${STEP2_STDERR_FILE}" >&2
echo "${STEP2_OUT}"
verify_probe_json "${STEP2_OUT}" "${DEAD_HOST}"
if ! grep -Eq 'runner\.runtime_proxy\.loopback_dead|runner\.runtime_auth\.proxy_fallback_recovered' "${STEP2_STDERR_FILE}"; then
  echo "canary assertion failed: expected runner.runtime_proxy.loopback_dead or runner.runtime_auth.proxy_fallback_recovered log on Step 2" >&2
  exit 1
fi

echo "[canary] Antigravity catalog health & dead-proxy self-heal verified."
