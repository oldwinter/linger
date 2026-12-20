---
name: linger-release
description: Plan and execute a unified Linger release (vX.Y.Z on oldwinter/linger, desktop-vX.Y.Z on simplexai-labs/linger), determine whether existing clients require a full Desktop Shell upgrade or take a 2+1 incremental hot-update, compute which 2+1 bundles rebuild, pick the next conflict-free patch version, and print exact release commands. Use before cutting any Linger release, when teammates ask how to upgrade or package main, or before updating docs/changelog/releases.json and pushing a release tag.
---

# Linger Release Decision & Execution

Run from the repository root (`oldwinter/linger`, with `pnpm install` completed). Always run the deterministic checker before recommending a release version or upgrade path—never guess from memory or commit titles alone.

## Quick Start

```bash
node .agents/skills/linger-release/scripts/check-release-plan.mjs
```

The fork uses `release.yml` and `vX.Y.Z`. Select upstream explicitly with `--repo simplexai-labs/linger` for `desktop-vX.Y.Z` and `desktop-release.yml`. For upstream version checks use `DESKTOP_TAG_PREFIX=desktop-v` with the shell script. Both repositories use `app-vX.Y.Z`. Without a prior channel manifest, auto requires the latest stable shell tag for the selected repository. If no reliable baseline exists, verify compatibility and supply `min_shell_version` explicitly.

Useful flags:

- `--since <tag>`: override the baseline release tag (defaults to the newest stable `v*` / `app-v*` tag reachable from git or GitHub Releases).
- `--ref <git-ref>`: evaluate a specific commit or branch instead of `HEAD`.
- `--channel <stable|beta|canary>`: target update channel (`stable` inspects `releases/latest`; `beta`/`canary` inspect `channel-<channel>`, default `stable`).
- `--version <X.Y.Z>`: validate a proposed version against all already-released `v*` / `desktop-v*`, `app-v*`, draft-release, and channel versions (fails fast on reuse or downgrade; does not treat pending `docs/changelog/releases.json` entries as already released).
- `--offline`: skip `gh` network queries and use local git tags + `docs/changelog/releases.json` only.
- `--json`: emit machine-readable JSON for automation.

## Unified Stable Release Architecture

Every public stable Linger release ships as **ONE unified `Latest` GitHub Release** (`desktop-v<X.Y.Z>` via `.github/workflows/desktop-release.yml`). Never publish standalone `app-v* [Pre-release]` releases for the `stable` channel.

Each unified `desktop-v<X.Y.Z>` release builds and publishes in parallel:

- **Full installers for new users & shell upgrades**: `Linger-<X.Y.Z>-macos-arm64.dmg`, `Linger-<X.Y.Z>-macos-arm64.app.tar.gz`, `Linger-<X.Y.Z>-windows-x64-setup.exe`, `Linger-<X.Y.Z>-windows-x64-portable.zip`, `Linger-<X.Y.Z>-linux-x64.tar.gz`, `manifest.json(.sig)`, `changelog.json`, and `SHA256SUMS.txt`.
- **2+1 incremental bundles for existing compatible clients**: changed `web-*.tar.zst`, `backend-*.tar.zst`, `node-native-deps-*.tar.zst`, `manifest-summary.json`, and signed Schema 3 `app-manifest.json(.sig)` (with embedded `shell.packages`).

Installed clients on `stable` read `releases/latest/download/app-manifest.json(.sig)` as their single decision source:

- If `shellVersion >= compat.minShellVersion`: the client automatically takes the lightweight 2+1 incremental hot-update and skips the full installer.
- If `shellVersion < compat.minShellVersion`: the client downloads the matching full shell package from `manifest.shell.packages` in one step.

## Decision Rules

### 1. Full Shell Upgrade (`minShellVersion = X.Y.Z`) vs 2+1 Hot-Update (inherited `minShellVersion`)

Both cases cut a unified stable tag (`v<X.Y.Z>` on `oldwinter/linger`, `desktop-v<X.Y.Z>` on `simplexai-labs/linger`). The checker determines whether `compat.minShellVersion` must bump to `<X.Y.Z>` (requiring existing clients to upgrade their Electron shell) or can inherit the previous `minShellVersion` (allowing existing clients to hot-update via 2+1 bundles):

`minShellVersion` **MUST** bump to `<X.Y.Z>` if **any** non-test, non-doc file changed since the previous `minShellVersion` touches the Electron shell, native packaging, bundled Computer Tools, bundled installer, or runtime base:

- `apps/desktop/src/**` (main process, window/tray, IPC, `setup.html`, `offline.html`, updaters)
- `apps/desktop/packaging/**` (macOS Swift helpers, NSIS installer, DMG, icons, entitlements)
- `apps/desktop/distribution/**` (PostgreSQL, LiveKit, voice tools, Node, Windows runtime pins — `localmodelsTool`-only diffs including `pythonRuntime` / `runtimeBaselines` inherit `minShellVersion` and deliver via 3+1 silent hot-swap once clients run a Phase 2+ Shell)
- `apps/desktop/resources/**`
- `apps/desktop/package.json` or `apps/desktop/build.mjs`
- Desktop shell build/staging scripts: `apps/desktop/scripts/build-steps.mjs`, `build-shell-seed-manifest.mjs`, `stage-bundled-localmodels-kit.mjs`, `stage-computer-tools.mjs`, `diagnostics-upload-url.mjs`, `teamhub.sh`
- Bundled Computer Tools & pinned Node: `apps/computer/tools/**`, `apps/computer/assets/cursor-themes/**`, `apps/computer/local-daemon/cmd/linger-pi-launcher/**`, `apps/computer/scripts/bundle-computer-tools.mjs`, `patches/playwright-core@*`, `scripts/computer-tool-bundle.mjs`, `scripts/local-computer-node-distributions.mjs`, `scripts/prepare-local-computer-release.mjs`
- Bundled installer, `@linger/local-installation`, and offline source skeleton: `apps/linger-installer/**`, `packages/local-installation/**` (except `packages/local-installation/src/v2-esm-resolve.mjs`, which ships in `backend`), `scripts/prepare-source-archive.mjs`, and its `SOURCE_SKELETON_FILES` (excluding the `apps/teamhub/go.mod` directory marker)
- `.node-version` (updates the bundled Node runtime inside the Desktop Shell)

If **none** of the above changed (changes are limited to `apps/web`, `apps/teamhub`, `apps/node-services`, `apps/voice-runtime`, `apps/computer/local-daemon` outside `linger-pi-launcher`, `apps/teamhub-cli`, `packages/document-*` / `packages/knowledge-format` / `packages/service-kit`, `packages/local-installation/src/v2-esm-resolve.mjs`, `contracts/*`, `skills/builtin`, `pnpm-lock.yaml`, docs, or tests):

- `desktop-release.yml` automatically inherits the previous `minShellVersion` (`min_shell_version=auto`), rebuilds only changed 2+1 bundles (`web`, `backend`, `node-native-deps`), inherits unchanged bundle URLs from `releases/latest`, and publishes both the fresh full installers and changed `.tar.zst` bundles into `desktop-v<X.Y.Z>`.

**First unified baseline note**: If the current `releases/latest` does not carry `app-manifest.json` yet (for example, cutting over from `0.2.4`), the first unified release (`v<X.Y.Z>` / `desktop-v<X.Y.Z>`) automatically builds all 3 baseline 2+1 bundles and sets `minShellVersion=<X.Y.Z>`.

### 2. Versioning Policy (Patch-First Global Monotonic SemVer)

Until the team explicitly cuts a milestone minor bump, every stable release (`vX.Y.Z` on `oldwinter/linger`, `desktop-vX.Y.Z` on `simplexai-labs/linger`) increments the **patch** digit (`Z`) in a single globally monotonic sequence:

1. **Global strict monotonicity, zero version reuse**: Never reuse any previously shipped `X.Y.Z` (including historical `app-v*` tags). Reusing a version fails `changelog.mjs` (`duplicate version entry`) and breaks client `compareVersions(target, current) <= 0` checks.
2. **Automatic `min_shell_version` with manual override**: `desktop-release.yml` resolves `min_shell_version=auto` deterministically via `scripts/ci/unified-release-plan.mjs`. Dispatch `desktop-release.yml` manually only when you need to override `min_shell_version`, `rollback_safe=false`, `rollout_percent < 100`, or `urgent=true`.
3. **Never tag or publish QA builds**: Private test builds must use `workflow_dispatch` on `desktop-release.yml` with `publish=false` (Artifacts only, no GitHub Release, no Git tag, no 2+1 bundle publish).

### 3. Safety Checks Before Publishing

- **P0 Agent Runtime Pre-flight Gate**: Both `.github/workflows/release.yml` and `.github/workflows/desktop-release.yml` enforce `preflight-p0-agent-runtime` (macOS Seatbelt OS sandbox matrix + cross-backend Room reply delivery E2E) automatically before `prepare` and packaging. Run it locally before cutting a release tag, and run the real-binary macOS smoke command on a workstation with local CLIs installed:

  ```bash
  # Deterministic CI/Release pre-flight gate (zero API keys)
  pnpm test:p0:agent-runtime

  # Optional local real-binary macOS Seatbelt smoke (zero API spend, zero writes to live Linger state)
  pnpm smoke:p0:release-local
  # Require all 4 local CLIs (claude, pi, agy, codex) to be installed and verified:
  pnpm smoke:p0:release-local -- --require-all
  ```

- **Database migrations**: If `apps/teamhub/migrations/**` changed, inspect the SQL. If any migration is irreversible (e.g. `DROP TABLE`, `DROP COLUMN`, destructive `ALTER`), trigger `desktop-release.yml` via `workflow_dispatch` with `publish=true` and `rollback_safe=false` so clients take a `pg_dump` backup before applying.
- **Changelog**: Stable releases require a matching bilingual (`zh` + `en`) entry at the top of `docs/changelog/releases.json` merged into `main` first:
  ```bash
  node scripts/ci/changelog.mjs validate --require-version <X.Y.Z>
  ```
  Do not mention internal file paths, PR numbers, env vars, or hardcoded restart instructions in user-facing copy.
- **Legacy `0.2.4` transition switch (`--sync-channel-stable`)**: For the 1-2 releases during cutover from pre-unified `0.2.4` clients (which still polled `releases/download/channel-stable/app-manifest.json`), append `--sync-channel-stable` to `scripts/ci/desktop-release.sh publish`. It refreshes the temporary `channel-stable` prerelease pointer _after_ `desktop-v<X.Y.Z>` exits draft so legacy clients never see 404s. Delete `channel-stable` once legacy clients have upgraded.

## Execution Recipes

### Path A: Unified Stable Release (`vX.Y.Z` / `desktop-vX.Y.Z`)

Standard push (`min_shell_version=auto`, `rollback_safe=true`, `rollout_percent=100`):

Use the selected repository and verified remote printed by the checker. Both the fetch URL and the push URL must resolve to that GitHub repository. If no remote matches, stop and verify the checkout. Never assume that `origin` is the release destination.

After merging the validated changelog into the selected repository's `main`, rerun the checker. Its standard command tags the freshly fetched `main` commit for that repository using the repository-specific prefix (`v<X.Y.Z>` on `oldwinter/linger`, `desktop-v<X.Y.Z>` on `simplexai-labs/linger`). If all three bundles are reusable and only bundle package manifests matched, skip the release.

```bash
# 1. Add <X.Y.Z> to docs/changelog/releases.json, validate, and merge to main
node scripts/ci/changelog.mjs validate --require-version <X.Y.Z>

# 2. Tag main on the verified remote and push (builds 3-OS full installers + 2+1 bundles in parallel)
git fetch --no-tags <remote> refs/heads/main
git tag <tag> FETCH_HEAD
git push <remote> refs/tags/<tag>

# 3. After Draft Release passes 3-OS smoke & upgrade verification, publish as latest
scripts/ci/desktop-release.sh publish <tag>
# Optional during legacy 0.2.4 cutover (1-2 releases):
# scripts/ci/desktop-release.sh publish <tag> --sync-channel-stable
```

For manual runs (when overriding `min_shell_version`, `rollback_safe=false`, `rollout_percent < 100`, or `urgent=true`), set `RELEASE_REPO` to the exact owner/name shown by the checker and verify the workflow target and inputs before dispatch:

```bash
gh workflow run desktop-release.yml --repo "${RELEASE_REPO:?}" --ref main \
  -f version=<X.Y.Z> \
  -f publish=true \
  -f min_shell_version=<auto|A.B.C> \
  -f rollback_safe=<true|false> \
  -f rollout_percent=<100|10> \
  -f urgent=<false|true>
```

### Path B: Prerelease 2+1 Channel Test (`beta` / `canary` Only)

`.github/workflows/app-release.yml` is strictly restricted to prerelease channels (`beta` and `canary`) via manual `workflow_dispatch`; stable versions are rejected:

```bash
gh workflow run app-release.yml --repo "${RELEASE_REPO:?}" --ref main \
  -f version=<X.Y.Z>-beta.1 \
  -f channel=beta \
  -f min_shell_version=<auto|A.B.C> \
  -f rollback_safe=<true|false> \
  -f rollout_percent=<100|10> \
  -f publish=<true|false>
```

### Path C: Private QA Test Build (No Release / No Tag)

```bash
gh workflow run desktop-release.yml --repo "${RELEASE_REPO:?}" --ref <branch-or-main> \
  -f version=<X.Y.Z>-v2test.1 \
  -f publish=false
```
