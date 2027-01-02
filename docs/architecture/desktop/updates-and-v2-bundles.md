# Desktop Shell Updates & V2 Modular Incremental Updates Reference

> Extracted verbatim from `apps/desktop/AGENTS.md`. Covers `updater.ts`, `update-download.ts`, `staged-update-store.ts`, `quit-update-apply.ts`, `working-directory.ts`, `macos-relaunch.ts`, and V2 modular updates (`BundleStoreModule`, `BundleUpdaterModule`, `ReleaseOrchestratorModule`, `HealthWatchdogModule`, `ChangelogClient`).

## Shell Updater, Download Resume, Staging & Quit Apply

- `src/main/updater.ts` and `src/main/update-download.ts`: `UpdaterModule` defers startup leftover cleanup
  (`.Linger-old-*` and stale `.Linger-update-*` in `downloadDirectory` as well
  as legacy entries beside the macOS app bundle or Windows `installDir`, plus
  stale downloads and update helper copies, while preserving active downloads
  and any staged update)
  until 5 s after `local-server.busy` clears (pausing while busy, with a 60 s
  fallback when no busy event arrives), runs it at most once via a memoized
  promise, and flushes or coalesces onto any in-flight cleanup before
  downloading in `check()`. Shell package downloads (`downloadUpdatePackage` in
  `update-download.ts`) stream into a SHA-256-keyed
  `<file>.<sha16>.part` file, report throttled live byte progress
  (`downloadProgress()` + `update.progress` -> `DesktopUpdateState.progress`
  with `scope: "shell"`), abort in-flight HTTP requests and stream reads cleanly
  on `stop()` or `install()` takeover while keeping valid `.part` progress,
  automatically resume interrupted or prematurely truncated transfers
  (`ERR_NETWORK_CHANGED`, dropped sockets, capped `206` sub-ranges, or
  `408/429/5xx`) via HTTP `Range` (+ strong-`ETag` `If-Range`) across bounded
  retries and manual `Retry` checks, preserve valid `.part` progress across
  non-corrupt `401`/`403`/`404` failures, fall back cleanly to a full overwrite
  on `200`/`416` or invalid `Content-Range`, and verify the complete file size
  and SHA-256 before promoting `.part` to `<file>` via `renameRetrying`. While an update is already staged (`ready`),
  `check()` still re-checks the signed feed (coalesced on a single in-flight
  promise), keeps `ready` intact across transient fetch/checksum/404 errors
  with exponential backoff retries (`#consecutiveCheckFailures > 0`), drops to
  `checking` immediately before re-staging if the staged artifact vanished from
  disk, stages strictly newer releases alongside the prior stage
  (disambiguating colliding unversioned `windows-setup` filenames with
  `${version}-`), atomically swaps and deletes the superseded stage once
  `prepareUpdate` completes, and aborts in-flight `prepareUpdate` while
  discarding the newer stage if `install()` enters `waiting`/`installing`
  first. Scheduled background checks in both `UpdaterModule` and
  `BundleUpdaterModule` stay silent on check/download failures (logging with
  deduplication and backing off via `#consecutiveCheckFailures` /
  `#consecutiveFailures` while preserving the last known state instead of
  surfacing red orb/sheet/tray errors), while manual `check()` calls (including
  a manual call coalescing onto an in-flight background check) and `install()`
  failures attach `phase` (`"check"` | `"install"`) and `errorCode`
  (`"network"` | `"server"` | `"unknown"`) so the UI and tray render distinct,
  friendly localized messages without exposing raw `net::ERR_*` or HTTP status
  strings. On installed Windows builds (`windows-setup` with
  `installDir`), when the signed manifest includes `win32-x64-archive`
  (`archivePackageFor`, pointing to `Linger-<ver>-windows-x64-portable.zip`
  while keeping `win32-x64` at `setup.exe` for older clients), it downloads and
  verifies the zip, extracts it in the background with `unpackArchive`
  (stripping the zip's top-level `Linger` folder) into
  `<parent>\.Linger-update-<ver>\Linger`, removes the
  zip, and runs `prepareUpdate` before announcing `ready`; on install it copies
  `resources\computer\linger-computer-daemon.exe` and a 0600 JSON apply config
  into `downloadDirectory` (outside both `installDir` and `stagedDir`, writing
  helper logs to `logDirectory` / `<userData>/logs` so diagnostics retain them
  across restarts), spawns `apply-windows-update` detached with
  `downloadDirectory` as its cwd (retrying transient
  `EBUSY`/`EPERM`/`EACCES` Defender locks), and calls `quit()` while leaving
  warm local services running. When `win32-x64-archive` or `installDir` is
  absent, it falls back cleanly to downloading and running `setup.exe`
  (`/update /relaunch`).
  Windows versioned layout helpers (`src/main/windows-install-layout.ts`) and
  post-boot verified startup GC (`src/main/windows-versioned-gc.ts`,
  `src/main/windows-versioned-gc-state.ts`, `src/main/windows-startup-verdict.ts`)
  detect both legacy flat (`<installDir>\LingerX.exe` beside
  `Uninstall LingerX.exe`) and versioned
  (`<installDir>\app-<version>\LingerX.exe`) NSIS installs via
  `parseWindowsInstallLayout`, keep Start Menu shortcuts (`start-menu-shortcut.ts`),
  relaunch targets, and Windows "Open at login" (`createDesktopLoginItemAdapter`)
  pinned to the stable outer `<installDir>\LingerX.exe` thin launcher, and ONLY
  after positive startup health verification (`DesktopStartupHealthTracker`)
  directly compare outer `<installDir>\LingerX.exe` SHA-256 against
  `<activeVersionDir>\resources\launcher\LingerX.exe`, sync
  `bin\linger-cli.exe` and `bin\{linger,lingerx}.cmd` with reparse containment,
  record verified-healthy predecessors in `healthy-versions.json` (retaining
  both recovery-protected failed directories and the last verified-healthy
  rollback predecessor), sweep only confirmed managed `app-*` directories and
  explicitly allowlisted legacy flat files (never unknown user files), and
  preserve `Uninstall LingerX.exe` + legacy uninstaller compat markers.
  Staged shell update persistence and startup recovery live in
  `src/main/staged-update-store.ts` (with two-layer Windows staged digest
  helpers in `src/main/windows-staged-digest.ts` and post-exit Windows apply
  failure receipt recovery in `src/main/windows-apply-recovery.ts`): once a
  shell package is verified, extracted, and prepared, `UpdaterModule`
  atomically persists schema-1 metadata (`mode`, `version`, `path`, target
  bundle/installDir, `pkg` digest/size, and optional Windows `archivePath`,
  `treeSha256`, `criticalSha256`, `helperSha256` computed in bounded parallel
  during background extraction) to `<userData>/updates/staged-update.json`
  while keeping the signed archive retained until `apply-windows-update`
  succeeds. On startup, `consumeWindowsApplyFailureReceipt` consumes any
  `update-apply-result.json` receipt, surfaces structured `errorCode`
  (`"locked"` | `"disk_full"` | `"permission"` | `"unknown"`), `lockingApps`,
  and `failedVersion` to `DesktopUpdateSheet`, protects any rollback-failed
  `app-*` directory from startup GC, and retains the confined signed archive so
  Try Again authenticates and re-extracts it through `#applyResolvedPackage`
  with 0 bytes re-downloaded; `UpdaterModule.clearFailure({ force,
clearRetainedStage })`, `handleCompatibleManifestShellState()` (called from
  `BundleUpdater.onCompatibleManifest`), and `mergeDesktopUpdateState()`
  (including custom V2 feeds with `bundleLastCheckSucceeded: true`) share
  `isSuppressibleShellUpdateFailure()` so non-transient `phase: "install"`
  failures stay visible across 60s background polls, manual Try Again
  (`IPC.updateCheck`) routes retained Shell retries through `manifest.shell`
  (or legacy `manifest.json` when `manifest.shell` is absent) with 0 bytes
  re-downloaded, and `#retainedFailedWindowsStage` is only discarded on
  successful Shell apply or `release.committed` (never by generic
  `clearFailure({ force: true })` on a rolled-back/compatible feed). Before spawning the detached
  Windows apply helper, `UpdaterModule` runs a sub-second critical-files
  preflight (`computeWindowsStagedCriticalSha256` on `<= 5` boot/helper files)
  and authenticates the copied helper binary (`computeWindowsFileSha256 ===
helperSha256`), then delegates full parallel tree verification
  (`ComputeStagedTreeSHA256`) to the authenticated Go helper immediately before
  promotion. On startup,
  `UpdaterModule.start()` restores valid stages back to `ready` after strict
  regular-file, version (`> current`), path-confinement, exact
  `.Linger-update-<version>` wrapper, and on-disk integrity checks (non-empty
  non-symlink app bundle, `verifyStagedWindowsApp`, or streaming SHA-256 for
  `windows-setup`), discarding obsolete/invalid metadata cleanly; `#cleanup()`
  protects both the active staged directory and `staged-update.json`, and
  `check()` / `applyVerifiedShell()` reuse same-version/same-digest stages
  with zero bytes downloaded (discarding and re-downloading only if the signed
  manifest changes digest). After spawning the detached Windows archive helper
  or `setup.exe`, `staged-update.json` intentionally stays on disk: if the
  external apply succeeds, the upgraded version discards the obsolete metadata
  on next launch; if the external helper fails or rolls back after exit, the
  previous version recovers the intact staged folder back into `ready` without
  re-downloading.
  Quit-time `waiting` shell update orchestration, unified interactive quit
  confirmation (`createQuitConfirmationCoordinator`), and localized
  quit-and-update confirmation copy live in `src/main/quit-update-apply.ts`
  (`dialogs.messages.ts` and `zh-CN.json`): both UI quit entry points (Tray
  Quit, window close without tray) and OS-level `before-quit` triggers
  (macOS `Cmd+Q`, Application Menu Quit, Dock Quit) route through the same
  confirmation gate whenever tasks are busy, a V2 update is transitioning, or a
  `waiting` shell update will apply on quit (deferring the modal alert off the
  synchronous `before-quit` turn so AppKit processes `event.preventDefault()`
  first, while programmatic quits — `--quit`, `--quit --keep-services`,
  `requestRestart()`, `requestUpdateQuit()` — and confirmed quits bypass via
  `AppLifecycle.shouldBypassQuitConfirmation()` / `confirmQuit()`). Once
  confirmed (or when non-interactive), explicit quit (`before-quit` with
  `stopReason === "quit"`, excluding `--quit --keep-services` and
  restart/update flows) calls `updater.prepareQuit()` synchronously to detach
  `runtime.activity` listeners (and `AppLifecycle.requestRestart()` ignores
  late restart requests once quitting or confirmed), waits for local models,
  daemon tasks, and local services to stop, and calls
  `updater.applyWaitingOnQuit({ relaunch })` to complete the swap (macOS `.app`
  bundle swap in-process, or Windows archive
  detached helper with `relaunch: false` unless reopened mid-quit). Swap
  failures log `update.quit_apply_failed` and preserve valid staged artifacts
  for next-launch recovery without blocking app exit; non-`waiting` (`ready`)
  updates and legacy `windows-setup` installers stay persisted on disk without
  applying or popping a GUI wizard on quit.
  Windows refuses to rename a directory that is any process's cwd, so on
  Windows `main()` also moves the main process's cwd from `installDir` to
  `<userData>` (`working-directory.ts`) before any module starts, so the
  children modules spawn (some outlive the app) inherit it. Chromium's helper
  processes (GPU, network service) start before `app.whenReady()` and keep
  `installDir`, but exit with the main process within the swap helper's
  rename retry window. A failure logs `app.chdir_failed` and startup
  continues.
  On packaged macOS builds (`app-bundle`), updates verify write access to the
  bundle's parent directory before downloading, unpack `.Linger-update-<ver>`
  and move replaced `.Linger-old-<timestamp>` bundles inside `downloadDirectory`
  (`<userData>/updates`) when it shares a volume with the installed `.app`
  bundle so `/Applications` stays clean (falling back to a same-directory
  `.Linger-old-<timestamp>` backup when `Linger.app` itself is not user-writable,
  falling back to staging and swapping beside the bundle on cross-volume mounts,
  and restoring the replaced bundle if the second rename fails), and update and
  permission restarts use a
  detached LaunchServices helper (`src/main/macos-relaunch.ts`) instead of
  `app.relaunch()`: after `host.stop("update")`, the helper waits for the
  outgoing PID to exit, runs `lsregister -f` on the `.app` bundle, and launches
  it via `/usr/bin/open -n` (falling back to `app.relaunch()` only if spawning
  the helper fails), so macOS assigns a fresh LaunchServices/TCC identity to the
  replaced bundle.

## V2 Modular Incremental Updates

- Desktop supports V2 modular split-bundle updates (`web` + `backend` + shared
  `node-native-deps`, plus optional externally hosted `localmodels` and
  `localmodels-python` entries derived from `apps/desktop/distribution/*.json`
  and recorded in `seed-manifest.json` / `LocalReleaseDescriptor.modules`)
  alongside full Shell updates, managed by
  `BundleStoreModule` (`bundle-store.ts`), `BundleUpdaterModule`
  (`bundle-updater.ts`), `ReleaseOrchestratorModule` (`release-orchestrator.ts`),
  and `HealthWatchdogModule` (`health-watchdog.ts`).
- `BundleStoreModule` owns `<LINGER_HOME>/{state,releases,store,infra,downloads}`:
  content-addressed extraction via `extractArchiveFallback` (streaming zstd+tar
  with path-traversal and symlink/hardlink escape checks) and `renameRetrying`,
  crash-safe pointers (`current.json`, `pending.json`, `previous.json`,
  `denylist.json`), shell-baseline cold-start seeding (`ensureSeeded`), and
  reference-counted GC. On startup, `BundleStore.start()` preserves both
  `state/pending.json` and `state/upgrade-write-fence` whenever a valid pending
  pointer exists; `ReleaseOrchestrator.recoverInterruptedPending()` runs via
  `LocalServer.beforeResume` before local services resume to stop fenced
  services, ensure private PostgreSQL is running (`LocalServer.startDatabase()`
  via `--start-database`) without starting application services, run atomic DB
  restore if `dbBackupFile` was recorded, denylist the interrupted release,
  restart `current`, clear the fence, and delete `pending.json`.
- `BundleUpdaterModule` polls signed Schema 3 `app-manifest.json` feeds (via
  `configuredUpdateFeedUrl` in `config.ts`; on GitHub Releases, `stable` maps
  to `releases/latest/download/` while `beta`/`canary` keep
  `releases/download/channel-<channel>/` in `update-manifest.ts`) with bounded
  request/idle timeouts and `stop()` cancellation (capturing `generation` and
  `stopSignal` before initial awaits and threading `stopSignal` through
  manifest/mirror/artifact fetches), enforcing rollout buckets, anti-downgrade,
  denylist, and `minShellVersion` / `compatIndex` gates. In local-server mode,
  `BundleUpdaterModule` (`shouldManageUpdates()`) is the single update decision
  source: `UpdaterModule` skips its independent background `manifest.json`
  timer (`isManagedByBundleUpdater`) so compatible installs take only 2+1
  hot-updates; when `shellVersion < minShellVersion` (and no `compatIndex`
  fallback applies), `onShellUpgradeRequired` delegates to
  `UpdaterModule.applyVerifiedShell(manifest.shell)` (deriving the download
  page URL from the shell package's release tag) or `UpdaterModule.check()`,
  and 404 on `stable` falls back via `onManifestMissing` to
  `UpdaterModule.check()` (holding `checking` across both delegated callbacks so
  manual checks never flash transient `idle` or premature `download-shell`, and
  surfacing delegated check failures back for 5-minute retry backoff).
  `update-state.ts` merges Shell (including `failed`), BundleUpdater (`staged`
  bridged as `checking` during async `onBundleStaged` handoff and
  `shell-required` included), and Orchestrator states once and routes both
  `checkDesktopUpdates()` and `installDesktopUpdate()` for `DesktopIpcModule`
  and `TrayModule` (opening the Shell release page when `shell-required` is
  active without a staged Shell installer). `about-panel.ts`
  syncs macOS `app.setAboutPanelOptions()` with the active effective app
  version on cold start, `release.committed`, and `release.rolled_back`.
- `ReleaseOrchestratorModule` serializes `applyStaged()` with a synchronous
  in-flight guard (deferring any newer `bundle.staged` version that arrives
  during `applyStaged()` and replaying `onBundleStaged()` once the transition
  settles), cancels any active post-commit `HealthWatchdog` observation
  window on entering `"applying"`, records a one-time `completedUpdate` notice
  across the post-commit renderer reload (exposed via `IPC.updateInfo`,
  filtered/cleared via `IPC.updateMarkChangelogSeen`, and cleared on rollback),
  supports 3+1 dual-track localmodels hot-swapping (`BundleUpdaterModule`
  stages changed `localmodels` / `localmodels-python` `.tgz` archives with
  zero-upload HTTPS headers/redirects and persists signed `app-manifest.json(.sig)`
  snapshots; pure `localmodels` releases auto-apply silently via
  `ComputerDaemonModule.applyUnifiedLocalmodels` with zero overlay and zero
  service restarts, while combined `web`/`backend` + `localmodels` updates apply
  `localmodels` after `web`/`backend` commits in an isolated failure domain backed
  by `state/localmodels-denylist.json` so a `localmodels` failure never rolls back
  `web`/`backend`),
  treats `node-native-deps`-only updates as
  backend restarts, suspends `LocalServer` auto-recovery during
  transitions/rollbacks (`LocalServer.suspendRecovery()` also awaits bounded
  completion of any in-flight `#activeResume`/`#activeReconcile` child before
  yielding), guards `rollbackSafe: false` backend upgrades with
  `stopServices` -> `pg_dump` (`v2-db-backup.ts`) -> `upgrade-write-fence`,
  switches services via `LocalServer.switchRelease(release.appVersion)` so
  process leases carry `release.appVersion`, and verifies probes
  (`buildV2HealthProbes`, including `verifyServiceProcess` and
  `LocalServer.verifyLocalIdentity()` HMAC proof). During explicit Quit,
  `quit()` prompts if `isTransitioning()` is true, and `before-quit` awaits
  `ReleaseOrchestrator.prepareShutdown()` before `ModuleHost.stop()` and
  `LocalServer.stopLocalServicesOnQuit()`: active `waitForHealthy`/backup steps
  abort via a shutdown `AbortSignal` without rolling back or denylisting healthy
  releases (`rollbackSafe: true` clears `pending.json`; `rollbackSafe: false`
  marks `abortedByShutdown: true` on `pending.json` so next startup restores the
  DB without denylisting), while an already-running `restoreDatabase` finishes
  before PostgreSQL stops. Pre-commit rollback validates
  the backup first via `pg_restore --list`, then streams schema reset +
  `pg_restore --no-owner --no-privileges --file -` into one atomic
  `psql --single-transaction --set=ON_ERROR_STOP=1 --no-psqlrc` transaction
  (under `LC_MESSAGES=C`, unpiping and terminating `psql` before closing stdin
  on any `pg_restore` failure so schemas are never dropped on restore errors).
  When `dbRestoreFailed && !rollbackSafe`, rollback fails closed: it skips
  restarting older services, preserves `upgrade-write-fence` and `pending.json`
  on disk, invokes `onManualRecoveryBlocked` (`LocalServer.blockForManualRecovery`,
  blocking watch/unreachable/retry auto-resume and showing `showStartFailed`)
  while `suspendAutoRecovery` is still held, and rejects `beforeResume()` on
  startup recovery. Rollback outcomes and failed service log tails are recorded
  in `state/rollback-history.jsonl` (`v2-rollback-history.ts`). Post-commit
  observation runs periodic health probes (recording each failed probe name
  individually per poll) and consumes `computer.failed` /
  `local-server.unreachable` via `HealthWatchdogModule.recordCrash()`.
- `ChangelogClient` (`src/main/changelog.ts`) reads structured bilingual
  `changelog.json` feeds (`changelogFeedUrls` and `isAllowedUpdateFeedUrl` in
  `update-manifest.ts`, sharing `allowLoopbackUpdateFeed` from `config.ts`)
  over the proxy-aware `outboundFetch` with bounded response reads (512 KiB
  cap) and post-redirect scheme validation, caches to
  `<userData>/changelog-cache.json`, and falls back offline to whichever of the
  disk cache or build-time `__BUNDLED_CHANGELOG__` snapshot
  (`scripts/build-steps.mjs`, built from `docs/changelog/releases.json`) holds
  the newer release. `DesktopIpcModule` exposes
  `window.lingerDesktop.update.getChangelog()` and `markChangelogSeen(version)`
  and persists `lastSeenChangelogVersion` in `config.json` (returned on
  `update.getInfo()`).
