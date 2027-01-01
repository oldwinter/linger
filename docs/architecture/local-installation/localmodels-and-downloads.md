# Local Installation Localmodels and Verified Downloads

Verbatim reference extracted from `packages/local-installation/AGENTS.md` covering `local_models`, setup model source via daemon, kit verification, global/China mirror downloads, cancellation, atomic move, and dev overrides.

The Computer config's `local_models` section names the verified localmodels
tool, its `LOCALMODELS_STATE` and model base directory for the Daemon's model
library (`localmodels-computer.ts`). A fresh login passes it as
`--localmodels-*` options; it is part of the managed-runtime fingerprint, so an
existing Computer is rebound once on its next connect. A distribution without
the tool writes none. External Computers (the Desktop's) get the same paths as
the `LINGER_LOCALMODELS_*` keys of the installer's instance runtime. Every `localmodels` invocation in both the installer and the Daemon isolates
`LOCALMODELS_STATE` (`<home>/runtime/localmodels/state`) and
`LOCALMODELS_TOOLS_DIR` (`<home>/runtime/localmodels/tools`), and strips
inherited `LOCALMODELS_STATE` / `LOCALMODELS_TOOLS_DIR` values.
A home whose Quick Install ran before per-home isolation (0.1.6 and earlier)
keeps its deployments in localmodels' default
`~/.local/share/localmodels/tools`, so it stays there: when the home has no
per-home `owned.json` and its `runtime/localmodels/plan.json` names a
deployment that the shared `owned.json` owns, every call gets that directory as
`LOCALMODELS_TOOLS_DIR`, and the choice is recorded once in
`<home>/runtime/localmodels/tools-dir` for the installer and the Daemon to
follow.

Setup sets the Computer's model source exclusively through
`linger-computer-daemon model-source apply` (`daemon-model-source.ts`,
`byok-source.ts`). BYOK checks, listings and activation pass the state
directory and credentials on stdin where needed. Only local deployment
commands include Kit paths. Pi sends subsequent
requests to the configured endpoint. Local model selection follows a
`localmodels library` download and load. Subscription selection follows
Runtime installation regardless of sign-in state.
`prepareFoundationServices` persists GPU sharing consent and clears stale
`model-services.json`, and `prepareModelGateway` / `stopModelGateway` retire
any legacy pre-direct-Pi `model-gateway/gateway.json` and `model-gateway.json`
in pure Node without spawning Python.
The model source is applied only on an explicit setup choice (`setupChoice`,
`byok`, or a plan approval), which also clears any stale post-stop resume list
(`<home>/runtime/localmodels/resume-models.json`); a restart or version upgrade
from the saved choice keeps the saved source (`local`, `subscription`, or
`byok`) without re-running subscription apply or switching away from `byok` /
`subscription`. The installer reads `model-source.json` (`readByokEnvironment`,
which reports the saved `self_hosted` mode of an ordinary server as `byok`)
and delegates all writes and runtime path filtering to the Go Daemon CLI (`linger-computer-daemon model-source
apply`), with zero TypeScript post-write. A `local` source marked
`remote_kit: true` uses managed Pi with an independent deployment.
Use `requiresLocalKit` to decide whether to provision a local tool.
A saved source without the marker retains its original behavior.
`prepareLocalModels`
(`local-models.ts`) plans from the library document returned by
`linger-computer-daemon localmodels setup-inspect` on explicit
setup/approval/replan (not cold resume), honoring an explicit setup
`localModel` selection when given, saving `linger.local-model-plan/v1` in
`<home>/runtime/localmodels/plan.json`, and requiring approval via
`LOCAL_MODELS_APPROVAL_REQUIRED`, then downloads and loads the approved model
through `linger-computer-daemon localmodels prepare --jsonl` without acquiring
`operation.sqlite`. A standalone checkout defers that prepare until the Computer
release has installed the daemon. Structured failures carry their `causeCode` in
`details.causeCode` (a `stack-error/v1` without one gives its `code`, and its
own `message` follows the known explanation of its cause instead of being
replaced by it). A `LOAD_NO_ROOM` or `MEMORY_INSUFFICIENT` library refusal on a
`gpu:<index>` pool, from a load or from a failed status row of a load it
joined, also passes its `free_bytes`/`need_bytes` on as `details.gpuMemory`,
which the installer publishes as the job's `errorGpuMemory`. A download that
stays `idle` with the note `NO_ROOM_TO_LOAD` (which names no pool or counts) is
loaded once more, so the outcome either succeeds or keeps that note as its
`causeCode` with the load refusal's counts; `localmodelsFailure` likewise reads `STACK_VRAM_INSUFFICIENT`
with its byte counts from `stack-error/v1` (`freeBytes`/`requiredBytes`, guard
or execution) and `stack-result/v1` (`free_bytes`/`required_bytes`, with or
without `event`). An unreadable saved plan returns
`LOCAL_MODELS_RECOVERY_REQUIRED` with `STACK_PLAN_INVALID`.
`localModelsEnvironment` derives `PI_CODING_AGENT_DIR` and
`LINGER_LOCAL_MODELS_REVISION` directly from `model-source.json` whenever its
mode is `local` (leaving bundled Pi discovery to the daemon rather than pinning
a volatile app-bundle `LINGER_PI_PATH`).
`stopLocalmodelsWithDaemon` (`daemon-localmodels.ts`) is the primary stop entry
point for Desktop quit and installer `--stop`: it verifies any installed pinned
kit first (`LOCALMODELS_KIT_VERIFICATION_FAILED` on tamper) and delegates to
`linger-computer-daemon localmodels stop`, which routes to the live Daemon's
owner-only `POST /localmodels/stop` or runs Go's offline `StopAllOffline` under
a lightweight file lock without acquiring `operation.sqlite`. If the Daemon
binary is missing or too old, the installer passes the verified Kit to
`stopLocalmodels`. All three paths delegate to `localmodels.model_lifecycle`
when present. Only older Kits require the legacy shutdown steps.
Cold and warm resumes leave managed model recovery to Kit via the Daemon.
Kit preserves `<home>/runtime/localmodels/resume-models.json`, including
explicit standby. Independent server URLs convey no shutdown authority.
Model ID validation across `localmodels-tool.ts`, `local-models.ts`,
`setup-models.ts`, and Desktop setup commands shares
`@linger/service-kit/local-model-id` (aligned with Go `ValidModelID`).
On cold resume, a saved `local` source preserves local
mode and prepares its runtime instead of letting an older `setup-choice.json`
overwrite `model-source.json` back to `subscription`.
For native accounts, explicit environment bindings take precedence. Read
owned profiles under `runtime/profiles/<runtime>` and accept complete legacy
Kit profiles under `runtime/harness/runtime/<runtime>` read-only. An orphan
configuration file must not redirect a host login. Verify API keys through
the daemon before saving private credentials. Preserve unowned or edited
files. Require a usable executable and a ready or authentication-required
diagnostic before accepting managed Pi.
`linked-runtimes.json` (`setup-selection.ts`) lists the subscription runtimes
(`codex`, `claude`) a setup signed in beside its `codex` or `claude` choice; a
job that names a choice rewrites it (none leaves only the choice), and
`inspectRuntimeDescriptors` reports those that are installed after the chosen
one, so the Computer runs either while the choice stays the default. A new
instance's owner is `DEFAULT_OWNER_EMAIL` (`admin@gmail.com`, `account.ts`) with
a generated password unless the caller names others; `ensureLocalAccount` leaves
an existing `local-account.json` as it is, so an upgrade keeps its sign-in.
`writeLocalLoginPassword` replaces only the password there after TeamHub
accepted a change (same checks as a read, written beside the file and renamed
over it, owner-only), and `writeLocalLoginEmail` replaces only the normalized
email under the same owner-only invariants. If `ensureLocalAccount` hits 401
for a provisioned `local-account.json` and `provisionOwner` cannot confirm the
stale saved email (for example after an email change in Settings or another
browser), it confirms the owner through the verified `POST /v0/local/session`
endpoint, immediately logs that probe session out, and reconciles
`local-account.json` with `writeLocalLoginEmail` so startup, resume, and
upgrades keep working. A plan whose model names a quantization carries
`libraryModel` (`<id>:<quant>`, `LIBRARY_MODEL_ID`), which setup downloads on in
the background when the person leaves the local model's installation for another
source. `inspectSetup` also lists every model the kit's catalog offers there
(`listSetupModels`, `setup-models.ts`) as `models` with `totalMemoryBytes`, for
the setup page's model picker. The list comes from the same `setup-inspect`
document: library status gives each model, its download, memory and whether it
fits (or needs more memory, or can never fit), and stack hardware (estimates
for the model alone) gives the kit's quality score, the estimated decode speed
and its `smartest`/`fastest` picks. A score of 0 means unscored and is left out.
When the catalog marks one build as the first to present for this card's tier
(`best_for_tier`, an 8-16 GiB NVIDIA card's compact candidate), the listing
carries it as `bestForTier` and the setup page lists it first among the builds
that fit, while `recommended` stays the model the page offers to install.
A failing library report leaves the list empty (the page keeps the planned model
alone) and a failing hardware report leaves it without estimates; neither fails
the inspection. When `report.stack` reports a memory or plan-selection hold while
`payload.library` explicitly confirms a fitting model (`fits_now: true` or
`state: "loaded"`), `resolveSetupLocalModels` (in `setup-plan.ts`) promotes the
best fitting library model (`pickBestFittingSetupModel`) to `state: "ready"`
(`eligible: true`) to stay aligned with `prepareLocalModels` (which reuses the
same ranking in `buildPlanFromLibrary`); pre-`fits_now` kits that omit `fits_now`
are not promoted over a `stack` hold unless already `loaded`. When zero models
fit on capable hardware, it preserves `state: "blocked-now"` with the target
model name and memory counts. For unfitting hardware-capable rows,
`setupModelsFromDocuments` derives the live OS available RAM unlock threshold
(`ramUnlockBytes`) from `minimum_unlock_bytes` when present, else (only when
`load_need_bytes > load_free_bytes`)
`host.ram_available_bytes + (load_need_bytes - load_free_bytes)` for non-GPU
rows, or `load_need_bytes` on discrete GPU rows only when
`load_free_bytes === host.ram_available_bytes` (never using VRAM
`minimum_memory_bytes` as host RAM), falling back to `reason.need_bytes` or
`minimum_memory_bytes` on older kits. When blocked solely on host RAM (no
`gpu-memory-required` reason), `resolveSetupLocalModels` filters candidates to
`needed > availableRam` before selecting the smallest capable model so a legacy
floor below `availableRam` cannot abort the rewrite, includes discrete GPU rows
carrying a verified `ramUnlockBytes`, compares candidates on the same basis via
`comparablePlanRequired` (`max(stackRamRequired, matchedPlanUnlock)`), and
refreshes a matching `stack.plan` model's RAM threshold upward when its library
row carries a higher verified `ramUnlockBytes` while preserving `plan`'s
download and disk budgets. `checkSetupModel` prices one picked model by
calling `linger-computer-daemon localmodels setup-check`, which validates the id
with Go `ValidModelID` and prefers `localmodels library status --json`
(matching `prepareLocalModels`), falling back to offline `stack plan` when
an older kit does not support `library status` or omits `fits_now` on a
non-loaded candidate: whether it fits, else the kit's
refusal code (such as `MEMORY_INSUFFICIENT` or `DISK_INSUFFICIENT`),
`PLAN_FAILED` when it names none, `MODEL_UNKNOWN` for an invalid or missing id,
or `MODEL_SUBSTITUTED` in legacy `stack plan` fallback; and its memory, download
and disk needs. Setup downloads call
`linger-computer-daemon localmodels prepare --download-only` and do not acquire
`operation.sqlite`. Legacy BYOK migration still uses `withLocalModelsLock`;
`restoreByokSource` waits up to 180 s for it before
reporting `LOCAL_MODELS_BUSY`. `restoreByokSource` (`local-models.ts`) returns
immediately with zero subprocesses for direct-Pi BYOK state (`gateway_url: null,
runtime: "pi"`). Only legacy Bifrost or non-Pi BYOK state acquires the lock for
a one-time migration to direct Pi via the Daemon; any failure
(`LOCAL_MODELS_BUSY` when the lock never frees) is logged and returned as
`details.byokGateway`
(`{ code, message }`) of a successful resume, so Linger still opens; the
Computer reconciles the profile before the next Run (`EnsureGateway` in the
Daemon's `internal/localmodels`).

Native runtime and localmodels kit verification (`native-runtime.ts` and
`localmodels-tool.ts`) stop assigning files on the first mismatch and wait
for every active verification worker to finish before reporting failure.
Recovery moves or removes an invalid runtime or kit only after those
workers have released their file handles.
When bundled Native services (`native-runtime.ts`) or bundled TeamHub binaries
(`teamhub-binaries.ts`) fail verification, the installer logs the first
failure and includes it in the fail-fast error for releases that cannot build
or compile from source. File mismatches name the manifest entry and show the
expected and actual size or SHA-256 when compared.

Every download offered by both a global host and a mainland-China mirror
goes through `downloadInRegion` (`region.ts`), which tries the home's
download region first and never drops a source; the region is
`SIMPLEX_REGION`, else Linger's private `<home>/installer/region.json`
(`linger.installer-region/v1`, also accepting `simplex.region/v1` on read; a
user choice does not expire, a probe lasts 6 hours and a fallback 1 hour;
legacy `<home>/runtime/region.json` is consulted only for `method: "user"` until
auto-convergence clears it), else a
best-of-three npm registry probe (up to 1 MiB per round, fastest wins; a
full-window first round short-circuits only on a 4x margin, when the other
registry delivered nothing, or on a 2x margin at >= 160 KiB/s, so slow
cold-start handshakes still run confirmation rounds). When
the preferred region fails to connect or transfers slowly while a mirror in the other
region proves faster, the transfer resumes there and rewrites `<home>/installer/region.json`;
an HTTP 404 does not. A `method: "user"` record is not overwritten;
`downloadVerified` keeps `minRemainingMs` while another mirror remains so a
faster alternate mirror finishing soon completes instead of aborting, and
keeps slow-mirror comparison enabled until a round measures host throughput.
`resolveRegion` tracks per-home resolution metadata (`method`, duration `ms`,
and probe rates) via optional `onResolved`, `cachedRegion` returns a forced,
settled in-process, or fresh on-disk region without probing npm registries, and
`downloadInRegion` / `downloadVerified` emit hostname-only diagnostic events
(`region_resolved`, `slow_switch`, `host_switch`, `region_fallback`) for caller
logs. The probe is shared per home, but cancellation belongs to each caller: one
setup leaving does not cancel another, and the last waiter leaving aborts the
probe so a later caller can retry. Even a cached region respects caller
cancellation. On cold offline installs where `cachedRegion` returns `undefined`,
`installNativeSource` kicks off `resolveRegion` in the background (aborted on
install completion or rollback) without blocking `release`, database prep, or
migrations, then finalizes `SIMPLEX_REGION` for native services right before
spawning them (adopting the background probe or a fresh `installer/region.json`
if ready, else `"global"` without waiting). Every `localmodels` child receives
only `SIMPLEX_REGION` (`cn` or `global` for an explicit env or `method: "user"`,
otherwise `"auto"`); inherited `SIMPLEX_REGION_FILE` values are always stripped
and never set so `localmodels` exclusively owns `$LOCALMODELS_STATE/region.json`
and offline `localmodels` commands never block on an npm probe. Across the
`linger <-> localmodels` seam, enforce 2×2 version-skew compatibility
(`Old Linger + New kit` and `New Linger + Old kit`): never share a multi-writer
file with `localmodels`, keep cross-process schemas additive-only, ignore
unknown extra fields on read, and degrade cleanly when optional fields or newer
schemas appear. The contract is in `scripts/installs/README.md`.

Verified downloads stop reading on explicit cancellation even when a response
body ignores the fetch signal. They retain the caller's abort reason, cancel
the reader and keep only resumable partial bytes; cancellation never waits
for the idle timeout or moves on to another mirror.
Rebuilding the checksum of a saved resumable partial also uses the caller's
signal, so cancellation stops local reads before another request starts and
leaves the partial file intact for the next attempt.
If that saved file already matches the trusted checksum, publish it without
another network request; the usual cancellation and atomic-rename checks still apply.

Move a freshly downloaded or unpacked file or folder into place with
`renameRetrying` from `fs-retry.ts`: on Windows antivirus and indexing hold
new files for a moment, and a plain rename then fails with EPERM.
Cancellation is checked before every rename attempt, including after a
retry wait, so a cancelled installation cannot publish the waiting file.

Setting `LINGER_LOCALMODELS_DEV_PYTHON` and `LINGER_LOCALMODELS_DEV_MODULE_DIR`
to absolute paths runs a local `localmodels` checkout instead of fetching the
published kit, and `LOCALMODELS_DEBUG` (`simulate` or `tiny`, or
`~/.config/localmodels/debug.json`) passes straight through to `localmodels`.
