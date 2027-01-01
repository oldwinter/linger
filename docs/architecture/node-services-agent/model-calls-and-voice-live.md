# Agent Service: Stateless Model Calls, Voice Live LLM, and Local TTS

Detailed contracts and Computer version gates for `src/runtime-model-call.ts`, `model_invoke`, Voice Live LLM streaming (`/internal/v1/voice/live-llm/stream`), local TTS streaming, usage reporting, and Another Me background-call failure reporting. Paths are relative to `apps/node-services`.

## Stateless `model.invoke` and Runtime Fallbacks

- Keep model/provider behavior behind the existing runtime interfaces. The only
  exception is `src/runtime-model-call.ts`: a stateless prompt on the owner's
  Agent Runtime (Codex, Claude, Pi, or Antigravity) through the
  Daemon's one-shot `model.invoke`, for tool-less service work such as Agent
  Memory, also used by Memory, by the LLM Wiki, and exposed
  to TeamHub as `POST /v1/model-calls`. On Computer 0.67.0 or later
  (`FIRST_ANTIGRAVITY_MODEL_INVOKE_COMPUTER_VERSION`), an Antigravity owner
  runs on Antigravity (tool-free, without workspace mode), falling back to
  Claude and then Codex on the same Computer when Antigravity is unavailable
  (such as on older Computers). Runtime capability flags are centralized in
  `LOCAL_RUNTIME_TRAITS`; when an Agent's placement Runtime does not support
  `model.invoke` (such as `acp`), `runtime-model-call.ts` falls back on the same
  Computer to ready `pi` (built-in Pi / BYOK / local model) first, then `claude`
  and `codex`. Agent Memory supports Codex, Claude, Pi, and
  Antigravity (reading Antigravity native transcripts on Computer 0.67.0 or
  later, `FIRST_ANTIGRAVITY_HISTORY_COMPUTER_VERSION`).
  It is not a Runtime turn and never creates a Context, Local Run, or
  Operation. Callers name an owner (or an Agent placement) and a reasoning
  effort; never add a model name, gateway, or model environment variable. Pi
  stays on Pi, on whatever model Pi defaults to, and never falls back to
  Codex or Claude. Pi and Antigravity serve structured and text calls without
  tools; workspace mode remains on Codex and Claude.
  Each background (non-interactive) call that ran on an Another Me's Computer
  and completed, or failed for a reason other than an offline Computer, a
  stopped call, a call the Daemon canceled (its connection closed or it is
  shutting down) or a missing Another Me, is reported once per execution to
  TeamHub's `POST /v0/agent-runtime/another-me/background-calls` with a
  reason code mapped from the error kind and the Daemon's structured outcome,
  never its text. The report is fire-and-forget off the caller's path; a
  failed one, including a TeamHub without the route, only logs
  `model_call.background_report_failed`. TeamHub counts the failures in a row
  and the Another Me Chat shows a banner from the third until the next
  completed call.

## `model_invoke` Outcomes, Usage, and Version Gates

- Extended `executed` `model_invoke` outcomes (`context_too_long` and
  `unsupported`, gated by `model_invoke_outcomes` in `runner.welcome`'s
  `service_features`) are advertised only to Computer 0.60.0 or later
  (`FIRST_MODEL_INVOKE_OUTCOMES_COMPUTER_VERSION`); otherwise a Daemon
  downgrades them to `failed` and `runtime_unavailable`. The `rate_limited`
  `model_invoke` outcome is gated by `byok_concurrency` and downgraded to
  `failed` for older Agent Services.
- `model_invoke_usage_details` and `session_compact_usage` in
  `runner.welcome`'s `service_features` are advertised to every Computer:
  `model_invoke_usage_details` unlocks optional `input_includes_cached`,
  `cache_write_input_tokens`, and `reasoning_tokens` on `ModelInvoked.usage`
  (with `input_tokens` as total input including cached reads and cache writes,
  falling back cleanly to uncached `input_tokens` for older Daemons without
  `input_includes_cached` on Claude and Pi), and `session_compact_usage` unlocks
  optional `model`, `usage`, and per-model `usage_entries` on `SessionCompacted`.
  Matched `model_invoke` and `session.compact` receipts (including yielded and
  caller-aborted calls that spent tokens or compacted) report usage to
  TeamHub's standalone `POST /v0/agent-runtime/usage-totals` route
  (`agent_usage_totals`).
- Explicit model selection on `execute` `model_invoke` (`model`) is sent only
  to Computer 0.62.0 or later (`FIRST_MODEL_INVOKE_MODEL_COMPUTER_VERSION`),
  because an older Computer rejects unknown envelope fields and closes the
  connection. Background calls resolve the placed Agent's configured model on
  its Runtime and fall back to the target Runtime's catalog default on
  cross-Runtime fallback or when unconfigured.
- Local-model wake control on `execute` `model_invoke` (`wake_local_model`) is
  sent only to Computer 0.69.0 or later
  (`FIRST_MODEL_INVOKE_WAKE_LOCAL_MODEL_COMPUTER_VERSION`), because an older
  Computer rejects unknown envelope fields and closes the connection.
  Background maintenance calls set `wake_local_model: false` so they do not
  wake standby local models (the Daemon answers `unavailable`, which reuses the
  scheduler's retry-without-attempt-penalty deferral up to its offline wait
  limit rather than waking the model), while interactive calls set
  `wake_local_model: true` and receive extra cold-load wait grace
  (`MODEL_INVOKE_LOCAL_LOAD_GRACE_MS`) when targeting an unloaded local Pi
  model.
- Reasoning effort `"none"` on `execute` `model_invoke` goes only to Computer
  0.72.0 or later (`FIRST_MODEL_INVOKE_NONE_EFFORT_COMPUTER_VERSION`), because
  older Computers reject `"none"` and fail or close the connection; Agent
  Service downgrades `"none"` to `"low"` for older releases, while `0.72.0`+
  Daemons clamp `"none"` per model against discovered reasoning efforts (or pass
  `--thinking disabled` on Claude when the model omits effort options).

## Voice Live LLM Stream and Local TTS

- Cascaded Live may recover a resident session by resending full history.
  The worker passes the remaining timeout and `allow_retry: false` on that
  request. The Live route must not retry it again, with or without tools.
- Streaming local TTS (`execute` `local_tts_stream` and `cancel`
  `local_tts_stream`) goes only to Computer 0.74.0 or later
  (`FIRST_LOCAL_TTS_STREAM_COMPUTER_VERSION`), because an older Computer
  closes the connection on a kind it cannot decode. Below it the stream route
  answers 501 `LOCAL_TTS_STREAM_UNSUPPORTED` before sending anything, and Voice
  Runtime falls back to batch WAV synthesis (`local_tts_synthesize`, Computer
  0.73.0 or later).
- `model_invoke_delta` in `runner.welcome`'s `service_features` is advertised
  to every Computer (`>= 0.52.0`; a Daemon ignores unknown features). Sending
  `stream_deltas` and `expected_session_instance_id` on `execute`
  `model_invoke` and sending `context_id` on `local_tts_synthesize` /
  `local_tts_stream` require Computer 0.78.0 or later
  (`FIRST_MODEL_INVOKE_DELTA_COMPUTER_VERSION`). Below 0.78.0, `stream_deltas`
  and `context_id` are omitted, and a `model_invoke` carrying
  `expected_session_instance_id` fails fast before sending with
  `session_mismatch: true` (so callers re-seed with full history rather than
  running a delta-only turn context-free).
- Sending `warmup: true` on `execute` `model_invoke` requires Computer 0.87.0
  or later (`FIRST_MODEL_INVOKE_WARMUP_COMPUTER_VERSION`), because older
  Computers reject unknown envelope fields and close the connection. On
  `POST /internal/v1/voice/live-llm/stream`, callers may specify `purpose`
  (`turn`, `summary`, or `warmup`) and `allow_retry` (defaults to `true`;
  `false` disables the single pre-output retry on both structured and text
  turns): `summary` is restricted to text-only stateless-per-compaction calls
  (rejecting non-empty `tools` or `expected_session_instance_id` with HTTP
  400), routes to the non-interactive compaction-priority `voice_live_summary`
  model-call kind without pre-output retries, delta streaming, or Another Me
  background-failure banner reporting, `warmup` skips busy single-slot
  endpoints via `skipWhenSingleSlotBusy` (emitting a clean SSE `done` event
  with `skipped: true` rather than preempting active work or returning an
  error), SSE `done` carries optional `context_window` from the resolved model
  catalog, and SSE `error` forwards retained `stateful_session` /
  `session_instance_id` only for recoverable `warmup` failures (`failed` or
  empty-output `invalid_output`) where the Daemon kept the reset resident
  session alive.
