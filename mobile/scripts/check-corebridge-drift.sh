#!/usr/bin/env bash
set -euo pipefail

# Verify CoreBridge Go <-> Swift/Kotlin/JNI AST contract parity (Linux & macOS fast gate):
#   1. Runs unit tests (including negative drift-detection suites) for mobile/cmd/corebridge-drift
#   2. Audits the live repository for zero CoreBridge drift across Actions, HostOps,
#      Snapshot Scopes, EventEnvelope types, C ABI exports, workspaceAction security
#      boundaries, SchemaVersion, and DTO JSON wire fields.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MOBILE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${MOBILE_DIR}/.." && pwd)"

echo "==> [1/2] Running CoreBridge AST drift guard self-tests..."
(
  cd "${MOBILE_DIR}"
  CGO_ENABLED=0 go test -count=1 ./cmd/corebridge-drift/...
)

echo "==> [2/2] Auditing live CoreBridge Go <-> Swift/Kotlin/JNI contract..."
(
  cd "${MOBILE_DIR}"
  CGO_ENABLED=0 go run ./cmd/corebridge-drift --repo-root "${REPO_ROOT}"
)
