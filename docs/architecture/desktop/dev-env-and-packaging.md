# Desktop Development Environment, Local Stack & Packaging Reference

> Extracted verbatim from `apps/desktop/AGENTS.md`. Covers build/packaging commands, daemon & computer-tools staging scripts, local full stack & `teamhub` launchers, and `LINGER_*` environment variables / localmodels kit repair rules.

## Common Commands

- `make check-desktop` runs the Desktop checks without Go. `make check-computer-go`
  runs the ZIP import suite against the real daemon parser. To run just that suite
  use `pnpm --filter @linger/desktop test src/main/local-plugins.test.ts` with Go installed.
- `pnpm --filter @linger/desktop typecheck`: typecheck the app.
- `pnpm --filter @linger/desktop build`: bundle `dist/` with esbuild and
  build the Go daemon for this machine into `dist/computer/<platform>-<arch>/`
  (needs Go). `LINGER_DESKTOP_DAEMON_TARGETS=darwin-arm64,darwin-x64` (or
  `win32-x64`) builds the targets a package needs;
  `node scripts/build-daemon.mjs --all` builds every shipped target.
- `pnpm --filter @linger/desktop electron:install`: download the Electron
  binary; pnpm does not run its install script. Set `ELECTRON_MIRROR` when the
  default host is unreachable.
- `pnpm --filter @linger/desktop start`: build and run from source.
- `pnpm --filter @linger/desktop dev -- [options]`: watch desktop main/preload,
  installer, `teamhub-cli`, and Go daemon sources, rebuild incrementally, and
  auto-restart Electron in an isolated `.linger-runtime/desktop-dev/<profile>`
  directory (`--server http://127.0.0.1:3000` for Web HMR, `--quick-install`
  for local checkout installation, `--localmodels <llm-inference-lab-dir>` for
  live Python edits without restarts, `--debug simulate|tiny`, `--reset`,
  `--skip-daemon`, `--no-watch`, `--dry-run`).
- `python3 packaging/mac/package.py [--arch arm64|x64]`: build
  `out/Linger-<version>-<arch>.dmg` for Apple silicon and Intel on Linux
  after `node build.mjs` with the darwin daemon targets. The daemon is signed
  with the app. Needs the `dmgtool` image from
  `packaging/mac/Dockerfile` and `rcodesign` (ad-hoc signature). Add
  `--developer-id P12 --developer-id-password FILE` for a Developer ID
  signature with the hardened runtime, and `--notary-key JSON` to notarize and
  staple `Linger.app` (`Contents/CodeResources`) before building the DMG, then
  sign, notarize, and staple the DMG in a second Apple submission (with
  `--update-archive`, `.app.tar.gz` creation overlaps DMG packaging); see the
  script's docstring. Notarizing needs the bundled macOS
  archives Developer ID signed first: the Sign macOS native archives workflow
  runs `packaging/mac/sign_native_archives.py` with the release secrets (see
  [Bundled archives](../../desktop-release.md#bundled-archives)).
- `python3 packaging/win/package.py`: build
  `out/Linger-<version>-x64-setup.exe` (per-user NSIS installer) and
  `out/Linger-<version>-x64.zip` on Linux after `node build.mjs` with the
  `win32-x64` daemon target. Interactive runs show a 1-step confirmation
  `MUI_PAGE_WELCOME` page (auto-detecting fresh install, upgrade including
  legacy `Simplex`, and same-version reinstall; showing read-only `$INSTDIR`,
  Install/Update/Reinstall primary verbs, 24-bit Linger sidebar/header bitmaps
  with `AspectFitHeight` scaling, and English / `src/i18n/locales/win-installer-zh-CN.nsh`
  bilingual `LangString`s), which `SkipWhenUpdating` skips on `/update /relaunch`
  and NSIS skips on `/S`. Needs the
  `wintool` image from `packaging/win/Dockerfile`. Neither is
  Authenticode-signed. Installed Windows builds prefer the signed
  `win32-x64-archive` portable zip for background pre-staged self-updates (via
  `apply-windows-update`) and fall back to running the `win32-x64` setup
  program with `/update /relaunch` (a progress page only; Retry/Cancel prompts
  stay visible); a standalone portable folder only links to the release page.
- `python3 packaging/linux/package.py`: build
  `out/Linger-<version>-linux-x64.tar.gz` (one folder with the `linger`
  executable) after `node build.mjs` with the `linux-x64` daemon target.

## Build & Tool Staging Scripts

- `scripts/build-daemon.mjs`: cross-compiles the daemon, stamped with the
  `apps/computer` release the Gateway checks, the Windows Desktop TeamHub CLI
  launcher (`cmd/linger-teamhub-launcher`) to `dist/teamhub-cli/teamhub.exe`,
  the zero-lock Windows outer thin launcher (`cmd/linger-win-launcher`) to
  `dist/computer/win32-x64/linger-win-launcher.exe`, and the console-subsystem
  CLI shim (`cmd/linger-cli-shim`) to `dist/computer/win32-x64/linger-cli-shim.exe`.
  `make check-desktop` runs `build-daemon.mjs --all` and requires Go. The
  Desktop unit test checks the Windows launcher build arguments with a stub
  process. Windows CI builds and runs the launcher in `teamhub-cli-windows`.
  `packaging/win/package.py` stamps `linger.ico` + `VersionInfo` onto the thin
  launcher via `packaging/win/resources.mjs`, bundles `resources/launcher/LingerX.exe`
  and `resources/launcher/linger-cli.exe` in portable zips (verified by
  `verify_win_launcher_archive`), and `packaging/win/installer.nsi` +
  `packaging/win/versioned-layout.nsh` install payloads into
  `$INSTDIR\app-${VERSION}` (or an unused sibling `app-${VERSION}-<FileTime>`
  on same-version reinstall), write `$INSTDIR\current.json` + outer thin
  launcher `$INSTDIR\LingerX.exe` + `bin\{linger-cli.exe,linger.cmd,lingerx.cmd}`
  (with non-fatal post-commit CLI warning on failure) + legacy uninstaller
  compat markers, resolve `$INSTDIR\current.json`, and probe all existing
  `app-*` and flat locks before stop/close.
- `scripts/stage-computer-tools.mjs`: stages the browser and computer-control
  tools (with `@earendil-works/pi-coding-agent`'s `createMcpExtension` bundled
  beside `jiti`, `@playwright/mcp`, `quickjs-wasi`, and Cua drivers) and their
  Node.js for each daemon target into `dist/computer-tools/<target>/` with the
  root `scripts/computer-tool-bundle.mjs`; `packaging/computer_tools.py` puts
  them in `resources/cli/` and `resources/runtime/` and checks every package
  for them (see [Computer Tools](../../desktop-release.md#computer-tools)).
  On Windows, `packaging/win/package.py` also stages a pinned portable PowerShell
  7 LTS runtime (`PowerShell-7.6.10-win-x64.zip`, verified by SHA-256 and
  reused from `~/.cache/linger-desktop` or `PWSH_MIRROR`) into
  `resources/runtime/pwsh/` and a pinned PortableGit runtime
  (`PortableGit-2.56.0.4-64-bit.7z.exe`, verified by SHA-256 and reused from
  `~/.cache/linger-desktop` or `GIT_BASH_MIRROR`, with GUI/doc files pruned)
  into `resources/runtime/git-bash/`; the Daemon appends those directories to
  the end of Windows Runtime `PATH` (and sets `MSYS_NO_PATHCONV=1`) so Agents
  resolve `pwsh.exe` and `bash.exe` without overriding user installs or system
  DLLs.
  `scripts/build-native-runtime.mjs` pins that shared `resources/runtime/bin/node(.exe)`
  digest in `manifest.json` (`node.shared: true`) instead of duplicating Node.js
  inside `dist/installer/native/runtime-<target>/`, and `packaging/mac/package.py`
  refreshes the digest after signing.

## Local Full Stack

1. In the repository root, start everything with `pnpm dev` against your
   PostgreSQL (the Web dev server on `http://127.0.0.1:3000`, TeamHub, the
   Agent Service and the rest), or with `docker compose up --build`.
2. Install the DMG from `packaging/mac/package.py` (or run
   `pnpm --filter @linger/desktop start`) and enter
   `http://127.0.0.1:3000` as the server address during setup. That is the
   only value the user enters; enrollment returns the rest.
3. With the default local configuration the computer connects to the Agent
   Service at `ws://127.0.0.1:4319/v1/runner-gateway` and the bundled teamhub
   CLI talks to `TEAMHUB_BASE_URL`. When these services are not reachable from
   the computer at those addresses (another host, a tunnel), set
   `AGENT_RUNNER_PUBLIC_GATEWAY_URL` and `TEAMHUB_CLI_BASE_URL` to origins the
   computer can reach.
4. The computer needs Codex or Claude Code installed and signed in; the
   daemon finds them through the login shell PATH (`src/main/shell-env.ts`
   probes `-ilc` and `-lc` concurrently, returns as soon as `-ilc` succeeds with
   a valid `PATH` while cleaning up `-lc`'s `fnm_multishells` probe symlink in
   the background, and falls back to `-lc` when `-ilc` fails). On Windows, the teamhub CLI
   runs through the native `dist/teamhub-cli/teamhub.exe` launcher (preferring
   `resources/runtime/bin/node.exe`, then `Linger.exe` with
   `ELECTRON_RUN_AS_NODE=1`, then `LINGER_NODE` or `node` on PATH from source)
   so arguments pass directly without `cmd.exe`. On macOS, Linux, Git Bash, and
   WSL, the POSIX `teamhub` launcher (`scripts/teamhub.sh`) runs it on the
   app's own Node (`ELECTRON_RUN_AS_NODE`) in packaged builds and on
   `LINGER_NODE` or `node` in PATH from source, using `wslpath` and `WSLENV`
   when WSL starts the Windows executable so the script path,
   `ELECTRON_RUN_AS_NODE`, `WSL_DISTRO_NAME`, and any non-empty `TEAMHUB_CONFIG`
   (translated from a Linux path with `wslpath -w`) and `TEAMHUB_PROFILE` reach
   that process correctly.
   The CLI translates absolute Linux paths for local attachments, input files
   and Document file outputs using the invoking WSL distribution. Message text
   and remote paths stay unchanged. The same local file checks apply to the
   translated path.

## Source Package and Release

Read [Packaging Details](../../desktop-release.md#packaging-details) before
changing `build.mjs`, `packaging/`, `distribution/`, the source package, or the
bundled native PostgreSQL, voice tools, TeamHub, or services, and before
building a package.

## Development Environment

- `LINGER_SERVER_URL`: initial server origin.
- `LINGER_CHECKOUT`: a linger checkout that local installs use instead of
  the source package; the setup page does not show it. Keys come from the
  instance's `user.env` there too: the checkout's `.env` is not read.
- `LINGER_DESKTOP_USER_DATA`: separate user data directory.
- `LINGER_LOCAL_SPEECH`: `on` (default) shows and runs local speech; the
  installer passes it to the services. Set `LINGER_LOCAL_SPEECH=off` in the
  app's environment to hide and disable local speech (for example
  `LINGER_LOCAL_SPEECH=off /Applications/Linger.app/Contents/MacOS/Linger`).
- `LINGER_COMPUTER_DAEMON`: daemon executable to run instead of the bundled
  one (`resources/computer/` when packaged, `dist/computer/` from source).
- `LINGER_BRIDGE_STATE_DIR`: where an older version's bridge kept its state,
  for the one-time migration.
- `LINGER_CODEX_PATH`, `LINGER_CLAUDE_PATH`, `LINGER_PI_PATH`, and
  `LINGER_ANTIGRAVITY_PATH`: absolute
  runtime paths for the daemon config. Other `LINGER_*` and `ELECTRON_*`
  variables do not reach the daemon. The config's
  `runtimeEnvironment` (the local server's runtime: these paths plus
  `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`) replaces them,
  names compared case-insensitively for Windows. Its four
  `LINGER_LOCALMODELS_*` paths become the daemon config's `local_models`
  section, which the daemon's model library runs. Every `--resume` reports
  the runtime again; a change updates `runtimeEnvironment` and restarts the
  daemon once its tasks end (`computer.runtime`), so an install from before
  the daemon knew the tool gains it. Managed local setup and fast resume
  wait for a usable Kit before Ready. A persisted source takes precedence over
  the original setup choice. Subscription and BYOK need no local Kit or Python
  for discovery, activation or resume. These sources never trigger a new Kit
  installation. Desktop offers the onboarding package over stdio
  (`localmodels.prepare.v1`) only when the Daemon shares its model state
  directory. A separately enrolled Computer uses its own signed installer
  without changing the model state directory or the saved source.
  Include an independently installed local library or speech Kit
  in Desktop update planning and online background repair, even when the active
  chat source is remote. Persist `pendingKitRepairHome` in Desktop settings when
  retiring stale paths so an interrupted repair survives restart. Only that home
  remains eligible until a verified replacement is adopted or setup is reset.
  Offline resume preserves working library paths
  without downloading a replacement for a remote chat source. Subscription repairs must use and retain the same
  instance account profile as discovery. Local deployments require Kit
  `0.2.10rc1` or later with a native adapter and `engine-update-policy.json`. The Daemon
  validates both policies. Resolve an older pin through the signed Computer
  updater when no compatible active Kit exists. When
  `--resume` omits `LINGER_LOCALMODELS_*` on a shell upgrade because the newly
  pinned kit is not yet staged, `#adoptRuntime` preserves existing verified
  `LINGER_LOCALMODELS_*` paths on disk instead of wiping them (avoiding an
  intermediate disabled daemon restart and offline kit loss). Once Ready (or
  post-fast-ready reconcile) completes without an installer-verified
  `LINGER_LOCALMODELS_*` tool (including when `#adoptRuntime` preserved paths
  from prior config across a missing or corrupted target kit),
  `LocalServerModule` stages or repairs the effective kit asynchronously via
  `ensureLocalmodelsTool` (aborting on `stopLocalModelsOnQuit`, `stop`, `#reset`,
  `server.changed`, `suspendRecovery`, `blockForManualRecovery`, and a new
  `#install`), merges its four paths into `runtimeEnvironment` when they changed
  or `ensureLocalmodelsTool` modified files on disk (`changed: true`), logs
  `local_server.background_tool_ready` (with `sha256`, `origin`, `version`,
  `reason`, `retiredStale`, optional `repaired`, and `ms`, or
  `local_server.background_tool_failed` on error without leaving Ready), and
  emits `computer.runtime`. Local model startup restore runs inside
  the Go Computer Daemon itself and republishes snapshots and the Pi model
  catalog in-place without restarting the daemon. The first daemon launch
  waits for a managed local source upgrade to adopt its runtime and gateway.
  A remote chat source or unchanged source does not wait for service resume.
  Release the startup wait on failure as well as success.
- `LINGER_BUNDLED_LOCALMODELS_KIT_DIR`: optional packaging-time directory
  holding `<target>.tgz` (and `runtimes/<target>.tgz` when `localmodelsTool`
  pins `pythonRuntime` for `npm-package-v2`) matching `distribution/<target>.json`'s
  `localmodelsTool` byte size and SHA-256; when set, `build.mjs` and
  `scripts/ci/desktop-release.sh` fail closed on missing, linked, or mismatched
  archives and stage them as `dist/installer/bundled-localmodels-kit.tgz` (and
  `bundled-localmodels-runtime.tgz`) beside `distribution.json`. Before checking,
  `desktop-release.sh build` runs `fetch-kit <target>`, which downloads any
  missing or mismatched kit/runtime archive from `localmodelsTool.url` (and
  `pythonRuntime.url`, then their mirrors) and verifies it the same way. The
  Desktop Release workflow sets the directory for every build (cached by
  `.github/actions/desktop-build`), so released packages carry the kit and
  setup never downloads it; when unset, any stale copy is removed.
- `LINGER_LOCALMODELS_DEV_PYTHON`, `LINGER_LOCALMODELS_DEV_MODULE_DIR`:
  absolute Python and module directory for running a local `localmodels`
  checkout in setup and the Desktop Computer without fetching the
  published kit. Both variables also configure `ComputerDaemonModule`'s
  `local_models` block directly (preserving custom install state/model paths
  when present, or deriving them under `LINGER_HOME`), so connecting Desktop to
  `pnpm dev` via `LINGER_SERVER_URL` works without setup and Python
  edits apply on the next call. `LOCALMODELS_DEBUG` (`simulate` or `tiny`) or
  `~/.config/localmodels/debug.json` enables fast local-model testing in both
  source and packaged builds.
- Without a display, run with `--ozone-platform=headless --disable-gpu`. The
  tray and native menus are skipped in that mode; use Xvfb to check them.
