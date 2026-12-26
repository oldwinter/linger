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

echo "[canary] Step 1/2: direct Antigravity catalog probe (--require-models)"
run_probe

if [ "${SKIP_DEAD_PROXY}" -eq 1 ]; then
  echo "[canary] Skipping dead loopback proxy self-heal check (--skip-dead-proxy)"
  exit 0
fi

DEAD_PORT="$(allocate_closed_loopback_port)"
DEAD_PROXY_URL="http://linger:canary-check@127.0.0.1:${DEAD_PORT}"
echo "[canary] Step 2/2: dead loopback proxy self-heal probe (127.0.0.1:${DEAD_PORT})"
LINGER_RUNTIME_HTTPS_PROXY="${DEAD_PROXY_URL}" \
LINGER_RUNTIME_HTTP_PROXY="${DEAD_PROXY_URL}" \
  run_probe

echo "[canary] Antigravity catalog health & dead-proxy self-heal verified."
