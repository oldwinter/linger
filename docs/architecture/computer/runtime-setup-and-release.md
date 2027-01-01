# Unified Runtime Setup, Release Versioning & Verification

> Extracted verbatim from `apps/computer/AGENTS.md`.

## Unified Runtime Setup

- Both Desktop Setup / Linger Installer (`linger-computer-daemon runtime-setup install|login --jsonl`)
  and Web Settings → Computers (`execute` `runtime_setup` over Runner Gateway)
  use the same Go engine. `internal/runtimesetup` owns installation, pinned
  artifacts and login. `internal/provider` resolves the executable from
  configured, saved, managed, bundled and system candidates.
  `internal/localmodels` reads the existing model-source overlay for callers.
  `internal/platform/artifact` shares download, mirror and archive handling
  between the subscription installer and the model Kit updater.
- For subscription setup and updates the Daemon verifies and installs native
  binaries under the instance's harness root. No Kit, Python or global
  installer runs. Preserve byte progress, the installation lock, npm mirror
  fallback and the previous installation on verification failure. Check the
  staged binary's version before publishing a new version directory. Reuse
  a matching owned runtime, including an existing Kit installation. Repair
  a missing or broken executable only after verifying the replacement and
  rechecking ownership. Preserve unknown directories and sibling files.
  Accept legacy Kit flags without invoking Python. Standalone
  Computers without a managed root can use the official installer.
  Keep the harness layout and recognize both `linger-runtime.digest` and the
  older `localmodels-runtime.json` ownership marker across upgrades.
- Harness-installed binaries for all runtimes (`claude`, `codex`, `pi`,
  `antigravity`) live in the `ManagedPaths` discovery layer. Explicit
  `ConfiguredPaths` always win. Pi is strictly Linger-managed for Local Models
  and BYOK (`ConfiguredPaths -> ManagedPaths -> BundledPaths`, never user `PATH`
  or host app bundles, and never managed through `runtime-setup` or
  `available_version`). For subscription runtimes (`claude`, `codex`,
  `antigravity`), discovery compares compatible user `PATH`/app-bundle
  candidates against `ManagedPaths` and picks the higher semver (`PATH` wins
  ties), so user-upgraded newer `PATH` binaries automatically win and one-click
  `update` actions install the locked version without touching the user's global
  `PATH`.
- When the embedded subscription lock ships a version
  strictly newer than an active subscription executable (`claude`, `codex`,
  `antigravity`) not pinned via `ConfiguredPaths`, discovery sets
  `available_version` on `RuntimeDiagnostic` (gated on `runner.welcome`'s
  `runtime_available_version` service feature so older Agent Services stay
  compatible) so Web Settings can offer an optional ready-state update. Similarly, `handleModelSourceCommand`
  gates `status.runtime: "antigravity"` (and `apply` with `runtime: "antigravity"`)
  on `runner.welcome`'s `antigravity_model_source` service feature, returning
  `MODEL_SOURCE_UNSUPPORTED` to older Agent Services instead of a runtime value
  they would reject.

### New Subscription Runtime Checklist

Keep Desktop Setup and Web Settings aligned within Linger.

1. **`linger` contracts**:
   - `contracts/openapi/components/runtime-setup.yaml` (`ManagedSetupRuntime`)
   - `contracts/openapi/linger-installer/openapi.yaml` (`SetupChoice`, `linkedRuntimes`, `preparation`, `action.runtime`)
   - `contracts/runner-gateway/envelope.schema.json` + regenerate (`pnpm contracts:generate && pnpm contracts:verify`)
2. **`linger` Local Computer Daemon (`apps/computer/local-daemon/`)**:
   - `internal/provider/native/version.go` (`MinimumVersions`), `internal/provider/discovery.go`
   - `internal/computerconfig/runtime_discovery.go` (`allRuntimeTypes`, `SelectedRuntimePath`) + `scripts/env-inventory.json` (`LINGER_<RT>_PATH`)
   - `internal/provider/managed_paths.go` and `internal/runtimesetup/subscription-lock.json`
   - `internal/runtimesetup/oauth_flows.go` (`isSupportedRuntime`, `startOAuthFlow`, `validAuthURL`) & `manager.go`
   - `cmd/linger-computer-daemon/probe_runtimes.go` & `internal/computercli/`
3. **`linger` Setup & Installer**:
   - `packages/local-installation/src/` (`daemon-runtime-probe.ts`, `managed-runtimes.ts`, `dependencies.ts`, `setup-plan.ts`, `setup-selection.ts`, `computer.ts`, `source-checkout.ts`)
   - `apps/linger-installer/src/` (`setup-commands.ts`, `runtime-login.ts`, `validation.ts`, `jobs.ts`, `SetupChoicePanel.tsx`, `RuntimeSignIn.tsx`)
   - `apps/desktop/src/` (`shared/setup.ts`, `main/setup-command.ts`, `main/setup-sources.ts`, `main/local-server.ts`, `main/config.ts`, `main/setup-window.ts`, `resources/harnesses/<rt>.svg`, `shell/setup.html`, `shell/setup.messages.ts`, `i18n/locales/*.json`)
4. **`linger` Web Settings & Services**:
   - `apps/web/src/features/local-computer/` (`computer-readiness.ts`, `computer-runtime-setup-api.ts`, `computer-app-brand-icon.tsx`, `local-runtime-commands.ts`)
   - `apps/node-services/src/agent/runner-gateway/local-computer-management.ts` & `apps/teamhub/internal/roomagent/runtime_setup.go`

### Subscription CLI Updates

1. Update the selected CLI in `internal/runtimesetup/subscription-lock.json`
   in the daemon. Review the version, platform URLs, digests, size limits,
   archive formats and executable paths for all six targets. Use the upstream
   platform package metadata for Codex (npm integrity), Claude Code (release
   manifest), or Antigravity (platform manifests). Verify downloads against
   the upstream checksums before accepting the change.
2. Change `internal/provider/native/version.go` only when the daemon requires
   new capabilities. Run `go test ./internal/runtimesetup ./internal/provider`
   from `apps/computer/local-daemon`. `TestSubscriptionLock` validates the
   complete platform matrix and minimum versions offline.
3. Ship the daemon with Linger. Compatible newer user binaries remain eligible.
   Kit releases and launcher pins are independent. Kit compatibility checks
   apply only to Pi, which still has a local-model harness fallback.

## Release Versioning

- A deployment ships the Computer built from its own commit inside the
  node-services image, and a Daemon upgrades whenever its bundle's
  `app-sha256` differs from the Agent's `target_release`. A Daemon
  change therefore needs no version bump to reach Computers.
- Bump `apps/computer/package.json` only when raising the version
  floor or when the Agent Service must tell a release that decodes a new
  optional `runner.welcome` field or a new Agent frame from one that rejects
  it (the Daemon decodes frames strictly and closes the connection on an
  unknown one), or when the Web must tell a release whose CLI has a new
  command from one that lacks it. The package version is the source for the
  bundled CLI and Go Daemon `ReleaseVersion`; it is used for display, the
  floor, those fields and frames, and those CLI commands, never to trigger or
  order upgrades.
- A Daemon can outlive its Agent Service release: a desktop upgrade replaces
  the Daemon while the installed services keep running until the owner
  updates them. A Daemon-to-Agent frame family added within protocol 2 is
  sent only when `runner.welcome`'s `service_features` names it.
- Before reporting a Daemon update as delivered, distinguish an image that
  carries the new build from an existing Computer that has actually upgraded
  (its active bundle's `app-sha256`).

## Verification

- During iteration, run the focused `@linger/computer` test. Before
  delivery, run `make check BASE=<target-branch>` from the repository root; it
  includes `check-computer`. Also run `make check-computer-release` for bundle
  source, package, shared Runtime, or generated Runner Gateway changes. Run `make check-scripts-heavy` only for installer,
  uninstaller, release generator, publish, or image paths;
  ordinary Computer tests, fixtures, documentation, and example configuration
  do not require the full installer lifecycle gate. CI splits
  `make check-computer-go` into lint/race and unit checks for daemon changes.
  `make check-desktop` builds the daemon with `build-daemon.mjs --all`.
  The Windows `teamhub-cli-windows` job builds and runs the TeamHub launcher.
  `check (computer-go-windows)` builds every daemon package for Windows and
  runs selected tests there, including `cmd/linger-teamhub-launcher`,
  `internal/localmodels`, `internal/process/sandbox`, and Windows sandboxed
  launch tests in `internal/provider` and `internal/provider/native`.
  Remaining packages such as `internal/uiruntime` get compile coverage only
  in that job.
  The rest of `check-computer` stays
  local. CI does not replace the
  corresponding local verification.
- When installer or lifecycle behavior changes, verify it under a temporary
  HOME (`make check-scripts-heavy`). Preserve install, safety-failure, rollback, and release
  integrity coverage unless an explicit equivalent replacement is documented.
- Go checks for `local-daemon/` must run from that module with focused tests,
  then through `make check-computer`.
