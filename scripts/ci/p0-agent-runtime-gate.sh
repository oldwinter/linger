#!/usr/bin/env bash
set -euo pipefail

# P0 Agent Runtime Availability & OS Sandbox Pre-flight Gate.
#
# Runs deterministic, zero-API-key checks that block PR merges and releases
# whenever any built-in Agent runtime (Antigravity, Claude, Codex, Pi) loses
# required OS sandbox permissions, breaks credential isolation, or fails
# end-to-end Room reply delivery and failure classification.

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

# If the caller's shell exports a stale GOROOT that disagrees with the `go`
# binary on PATH (for example mise Go 1.27.3 vs Homebrew Go 1.27.5), unset
# GOROOT so Go resolves its own matching standard library.
if [ -n "${GOROOT:-}" ]; then
  go_bin_path="$(command -v go || true)"
  if [ -n "$go_bin_path" ] && ! go version >/dev/null 2>&1; then
    unset GOROOT
  elif [ -n "$go_bin_path" ]; then
    actual_goroot="$(env -u GOROOT go env GOROOT 2>/dev/null || true)"
    if [ -n "$actual_goroot" ] && [ "$actual_goroot" != "$GOROOT" ]; then
      unset GOROOT
    fi
  fi
fi

# Mirror Makefile's toolchain pinning when running outside setup-go's
# GOTOOLCHAIN=local environment.
if [ -z "${GOTOOLCHAIN:-}" ] || [ "${GOTOOLCHAIN:-}" = "auto" ]; then
  pinned_toolchain="$(sed -n 's/^toolchain //p' apps/teamhub/go.mod 2>/dev/null | head -n 1 | tr -d '[:space:]')"
  if [ -n "$pinned_toolchain" ]; then
    pinned_minor="$(printf '%s' "$pinned_toolchain" | cut -d. -f1-2)"
    host_go_version="$(go env GOVERSION 2>/dev/null || true)"
    case "$host_go_version" in
      "${pinned_minor}."*) ;;
      *) export GOTOOLCHAIN="$pinned_toolchain" ;;
    esac
  fi
fi

GATE_TMPDIR="$(mktemp -d "${TMPDIR:-/tmp}/linger-p0-gate.XXXXXX")"
trap 'rm -rf "$GATE_TMPDIR"' EXIT

run_go_p0_test() {
  local pkg="$1"
  local pattern="$2"
  local log_file
  log_file="$GATE_TMPDIR/go-test-$(printf '%s' "$pkg" | tr '/.' '__').log"

  (
    cd "$REPO_ROOT/apps/computer/local-daemon"
    CGO_ENABLED=0 go test -trimpath -count=1 -v "$pkg" -run "$pattern"
  ) 2>&1 | tee "$log_file"

  if grep -Fq "testing: warning: no tests to run" "$log_file"; then
    echo "p0-agent-runtime-gate: fail-closed: Go test pattern '$pattern' matched zero tests in $pkg" >&2
    exit 1
  fi
  if grep -Fq "[no test files]" "$log_file"; then
    echo "p0-agent-runtime-gate: fail-closed: package $pkg has no test files" >&2
    exit 1
  fi
}

echo "==> [P0-1] Agent Runtime OS Sandbox & Policy Matrix ($(uname -s)/$(uname -m))"
if [ "$(uname -s)" = "Darwin" ]; then
  run_go_p0_test "./internal/process/sandbox" \
    '^(TestBuildSeatbeltProfileBlocksDesktopBridgeTokenAndUnixSocket|TestDarwinSeatbeltAllowsExternalToolsWhileDenyingCredentialsAndWrites|TestBuildSeatbeltProfileLoopbackTCPRulesAndOrdering|TestDarwinSeatbeltAllowsLoopbackTCPAndDeniesUDPUnixAndCredentials|TestDarwinSeatbeltAllowsPTYAllocationWhileKeepingSecretsDenied)$'
fi
run_go_p0_test "./internal/provider" \
  '^(TestP0|TestBuildOperationSandboxPolicy|TestExternalGatewayHarnessInjectionIsolationAndSandboxXDG)'
run_go_p0_test "./internal/provider/native" '^TestP0'

echo "==> [P0-2] Cross-Backend Daemon -> RunnerGateway -> RunLoop Room Reply E2E"
LINGER_GO_LOCAL_DAEMON_TEST=1 \
  pnpm --filter @linger/node-services exec vitest run \
  --project agent \
  tests/agent/runner-gateway/p0-agent-runtime-e2e.test.ts \
  --maxWorkers=1 \
  --retry 0

echo "==> P0 Agent Runtime Gate PASSED"
