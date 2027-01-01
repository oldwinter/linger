# Local Installation Supervisor, Timings, V2 Releases, and Local Acceptance

Verbatim reference extracted from `packages/local-installation/AGENTS.md` covering `runProcess`, detached supervisor, POSIX orphan recovery, stage timings, V2 modular releases, and local acceptance testing.

`runProcess` decodes stdout and stderr as separate UTF-8 streams before
capture and output callbacks, preserving characters split across pipe reads.
An output callback failure stops the owned command and rejects its promise
after the process closes; later output is not delivered to a failed callback.

Each native service runs under a detached supervisor
(`native-process-worker.mjs`) whose record holds its PID, birth and an
unguessable lease. On Linux, the supervisor and spawned installer Node
processes (`linuxNodeFdHygieneArgs` in `native-process-fds.ts`) close inherited
non-`O_CLOEXEC` descriptors and listening TCP or Unix sockets >= 3 (keeping the
active IPC channel) so detached services cannot hold parent Electron sockets
open after quit. POSIX finds the service's processes by process group and
the lease in their environment. Windows has neither: the lease is in the
supervisor's command line (its job file name) and the tree follows parent
links (`windowsLeaseTree`), which break when a parent dies first. So on
Windows a stop ends one snapshot of the tree leaves first and the supervisor
last; a supervisor with nothing under it counts as stopped (the PowerShell
of its own process listing does not count as its service); a program file
starts as `source-native.mjs`'s direct child, not through cmd.exe, so it ends
with its supervisor. Before the services start and after a stop, the
installer ends what an earlier run lost track of (`reclaimNativeOrphans`): a
supervisor whose job file is in this instance's process directory under a
lease no serving record holds, and a process on one of this instance's
ports whose command line runs from this installation's folders but belongs
to no recorded service, with its wrappers up to its supervisor. Never by a
program name alone, and never the installer or what started it. If the
recorded PID and creation time still exist but the command line is missing,
stop checks a fresh process listing: CIM can report that incomplete row once
for an exiting process. If the same process remains with an unreadable command
line (for example an elevated launch stopped from an unelevated process), stop
writes the lease-keyed `.stop` file and waits up to 6 seconds so a Windows
supervisor polling `.stop` can terminate its own child tree with its own token.
Inside `native-process-worker.mjs`, `.stop` polling tracks in-flight kills
separately from the observed stop latch (so retry attempts remain re-entrant if
a kill fails to clear the tree) and bounds post-exit stdio draining to 1 second
once stop is requested (preventing orphaned grandchild pipe holders from hanging
supervisor exit). If the process stays alive after the wait, stop removes
`.stop`, fails without signalling it, and keeps the record. A start cannot replace
it, and a PID reused by another process does not prevent discarding a stale
record. Readiness on Windows also needs each
port's listener inside that service's tree: an
earlier release's TeamHub or web still on the port would otherwise pass the
health check for a service that could not bind, and a port held by another
program fails the start after 15 seconds instead of at the deadline. The
listener lookup streams IPv4 TCP rows from the Windows system netstat in
parallel with the process listing; process-only inspections need no port lookup.
Every `windowsProcesses` call runs a fresh PowerShell CIM query so callers after
a concurrent spawn or kill never observe a pre-mutation snapshot. Multi-service
inspection (`inspectNativeProcesses`) and shutdown (`stopNativeProcesses`, which
single-service `stopNativeProcess` also delegates to on Windows) batch
explicitly across services on Windows: inspection skips PowerShell when no
records exist and otherwise reuses one snapshot; batch shutdown validates
identity in dependency order (giving each service its own retry on transient
empty-command-line CIM rows), writes `.stop` request files sequentially before
signalling, terminates children leaves-first in dependency order, never
terminates a supervisor-only tree until a post-`.stop` snapshot confirms no
child was spawned before `.stop` landed, uses bounded `process.kill(pid, 0)`
liveness waits for terminated children and fast-exiting supervisors, and at the
12-second deadline checks cancellation and refreshes each subsequent service's
snapshot immediately before invoking `taskkill /T /F`. Record-load failures,
Pass 1 identity-verification failures, and `.stop` write failures truncate
before signalling so downstream services stay untouched; once Pass 1 enters
leaves-first child termination across verified services in dependency order, a
later failure (such as a 12-second deadline timeout or record cleanup error on
an earlier service) surfaces at that earlier service while verified downstream
services may already have been terminated. Because Windows stops verified
services concurrently in one batch, `onServiceDone` durations (and the
per-service values in `Native stop timings (s)`) measure cumulative elapsed
time from the start of the batch rather than isolated per-service wall-clock
time.

On POSIX, a start that finds the recorded supervisor gone but processes
still carrying its lease (the app was killed with it) ends them as a stop
does and starts the service again. A live recorded PID or process group
without the lease proves nothing and is refused, never signalled; on Linux, a
stale PID whose `kill(pid, 0)` returns `EPERM` and whose `/proc/<pid>` UID
differs from the current user is treated as foreign and cleared without
signalling it, and `EPERM` while signalling a leased process revalidates the
lease before raising `NATIVE_PROCESS_SIGNAL_DENIED` with the service and PID.
During POSIX `stopLease`, draining descendants are polled by PID
(`posixLivePids`: `/bin/ps -p ... -o pid=,stat=` on macOS, `/proc/<pid>/stat`
on Linux, excluding zombies) with full `nativeLeaseProcesses` refreshes once
tracked PIDs exit or every 500 ms so newly spawned descendants are caught and
reused PIDs cannot stall shutdown; once descendants have drained, `stopLease`
gives the supervisor up to 500 ms (`POSIX_SUPERVISOR_SELF_EXIT_WAIT_MS`) to
flush its final output and exit on its own before escalating to `SIGKILL` (and,
when `SIGKILL` is needed, waits briefly for the supervisor PID to exit) before
running the post-supervisor lease and process-group confirmation, and skips any
extra scan once that loop settles cleanly.
On macOS every identity check reads `ps` start times in the C locale.
Linger 0.1.2 recorded them in the locale it ran in; such a record is
converted once to the C-locale birth when `ps` in the installer's own
locale still prints the recorded birth for the live leader holding the
lease, and is otherwise left as it is. A start
that fails before its record is kept ends what it launched: by the lease,
or, when the lease cannot be proved, by the group of the supervisor it has
not reaped yet, whose PID cannot belong to another program. A supervisor
gets 30 seconds to report ready, and such a rollback 15 seconds; on a heavily
loaded host one lease listing can outlast that, so the rollback fails only
when a fresh listing taken after a kill pass past the deadline still finds
the lease. Before the
services start, `reclaimNativeOrphans` also ends, on POSIX, a supervisor
whose command line names a job file in this instance's process directory
under a lease no record holds, once its environment proves that lease; an
attempt that failed or was killed before keeping a record would otherwise
leave PostgreSQL holding `postmaster.pid` against every retry.

The supervisor writes one `[linger-supervisor] <name>` line to the service's
log when it starts the service and for every exit (code, signal, uptime and
whether it restarts). A start with `restartOnExit` (all native services—
PostgreSQL, LiveKit, TeamHub, node-services and web—at `SERVICE_RESTART_POLICY`)
makes the supervisor itself start the service
again when it exits unasked, after 1, 2 and then 5 seconds, ending first what
the exited service left under the lease. The supervisor owns the service and
outlives the app, so this also covers a headless install and a closed window.
An exit within the first 10 seconds of the first run is a startup failure the
installer reports, never restarted; five exits within a minute end
supervision with a `gave up restarting` line, the supervisor exits, and the
next resume starts the service as one that is not running. Every intended
stop (`stopNativeProcess`, `stopNativeProcesses`, a configuration restart, quit,
uninstall, `reclaimNativeOrphans`) first writes `<name>.<lease>.stop` beside the
record; the supervisor reads it before deciding, polls it at 50 ms granularity
during restart backoff, and checks it again right before restarting, and on all
platforms skips its post-exit lease check to flush and exit immediately once
`.stop` is present (since `stopNativeProcess` owns stopping every leased
descendant on both POSIX and Windows), while the POSIX stop also kills what
holds the lease after the supervisor, so a restart racing the stop cannot
outlive it. A start without `restartOnExit` logs exits with
`reason=not_supervised`.

`installNativeSource` records wall-clock stage seconds (`timings`) in the job's
`details` and logs `Native install timings (s): ...` in the installer event log
without adding contract fields. Each wall-clock second counts toward exactly one
stage on the critical path, so stage durations sum to the total job duration:
`runtime` runs alongside `release`, `images`, and (on overlapped installs)
`migrate`, `services`, and `account`, and counts only the wait beyond that
parallel work, appearing only when the runtime or local-stack branch finishes
last. LiveKit binds its saved port before `prepareFoundationServices` (before
the fork on both paths), because the model controller asks the OS for a free
port. On fresh installs (`!switchingCheckout`, no provisioned account unless a
legacy backup was set aside, and no running services) and cold resumes
(`resume: true`, `!switchingCheckout`, and no running services), `migrate`,
`services`, and `account` run concurrently with `runtime`,
`prepareFoundationServices`, and `prepareModelGateway`, holding
`services`/`account` `succeeded` events and `saveSourceBinding` until both
branches succeed and aborting and draining both before rollback on failure; on
upgrades and live re-runs (`!overlapWithRuntime`), blocking `runtime` checks,
`migrate`, and `bindLiveKit` run sequentially first, after which
`prepareFoundationServices` and `prepareModelGateway` run concurrently with
`startAndAwaitServices` and `provisionAccount` under the same
`Promise.allSettled`, abort, and deferred `saveSourceBinding` barrier. On both
paths, degraded-tolerant runtime recovery (`restoreByokSource`,
`restoreSavedLocalModel`, and resume `prepareLocalModels`) starts eagerly in
the background as soon as the blocking runtime check finishes (overlapping
`release`, `migrate`, and `services` without blocking `migrate` on
`!overlapWithRuntime`), is awaited before `prepareLocalStackServices`, and is
aborted and drained alongside `runtime` before rollback on failure. When
`resume: true`, `prepareRuntime` inspects the selected runtime (or a saved BYOK
source's runtime) through the daemon. The daemon discovers bundled Pi and
managed installations, checks versions, and installs subscription CLIs on
demand. The installer forwards the resulting descriptor to consumers and reads
private profiles and fixed legacy launcher paths before first login. Neither
Pi nor subscriptions use the Kit for installation or authentication. Within `release`, binary and native-runtime bundle checks run in
parallel, and per-artifact locks under `tools/native/components/.locks/<key>`
allow independent native tools to prepare without blocking each other;
collaboration services (`teamhub`, `node-services`, and `web`) always start
concurrently via `Promise.allSettled`, and when TeamHub's configuration changes
with `node-services` running, a running `web` whose configuration also changed
pre-stops concurrently alongside `node-services` (keeping pre-stopped
`node-services` and `web`, as well as pre-existing `teamhub`, untracked by
`started` so rollback does not stop previously running services). Setup's `applySource` (`prepareByokRuntime`, `applyNativeSource`) uses
`idleTimeoutMs` (240 s) so streaming progress is never cut off by a fixed wall
clock, while legacy BYOK migration keeps its 90 s wall clock.
`prepareByokRuntime` logs elapsed time every 10 s while configuring the BYOK
profile and logs separate `runtime` and `profile` elapsed seconds when done.
`hasNativeInferenceKit` checks the installed version and requires nonempty
`inference.py` and `engine-update-policy.json` files before reusing a Kit.
The Computer Daemon validates their contents before activation.
`localmodels-active.ts` verifies signed `localmodels` Schema v2 manifests
against the pinned Ed25519 `keyId` registry and (via shared
`desktop-app-manifest.ts`, which owns the single TypeScript pinned Desktop
Ed25519 key and Schema 3 `app-manifest.json` signature/localmodels target
verifier reused by `apps/desktop/src/main/update-manifest.ts`) signed Desktop
Schema 3 `app-manifest.json` records persisted as `manifestKind: "app-v3"`,
resolving `<home>/tools/localmodels/active.json` (`linger.localmodels-active/v1`)
fail-closed against the Shell's bundled `LocalmodelsToolSource` (activating
verified kits newer than bundled, retiring overtaken, channel-disallowed, or
incompatible records when `retireStale` is enabled, and enforcing channel
policy for `kit-v2` records and `LINGER_APP_VERSION` / `minShellVersion`
compatibility). Default channel policy is
fail-closed `["stable"]` regardless of bundled version (including `.devN` or
empty baselines); `next` manifests are accepted only under an explicit `next`
policy (`LINGER_LOCALMODELS_UPDATE_CHANNEL` > `LINGER_UPDATE_CHANNEL` /
Desktop `beta`/`canary` > configured `updateChannel`) or an explicit
`requestedChannel: "next"` persisted in `active.json`. `ensureLocalmodelsTool`,
`installedPinnedTool`, `localmodelsComputerTool`, and `managed-runtimes.ts`
reconcile through `resolveEffectiveToolSource`. Passing
`installIfMissing: false` to `localmodelsComputerTool` returns an
already-installed verified kit via `installedPinnedTool` without downloading
(treating an unverified kit as absent); installer `instanceRuntime` uses that
non-blocking probe first and only downloads synchronously when the active mode
is `local` (or legacy `setupChoice === "local-models"` with no `model-source.json`),
preserving installed libraries without staging a Kit for other sources. `prepareLocalmodelsTool` supports both self-contained `npm-package-v1` kits
(`tool.json` schemaVersion 1) and dual-layer `npm-package-v2` thin kits
(`tool.json` schemaVersion 2 + content-addressed shared Python runtime under
`<home>/tools/localmodels/python/<sha256>` verified via `runtime.json`), checks
for an optional sibling `bundled-localmodels-kit.tgz` (and
`bundled-localmodels-runtime.tgz` for v2) beside `distribution.json`
(via `bundledToolArchivePath` / `bundledRuntimeArchivePath` /
`LINGER_LOCALMODELS_TOOL_ARCHIVE`) only when
preparing `origin === "bundled"` (never for independently upgraded `active`
kits); if present, it fails closed on symlinks, non-regular files, byte size
mismatch, or SHA-256 mismatch and unpacks and verifies it through the same
`tool.json` / `runtime.json` manifest path without deleting the bundled archive. It waits for
and reuses an in-progress cross-process kit
download when the publication lock reports `INSTANCE_BUSY` (bounded by
`lockWaitMs` and cancellable via `signal`), logs region/mirror events and kit
preparation timings (`download`, `unpack`, `verify`); `runLocalmodels` logs sub-phase
breakdowns (`download`, retries/switches, `extract`, `verify`, `install`,
`post-download`) alongside its `tool checked in / ran in` line; `waitHealthy`
logs per-service readiness times and a summary across `web`, `teamhub`,
`node-services`, and `document-runtime`; `stopNativeSource` and
`stopLocalmodels` log per-step stop durations and `Native stop timings (s)` (on
Windows, native service entries report cumulative elapsed time from the start
of the batched stop rather than isolated per-service wall-clock time).

## V2 Modular Releases

- `release-descriptor.ts` validates V2 release descriptors
  (`releases/<appVersion>/release.json`), pointers (`state/{current,pending,previous}.json`),
  and `state/denylist.json`, enforces `isSafeRelativePath` / `resolveSafeHomePath`,
  and persists JSON via `atomicPrivate` (which uses `renameRetrying`).
- `v2-esm-resolve.mjs` and `resolveBundleRuntimeEnv` (`native-runtime.ts`) wire
  decoupled `store/backend/<id>/node-services` bundles to shared
  `infra/node-deps/<shortId>/node_modules` via `NODE_PATH`,
  `LINGER_NODE_DEPS_DIR`, and `NODE_OPTIONS=--import=<fileURL>` so workers and
  child processes resolve ESM and CJS dependencies without junctions/symlinks.
- `native-source.ts` exposes `switchNativeRelease`, `restoreBaselineNativeRelease`,
  `stopNativeReleaseServices`, and `startNativeDatabaseOnly` under
  `withInstanceLock` with a bounded 30 s default `INSTANCE_BUSY` retry window
  (matching `runNativeSource`, so reopen/recovery waits cleanly for a detached
  quit `--stop` or exiting reconcile). Release switching and service stops leave PostgreSQL and
  LiveKit running, while `startNativeDatabaseOnly` starts only PostgreSQL for
  post-reboot V2 pre-commit database recovery. Requested service artifacts are
  validated before stopping running processes; `HOST: "127.0.0.1,::1"` is pinned
  after inherited environment variables, `TEAMHUB_LOCAL_IDENTITY_KEY` is
  redacted, and `TEAMHUB_WRITE_FENCE_FILE` points to
  `<home>/state/upgrade-write-fence`.
- `extractArchiveFallback` (`archive.ts`) validates tar entry paths and rejects
  symlink/hardlink targets escaping the extraction root.

## Local acceptance

Unit tests mock every process, so a change to install ordering, concurrency,
rollback, resume, or checkout switching also gets one real run on a
developer machine. Never touch the machine's own install (`~/.simplexai`,
`~/Library/Application Support/Linger`) or stop processes the run did not
start.

- Isolate everything a run writes. `LINGER_HOME` alone is not enough: the
  localmodels kit defaults to `~/.local/share/localmodels` and Pi to the one
  on `PATH`, so also set `HOME` to a scratch directory and
  `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, plus `LINGER_DESKTOP_USER_DATA` and
  `LINGER_BRIDGE_STATE_DIR` (otherwise the desktop removes the real bridge
  state). Use real paths: on macOS `/tmp` is a symlink and localmodels
  refuses it (`Unsafe runtime root`), so use `/private/tmp/...`.
- Run the desktop from source with `LINGER_CHECKOUT` naming the checkout under
  test (`apps/desktop/AGENTS.md`); add `--remote-debugging-port` to Electron to
  drive `app://setup/` over CDP. From source there are no bundled TeamHub
  binaries, so the installer prepares Go and compiles TeamHub, and its
  timings are not comparable with a packaged build.
- `LOCALMODELS_DEBUG=simulate:vram_gb=24` simulates the hardware, but a
  simulated local model echoes the prompt and fails `stack apply`'s answer
  check. Exercise a full install through BYOK instead, against the kit's
  stub endpoint once the installer has unpacked the kit:
  `PYTHONPATH=$K/modules $K/python/bin/python3.12 -P -s -m localmodels.debug_stub_server --bind 127.0.0.1 --port 18950 --model stub-model`
  with `K=$LINGER_HOME/tools/localmodels/<kit hash>`, then enter
  `http://127.0.0.1:18950/v1` and any key in setup. `--stop` leaves the
  simulated stub servers running; stop them yourself.
- Scenarios: a fresh install (runtime overlaps services and account in the
  job's stage timings); `--stop` then `--resume` on the same checkout (logs
  `Reusing installed <runtime>` and overlaps); `--resume` while
  services run (returns `Services are already running.` with unchanged
  process IDs); and `--resume --source-repo` on another checkout (full
  daemon compatibility probe and repair if needed, migrations only after runtime preparation).
