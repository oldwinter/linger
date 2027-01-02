# Agent Service: Local Models, Kit Updates, and ModelQueue

Detailed contracts for local model library snapshots, `ModelQueue` concurrency and cooldown isolation, local model `service_features`, Kit/engine upgrades, pre-start model loading, and pre-start status / recovery activities for `apps/node-services/src/agent`. Paths are relative to `apps/node-services`.

## Local Model Library Snapshots and Actions

- A Computer's model library is the Daemon's; Agent Service stores none of it
  (`runner-gateway/runner-local-models.ts`). It records each
  `runner.local_models` snapshot in TeamHub (`recordAgentRuntimeLocalModels`),
  drops a revision at or below the connection's last, and keeps one snapshot
  per Computer in flight, sending only the newest after it, so TeamHub never
  stores an older one last. A failed record is logged, the connection stays,
  and the unsaved snapshot is written again after a backoff of 1 to 60
  seconds (at once when a newer one arrives) until TeamHub stores it or
  answers that it never will (a 4xx). `actOnLocalComputerModels` sends `execute` `local_models` only to a
  connection that has reported a library (an older Daemon would treat the
  command as a protocol error), and answers with the Computer's
  accept or refusal, `LOCAL_MODELS_ACTION_TIMEOUT` past the command's
  `expires_at` (at most 30 seconds; the Daemon never answers after that
  deadline, so the outcome is unknown, not refused), or
  `LOCAL_COMPUTER_OFFLINE`.

## Local Model `service_features`, Kit Updates, and Engine Upgrades

- Extended local-model diagnostics and debug metadata (`local_models_diagnostics`
  in `runner.welcome`'s `service_features`) are advertised only to Computer
  0.58.0 or later (`FIRST_LOCAL_MODELS_DIAGNOSTICS_COMPUTER_VERSION`), the
  first release that acts on it; every Computer since 0.52.0 decodes
  `service_features` as strings and ignores a value it does not know. A
  Daemon talking to an older Agent Service downgrades those snapshot and
  refusal fields to legacy values.
- Per-model local inference engine metadata (`local_models_engine` in
  `runner.welcome`'s `service_features`) is advertised only to Computer 0.61.0
  or later (`FIRST_LOCAL_MODELS_ENGINE_COMPUTER_VERSION`); a Daemon talking to
  an older Agent Service strips `engine`, `engine_label`, `concurrency`, and
  `host_ram_bytes` from `LocalModel` rows.
- Post-load local-model concurrency probing (`local_models_concurrency_probe`
  in `runner.welcome`'s `service_features`) is advertised only to Computer
  0.64.0 or later (`FIRST_LOCAL_MODELS_CONCURRENCY_PROBE_COMPUTER_VERSION`); a
  Daemon talking to an older Agent Service strips `concurrency_probing` from
  `LocalModel` rows. `ModelQueue` trusts `LocalModel.concurrency` only from
  Computers at or above `FIRST_LOCAL_MODELS_CONCURRENCY_PROBE_COMPUTER_VERSION`:
  a verified `N >= 1` pins the queue to `{ initial: N, max: N }`, disabling
  adaptive growth and reductions. The cooldown gate applies to BYOK.
  The BYOK account and each self-hosted server queue separately.
  Older Computers and unmeasured loads use the adaptive range
  `{ initial: 1, max: 8 }`. An already loaded model keeps its slot count while
  another library model loads.
- `local_models_external_holders`, `local_models_admission_v2`, and
  `local_model_loading_status` are advertised to every Computer (a Daemon
  ignores an unknown feature); a Daemon talking to an older Agent Service
  strips `external_holders` from `LocalModelPool` rows, strips elastic
  admission fields (`minimum_memory_bytes`, `degraded`, `requested_posture`,
  `effective_posture`, `degradation_reason`, `memory_pressure_warning`,
  `oom_retries`, `forced`, and error/refusal room fields) without
  `local_models_admission_v2`, and omits pre-`run.started`
  `status.changed` (`stage: "loading_local_model"`) events without
  `local_model_loading_status`. Sending `force: true` on `execute`
  `local_models` (`load`) requires Computer 0.70.0 or later
  (`FIRST_LOCAL_MODELS_FORCE_LOAD_COMPUTER_VERSION`), because an older Computer
  rejects unknown envelope fields and closes the connection.
- `local_models_storage` is advertised to every Computer (a Daemon ignores an
  unknown feature); a Daemon talking to an older Agent Service strips
  `host.models_dir`, `host.models_dir_exists`, and per-model `storage` from
  `LocalModelsSnapshot` frames.
- `local_models_catalog_v2` is advertised to every Computer (a Daemon ignores an
  unknown feature); a Daemon talking to an older Agent Service strips catalog v2
  presentation fields (`fits_now`, `group_id`, `display_name`,
  `suitability_rank`, `best_for_host`, `quant_method`, `bits_per_weight`,
  `quant_fidelity`, `engine_display_name`, `offload_mode`,
  `recommendation_reasons`, `baseline_comparison`, `quality_score`,
  `estimated_tokens_per_second`) from `LocalModel` rows.
- `local_models_best_for_tier` follows the same pattern for the per-tier
  presentation pick (`best_for_tier` on `LocalModel` rows): an older Agent
  Service would reject the unknown property, so only a Daemon told the feature
  sends it. TeamHub must accept the field before an Agent Service advertises
  the feature, because the snapshot relay records the row unchanged and an
  older TeamHub rejects unknown fields.
- `local_models_forward_compat` and `local_speech_forward_compat` are advertised
  to every Computer: the former lets a Daemon send `engine: "mlx"` and up to
  1024 `LocalModelsSnapshot.models` rows without tripping older Agent Services'
  enum or 256-item ceiling; the latter lets a Daemon send bounded ASCII Speech
  engine identifiers outside `sherpa-onnx`/`whisper.cpp` and empty degraded
  `quality_rating` values. TeamHub must accept these shapes before an Agent
  Service advertises either feature, because `RunnerSnapshotRelay` forwards the
  snapshot unchanged and an older TeamHub rejects `>256` local models,
  non-legacy Speech engines, or `""` `quality_rating` with HTTP 400.
- `local_models_kit_update` is advertised in `runner.welcome`'s
  `service_features` to every Computer (`>= 0.52.0`). `RunnerLocalModelsKit`
  (`runner-gateway/runner-local-models-kit.ts`) relays `runner.local_models_kit`
  status frames to TeamHub (`recordAgentRuntimeLocalModelsKit`) via
  `RunnerSnapshotRelay` (deduplicating identical consecutive status payloads on
  the same connection while always forwarding the initial report on connect) and
  forwards `actOnLocalComputerModelsKit` (`execute` `local_models_kit`) only to
  a connection that has reported `runner.local_models_kit`
  (`localModelsKitRevision > 0`), refusing older Daemons with
  `409 LOCAL_MODELS_KIT_UNSUPPORTED`. TeamHub must accept
  `/v0/agent-runtime/local-computers/local-models-kit` before an Agent Service
  advertises this feature. `local_models_kit_current_engines` is likewise
  advertised so newer Daemons include `current_engines` (installed per-engine
  runtime versions from the active/bundled kit) on `LocalModelsKitUpdateStatus`
  without breaking older Agent Services that enforce
  `additionalProperties: false`, and `local_models_kit_auto_update` is
  advertised for silent auto-update preference/audit fields and
  `set_auto_update` commands (refusing `set_auto_update` with
  `409 LOCAL_MODELS_KIT_UNSUPPORTED` when the connected Daemon did not report
  `auto_update_enabled`).
- `local_models_engine_upgrade` is advertised in `runner.welcome`'s
  `service_features` to every Computer (`>= 0.52.0`) so newer Daemons include
  per-model `engine_update` drift/upgrade metadata and `ENGINE_UPGRADE_UNSUPPORTED`
  / `MODEL_BUSY` refusal codes. `execute` `local_models` with action
  `upgrade_engine` (and optional `defer_until_idle` / `force_terminate`) goes
  only to Computer 0.76.0 or later
  (`FIRST_LOCAL_MODELS_ENGINE_UPGRADE_COMPUTER_VERSION`); older Computers return
  a structured `ENGINE_UPGRADE_UNSUPPORTED` refusal before any frame is sent.

## Local Pi Run Selection, Pre-Start Loading, and Recovery Activities

- For local Pi Run selection and prompt sizing:
  `runtimeModelCatalogForComputer()` overlays `runner.local_models`
  `effective_posture.context_tokens` when `state === "loaded"` and restores
  nominal `context_tokens` when a model returns to standby. Foreground Context
  activations (`queued_input`, `trusted_turn`, `preparation_input_recovery`,
  pending-work recovery, and `prepareNextRun`) and compose-intent presence
  (`warmPrefix: true` on cold activation or via `wakeLocalModelForPresence` on
  an already-ready idle Runtime) call `RunnerGateway.ensureLocalModelLoaded()`
  (`DEFAULT_LOCAL_MODEL_LOAD_WAIT_MS`, 10 minutes matching Daemon
  `defaultEnsureLoadTimeout`) before resolving `instructionTier` so standby
  local Pi models load and report their real posture before prompts are
  rendered (raising `LocalModelUnavailableError` / `local_model_unavailable` if
  loading fails; compose-intent presence skips opening `loading_local_model`
  Room status while prepared without a queued Run and abandons cleanly without
  tearing down an active Context on wake failure), while background, browse-only
  presence, and empty restore activations skip model wake. `ensureLocalModelLoaded()` retries
  downloaded `"failed"` rows (failing fast only on `absent`, `downloading`, and
  stopped-download error codes `DOWNLOAD_FAILED`, `NETWORK_UNAVAILABLE`,
  `DISK_INSUFFICIENT`), ignores unchanged pre-retry `"failed"` rows from
  unrelated snapshot revisions, grants a bounded reset-unload grace window
  (`UNCONFIRMED_RESET_UNLOAD_GRACE_MS`) after ack timeout when recovering
  `HEALTH_CHECK_FAILED` (and the full 10-minute budget once `"loading"` starts)
  while keeping `UNCONFIRMED_LOAD_GRACE_MS` for normal loads, continues awaiting snapshot transitions after
  `LocalModelsActionTimeoutError`, and scopes `#pendingLoads` and waiters to the
  active `connectionEpoch`. When `preflight` or `prepareNextRun` blocks on an
  unloaded model, `ContextExecutor` and `RunLoop` peek the next queued Run and
  open its Room status early with `status: "queued", stage: "loading_local_model"`
  off the activation handoff and `claimLocalRun` critical path (reverting to
  plain `"queued"` if activation aborts, goes offline, or recycles before
  claiming, while dropping stale `next_queued_run` previews on overlapping wakes),
  and `RunLoop` reuses that status session and serializes pre-start status
  before transitioning to `working`. When a running segment yields to higher-
  priority work (`ProviderRunYieldedError`), `RunLoop` chains
  `status: "queued", stage: "yielded"` and subsequent `onQueueWait` updates
  onto `preStartStatusPublish` (drained before requeue or finish and skipped
  after abort), and transitions back to `working` when the resumed segment
  starts (with `runtime-status.ts` stripping `stage: "yielded"` before
  `queue_ahead` on HTTP 400 fallback against older TeamHub releases). When a
  suspended background-tool `ModelLease` waits to reacquire a busy slot via
  `lease.resume()`, `RunnerOperationState.pushLeaseQueueStatus` surfaces queued
  and resumed `status.changed` events in FIFO order on the Operation's event
  stream. With `prestart_runtime_stages`, a queued
  model retry or context compaction opens a recovery activity on that session.
  At native handoff the Run closes a startup retry and carries an open
  compaction into its native activity so the same row receives its outcome.
  A startup that ends before handoff settles the activity with the Run.
  Startup activity conflicts recheck revocation while the provider waits. The
  status publisher orders this handoff while the provider stream continues.
  `ActivatedContextRuntime.prepareNextRun()` re-checks `instructionTier` across
  `meta`, `alter_ego`, and `document` Contexts and recycles the Runtime if the
  active tier shifts.
