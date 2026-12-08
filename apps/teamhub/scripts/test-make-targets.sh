#!/usr/bin/env bash

set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

fail() {
	printf 'FAIL: %s\n' "$*" >&2
	exit 1
}

assert_expands_to() {
	local target=$1
	local expected=$2
	local output
	output=$(CI=false make --no-print-directory -n -C "$repo_root" LOCAL_ENV_FILE=apps/teamhub/deployments/compose/.env.example "$target")
	grep -F -- "$expected" <<<"$output" >/dev/null || fail "make $target did not expand to: $expected"
}

assert_expands_to dev-migrate "CGO_ENABLED=0 node ../../scripts/with-local-env.mjs -- go run -trimpath ./cmd/migrate"
dev_migrate=$(CI=false make --no-print-directory -n -C "$repo_root" dev-migrate)
if grep -F -- 'docker compose' <<<"$dev_migrate" >/dev/null; then
	fail 'make dev-migrate must not start a database'
fi
assert_expands_to test-integration "CGO_ENABLED=0 ./scripts/with-test-database.sh go test -trimpath ./tests/integration/... -count=1 -timeout 15m"
assert_expands_to test-integration-process "CGO_ENABLED=0 ./scripts/with-test-database.sh go test -trimpath -tags=integration_process ./tests/integration -count=1 -timeout 15m -run"
assert_expands_to test-integration-migrations "CGO_ENABLED=0 ./scripts/with-test-database.sh go test -trimpath -tags=integration_migration_history ./tests/integration -count=1 -timeout 15m -run"
parallel_output=$(CI=false make --no-print-directory -n -C "$repo_root" PARALLEL=4 test-integration)
grep -F -- '-parallel 4' <<<"$parallel_output" >/dev/null || fail 'PARALLEL override did not reach go test -parallel'
assert_expands_to test-integration "CGO_ENABLED=0 go test -trimpath ./tests/integration/layout -count=1"
assert_expands_to test "CGO_ENABLED=1 TEST_DATABASE_URL= go test -race -trimpath"
assert_expands_to test "./tests/integration/layout"
assert_expands_to test "CGO_ENABLED=1 go test -race -trimpath ./..."
assert_expands_to test-race "CGO_ENABLED=1 TEST_DATABASE_URL= go test -race -trimpath ./..."
assert_expands_to static "CGO_ENABLED=0 go vet -trimpath ./..."
assert_expands_to lint-go "CGO_ENABLED=0 GOFLAGS="
assert_expands_to lint-go "-trimpath"

ci_lint=$(CI=true make --no-print-directory -n -C "$repo_root" lint-go)
grep -F -- "$repo_root/.tools/bin/golangci-lint-" <<<"$ci_lint" >/dev/null || \
	fail 'CI=true must keep golangci-lint under checkout-local .tools/bin'

shared_cache=$(mktemp -d)
trap 'rm -rf "$shared_cache"' EXIT
local_lint=$(CI=false XDG_CACHE_HOME="$shared_cache" make --no-print-directory -n -C "$repo_root" lint-go)
grep -F -- "$shared_cache/linger/teamhub-tools/golangci-lint-" <<<"$local_lint" >/dev/null || \
	fail 'local lint-go did not share TOOLS_BIN under XDG_CACHE_HOME'

spaced_cache="$shared_cache/with space"
mkdir -p "$spaced_cache"
spaced_lint=$(CI=false XDG_CACHE_HOME="$spaced_cache" make --no-print-directory -n -C "$repo_root" lint-go)
grep -F -- "$repo_root/.tools/bin/golangci-lint-" <<<"$spaced_lint" >/dev/null || \
	fail 'XDG_CACHE_HOME with spaces did not fall back to .tools/bin'

override_lint=$(CI=false XDG_CACHE_HOME="$shared_cache" TOOLS_BIN=.tools/bin make --no-print-directory -n -C "$repo_root" lint-go)
grep -F -- "$repo_root/.tools/bin/golangci-lint-" <<<"$override_lint" >/dev/null || \
	fail 'explicit TOOLS_BIN override did not take precedence'


grep -F -- 'down -v --remove-orphans' "$repo_root/scripts/lib/compose-cleanup.sh" >/dev/null || \
	fail 'shared Compose cleanup does not remove declared Volumes'
grep -F -- 'com.docker.compose.project' "$repo_root/scripts/lib/compose-cleanup.sh" >/dev/null || \
	fail 'shared Compose cleanup does not remove label-matched orphan Volumes'
grep -F -- 'cleanup_isolated_compose_project' "$repo_root/scripts/smoke-agent-compose.sh" >/dev/null || \
	fail "smoke-agent-compose.sh does not use isolated Compose cleanup"

printf 'PASS: development targets and smoke cleanup match the documented isolation boundaries\n'
