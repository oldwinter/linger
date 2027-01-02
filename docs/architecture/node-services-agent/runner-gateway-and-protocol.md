# Agent Service: Runner Gateway, Protocol Gates, and Capabilities

Detailed Runner Gateway transport liveness, plugin inventory, model source, runtime setup, `service_features` negotiation, Computer version gates, session recovery/compaction gates, background waits, and local Skill scanning/packaging for `apps/node-services/src/agent`. Paths are relative to `apps/node-services`.

## Transport Liveness and Plugin Inventory

- Runner Gateway counts WebSocket `ping`/`pong` control frames as transport
  liveness for accepted Runner connections, grants one bounded wake-drift grace
  window with a `ping` probe when the heartbeat timer fires significantly past
  its deadline (such as after host suspend/wake or an event-loop stall), and
  closes timed-out Runner connections with RFC 6455 application close code
  `4000`.
- The Gateway advertises `local_plugins` and sends owner configuration only to
  Computers that reported a plugin inventory on the current connection.
  An empty inventory confirms support. A daemon version or persisted snapshot does not.
  Read `plugin_inventory` from the Computer diagnostics frame, independently
  of the Runtime list. Keep it scoped to that connection and project the
  same redacted plugin fields for configuration and inventory updates.
  Explicitly disabled or removed ACP plugins on a connected Computer reject
  placement as model_not_offered without waiting for a transient outage.
  Match a successful reply to the requested plugin ID and, when specified,
  the package fingerprint. A disconnect after dispatch can leave
  the update unconfirmed. Refresh Computer inventory before retrying.

## Model Source, Runtime Setup, and Feature Negotiation

- A Computer's model source is the Daemon's too
  (`runner-gateway/runner-local-capabilities.ts`, `modelSource`). Agent Service
  sends `execute` `model_source` only to Computer 0.54.0 or later
  (`FIRST_MODEL_SOURCE_COMPUTER_VERSION`), because an older one closes the
  connection on a kind it cannot decode, and maps the Computer's refusals in
  `executor/http/local-computer-http.ts`. A BYOK key stays inside the request
  and the envelope; it is never logged, stored or returned. A command with a
  BYOK input goes only to Computer 0.56.0 or later
  (`FIRST_BYOK_ENDPOINT_COMPUTER_VERSION`), whose welcome also names the
  `byok_endpoint` service feature. A BYOK input carrying `concurrency` goes only
  to Computer 0.77.0 or later (`FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION`), whose
  welcome also names the `byok_concurrency` service feature.
  Send self-hosted discovery and apply requests only to Computer 0.83.0
  or later. Advertise `self_hosted_models` to these Computers so they can
  include a separate redacted connection summary in model-source status.
- One-click managed Runtime setup (`execute` `runtime_setup` in
  `runner-gateway/runner-local-capabilities.ts`, `runtimeSetup`) and
  `execute` `model_source` with `runtime: "antigravity"` go only to
  Computer 0.79.0 or later (`FIRST_RUNTIME_SETUP_COMPUTER_VERSION`), because an
  older Computer rejects unknown command kinds or runtime values and closes the
  connection. `submit_code` OAuth codes stay inside the transient request and
  envelope and are never logged, stored, or echoed back. `runner.welcome` also
  advertises `runtime_available_version` and `antigravity_model_source` so
  Daemons can publish `available_version` on `RuntimeDiagnostic` rows and
  `status.runtime: "antigravity"` on `ModelSourceStatus` after welcome without
  breaking older Agent Services.
- Runtime stop-hook bridging (`stop_hook` on `provider.prepare`,
  `operation.prepare`, and `operation.start`) goes only to Computer 0.57.0 or
  later (`FIRST_STOP_HOOK_COMPUTER_VERSION`), because an older Computer rejects
  unknown envelope fields and closes the connection; Runs on older Computers
  rely on `RunLoop`'s post-hoc reply check (`reply_not_sent` / `reply_undelivered`).
- Typing-intent Layer-2 cold-Room prefix warm-up (`warm_prefix: true` on
  `prepare` with `target: "provider"`, parsed conservatively from TeamHub's
  `context.prepare` SSE wake payload and threaded through `ExecutorRegistry`
  and `RemoteCodexProvider` on both cold-activation and already-ready presence
  hints) is emitted only for `pi` runtimes and only to Computer 0.80.0 or later
  (`FIRST_ROOM_PREFIX_WARMUP_COMPUTER_VERSION`, plus source builds reporting
  `dev`), because older Computers reject unknown envelope fields and close the
  connection. Compose-intent presence hints (`warmPrefix: true`) wake standby
  local Pi models on cold activation and on already-ready idle Runtimes
  (recycling an idle Runtime when the loaded model changes `instructionTier`),
  while browse-only presence hints skip local model wake. Browse-only presence
  hints stay on `PRESENCE_PREPARATION_CONCURRENCY` (`2`), while compose-intent
  presence hints bypass it and instead serialize per `composeScopeKey` (each
  Local Computer ID, concurrency `1`) outside a bounded global compose pool
  (`COMPOSE_PRESENCE_CONCURRENCY = 16`) so slow local-model loads never starve
  browse hints or unrelated Computers. Browse-only presence hints for a Context
  with an in-flight compose wake skip before acquiring
  `#presencePreparationOperations` or awaiting `runContext` so repeated
  same-Room heartbeats cannot pin the global browse slots. Lifecycle operations
  that queue on `runContext` (`updateAgent`, `deleteAgent`, `subscribeUnbind`,
  terminal store-sync, `suspendContext`, `startContext`, `resumeContext`, and
  registry `close`) synchronously abort in-flight compose presence wakes before
  queuing; permanent teardowns also abort unused preparation activations
  stickily, while `suspendContext` uses non-sticky
  `abortUnusedPreparationActivation` so a later `resumeContext` on the same
  executor succeeds.
- `local_model_unavailable`, `model_gateway_unavailable`,
  `byok_authentication_failed`, and `runtime_failure_detail` in
  `runner.welcome`'s `service_features` go to every Computer that receives the
  field: the Go Daemon decodes the list as strings and ignores a value it does
  not know. A Daemon that sees `local_model_unavailable` reports a Pi Run whose
  local model it could not load with that failure code (otherwise falling back
  to `model_unavailable`); one that sees `model_gateway_unavailable` reports a
  Run whose local model gateway it could not start or reach with
  `model_gateway_unavailable` (otherwise falling back to `execution_failed`);
  one that sees `byok_authentication_failed` reports a BYOK Run whose upstream
  endpoint rejected its API key with `byok_authentication_failed` (otherwise
  downgrading to `authentication_required` on the wire); one that sees
  `runtime_failure_detail` attaches a redacted, bounded single-line `detail` to
  `operation.failed.error.failure` (otherwise omitting it). For older TeamHub
  releases that reject `byok_authentication_failed` or `terminal.failure.detail`
  with HTTP 400, `ContextRuntimeState.finishLocalRun` downgrades
  `byok_authentication_failed` to `authentication_required` (preserving
  `detail`) or drops `detail` and retries once.
  TeamHub must accept each code before an Agent Service announcing the feature
  reaches it.
- `remote_audio_metadata` allows the Computer to identify a remote Kit on
  speech and TTS snapshots. Deploy TeamHub support before advertising it.
  The Computer omits the optional field for older Agent Services.
- `dynamic_reasoning_efforts` is advertised to every Computer (a Daemon
  ignores an unknown feature); a Daemon filters `runner.hello` to the legacy
  seven-value set so older Agent Services accept it, and publishes the full
  model-advertised efforts in `runner.runtime_diagnostics` once welcome names
  `dynamic_reasoning_efforts`.
- `runtime_available_version` in `runner.welcome`'s `service_features` is
  advertised to every Computer (a Daemon ignores an unknown feature); a Daemon
  that sees it includes optional `available_version` on `ready` runtime entries
  in `runner.runtime_diagnostics` when the locked harness release is newer than
  the active binary, and omits it when talking to an older Agent Service.
- `antigravity_usage_provider` and `pi_usage_provider` in `runner.welcome`'s
  `service_features` are advertised to every Computer (a Daemon ignores an
  unknown feature); a Daemon that sees them reports `provider: "antigravity"`
  / `"pi"` on Antigravity / Pi terminal `RunUsage` entries, and downgrades to
  `"unknown"` (including on retained event replay) when talking to an older
  Agent Service. TeamHub accepts both `"antigravity"` and `"unknown"` for
  `antigravity` runs, and both `"pi"` and `"unknown"` for `pi` runs.
- `execute` `download_source` goes only to Computer 0.75.0 or later
  (`FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION`). An older Computer closes the
  connection on a kind it cannot decode, so Agent Service refuses the command
  before sending it. Optional `source` on local-model download progress is sent
  only when `runner.welcome` names `local_models_download_source`.

## Background Wait, Session Recovery, Compaction, and Local Skills

- `operation_background_wait` in `runner.welcome`'s `service_features` is
  advertised to every Computer (a Daemon ignores an unknown feature); only a
  Daemon that sees it emits `run.background_waiting` and
  `run.background_resumed` events. While an Antigravity turn enters
  `waiting_background` (following `end_turn` or a `Stop` hook with
  `fullyIdle: false` while native non-daemon background tool calls remain open),
  `RunnerOperation` tracks `phase: "waiting_background"` and active
  `background_tools`, `ModelLease.suspend()` yields the `ModelQueue`
  concurrency slot. `ModelLease.resume()` reclaims it through the queue at the
  Run's priority, subject to the endpoint's capacity and cooldown. Operation
  events and acknowledgements continue while the lease waits. Only Runs
  holding a slot can be asked to yield. On reconnect, retained running
  Operations retry their model leases in priority order before the Gateway
  wakes callers waiting for the Computer. Connection replacement clears old
  model waiters before reconciliation, so a late close preserves the new
  connection's queued resumes. Incoming steers wake the session directly with
  `session/prompt` while active turns receive steers via Antigravity's
  `PreInvocation` hook (`injectSteps`). Before waiting up to 30 minutes on
  shell-only open commands in a Room Run, the Daemon may send a read-only
  `runtime_hook` `stop` probe (`background_wait: true`,
  `stop_hook_active: true`): `room-reply-guard` checks TeamHub without blocking
  or mutating `blockedRuns`, `RunLoop` suppresses `replyConfirmed` whenever the
  Run resumed an earlier attempt or has any queued/applied steer, and
  `RemoteCodexProvider` returns `{ action: "allow", reply_confirmed: true }` so
  the Daemon can settle immediately; older Agent Services short-circuit on
  `stop_hook_active: true` and omit `reply_confirmed` for safe degradation.
- `previous_session` on `operation.start` goes only to Computer 0.63.0 or later
  (`FIRST_PREVIOUS_SESSION_COMPUTER_VERSION`), because older Computers reject
  unknown envelope fields and close the connection. On `session_not_found` or
  `context_too_long`, `RunLoop` silently requeues the Run, clears the persisted
  Runtime Session with `recovery_reason` (asserting `sessionMaterialized: true`
  when prior progress occurred so first-run Pi/Claude sessions still export
  their transcript), and reactivates in a fresh native session so the Run
  resumes with inlined recent messages and an exported transcript referenced in
  `<system-reminder>` (wire field gated on Computer 0.63.0+; current Daemon
  builds write `./playground/.previous-context/<idx>.md`). Fresh-session runs
  with durable in-run progress (tool calls, file changes, or confirmed applied
  steers, which are preserved into the fresh claim) and previously yielded runs
  can recover silently from `context_too_long` up to
  `MAX_CONTEXT_TOO_LONG_SESSION_RECOVERIES_PER_RUN` (3) times per Run, while
  zero-progress fresh-session `context_too_long` failures fail immediately
  without looping.
- Pi idle session compaction (`execute` `session_compact` with
  `runtime_type: "pi"`) goes only to Computer 0.65.0 or later
  (`FIRST_PI_SESSION_COMPACTION_COMPUTER_VERSION`), because older Computers
  reject `"pi"` in `SessionCompact.runtime_type` and close the connection.
  Codex and Claude session compaction stay enabled regardless of that gate.
- Antigravity idle session compaction (`execute` `session_compact` with
  `runtime_type: "antigravity"`) goes only to Computer 0.66.0 or later
  (`FIRST_ANTIGRAVITY_SESSION_COMPACTION_COMPUTER_VERSION`), because Computers
  on 0.65.0 and earlier reject `"antigravity"` in `SessionCompact.runtime_type`
  and close the connection.
- `antigravity_history` in `runner.welcome`'s `service_features` is advertised
  to every Computer (a Daemon ignores an unknown feature); only a Daemon that
  sees it returns `antigravity_transcript` history inspection results. Agent
  Service gates detached Antigravity history reads
  (`FIRST_ANTIGRAVITY_HISTORY_COMPUTER_VERSION`) and Antigravity `model_invoke`
  (`FIRST_ANTIGRAVITY_MODEL_INVOKE_COMPUTER_VERSION`) on Computer 0.67.0 or
  later.
- Local Skill scanning (`execute:skills_scan`) and packaging
  (`execute:skills_package`) read whitelisted Runtime Skill directories on disk
  directly and do not require the target Runtime to be live in
  `connection.hello.runtimes`. Gate dispatch strictly on the Daemon's protocol
  version (`FIRST_EXTENDED_LOCAL_SKILLS_SCAN_COMPUTER_VERSION`,
  `FIRST_LOCAL_SKILL_IMPORT_COMPUTER_VERSION`, and
  `FIRST_DSH_LOCAL_SKILLS_COMPUTER_VERSION`, returning
  `LOCAL_SKILL_CAPABILITY_UNAVAILABLE` only for outdated Daemons) and emit
  `LOCAL_RUNTIME_UNAVAILABLE` for `LocalRuntimeUnavailableError`.
