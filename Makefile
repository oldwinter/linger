.PHONY: contracts-generate contracts-verify computer-release-local source-archive source-dependencies prune-go-cache
.PHONY: check-teamhub-cli check-installer check-desktop check-chrome-extension
.PHONY: check check-planned check-heavy-lane check-web check-web-static check-web-lint check-web-typecheck-doctor check-web-tests
.PHONY: check-computer check-computer-go check-computer-go-lint-race check-computer-go-unit check-computer-release check-node-services check-node-services-static check-node-services-tests check-node-services-postgres check-voice-runtime
.PHONY: check-teamhub check-teamhub-static check-teamhub-test check-teamhub-tooling check-teamhub-integration check-relay check-companion-cloud
.PHONY: check-teamhub-integration-process check-teamhub-integration-migrations
.PHONY: check-contracts check-packages check-scripts check-scripts-fast check-windows-console-spawns check-scripts-heavy check-docs check-ratchets check-repository check-repository-gate check-tear
.PHONY: check-web-build check-node-services-build check-build check-voice-runtime-build
.PHONY: check-release-cache-core check-release-cache
.PHONY: check-container-web check-container-node-services check-container-other check-containers
.PHONY: check-e2e-smoke check-e2e-web check-e2e-real check-e2e-room-document check-e2e check-all

BASE ?=
# Pin non-mobile Go checks to apps/teamhub/go.mod's Go 1.26 toolchain when a
# newer host Go (e.g. Go 1.27 for mobile/) is installed and the caller has not
# explicitly chosen a toolchain. Keeps golangci-lint compatible and avoids
# compiling duplicate GOCACHE trees across Go minor versions.
GO_PINNED_TOOLCHAIN := $(shell sed -n 's/^toolchain //p' apps/teamhub/go.mod 2>/dev/null | head -n 1)
GO_PINNED_MINOR := $(word 1,$(subst ., ,$(GO_PINNED_TOOLCHAIN))).$(word 2,$(subst ., ,$(GO_PINNED_TOOLCHAIN)))
GO_HOST_VERSION := $(shell go env GOVERSION 2>/dev/null)
ifeq ($(filter-out auto,$(GOTOOLCHAIN)),)
ifneq ($(GO_PINNED_TOOLCHAIN),)
ifeq ($(filter $(GO_PINNED_MINOR).%,$(GO_HOST_VERSION)),)
GOTOOLCHAIN := $(GO_PINNED_TOOLCHAIN)
export GOTOOLCHAIN
endif
endif
endif
PRUNE_GO_CACHE_AUTO = [ "$${CI:-}" = true ] || ! command -v node >/dev/null 2>&1 || node scripts/prune-go-cache.mjs --auto || true
SCRIPT_TEST_FILTER ?= %
SCRIPT_PROCESS_TEST_FILTER ?= $(SCRIPT_TEST_FILTER)
SCRIPT_INSTALLER_TEST := scripts/local-computer-installer.test.ts
SCRIPT_COMPUTER_RELEASE_TEST := scripts/prepare-local-computer-release.test.ts
DESKTOP_PLUGIN_TEST := src/main/local-plugins.test.ts
COMPUTER_TEST_RUNNER := bash "$(CURDIR)/apps/computer/run-test.sh"
# Reviewed readers/private mkdtemp fixtures, no shared ports or process state.
SCRIPT_ISOLATED_PROCESS_TESTS := \
	$(wildcard scripts/ci/*.test.ts) \
	$(wildcard scripts/ratchets/*.test.ts) \
	$(wildcard scripts/toolchain-pilot/*.test.ts) \
	scripts/local-runner-smoke-entrypoints.test.ts \
	scripts/managed-tools-install.test.ts \
	scripts/managed-tools-runtime.test.ts \
	scripts/local-env.test.ts \
	scripts/computer-test-isolation.test.ts \
	scripts/development-workflow.test.ts
# Shared-state process tests that must run serially; keep new scripts/ci tests
# isolated with private temp dirs and listen(0) ports.
SCRIPT_FAST_PROCESS_TESTS :=
SCRIPT_HEAVY_OTHER_TESTS := \
	scripts/local-computer-windows-installer.test.ts \
	scripts/local-computer-windows-native.test.ts \
	$(SCRIPT_COMPUTER_RELEASE_TEST)
SCRIPT_HEAVY_TESTS := $(SCRIPT_INSTALLER_TEST) $(SCRIPT_HEAVY_OTHER_TESTS)
SCRIPT_FAST_PARALLEL_TESTS := $(filter-out $(SCRIPT_HEAVY_TESTS) $(SCRIPT_FAST_PROCESS_TESTS) $(SCRIPT_ISOLATED_PROCESS_TESTS),$(wildcard scripts/*.test.ts))
# Fast files that spawn child processes get the process timeout budget; the rest keep the 5s default.
# Guarded because a bare grep reads stdin when a foreign-root make finds no test files.
SCRIPT_FAST_SPAWN_TESTS = $(if $(SCRIPT_FAST_PARALLEL_TESTS),$(shell grep -l child_process $(SCRIPT_FAST_PARALLEL_TESTS) 2>/dev/null))
SCRIPT_FAST_PURE_TESTS = $(filter-out $(SCRIPT_FAST_SPAWN_TESTS),$(SCRIPT_FAST_PARALLEL_TESTS))

# Every fast check. Integration, build, container, E2E and the heavy script
# tests stay separate targets. `make check` runs only the checks that
# scripts/check-plan.mjs selects for the changes since merge-base(BASE, HEAD),
# including uncommitted and untracked files; ALL=1 runs every check. CI's
# changes job reads the same plan. The light checks run CHECK_JOBS at a time
# beside one lane that runs the heavy test suites one after another: their
# timed tests fail when they share the CPU. BASE reaches the built-in Skill
# immutability check inside check-teamhub.
FAST_CHECKS := check-repository check-docs check-ratchets check-contracts check-packages \
	check-voice-runtime check-teamhub-cli check-chrome-extension check-installer check-desktop \
	check-teamhub check-teamhub-tooling check-scripts-fast check-windows-console-spawns check-relay check-companion-cloud
HEAVY_CHECKS := check-web check-node-services check-computer
CHECK_JOBS ?= 4
# The planned targets; `make check` sets them for its sub-make.
CHECK_TARGETS ?= $(FAST_CHECKS) $(HEAVY_CHECKS)
CHECK_PLAN = node scripts/check-plan.mjs $(if $(ALL),--all,--base '$(BASE)')
# GNU Make 3.81 (macOS) has no --output-sync.
OUTPUT_SYNC := $(if $(filter 3.%,$(MAKE_VERSION)),,--output-sync=target)

check:
	@test -n "$(strip $(BASE))" || { echo "Usage: make check BASE=<target-ref> [ALL=1]" >&2; exit 2; }
	@$(CHECK_PLAN)
	@targets="$$($(CHECK_PLAN) --format make)" && test -n "$$targets" || { echo "check-plan selected no checks" >&2; exit 1; }; \
		$(MAKE) -j$(CHECK_JOBS) $(OUTPUT_SYNC) CHECK_TARGETS="$$targets" check-planned

check-planned: $(filter $(CHECK_TARGETS),$(FAST_CHECKS)) check-heavy-lane

check-heavy-lane:
	$(if $(filter $(CHECK_TARGETS),$(HEAVY_CHECKS)),$(MAKE) -j1 $(filter $(CHECK_TARGETS),$(HEAVY_CHECKS)))

# With a BASE, formats and lints only the changed files unless ALL=1 or the
# plan selects every check; without one, the whole repository.
check-repository:
	pnpm env:inventory:check
	node scripts/ci/check-agent-context-budget.mjs
	@if [ -z "$(strip $(BASE))" ] || [ "$$($(CHECK_PLAN) --format scope)" = all ]; then \
		echo "pnpm format:check && pnpm lint"; pnpm format:check && pnpm lint; \
	else \
		echo "scripts/ci/check-changed-files.sh (changes since $(BASE))"; \
		bash scripts/ci/check-changed-files.sh "$$(git merge-base '$(BASE)^{commit}' HEAD)" --worktree; \
	fi

# React Doctor compares against BASE. Without one it scans the whole repository,
# which exceeds its lint budget on CI runners and fails. A push that creates a
# branch reports the all-zero commit, which is not a ref.
DOCTOR_BASE = $(if $(filter-out 0000000000000000000000000000000000000000,$(BASE)),--base '$(BASE)')

WEB_TYPES = pnpm --filter @linger/web typecheck
# Web ESLint exceeds the default 4 GiB heap on CI. Keep the extra headroom
# local to lint so the other concurrent checks retain their own limits.
WEB_LINT = node scripts/run-with-env.mjs NODE_OPTIONS=--max-old-space-size=6144 -- pnpm --filter @linger/web $(if $(WEB_ESLINT_ARGS),run lint $(WEB_ESLINT_ARGS),lint)
WEB_TESTS = pnpm --filter @linger/web test
WEB_DOCTOR = pnpm react:doctor $(DOCTOR_BASE)

check-web:
	pnpm exec concurrently --success all --names types,lint,tests,doctor \
		"$(WEB_TYPES)" \
		"$(WEB_LINT)" \
		"$(WEB_TESTS)" \
		"$(WEB_DOCTOR)"

# CI runs these as separate jobs (lint, typecheck+doctor, build, and sharded
# tests); check-web and check-web-static stay the local entry points.
check-web-static:
	pnpm exec concurrently --success all --names types,lint,doctor \
		"$(WEB_TYPES)" \
		"$(WEB_LINT)" \
		"$(WEB_DOCTOR)"

check-web-lint:
	$(WEB_LINT)

check-web-typecheck-doctor:
	pnpm exec concurrently --success all --names types,doctor \
		"$(WEB_TYPES)" \
		"$(WEB_DOCTOR)"

check-web-tests:
	$(WEB_TESTS)$(if $(SHARD), --shard=$(SHARD))

NODE_SERVICES_TYPES = pnpm --filter @linger/node-services typecheck
NODE_SERVICES_LINT = pnpm --filter @linger/node-services lint
NODE_SERVICES_POSTGRES_TESTS := \
	tests/document/bodies.postgres.test.ts \
	tests/memory/chunk-index-sql.test.ts \
	tests/memory/scheduler-state.postgres.test.ts \
	tests/memory/session-facts.postgres.test.ts \
	tests/memory/session-source-sql.test.ts \
	tests/memory/source-retention.postgres.test.ts \
	tests/memory/wiki-index.postgres.test.ts

check-node-services:
	pnpm --filter @linger/node-services check

# CI runs these as separate jobs; check-node-services stays the local entry point.
check-node-services-static:
	pnpm exec concurrently --success all --names types,lint \
		"$(NODE_SERVICES_TYPES)" \
		"$(NODE_SERVICES_LINT)"

check-node-services-tests:
	pnpm --filter @linger/node-services exec vitest run$(foreach project,$(PROJECTS), --project $(project))$(foreach project,$(filter roles agent document,$(PROJECTS)), --project $(project)-isolated)

check-node-services-postgres:
	@test -n "$${MEMORY_CHUNK_TEST_DATABASE_URL:-}" && test -n "$${MEMORY_SOURCE_TEST_DATABASE_URL:-}" || { \
		echo "Set MEMORY_CHUNK_TEST_DATABASE_URL and MEMORY_SOURCE_TEST_DATABASE_URL before running check-node-services-postgres" >&2; \
		exit 2; \
	}
	pnpm --filter @linger/node-services exec vitest run --no-file-parallelism --maxWorkers=1 $(NODE_SERVICES_POSTGRES_TESTS)

check-computer:
	pnpm --filter @linger/computer typecheck
	pnpm --filter @linger/computer lint
	$(COMPUTER_TEST_RUNNER) pnpm --filter @linger/computer test
	$(MAKE) check-computer-go
	LINGER_GO_LOCAL_DAEMON_TEST=1 $(COMPUTER_TEST_RUNNER) pnpm --filter @linger/node-services exec vitest run --project agent --project agent-isolated tests/agent/runner-gateway/go-local-daemon-process.test.ts --maxWorkers=2

check-teamhub-cli:
	pnpm --filter @linger/teamhub-cli typecheck
	pnpm --filter @linger/teamhub-cli lint
	pnpm --filter @linger/teamhub-cli test
	pnpm --filter @linger/teamhub-cli build

check-chrome-extension:
	pnpm --filter @linger/chrome-extension typecheck
	pnpm --filter @linger/chrome-extension lint
	pnpm --filter @linger/chrome-extension test
	pnpm --filter @linger/chrome-extension build

# check-packages covers @linger/local-installation.
check-installer:
	pnpm --filter @linger/linger-installer typecheck
	pnpm --filter @linger/linger-installer lint
	pnpm --filter @linger/linger-installer test

check-desktop:
	@$(PRUNE_GO_CACHE_AUTO)
	pnpm exec concurrently --success all --names types,lint,packaging,daemon \
		"pnpm --filter @linger/desktop typecheck" \
		"pnpm --filter @linger/desktop lint" \
		"python3 -m unittest discover -s apps/desktop/packaging -p '*_test.py'" \
		"cd apps/desktop && node scripts/build-daemon.mjs --all"
	pnpm --filter @linger/desktop test --exclude $(DESKTOP_PLUGIN_TEST)

# The Go format, lint, race, and unit checks plus Python unit tests of
# check-computer, which CI splits across parallel jobs. Align non-race tests on
# CGO_ENABLED=0 -trimpath with build-daemon.mjs and release builds so test and
# build invocations share one GOCACHE entry set across worktrees; -race
# requires CGO_ENABLED=1 and still passes -trimpath.
COMPUTER_GO_RACE_PACKAGES := ./internal/daemon ./cmd/linger-computer-daemon ./internal/linger/transport ./internal/linger/context ./internal/computerconfig
COMPUTER_GO_LOCALMODELS_RACE_RUN := Test(ProgressPublish|LoadPhaseStarted|KitUpdaterRollbackRefresh|Concurrency|Race|Lock|Lease|Adopt)
COMPUTER_GO_UNIT_HEAVY_PACKAGES := ./internal/provider/native ./internal/provider ./internal/localmodels ./internal/linger/localtools ./internal/uiruntime

check-computer-go-lint-race:
	@$(PRUNE_GO_CACHE_AUTO)
	@unformatted="$$(cd apps/computer/local-daemon && gofmt -l cmd internal)"; \
	if [ -n "$$unformatted" ]; then \
		echo "The following Local Computer Daemon Go files are not gofmt-formatted:"; \
		printf '%s\n' "$$unformatted"; \
		exit 1; \
	fi
	$(MAKE) -C apps/teamhub lint-go-daemon
	cd apps/computer/local-daemon && GORACE="$${GORACE:-atexit_sleep_ms=0}" CGO_ENABLED=1 $(COMPUTER_TEST_RUNNER) go test -race -trimpath $(COMPUTER_GO_RACE_PACKAGES)
	cd apps/computer/local-daemon && GORACE="$${GORACE:-atexit_sleep_ms=0}" CGO_ENABLED=1 $(COMPUTER_TEST_RUNNER) go test -race -trimpath ./internal/localmodels -run '$(COMPUTER_GO_LOCALMODELS_RACE_RUN)'

check-computer-go-unit:
	@$(PRUNE_GO_CACHE_AUTO)
	# ZIP import tests build the real daemon and need both toolchains.
	pnpm --filter @linger/desktop test $(DESKTOP_PLUGIN_TEST)
	cd apps/computer/local-daemon && CGO_ENABLED=0 go test -trimpath ./... -run '^$$'
	cd apps/computer/local-daemon && CGO_ENABLED=0 $(COMPUTER_TEST_RUNNER) go test -trimpath $(COMPUTER_GO_UNIT_HEAVY_PACKAGES) ./internal/platform/... $$(go list ./... | grep -vE '(/internal/platform/|/internal/provider/native$$|/internal/provider$$|/internal/localmodels$$|/internal/linger/localtools$$|/internal/uiruntime$$|/internal/daemon$$|/cmd/linger-computer-daemon$$|/internal/linger/transport$$|/internal/linger/context$$|/internal/computerconfig$$)')
	python3 -m unittest discover -s apps/computer/local-daemon/internal/linger/localtools -p '*_test.py'

check-computer-go: check-computer-go-lint-race check-computer-go-unit

check-computer-release:
	pnpm vitest run --no-file-parallelism $(SCRIPT_COMPUTER_RELEASE_TEST)

check-voice-runtime:
	pnpm --filter @linger/voice-runtime check

check-tear:
	pnpm test:tear

check-teamhub-static:
	@$(PRUNE_GO_CACHE_AUTO)
	$(MAKE) -C apps/teamhub check-static

check-teamhub-test:
	@$(PRUNE_GO_CACHE_AUTO)
	GORACE="$${GORACE:-atexit_sleep_ms=0}" $(MAKE) -C apps/teamhub test

check-teamhub:
	@$(PRUNE_GO_CACHE_AUTO)
	GORACE="$${GORACE:-atexit_sleep_ms=0}" $(MAKE) -C apps/teamhub check-code sqlc-verify

check-relay:
	@$(PRUNE_GO_CACHE_AUTO)
	GORACE="$${GORACE:-atexit_sleep_ms=0}" $(MAKE) -C apps/relay check

check-companion-cloud:
	@$(PRUNE_GO_CACHE_AUTO)
	GORACE="$${GORACE:-atexit_sleep_ms=0}" CGO_ENABLED=1 $(MAKE) -C services/companion-cloud check

check-teamhub-tooling:
	$(MAKE) -C apps/teamhub test-scripts

check-teamhub-integration:
	$(MAKE) -C apps/teamhub test-integration

check-teamhub-integration-process:
	$(MAKE) -C apps/teamhub test-integration-process

check-teamhub-integration-migrations:
	$(MAKE) -C apps/teamhub test-integration-migrations

check-contracts:
	$(MAKE) contracts-verify
	pnpm --filter @linger/wire-contracts typecheck
	pnpm exec vitest run --config contracts/vitest.config.ts --no-file-parallelism
	cd contracts/generated/go && CGO_ENABLED=0 go test -trimpath ./...

check-packages:
	pnpm --filter './packages/*' exec node -e 'const p = require("./package.json"); for (const gate of ["typecheck", "lint", "test"]) { if (!p.scripts?.[gate]) { console.error(`Package $${p.name ?? process.cwd()} must define scripts.$${gate}`); process.exitCode = 1; } }'
	pnpm exec concurrently --success all --names types,lint \
		"pnpm --filter './packages/*' typecheck" \
		"pnpm --filter './packages/*' lint"
	pnpm exec concurrently --success all --names local-install,unit-pkgs \
		"pnpm --filter @linger/local-installation test" \
		"pnpm --workspace-concurrency=2 --filter './packages/*' --filter '!@linger/local-installation' test"

check-scripts:
	$(MAKE) check-scripts-fast
	$(MAKE) check-scripts-heavy

check-scripts-fast:
ifneq ($(strip $(filter $(SCRIPT_TEST_FILTER),examples/plugins/channel-stdio.test.mjs)),)
	node --test examples/plugins/channel-stdio.test.mjs
endif
ifneq ($(strip $(filter $(SCRIPT_TEST_FILTER),$(SCRIPT_FAST_PURE_TESTS))),)
	pnpm vitest run --maxWorkers="$${SCRIPT_TEST_FAST_WORKERS:-4}" $(filter $(SCRIPT_TEST_FILTER),$(SCRIPT_FAST_PURE_TESTS))
endif
ifneq ($(strip $(filter $(SCRIPT_TEST_FILTER),$(SCRIPT_FAST_SPAWN_TESTS))),)
	pnpm vitest run --maxWorkers="$${SCRIPT_TEST_FAST_WORKERS:-4}" --testTimeout="$${SCRIPT_TEST_PROCESS_TIMEOUT_MS:-30000}" $(filter $(SCRIPT_TEST_FILTER),$(SCRIPT_FAST_SPAWN_TESTS))
endif
ifneq ($(strip $(filter $(SCRIPT_PROCESS_TEST_FILTER),$(SCRIPT_ISOLATED_PROCESS_TESTS))),)
	pnpm vitest run --maxWorkers="$${SCRIPT_TEST_ISOLATED_WORKERS:-4}" --testTimeout="$${SCRIPT_TEST_PROCESS_TIMEOUT_MS:-30000}" $(filter $(SCRIPT_PROCESS_TEST_FILTER),$(SCRIPT_ISOLATED_PROCESS_TESTS))
endif
ifneq ($(strip $(filter $(SCRIPT_PROCESS_TEST_FILTER),$(SCRIPT_FAST_PROCESS_TESTS))),)
	pnpm vitest run --maxWorkers="$${SCRIPT_TEST_PROCESS_WORKERS:-1}" --testTimeout="$${SCRIPT_TEST_PROCESS_TIMEOUT_MS:-30000}" $(filter $(SCRIPT_PROCESS_TEST_FILTER),$(SCRIPT_FAST_PROCESS_TESTS))
endif

check-windows-console-spawns:
	pnpm vitest run scripts/windows-console-spawns.test.ts

check-scripts-heavy:
	pnpm vitest run --no-file-parallelism --maxConcurrency="$${SCRIPT_TEST_INSTALLER_CONCURRENCY:-2}" $(SCRIPT_INSTALLER_TEST)
	pnpm vitest run --maxWorkers="$${SCRIPT_TEST_HEAVY_WORKERS:-2}" $(SCRIPT_HEAVY_OTHER_TESTS)

check-docs:
	node scripts/check-doc-links.mjs
	node scripts/ci/changelog.mjs validate

RATCHETS_BASE = $(if $(filter-out 0000000000000000000000000000000000000000,$(strip $(BASE))),--base '$(BASE)')

check-ratchets:
	@if [ -f scripts/ratchets/run-ratchets.mjs ]; then \
		node scripts/ratchets/run-ratchets.mjs --check $(RATCHETS_BASE); \
	else \
		node scripts/file-size-ratchet.mjs --check; \
	fi

check-repository-gate:
	@test -n "$(strip $(BASE))" || { echo "Usage: make check-repository-gate BASE=<target-ref>" >&2; exit 2; }
	BASE="$(BASE)" scripts/ci/check-repository-gate.sh

check-web-build:
	pnpm --filter @linger/web test:build
	pnpm --filter @linger/web run build:assets$(if $(WEB_BUILD_ASSETS_ARGS), $(WEB_BUILD_ASSETS_ARGS))

check-node-services-build:
	pnpm --filter @linger/node-services build

check-voice-runtime-build:
	pnpm --filter @linger/voice-runtime build

check-build:
	pnpm build

check-release-cache-core:
	pnpm release-lockfiles:check
	pnpm exec vitest run --testTimeout="$${SCRIPT_TEST_PROCESS_TIMEOUT_MS:-15000}" scripts/release-lockfiles.test.ts scripts/local-computer-node-distributions.test.ts scripts/prepare-local-computer-release.test.ts scripts/development-workflow.test.ts

check-release-cache: check-release-cache-core check-container-web check-container-node-services

check-container-web:
	docker buildx build --check -f apps/web/Dockerfile .

check-container-node-services:
	docker buildx build --check -f apps/node-services/Dockerfile .


check-container-other:
	docker buildx build --check -f apps/teamhub/Dockerfile .
	docker buildx build --check -f deploy/rustxng/Dockerfile deploy/rustxng
	LOCAL_ENV_FILE=.env.example docker compose config --quiet
	docker compose -f apps/teamhub/deployments/compose/docker-compose.yml config --quiet
	TEAMHUB_TEST_CONTAINER_NAME=teamhub-test-config-postgres \
	TEAMHUB_TEST_NETWORK_NAME=teamhub-test-config-network \
	TEAMHUB_TEST_RUN_TOKEN=teamhub-test-config \
		docker compose -f apps/teamhub/deployments/compose/docker-compose.test.yml config --quiet

check-containers: check-container-web check-container-node-services check-container-other

check-e2e-smoke:
	pnpm test:e2e:smoke

check-e2e-web:
	pnpm test:e2e:config
	pnpm test:e2e:web

check-e2e-real:
	pnpm test:e2e:config
	pnpm test:e2e:real

check-e2e-room-document:
	@if [ -z "$${ROOM_DOCUMENT_E2E_SHARD:-}" ] || [ "$${ROOM_DOCUMENT_E2E_SHARD%%/*}" = "1" ]; then \
		pnpm test:e2e:config; \
	fi
	pnpm test:e2e:room-document

check-e2e:
	pnpm test:e2e:config
	pnpm test:e2e:web
	pnpm test:e2e:room-document

check-all:
	pnpm format:check
	pnpm typecheck
	pnpm lint
	pnpm react:doctor
	pnpm build
	pnpm test
	$(MAKE) -C apps/teamhub check
	$(MAKE) check-docs
	$(MAKE) check-teamhub-integration
	$(MAKE) check-containers
	pnpm test:e2e

# The host's Computer release for `pnpm dev`, served by the Agent Service on
# /install/. COMPUTER_RELEASE_TARGETS selects other targets.
computer-release-local:
	COMPUTER_RELEASE_TARGETS="$${COMPUTER_RELEASE_TARGETS:-$$(node -p 'process.platform + "-" + process.arch')}" \
		node scripts/prepare-local-computer-release.mjs --output .linger-runtime/computer-release

# The linger source package that desktop builds download for "Run on This
# Computer". SOURCE_ARCHIVE_REF picks the tag; SOURCE_ARCHIVE_URL_BASE is where
# the release hosts it, recorded in source-archive.json for the desktop build.
source-archive:
	node scripts/prepare-source-archive.mjs --ref "$${SOURCE_ARCHIVE_REF:-HEAD}" \
		$${SOURCE_ARCHIVE_URL_BASE:+--url-base "$$SOURCE_ARCHIVE_URL_BASE"}

# The dependency store published beside that package for one platform, so
# the desktop installs its packages without a registry. Build it on the
# platform it serves (SOURCE_DEPENDENCIES_TARGET, the host by default) to
# include compiled native modules; source-dependencies-<target>.json records
# it for that platform's desktop build.
source-dependencies:
	node scripts/prepare-source-dependencies.mjs --ref "$${SOURCE_ARCHIVE_REF:-HEAD}" \
		$${SOURCE_DEPENDENCIES_TARGET:+--target "$$SOURCE_DEPENDENCIES_TARGET"} \
		$${SOURCE_ARCHIVE_URL_BASE:+--url-base "$$SOURCE_ARCHIVE_URL_BASE"}

contracts-generate:
	pnpm exec tsx contracts/codegen/contracts.ts generate

contracts-verify:
	pnpm exec tsx contracts/codegen/contracts.ts verify

prune-go-cache:
	node scripts/prune-go-cache.mjs
