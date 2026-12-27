#!/usr/bin/env bash
set -euo pipefail

# P0 Agent Runtime Availability, OS Sandbox & Cross-Version Upgrade-Resume Gate.
#
# Runs deterministic, zero-API-key checks that block PR merges and releases
# whenever any built-in Agent runtime (Antigravity, Claude, Codex, Pi) loses
# required OS sandbox permissions, breaks credential isolation, regresses
# end-to-end Room reply delivery, or fails real TeamHub + PostgreSQL
# cross-version upgrade session resume.

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

UPGRADE_RESUME_ONLY=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --upgrade-resume-only)
      UPGRADE_RESUME_ONLY=true
      ;;
    -h | --help)
      echo "Usage: scripts/ci/p0-agent-runtime-gate.sh [--upgrade-resume-only]"
      exit 0
      ;;
    *)
      echo "p0-agent-runtime-gate: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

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

prebuild_p0_e2e_binaries() {
  if [ -n "${LINGER_P0_DAEMON_BINARY:-}" ] &&
    [ -x "${LINGER_P0_DAEMON_BINARY}" ] &&
    [ -n "${LINGER_P0_TEAMHUB_CLI_DIR:-}" ] &&
    [ -r "${LINGER_P0_TEAMHUB_CLI_DIR}/teamhub.js" ] &&
    [ -n "${LINGER_P0_TEAMHUB_BINARY:-}" ] &&
    [ -x "${LINGER_P0_TEAMHUB_BINARY}" ] &&
    [ -n "${LINGER_P0_TEAMHUB_MIGRATE_BINARY:-}" ] &&
    [ -x "${LINGER_P0_TEAMHUB_MIGRATE_BINARY}" ] &&
    [ -n "${LINGER_P0_TEAMHUB_ACCOUNT_BINARY:-}" ] &&
    [ -x "${LINGER_P0_TEAMHUB_ACCOUNT_BINARY}" ]; then
    echo "==> [P0-0] Reusing prebuilt P0 full-stack binaries (daemon=$LINGER_P0_DAEMON_BINARY, teamhub=$LINGER_P0_TEAMHUB_BINARY, cli=$LINGER_P0_TEAMHUB_CLI_DIR)"
    return 0
  fi

  local bin_dir="$GATE_TMPDIR/p0-e2e-bins"
  mkdir -p "$bin_dir"
  echo "==> [P0-0] Prebuilding linger-computer-daemon, teamhub, migrate, account, and teamhub-cli in parallel"

  (
    cd "$REPO_ROOT/apps/computer/local-daemon"
    CGO_ENABLED=0 go build -trimpath -tags=linger_daemon_fixture -o "$bin_dir/linger-computer-daemon" ./cmd/linger-computer-daemon
  ) &
  local pid_daemon=$!

  (
    cd "$REPO_ROOT/apps/teamhub"
    CGO_ENABLED=0 go build -trimpath -o "$bin_dir/teamhub" ./cmd/teamhub
  ) &
  local pid_teamhub=$!

  (
    cd "$REPO_ROOT/apps/teamhub"
    CGO_ENABLED=0 go build -trimpath -o "$bin_dir/teamhub-migrate" ./cmd/migrate
  ) &
  local pid_migrate=$!

  (
    cd "$REPO_ROOT/apps/teamhub"
    CGO_ENABLED=0 go build -trimpath -o "$bin_dir/teamhub-account" ./cmd/account
  ) &
  local pid_account=$!

  node "$REPO_ROOT/apps/teamhub-cli/scripts/build-cli.mjs" --outdir "$bin_dir/cli" &
  local pid_cli=$!

  local build_failed=0
  wait "$pid_daemon" || build_failed=1
  wait "$pid_teamhub" || build_failed=1
  wait "$pid_migrate" || build_failed=1
  wait "$pid_account" || build_failed=1
  wait "$pid_cli" || build_failed=1
  if [ "$build_failed" -ne 0 ]; then
    echo "p0-agent-runtime-gate: failed to prebuild P0 full-stack binaries" >&2
    exit 1
  fi

  export LINGER_P0_DAEMON_BINARY="$bin_dir/linger-computer-daemon"
  export LINGER_P0_TEAMHUB_BINARY="$bin_dir/teamhub"
  export LINGER_P0_TEAMHUB_MIGRATE_BINARY="$bin_dir/teamhub-migrate"
  export LINGER_P0_TEAMHUB_ACCOUNT_BINARY="$bin_dir/teamhub-account"
  export LINGER_P0_TEAMHUB_CLI_DIR="$bin_dir/cli"
}

if [ "$UPGRADE_RESUME_ONLY" != "true" ]; then
  echo "==> [P0-1] Agent Runtime OS Sandbox & Policy Matrix ($(uname -s)/$(uname -m))"
  if [ "$(uname -s)" = "Darwin" ]; then
    run_go_p0_test "./internal/process/sandbox" \
      '^(TestBuildSeatbeltProfileBlocksDesktopBridgeTokenAndUnixSocket|TestDarwinSeatbeltAllowsExternalToolsWhileDenyingCredentialsAndWrites|TestBuildSeatbeltProfileLoopbackTCPRulesAndOrdering|TestDarwinSeatbeltAllowsLoopbackTCPAndDeniesUDPUnixAndCredentials|TestDarwinSeatbeltAllowsPTYAllocationWhileKeepingSecretsDenied|TestSweepInstallationIDRejectsMissingDeniedAliasBeforeCreation|TestSweepInstallationIDFailsClosed|TestSweepInstallationIDSeatbelt|TestBuildSeatbeltProfileSameSandboxSignalAndOrdering|TestDarwinSeatbeltAllowsSameSandboxChildSignalAndDeniesExternalProcess)$'
  fi
  run_go_p0_test "./internal/provider" \
    '^(TestP0|TestBuildOperationSandboxPolicy|TestExternalGatewayHarnessInjectionIsolationAndSandboxXDG)'
  run_go_p0_test "./internal/provider/native" '^TestP0'
fi

prebuild_p0_e2e_binaries

if [ "$UPGRADE_RESUME_ONLY" != "true" ]; then
  echo "==> [P0-2] Cross-Backend Daemon -> RunnerGateway -> RunLoop Room Reply E2E"
  LINGER_GO_LOCAL_DAEMON_TEST=1 \
    pnpm --filter @linger/node-services exec vitest run \
    --project agent --project agent-isolated \
    tests/agent/runner-gateway/p0-agent-runtime-e2e.test.ts \
    --maxWorkers=1 \
    --retry 0
fi

echo "==> [P0-3] Cross-Version Upgrade & Antigravity/Codex Session Resume Real-Process E2E (Real TeamHub + PostgreSQL)"
LINGER_GO_LOCAL_DAEMON_TEST=1 \
  pnpm --filter @linger/node-services exec vitest run \
  --project agent --project agent-isolated \
  tests/agent/runner-gateway/upgrade-resume-e2e.test.ts \
  --maxWorkers=1 \
  --retry 0

echo "==> P0 Agent Runtime Gate PASSED"
