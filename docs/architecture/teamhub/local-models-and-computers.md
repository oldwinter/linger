# TeamHub Local Models and Computer Model Sources

Verbatim reference extracted from `apps/teamhub/AGENTS.md` covering local model snapshots, decoupled localmodels kit updates, per-model engine upgrades, and Computer model sources.

- Local models: `local_computer_model_snapshots` keeps each Computer's latest
  model library snapshot and the last host any snapshot carried; removing the
  Computer deletes the row in the same transaction. Recording a snapshot
  publishes a `local-models` invalidation (id is the Computer ID) to the
  owner's Tenant. Any member of the Computer's Tenant reads the library;
  `used_by` lists active Agents on runtime `pi` on that Computer whose
  `runtime_model` equals the model's `pi_model` exactly (loaded or not), limited to the
  Agents the reader sees in the Agent directory. Only the owner acts
  (`LOCAL_MODEL_ACTION_FORBIDDEN`), and only while the Computer is online by
  the Computers page's 60-second rule (`LOCAL_COMPUTER_OFFLINE`). `POST .../local-models`
  (`refreshLocalComputerModels`) forwards an empty-model `refresh` command through
  the same owner/online gate, while `POST .../local-models/{modelId}/actions` acts on
  one model (`refresh` stays invalid there). A connected Computer that has not
  decided within the action's 30 seconds answers 504
  `LOCAL_MODEL_ACTION_UNCONFIRMED`: it may still act, and the snapshots show
  the outcome. The Computer's refusal codes map to `LocalModelsErrorCode` in
  `internal/app/handlers_local_models.go` (and `LOAD_NO_ROOM` / `MEMORY_INSUFFICIENT`
  map to `LOCAL_MODEL_NO_ROOM` and `BYOK_GATEWAY_FAILED` maps to HTTP 502
  `BYOK_GATEWAY_FAILED` with the Computer's diagnostic message and a `gateway`
  detail entry in `internal/app/handlers_model_source.go`).
- Decoupled localmodels kit updates: `local_computer_kit_update_snapshots`
  keeps each Computer's latest `LocalModelsKitUpdateStatus` (deleted in the
  same transaction when the Computer is removed). Recording a status update
  (`POST /v0/agent-runtime/local-computers/local-models-kit`) validates
  `release_notes_url` (public HTTPS host without query, fragment, credentials,
  internal/metadata hosts, or non-public/non-canonical IP literals via
  `urlpreview.IsPublicAddress`) and `auto_update_last_error` bounds, and
  publishes a `local-models` invalidation with the Computer ID so existing
  clients refresh without new SSE hint kinds. `GET .../local-models/kit-update`
  returns `supported: false` until the Computer reports a status, scrubs
  invalid `release_notes_url` values, and strips diagnostic fields
  (`error_message`, `auto_update_last_error`) for non-owner viewers;
  `POST .../local-models/kit-update/actions` (`check`, `apply`, `rollback`,
  `dismiss`, `set_auto_update`) enforces owner-only access and online freshness
  (`internal/app/handlers_local_models_kit.go`), forwarding through
  `roomagent.LocalModelsKitManagement`.
- Per-model in-place inference engine upgrades (`action: "upgrade_engine"` on
  `POST .../local-models/{modelId}/actions` in
  `internal/app/handlers_local_models.go`): for a loaded model, checks
  `agentregistry.BusyComputerModelAgents` for active Pi Runs targeting that
  model's `pi_model` and returns `409 AGENT_HAS_ACTIVE_RUNS` with busy Agent
  names unless `defer_until_idle: true` (forwarding to the Daemon to wait for
  idle) or `force_terminate: true` (terminating those Runs via
  `TerminateComputerModelWork` before forwarding). `sanitizeLocalModelsSnapshot`
  and `localModelsView` validate and scrub `engine_update` diagnostics and strip
  non-owner error details/paths.
- A Computer's model source lives on the Computer
  (`internal/app/handlers_model_source.go`); TeamHub never stores a BYOK key.
  Self-hosted endpoints share the owner's model-source routes. Pass the
  address and key only to the chosen Computer. Require its direct Pi and
  self-hosted support before applying a selection. Use local mode for Kit and
  BYOK mode for an ordinary OpenAI-compatible service. Reject a mismatched
  private selector before reassigning Agents. The owner can forget a saved
  connection without changing any Agent's model or terminating work.
  On direct-Pi Computers (`ModelSourceStatus.direct_pi == true`), BYOK and
  local model switches target `pi` Agents plus any legacy BYOK sentinel Agents
  (`localmodels-byok` / `*/localmodels-byok`) via `OnlyRuntimeType: "pi"` in
  `agentregistry.SwitchComputerRuntime` and `BusyComputerAgents`, leaving
  external subscription Agents (`codex`, `claude`, `antigravity`) untouched
  even while they have running work; legacy Daemons without `direct_pi` retain
  previous unscoped switching semantics.
  A switch checks for running work on targeted Agents, runs `apply` on the
  Computer, then moves the owner's targeted Agents on it in one transaction
  (`agentregistry.SwitchComputerRuntime`). Both `apply` and the Agent switch run
  under a context detached from the HTTP client's cancellation (bounded by
  `modelSourceApplyLifetime`, 190 s) so navigating away mid-switch cannot leave
  the Computer switched while TeamHub Agents remain on the old Runtime model.
  TeamHub rejects invalid `apply` statuses (empty `runtime_model` or mismatched
  `mode`) before updating Agents. Work found before `apply` refuses the switch
  with `AGENT_HAS_ACTIVE_RUNS` unless the owner sent `force_terminate`; work
  that starts during `apply` keeps only its Agent behind, answered with the same
  code after the others moved. Allowlisted BYOK endpoint refusals and
  `BYOK_GATEWAY_FAILED` forward Computer messages scrubbed of credentials, URL
  query strings/userinfo, and user-home paths (`safeComputerMessage`), unmapped
  refusals return generic `MODEL_SOURCE_FAILED` (HTTP 502), and timeouts,
  `MODEL_SOURCE_EXPIRED`, or client disconnects return `MODEL_SOURCE_UNCONFIRMED`
  (HTTP 504).
