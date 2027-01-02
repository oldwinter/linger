# Local Models, Kit Lifecycle, Engine Upgrades & Audio Bridges

> Extracted verbatim from `apps/computer/AGENTS.md`.

## Local-Model Library & Kit Lifecycle

- It executes the local-model library actions a Computer owner chose
  (download, cancel, load, unload, remove, refresh) through the same Kit HTTP
  client as inference. Only the Daemon receives the supervised server's
  management credential. Keep it out of Pi, logs and persisted state.
  The Daemon starts and closes only its supervised Kit
  server. An explicitly configured server, including a loopback URL, is an
  independent deployment. Its HTTP client has no lifecycle authority.
  - Desktop quit (`Library.StopAll`, owner-only `POST /localmodels/stop`,
    `stop_localmodels: true` on `POST /shutdown` or the offline Daemon CLI)
    fences pending requests, asks the local Kit to save resume state, cancel
    jobs and shut down engines and voice, then closes the supervised child.
    Only installations without `localmodels.model_lifecycle` use legacy
    Daemon recovery and shutdown. A failed operation cannot switch paths.
  - External foreground physical desktop leases (`externalForegroundLease`,
    configured via `ExternalForegroundLeaseRequest` / `ExternalForegroundLeaseSnapshot`,
    drive mode only, 15s default / 60s max TTL) are coordinated over owner-only
    `control.Server` (`GET/POST /desktop/foreground-lease`, `POST /desktop/stop-all`)
    and FIFO Desktop stdio (`desktop.foreground_lease`, auto-released on stdin
    EOF). While a lease is active, focused physical CUA inputs fail closed
    (`COMPUTER_FOREGROUND_LEASE_HELD`, `errNotSent`, clamped `retry_after_ms`,
    and structured `escalation_hint` preserved across `toolServer` and QuickJS
    `fatalAutoContextCodes`) while headless browsers and eligible non-focus
    macOS background AX clicks, scrolls, and `AXValue` `type_text` calls
    continue concurrently (falling back to `holdFocusedInput` only if AX typing
    becomes ineligible). On macOS (`darwin`), `PrefixWarmupRunner` and
    non-streaming background `model_invoke` calls targeting a managed local
    loopback Kit defer lock-free up to 8s (exiting immediately on `ctx.Done()`)
    when `defer_local_unified_memory` is set; remote Kits, BYOK, and
    non-`darwin` hosts never defer.
  - Headless `linger-computer daemon stop` and self-updates default to
    `stop_localmodels: false` (keeping loaded models warm); pass `--stop-models`
    to unload them. Desktop `before-quit` explicitly stops local models before
    terminating the Daemon.
  - Managed restore uses a coalesced status refresh during local activation and
    refreshes on completion, including skipped and failed loads. On POSIX,
    cancellation gives the Kit restore process up to two seconds to retire
    its own job before forcing exit. Explicit stop retains its own deadline.
  - On startup, `Library.StartStartupRestore` waits for the installer lock,
    starts the selected managed server, and requests recovery from Kit. Kit
    reuses healthy engines and honors explicit standby. The Daemon owns the
    selected source, Agent activity leases and Pi catalog publication.
    A plain server restart, hot swap or validation never initiates shutdown.
  - `linger-computer-daemon model-source apply` is the sole atomic writer of
    `model-source.json`, accepting `--claude-path`, `--codex-path`, `--pi-path`,
    `--antigravity-path`, and the legacy no-op `--bundled-pi-path` flag.
    Pi selection stays with runtime discovery. The daemon never persists Pi paths.
    BYOK retains explicit concurrency (1..32) for peers advertising
    `byok_concurrency`, saved credentials, supported reasoning efforts and
    manual context limits. Refresh automatic limits from the provider model
    list off the user turn. Explicit limits and positive legacy pins win.
    Match the full model ID and reuse metadata only for the same endpoint
    and credentials. Verify OpenAI Chat structured output only on save.
    Never infer an engine or probe private control paths based on an API URL.
  - For managed models the Kit owns engine classification, structured
    output support, thinking controls, prefill planning, and concurrency.
    Consume `localmodels.model-runtime/v1` on both hosts, bound to the
    selected model and instance. Use `inference.pi_adapter` for Pi compat,
    effort mappings, structured thinking disable and the optional UI budget.
    Never infer controls from provider names, URLs or a previous Pi profile.
    After a clean `ui_exec`, use the negotiated field for 96 reaction tokens
    on that model only. Skip planning, errors and warm-ups. HTTP 400 disables
    the hint for that model in the process. Use `instance_id` to fence
    asynchronous work, even when a reload reuses its endpoint. Check the
    selected runtime's instance and revision before reusing a chat binding. Pi session
    identity and recovery follow the existing Daemon lifecycle. The Kit's
    `session_lookup` is capability metadata only. On a cold resume, ask the
    active Kit for a live model-wide disk check. Use the shared Kit HTTP
    client for resident status, cache evidence, Room warm-up and input
    token counts on capable Kits. Keep legacy serving hints and direct
    counters scoped to older installations. Bind replies to the current load and Kit generation. Independent
    discovery reads public projections only, with no local bootstrap.
    Pi uses the Kit chat endpoint for supervised Kits advertising chat and
    for explicitly connected independent Kits. Preserve supervised selectors
    and bind them to the current library ID and load. Independent connections
    use a provider per origin and model. The private connection in
    `remote-kits/<provider>.json` survives Pi profile regeneration. Preserve
    older chat profiles that only have Pi credentials. Only bind chat protocols
    the Kit serves. Other deployments stay visible for management.
    Require explicit audio consent in Settings or via `--kit-audio` with
    `--kit-url` before sending any audio or
    synthesis text to an independent Kit. Remote catalogs are read-only.
    Use the Kit HTTP client for ASR, TTS, full catalog reads and voice lists
    when the server advertises audio. Keep local lifecycle controls on the
    deployment host and legacy sidecar inference for pre-audio installations.
    Only a resident Daemon can bind a supervised endpoint. Never recover from
    a Kit error by switching a chat request to an engine or BYOK.
    Pre-HTTP Kits use `library_cache_reader` or `library conversation-cache`.
    Only the Kit interprets
    cache directories and files. Only a
    confirmed miss can trigger rotation above 6,144 estimated tokens.
    When the query is unavailable, continue the resume. Never cache the
    answer. New sessions, warm sessions and resumes after yield bypass
    the query.
    Managed loads require a valid `localmodels.prefix-warmup/v1` plan for static warm-up.
    The Kit owns the additive request options. Linger supplies prefix IDs and
    anchors, and Pi owns the static prompt, tools and session-free execution.
    User leases preempt idle steps. Never infer opt-ins from engine names.
    After the plan's own steps, prefill the optional `voice` prompt of the
    static-prefix bundle as `linger-voice`, tool-free and at a call's effort,
    with an idle step's request. A plan without idle steps skips it, because
    voice must not hold RAM between calls. The anchor stops the prefill before
    the call context, so renaming an assistant or a Room keeps it valid.
    Retry failed static warm-ups after 15, 30 and 60 seconds per load and
    prefix fingerprint. Never mark a failure as warmed. A direct oMLX retry
    due during a user lease waits for the final lease to end.
  - For a pending `runtime.probe_key`, wait in the background for Kit's
    instance-bound HTTP capacity measurement and publish the result immediately.
    Keep the loaded endpoint usable with one slot while capacity is pending
    or inconclusive. Defer prefix warm-up until the probe finishes. Never
    discover managed capabilities through direct status, props, or chat
    requests. Deploy a Kit with the serving contract before this Daemon.
  - Resolve a verified Kit for local deployments. BYOK uses provider APIs
    directly. Subscription uses the native runtime. Neither requires Python.
    Consume the optional `localmodels.model-runtime/v1` on a matching live
    status row. Use its effective limits and treat its revision as opaque.
    Missing or incompatible projections leave the existing serving contract
    intact. Keep lifecycle operations, engine-specific adapters, telemetry
    and warm-up decisions in the Kit. The Daemon owns credentials, destination
    checks, HTTP and persistence. Require Kit `0.2.10rc1` or later for managed
    inference and check both
    policies before activation or rollback. Keep network repair off the Computer
    connection path. Revalidate parked candidates before exposing them.
    Native Go inference tests use the configured development Kit, a paired
    checkout or the verified Desktop pin. See the Daemon README for setup.
    The Pi extension reads stream field names from the Kit and consumes events
    locally.

## Signed Kit Resolution, Component Updater & Engine Upgrades

- Signed `localmodels` kit resolution and component updater
  (`internal/localmodels/kit_manifest.go`, `kit_active.go`, `tool_handle.go`,
  `kit_unpack.go`, `kit_smoke.go`, `kit_updater.go`): on startup (and in
  stateless `localmodels`, `model-source`, and `setup-*` CLI paths), the
  Daemon verifies any `<toolsRoot>/active.json` record
  (`linger.localmodels-active/v1`) fail-closed against the pinned Ed25519
  `keyId` registry, Schema v2 compatibility gates (`cliContract` major `3`, `4` or
  `5`, `archiveLayout` `npm-package-v1` or dual-layer `npm-package-v2` with
  content-addressed shared Python runtime under `<toolsRoot>/python/<sha256>`,
  `LINGER_APP_VERSION` vs `min/maxLingerVersion`,
  `minDaemonVersion`, `maxCatalogModels`, required disk/HTTP contracts), and non-symlink `<toolsRoot>/<sha256>/tool.json`
  (plus `<toolsRoot>/python/<runtimeSha256>/runtime.json` for v2)
  integrity, activating it when newer than the bundled baseline and retiring
  stale or incompatible records on startup while leaving
  `LINGER_LOCALMODELS_DEV_*` untouched. `Library`, `ModelSource`,
  `SpeechLibrary`, and `TtsLibrary` share one lock-free atomic `ToolHandle` so
  in-process kit swaps bump the tool generation, automatically invalidate
  cached Speech/TTS support probes and TTS voice lists, and asynchronously
  refresh wired `SpeechLibrary`/`TtsLibrary` publishers without restarting the
  Daemon. `KitUpdater` (`kit_updater.go`, `kit_auto_update.go`,
  `kit_unified.go`) performs background channel polling (90 s initial delay
  plus bounded jitter, 6 h interval; disabled in Desktop-managed daemon mode
  when `desktop` config is present, where Desktop's `BundleUpdater` is the
  sole update decision source via signed Schema 3 `app-manifest.json` and
  `ApplyUnified`, and disabled under `LINGER_LOCALMODELS_DEV_*`) against
  signed channel feeds for standalone headless daemons. Channel subscription defaults fail-closed to `["stable"]` regardless
  of bundled baseline version (including `.devN`, `rc`, formal semver, or
  empty baselines); opting into `next` requires an explicit channel policy
  (`LINGER_LOCALMODELS_UPDATE_CHANNEL` > `LINGER_UPDATE_CHANNEL` / Desktop
  `beta`/`canary` > `computer.json` `local_models.update_channel`, which
  polls `["next", "stable"]`), an explicit `--channel next` CLI/control
  request (which persists `requestedChannel: "next"` in `active.json` so it
  survives restarts even on a formal baseline until overtaken or rolled back,
  while unsolicited `next` records under default `stable` are retired with
  `active_channel_disallowed`), or a direct `/manifest.json` feed URL.
  Channel checks probe `channels/v5/<ch>/`, `channels/v4/<ch>/`, then the root
  `channels/<ch>/`. An older track is tried only when the newer one is absent (HTTP 403/404) or ineligible for
  non-kill-switch reasons such as partial rollout exclusion or a higher
  version floor — never bypassing an explicit `rollout.percent == 0`
  kill-switch, a locally rejected version in `rejected.json`, or a channel
  verification/policy failure (such as an invalid Ed25519 signature).
  Explicit HTTP 403/404 responses on a versioned channel (even if the legacy root probe
  encounters a 5xx or transport error) or on root mean the channel pointer is
  unpublished and never fall back to npm dist-tags; region-ordered npm
  dist-tag fallback runs strictly on transport/DNS/timeout or HTTP 5xx CDN
  outages (optional `LINGER_LOCALMODELS_KIT_FEED_URL` overrides the default
  feed URL). Every outbound HTTP request is a strictly read-only HTTPS `GET`
  with constant `User-Agent: linger-computer-daemon`, no cookie jar, no
  client-added query strings, and redirect
  `Referer`/`Cookie`/`Authorization`/`X-Forwarded-For` stripping;
  `computerID` is used strictly locally in `IsInRollout` SHA-256 bucketing.
  In standalone headless daemons when automatic runtime updates are enabled
  (persisted default `true` in `0600` `<toolsRoot>/auto-update.json`;
  overridable via `LINGER_LOCALMODELS_KIT_AUTO_UPDATE=0|1`), background polls
  silently apply ONLY signed, non-prerelease `stable` `npm-package-v2` thin
  kits (never auto-applying `next` or prerelease candidates even when opted
  into `next`) through the same verification, smoke-test, job-quiesced
  hot-swap, and automatic-rollback pipeline, with deterministic
  per-`<version>:<sha256>` retry backoff and failure suppression to prevent
  retry loops; turning the toggle off falls back strictly to metadata-only
  checks plus manual apply. In Desktop-managed daemon mode (`desktop` config
  present), background polling and silent daemon auto-apply are disabled so
  Desktop's unified Schema 3 `BundleUpdater` -> `ApplyUnified` path is the
  sole update orchestrator.
  On apply, it reuses any already-verified shared Python runtime for
  `npm-package-v2` kits (downloading only the thin kit on cache hit) or
  downloads via region-ordered mirrors over `netguard`-hardened HTTPS with
  exact SHA-256 verification, unpacks safely with POSIX `0700`/`0600`
  permissions (Windows owner-only private ACLs) and PEP 552 `.pyc` source
  mtime preservation, runs isolated pre-activation smoke checks
  (`capabilities --json`, `library status --json` validated through
  `mapStatusWithSpecs` with non-nil host metadata and rejection of total
  model-row wipeouts, plus `speech status --json` / `tts status --json` when
  declared in `capabilities`), waits only for active CLI download/load/unload
  jobs (`ActiveJobCount`) without disturbing active LLM inference leases,
  persists the verified bundled baseline in
  `<toolsRoot>/bundled.json` (`linger.localmodels-bundled/v1`) before the
  first bundled-to-active swap so restarts, rollbacks, incompatible/corrupt
  `active.json` retirements, and kit GC never lose the baseline, atomically
  updates `active.json` and `computer.json`
  (`computerconfig.UpdateLocalModelsTool`), runs
  `kit migrate --base-dir <dir> --json` against the candidate kit before
  exposing it on `ToolHandle`. Under `Library.refreshMu`, verify status using
  the candidate's own transport, including the supervised HTTP handshake
  and loaded chat bindings when advertised. Commit the live Pi profile
  with the new tool. Roll back to the prior Kit on failure and record
  `<version>:<sha256>` in `rejected.json` on confirmed `kit migrate` failure
  (non-zero exit, timeout, `ok: false`, or non-empty `errors`) or live
  verification failure (including a previously populated library silently
  dropping to 0 models or a cold library dropping all raw model rows), while
  preserving active LLM inference leases and aborting/restoring cleanly
  without blacklisting when `StopAll` or cancellation interrupts activation.
  The owner-only control socket exposes `GET /localmodels/kit-update` and
  `POST /localmodels/kit-update` (`check`, `apply`, `rollback`, `dismiss`,
  `set_auto_update`), and `linger-computer-daemon localmodels update`
  delegates to a live Daemon when reachable or runs standalone when offline.
  Over the Runner Gateway
  (`internal/daemon/local_models_kit.go`), the Daemon publishes sanitized
  `runner.local_models_kit` status frames (on welcome, immediately on state
  changes, and throttled every 1.5s while downloading) and handles
  owner-verified `execute` `local_models_kit` commands only after
  `runner.welcome.service_features` names `local_models_kit_update`, includes
  installed per-engine runtime versions (`current_engines`, read from verified
  `active.json` manifest engines or passively from
  `<moduleDir>/localmodels/engine-families.json` / `catalog.json` +
  `engines*.json` locks via `kit_engines.go`, using only the adjacent
  `engine-update-policy.json` for repository and version mappings) only when
  `local_models_kit_current_engines` is advertised, and includes silent
  auto-update preference/audit fields (`auto_update_enabled`,
  `auto_update_env_forced`, `auto_updated`, `auto_updated_at`,
  `previous_version`, `rollback_available`, `release_notes_url`,
  `auto_update_skip_reason`, `auto_update_last_error`) only when
  `local_models_kit_auto_update` is advertised.
- In-place inference engine upgrades (`internal/localmodels/library_engine_upgrade.go`,
  `status.go`, `tool_version.go`): parses optional per-model `installed_engine`,
  `target_engine`, and `engine_update` drift fields from `library status --json`
  (stripping `engine_update` and downgrading `ENGINE_UPGRADE_UNSUPPORTED` /
  `MODEL_BUSY` refusals unless `runner.welcome.service_features` names
  `local_models_engine_upgrade`), gates `ActionUpgradeEngine` on kit capability
  (`engineUpgrade` in `tool.json` / `compatibility.json` or `cliContract >= 3.2`,
  refusing older kits with `ENGINE_UPGRADE_UNSUPPORTED`), requests
  `upgrade_engine` with `stage_only` followed by an atomic
  `activeLeases` re-check before swapping loaded models (or single-phase swap
  for `idle` models and `force_terminate: true`), overlays live `staging` /
  `waiting_for_idle` / `restarting` state while advancing `observed_at` and
  preserving `model.State = "loaded"`, defers loaded-model swaps when
  `activeLeases > 0` either initially (`defer_until_idle`) or if a Run arrives
  during staging (launching automatically when the final `AcquireUse` lease
  releases, and allowing `cancel` to clear a queued deferral), holds
  `EnsureLoaded` during the `restarting` swap phase, cancels
  pending Kit probes and invalidates prefix warm-ups, unconditionally calls
  `Refresh` and `runtimeChanged()` on completion, and preserves
  `model.State = "loaded"` with `upgrade_state = "rolled_back"` on automatic
  rollback (clearing stale notices whenever `engine_update` is absent or no
  longer available).
- Stateless `linger-computer-daemon localmodels setup-inspect`,
  `setup-check`, and `prepare` serve pre-enrollment setup. Each command
  uses one temporary supervised server, including hardware inspection.
  Only Kits predating HTTP management use their existing CLI paths.
  Never rerun an HTTP operation through the CLI on failure.
  `prepare` downloads and loads under the offline lifecycle lock, waits
  read-only on a pre-existing `operation.sqlite`, never creates that file,
  and refuses with `DAEMON_OWNS_STATE` when `GET /localmodels/owner` reports
  that a live Daemon owns the same state directory. Model-source writes stay
  on `model-source apply`.
- Otherwise it never chooses a model on its own: it loads only the downloaded
  model a Run names, never downloads a model, and never unloads another one to
  make room. Fit, placement and recommendation come from `localmodels`.

## Local Speech (ASR) & TTS Bridges

- When `runner.welcome`'s `service_features` includes `local_voice_asr` (the
  Agent Service names it only while `LINGER_LOCAL_SPEECH` is on), it
  runs the speech catalog and transcription bridge
  (`internal/localmodels/speech.go`, `internal/daemon/local_speech.go`):
  reporting sanitized `runner.local_speech` snapshots (never sending `base_url`
  or `key_file` over the wire), handling `execute:local_speech_action`, and
  relaying `execute:local_asr_transcribe` to the selected audio deployment.
  Starting with 0.82.0, relay an explicit `is_final` as `X-Linger-ASR-Final`
  (0 for preview, 1 for final). Return `loop_detected` only for an explicitly
  requested preview that hit the Qwen3-ASR repetition guard. Omit both fields
  with legacy peers because their envelope decoders are strict.
  A download or load is answered on its first Kit event. Missing the answer
  deadline leaves the job and its HTTP event stream running. Reconnect only
  the event read and skip events already delivered. Throttle snapshot updates
  without polling status mid-job and reconcile on completion. Download progress across LLM, Speech, TTS, and
  engine-upgrade staging is merged monotonically in the Daemon (holding
  high-water bytes and download source across multi-file verification steps,
  throttling mid-download step flips, propagating `bytes_per_second: 0` once
  done bytes stop advancing for the stall grace window so stalls reach TeamHub
  and Web, preserving byte-bearing future progress phases under wire step
  `"download"`, capturing legacy non-JSON job stderr lines in a bounded redacted ring
  buffer with rate-limited `local_models.job_stderr` logs, and preserving active
  supervised download progress across concurrent `Refresh` and `phaseStarted`
  snapshots). `Tool`
  invocations strip inherited `SIMPLEX_REGION` and `SIMPLEX_REGION_FILE` and
  pass only `SIMPLEX_REGION` (`cn` or `global` for an explicit env or a
  `method: "user"` preference in Linger's private `<home>/installer/region.json`
  or legacy `<home>/runtime/region.json`, otherwise `"auto"`), never setting
  `SIMPLEX_REGION_FILE` so `localmodels` exclusively owns
  `$LOCALMODELS_STATE/region.json`. `KitUpdater`, `SearchCustomHub`, and
  `download_source` commands read Linger's private `<home>/installer/region.json`
  (`linger.installer-region/v1` / `simplex.region/v1`; `user` does not expire,
  `probe` lasts 6 hours and `fallback` 1 hour) plus legacy
  `<home>/runtime/region.json` only for `method: "user"` (cleared on `set` /
  `auto` convergence) and never mutate `$LOCALMODELS_STATE/region.json`. All
  `internal/localmodels` decoders (CLI JSON/JSONL, `runtime-index.json`,
  `library/models/*.json`, `{library,speech,tts}/jobs/*.json`,
  `{speech,tts}/runtime.json`, `tool.json`, and `region.json`) enforce 2×2
  version-skew compatibility (`Old Linger + New kit` and `New Linger + Old kit`):
  single-writer ownership (no shared multi-writer files with `localmodels`),
  additive-only schemas that accept minimal older payloads missing optional
  fields and newer payloads with extra unknown fields, and fail-closed read-only
  legacy disk fast paths that fall back to authoritative `Refresh` on
  unknown schema versions or parse errors. Speech and TTS share load
  supervision and cancellation by Kit job ID. Kit owns model switching,
  sidecar lifecycle and progress recovery via HTTP status.
  Only older installations use the following direct sidecar and disk paths.
  When a live Speech or TTS sidecar is reachable over direct
  loopback HTTP (`sidecar_http.go`, discovered from
  `$LOCALMODELS_STATE/runtime-index.json` with fallback to
  `<state>/{speech,tts}/runtime.json` and owner-only `api-key`, enforcing
  fail-closed loopback-only URL validation, `Proxy: nil`, redirect refusal, and
  Bearer auth), `configure`, `unload`, `ShutdownSidecar`, live runtime
  refreshes, and adopted `loading` polls talk directly to the sidecar's
  `/health` and `/v1/{speech,tts}/{status,config,unload,shutdown}` endpoints
  with zero Python forks while preserving full catalog rows and TTS
  `voicesCache`, falling back transparently to the Python CLI when the sidecar
  is stopped, unreachable, or returns an unsupported status code
  (`404`/`405`/`501`/non-JSON). Adopted Speech and TTS downloads read
  `$LOCALMODELS_STATE/{speech,tts}/jobs/*.json` with OS PID identity
  verification (`job_disk.go`) at zero Python forks until the job finishes or
  exits, then run one authoritative `Refresh`.
  A runtime in state `error` has its detail (the kit's `runtime.error`, else a
  generic `RUNTIME_ERROR`) copied onto the active or configured model's
  `error` without changing that model's state, and the first sidecar
  transcription failure of a streak (start failure or 5xx) and the next
  success each publish a fresh snapshot, so Settings shows the failure within
  seconds. If the installed `localmodels` build does not yet support `speech`, it
  reports `available: false` (`SPEECH_UNSUPPORTED`) without affecting LLM
  `local_models`. On Windows only the legacy path runs `localmodels speech` commands with
  temporary-file output and a private `speech-preload/sitecustomize.py` (plus a
  venv `.pth` when `frontends/speech-sv` exists) so Electron's inherited
  `PreferSystem32Images` policy does not load the older inbox
  `System32\onnxruntime.dll` ahead of `sherpa-onnx`, and sends loopback
  sidecar HTTP requests directly without any ambient proxy.
- When `runner.welcome`'s `service_features` includes `local_voice_tts` (named
  only for Daemons `>= 0.73.0` while `LINGER_LOCAL_SPEECH` is on), it runs the
  TTS catalog and synthesis bridge
  (`internal/localmodels/tts.go`, `internal/daemon/local_tts.go`): reporting
  sanitized `runner.local_tts` snapshots (never sending `base_url` or
  `key_file`), handling `execute:local_tts_action`, relaying
  `execute:local_tts_synthesize` (batch WAV), and (from 0.74.0, the first
  release that decodes them) streaming raw mono PCM16 chunks over
  `execute:local_tts_stream` / `local_tts.stream_chunk` /
  `cancel:local_tts_stream` via the selected deployment’s `/v1/audio/speech` endpoint
  without logging synthesis input text or instructions. Older `localmodels`
  kits lacking the `tts` subcommand degrade gracefully to `TTS_UNSUPPORTED`.
