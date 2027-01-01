# Desktop (`apps/desktop`)

Electron client for private deployments. Main process hosts desktop modules, loads the Web SPA, enrolls the Computer, and runs the Go Local Computer daemon (`apps/computer/local-daemon`) as a child exiting with the app.

## Boundary & Common Commands

- **Ownership**: Business logic lives in main process or backend; daemon only runs Runner commands. Keep Electron imports out of unit-tested files (inject APIs). Brand artwork lives in `apps/assets/logo` (macOS tray: monochrome L + dot; others: full-color tile + badge).
- **Commands**:
  - `make check-desktop` (`build-daemon.mjs --all` needs Go); `make check-computer-go` (ZIP import suite vs real daemon parser: `pnpm --filter @linger/desktop test src/main/local-plugins.test.ts`).
  - `pnpm --filter @linger/desktop typecheck` | `build` (`LINGER_DESKTOP_DAEMON_TARGETS=...` or `node scripts/build-daemon.mjs --all`) | `electron:install` (`ELECTRON_MIRROR`) | `start` | `dev -- [options]`.
  - Packaging: `packaging/{mac,win,linux}/package.py`. Read [`desktop-release.md#packaging-details`](../../docs/desktop-release.md#packaging-details) before changing `build.mjs`, `packaging/`, `distribution/`, source package, or bundled binaries.
  - Headless: `--ozone-platform=headless --disable-gpu` skips tray/native menus (use Xvfb).

## Hard Constraints & Invariants

### Security, IPC, Config & Artifacts

- **Credentials & Logs**: Gateway token lives only in `<userData>/computer/credential.json` (`0600`) and `LINGER_COMPUTER_TOKEN`, never in `config.json` or logs. Never log cookies, credentials, channel bodies, keys, nonces, or proofs.
- **IPC Guards**: Verify sender origin == `serverUrl` + `zod` input; SPA cannot change `serverUrl`. `localModelsStorage`, `artifactFolders`, `artifactFiles`, `piRuntime.prewarm`, and `voiceWindow.showMainWindow` require main window `mainFrame`, reject renderer paths/URLs, enforce `realpath` containment + `@linger/service-kit/executable-artifact`, and open HTML via signed HTTP preview URLs (never `file://`).
- **Config & Shell**: Skip leading UTF-8 BOM in `<userData>/config.json`; only a missing file means a new computer (unreadable/malformed aborts startup before modules run and is never overwritten). `src/shell/*.html` has no network access, blocks `window.open`/navigation, uses message keys (`*.messages.ts` + `zh-CN.json`), and allows external links only in `SETUP_EXTERNAL_URLS`.
- **Plugins ZIP**: 16 MiB archive / 64 entries / 8 MiB file / 24 MiB expanded (Skills: 4 MiB / 16 MiB / 64 KiB `SKILL.md`), exact npm versions, `--ignore-scripts`, hoisted pnpm ignoring ancestor workspaces, `0600`/`0700` + Windows ACLs, 32-plugin cap, atomic same-FS staging rename, never delete manifestless folders; imports start disabled.

### Local Server, Setup, Auth & Proxies

- **Local Identity**: `proveLocalServer` queries TeamHub (`127.0.0.1:<source.ports.teamhub>`) with HMAC-SHA256 under `TEAMHUB_LOCAL_IDENTITY_KEY` (TeamHub env only, never `services.env`/`native.env`). Ready/login UI never exposes `local-account.json`; prefer passwordless `POST /v0/local/session`.
- **Floors & Preflight**: `MIN_MACOS` = 14.0. Windows preflight checks `windowsPrivateLocation` on install home + `<userData>/computer` before mutating; `renameRetrying` handles Defender locks; `tar.exe` falls back to pure-Node on `ENOENT` or non-ASCII paths.
- **Setup, Kit & Pi Prewarm**: Subscription is selected initially; only explicit Local Model selection/recheck triggers eligibility checks or Kit download; never move selection on probe completion. Local deployments need Kit `>= 0.2.10rc1` + native adapter + `engine-update-policy.json`; Subscription/BYOK never need/install a Kit. `#adoptRuntime` preserves verified `LINGER_LOCALMODELS_*` across Shell upgrades until new kit stages; persist `pendingKitRepairHome`. `BundledPiPrewarmer` (`--version`, sanitized env) runs <= 1x/session and only on explicit Local Model/BYOK/Pi intent (never startup, auto-advice, arrow keys, Subscription, Codex/Claude, remote, Voice).
- **Proxies**: Precedence: `process.env` -> login shell (`1.5 s`, `http(s)://` only) -> Chromium `session.resolveProxy` (`1.5 s`). Computer daemon uses per-daemon authenticated loopback relay (`LINGER_RUNTIME_HTTPS_PROXY`/`HTTP_PROXY`) unless `HTTPS_PROXY`/`ALL_PROXY` is set; failed lookups fail closed. Manual-redirect downloaders (`followHttps`, `DriverUpdater`) keep Node `fetch` (`net.fetch` rejects 3xx under `redirect: "manual"`).
- **Pruning & Enrollment**: Never prune a source folder in use (`foldersInUse`; delete nothing if process list fails) or with `.linger-keep`. Downgrades keep newer services (`source_newer_than_app`). Send `daemon_id` only when `/v0/me` advertises `local_computer_enrollment_daemon_id`.

### Lifecycle, Windows, Updates & iMessage

- **Quit vs Update**: Explicit Quit runs `WindowManager.prepareQuit()` -> `ReleaseOrchestrator.prepareShutdown()` -> `LocalServer.stopLocalModelsOnQuit()` -> `ModuleHost.stop("quit")` (`stop_managed_services: true` only on `"quit"`, not `"update"`; 8 s grace / 12 s timeout) -> `LocalServer.stopLocalServicesOnQuit()` (outside 5 s module timeout, 20 s wait) -> `updater.applyWaitingOnQuit()`. Updates and `--quit --keep-services` pass `reason = "update"` and keep services warm.
- **OS Quirks**: Never toggle `setAlwaysOnTop(false)` then `true` on voice windows (breaks Windows z-order). Linux hide-to-tray requires live D-Bus `IsStatusNotifierHostRegistered` (`linux-tray-probe.ts`). Windows `main()` chdirs from `installDir` to `<userData>` before modules start. Packaged macOS restarts via detached `lsregister -f` + `/usr/bin/open -n` (`macos-relaunch.ts`), not `app.relaunch()`.
- **V2 Updates**: In local-server mode `BundleUpdaterModule` is the single update decision source (`UpdaterModule` skips its background timer). `rollbackSafe: false` backend upgrades require `stopServices` -> `pg_dump` -> `upgrade-write-fence`; failed DB restore fails closed (blocks auto-recovery, keeps fence + `pending.json`). Pure `localmodels` updates auto-apply silently (`localmodels-denylist.json`) and never roll back `web`/`backend`.
- **iMessage & Migration**: Never load `imsg-bridge-helper.dylib` (needs SIP off); never probe Messages AppleScript while iMessage is off; self-chat unsupported; sends are at-most-once. Legacy `Simplex` -> `Linger` migration has no downgrade path.

## Detailed Architecture Reference

| Topic                                                                                                                     | Doc                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| LocalServer, setup UI, local models/BYOK/subscription, HMAC identity, proxy relay, port moves, recovery                   | [`local-server-and-setup.md`](../../docs/architecture/desktop/local-server-and-setup.md)               |
| OAuth, previews, tray, PowerGuard, config, plugins ZIP, diagnostics, Window/Voice, Shell/i18n, Pi prewarm, artifacts      | [`windows-ui-and-features.md`](../../docs/architecture/desktop/windows-ui-and-features.md)             |
| ComputerDaemon, macOS permissions/driver, iMessage, credentials, legacy migration, OS shortcuts, `--stop` & Quit          | [`daemon-imessage-and-lifecycle.md`](../../docs/architecture/desktop/daemon-imessage-and-lifecycle.md) |
| Shell updater, resumable downloads, staged store, quit apply, macOS relaunch, V2 modular updates & changelog              | [`updates-and-v2-bundles.md`](../../docs/architecture/desktop/updates-and-v2-bundles.md)               |
| Packaging (`package.py`, `build-daemon.mjs`, `stage-computer-tools.mjs`), full stack, `teamhub` CLI/WSL, env & Kit repair | [`dev-env-and-packaging.md`](../../docs/architecture/desktop/dev-env-and-packaging.md)                 |
