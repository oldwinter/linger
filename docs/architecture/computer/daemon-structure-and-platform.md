# Local Computer Daemon Structure & Platform Integration

> Extracted verbatim from `apps/computer/AGENTS.md`.

## Core Boundary, Desktop Mode & Windows Power

- This directory owns the resident Local Computer Daemon, its local control
  CLI, outbound Runner Gateway transport, workspace grants, provider process
  supervision, and Runtime execution.
- The Go implementation under `local-daemon/` is the only Local Computer
  Daemon and Runtime execution implementation, and `local-daemon/cmd/linger-computer`
  is the control CLI the release bundle ships as `cli/linger-computer`. The bundled Node runs only the `teamhub` CLI, the managed
  Computer tools, and the bundled Pi runtime.
- The Desktop app (`apps/desktop`) ships the same Daemon and runs it as its
  child. A `desktop` config section selects Desktop mode: no
  self-update, shutdown when stdin closes, status lines on stdout, the
  `localmodels.apply_unified` / `localmodels.apply_unified_result` stdio RPC
  for unified 3+1 `localmodels` hot-swaps (`KitUpdater.ApplyUnified` verifies
  signed Schema 3 `app-manifest.json` records persisted as `manifestKind: "app-v3"`
  in `<toolsRoot>/active.json`, drains active CLI jobs and inference calls,
  runs isolated smoke tests + live `kit migrate` + `library status` verification,
  rolls back and records `rejected.json` on failure, and asynchronously triggers
  sequential idle `--stage-only` engine pre-warming), and the app's TeamHub CLI
  directory. Independent periodic `v5/stable` `KitUpdater` polling and silent
  daemon auto-apply are disabled in Desktop-managed daemon mode (`desktop`
  config present) while remaining available for standalone headless daemons,
  manual CLI commands, and `ApplyUnified` hot-swaps.
- The Windows shell also runs its bundled binary with `--keep-online`
  or `--restore-power` before the resident daemon path. These modes run
  independently of enrollment and backend updates. `internal/platform/winpower`
  saves the active plan ID and both AC/DC pairs for lid action and idle
  sleep under `%LOCALAPPDATA%/LingerKeepOnline/original.json` before writing.
  A second copy (`original.json.bak`) protects against an unreadable record.
  If backup creation fails, the helper removes its new primary record
  before releasing the transition lock and leaves the power plan untouched.
  The helper requires all four values. When neither copy is valid it leaves
  the damaged records in place and reports failure across restarts until
  repair. It rechecks unexpected values under the transition lock before
  dropping a hold during a plan switch. A shared OS lock keeps the values
  in force until the last profile closes stdin or the Windows session ends.
  A hidden top-level window receives power and session notifications. A plan switch
  restores the old values without selecting the old plan. Restoration preserves
  user edits and retains the record for retry unless enumeration confirms a
  missing plan has been deleted.
- It consumes generated Runner Gateway contracts and shared Runtime packages.
  It must not import another `apps/*` source tree or own TeamHub records, Agent
  orchestration, model selection, or Room callback behavior.

## Module Layout, Launchers & Native Messaging

- `local-daemon/` is a Go module. Its `internal/daemon` owns the daemon
  lifecycle; `internal/process`, `internal/provider`, and `internal/workspace`
  contain local execution mechanics; `internal/linger` contains Linger
  transport, identity, process-instance lease, Registration, Context, Local MCP
  Relay, and Local Skill adapters.
- `internal/computercli` implements the control commands over
  `internal/computerconfig` (the config parser and process environment shared
  with the Daemon), `internal/platform/privatefs`, `internal/provider`
  discovery, and `internal/linger/control` (control client and the Daemon
  owner record). It never re-implements a Daemon mechanism.
- `runtime login <type>` opens an installed Runtime on the caller's terminal so
  the user can sign in to it. It reuses the Daemon's discovery, Runtime
  environment and launcher handling, so the user signs in to the process the
  Daemon starts; only `process.PrepareForeground` skips the hidden window.
- Native provider clients live in `internal/provider/native`; process-tree
  helpers live in `internal/process`; runtime-home helpers live in
  `internal/workspace`. Keep tests next to their implementation.
- Context refresh publishes validated input files atomically into a stable
  workspace and never deletes local writable output or a running provider's cwd.
  Every Ensure also creates whichever files of the Context's own `agent/`
  package project (`pyproject.toml` for uv, `package.json` for npm) are
  missing and never replaces one the Agent changed.

- `cmd/linger-computer-launcher` is the stable Windows command: as
  `linger-computer-<environment>.exe` it runs the active bundle's CLI, and as
  `cli/teamhub.exe` the bundled Node TeamHub CLI. `cmd/linger-pi-launcher` is
  the minimal Windows native launcher shipped as `cli/computer-tools/bin/pi.exe`
  that starts the bundled Pi runtime on the sibling bundled Node inside a
  kill-on-close Job Object. `cmd/linger-teamhub-launcher` is the Windows native
  launcher Desktop ships as `dist/teamhub-cli/teamhub.exe`; it runs `teamhub.js`
  on the Desktop bundled Node (or `Linger.exe` with `ELECTRON_RUN_AS_NODE=1`,
  falling back to `LINGER_NODE` or `node` on `PATH` from source) inside a
  kill-on-close Job Object without routing arguments through `cmd.exe`. Both
  `cmd/linger-computer-launcher` and `cmd/linger-teamhub-launcher` also expose
  an internal `--linger-internal-protect-windows-dirs` mode (stdin/stdout JSON
  protocol `linger-win-private-v1`) that delegates directly to
  `internal/platform/privatefs.ValidateOrRepair` so `apps/teamhub-cli` can
  protect Windows private directories without spawning PowerShell. The
  Daemon's Windows-only `platform` subcommand (including persistent NDJSON
  `platform --worker` mode) serves the Windows installer helper (owner-only
  files, `validate-private-path`, `process-snapshot`, process identity, and
  owned-process cleanup) and `apps/teamhub-cli`'s secondary `validate-private-path`
  fallback when `LINGER_COMPUTER_DAEMON` is configured; its Windows-only
  `apply-windows-update <config-json>`
  subcommand (`internal/platform/winupdate`: platform-neutral `layout.go`,
  `legacy_cleanup.go`, `cli_layout.go`, Windows orchestration `apply_windows.go`,
  and Windows filesystem/reparse/registry helpers `fs_windows.go`) serves Desktop
  background self-updates by moving its cwd to the config file's folder (Windows
  refuses to rename a directory that is any process's cwd), waiting for the
  exiting Desktop PID, running bounded-parallel full-tree
  `ComputeStagedTreeSHA256` verification immediately before promotion when
  `stagedTreeSha256` is supplied, promoting `stagedDir` into
  `$INSTDIR\app-<version>` without renaming `installDir` as a whole, atomically
  advancing `$INSTDIR\current.json`, syncing the zero-lock outer thin launcher
  (`cmd/linger-win-launcher`, compiled as `resources\launcher\LingerX.exe` and
  copied to `$INSTDIR\LingerX.exe`, preserving genuine first-hop flat binaries
  under `.LingerX-legacy-exe-*` and transient displaced launchers under
  `.LingerX-old-launcher-*`), preserving `Uninstall LingerX.exe` +
  `resources\stops-services` + `resources\app\dist\installer\installer.js`
  compat markers, logging Windows Restart Manager (`RmGetList`) lock holders
  and writing structured `update-apply-result.json` failure receipts outside
  `installDir` on failure, updating HKCU `DisplayVersion` when
  `InstallLocation` matches, deferring legacy flat cleanup strictly to
  Desktop post-boot verified allowlist GC (zero Go-side wildcard or pre-boot
  legacy deletion), removing the empty `.LingerX-update-*` wrapper, retained
  signed archive, and prior failure receipt on success, and relaunching
  `app-<version>\LingerX.exe` detached with that same folder as its cwd.
  `cmd/linger-win-launcher` is a pure-Go `-H=windowsgui` thin launcher that
  resolves `$INSTDIR\current.json` (with highest-SemVer `app-*` and genuine
  displaced flat fallback, excluding self/thin-launcher copies), launches
  `app-<version>\LingerX.exe` with `cwd` outside `installDir` and exits
  immediately on GUI launches (holding zero lock on `$INSTDIR\LingerX.exe`),
  and forwards `--quit` / `ELECTRON_RUN_AS_NODE=1` synchronously for NSIS and
  legacy uninstaller compatibility. `cmd/linger-cli-shim` (bundled at
  `resources\launcher\linger-cli.exe` and synced to `bin\linger-cli.exe` for
  `bin\linger.cmd` / `bin\lingerx.cmd`) is a console-subsystem Go CLI shim
  sharing `winupdate`'s exact JSON parser, descending SemVer fallback policy,
  and reparse-point containment checks with `cmd/linger-win-launcher`.
- Chrome invokes `linger-computer-daemon native-messaging` (or the sibling
  `linger-computer native-messaging` launcher) as the Native Messaging host
  `com.heylinger.computer`. Each running Daemon registers its control socket
  and computer identity under `~/.linger/browser-native-hosts/` (using
  `USERPROFILE` on Windows) and writes Chrome's `NativeMessagingHosts`
  manifest (and HKCU registry key on Windows) so multiple local Daemons share
  one Native Messaging host registration. On Windows, `InstallNativeMessagingHost`
  stages a content-addressed copy under
  `%LOCALAPPDATA%\Linger\NativeMessagingHosts\bin\linger-native-host-<sha12>.exe`
  (reusing matching digests and pruning stale unlocked copies) so browser
  extensions never lock binaries inside the application install directory.
- `scripts/` builds the development bundle, and `tests/` holds the Vitest
  checks of the bundle tools and the Runner Gateway wire against the Go
  Daemon. Do not add a second Runtime detector, Runtime executor, Gateway
  client, operation ledger, or daemon entrypoint outside `local-daemon/`.
- Add grant, runner-supervision, and other CLI feature directories only when
  their behavior and colocated tests are implemented.
- Keep process entrypoints thin over owning modules. Do not add nested
  export-only barrels.
- Do not use `host`, `runtime host`, or `local host` as names for the Go
  process; use `local-daemon` or Local Computer Daemon.
