# Provider Projection, Runtime Execution & Safety

> Extracted verbatim from `apps/computer/AGENTS.md`.

## Activity Projection, Streaming & Prefill Progress

- Provider activity Input publishes up to three display steps. Each structured
  `status_actions` entry identifies the action and optionally names a redacted
  target or a count. The Daemon also publishes the English `status_steps`
  used by older clients. These fields and explicit `status_title` are written
  before other Input fields within the existing 4,000-rune limit.
  A web search that learns its query or URL at completion publishes it from
  structured tool input. Successful search results stay out of public Activity.
- The provider projection owns the 1.5-second deadline for each unresolved
  reasoning title, including individual Codex summary parts. Only a redacted,
  capped title enters Room status. A streamed tool block opens a separate
  `phase-` activity until execution or abandonment. Only execution emits
  `tool.called` and classifies Room message delivery from complete arguments.
  Pi can bind a finalized tool call to a single unindexed, unidentified block
  when their known tool names agree.
- Visible answer chunks start a cancellable 400 ms Typing delay. Claude assistant frames own
  reply text and token accounting. Codex publishes text when its message item
  completes. Claude child streams can update their parent delegation and report
  separate usage.
  A Pi steer remains admissible until prompt settlement and requires its input echo.
- The operation projects provider waits, compaction, and remote permission and
  stop checks as paired activities. Local permission decisions skip review
  activities. A stopped Pi response closes its wait or typing phase with the
  response outcome and still reports usage. Pi tool progress leaves model
  timing anchored to the last tool result and first assistant delta.
  Run teardown closes phases with a delivered start and retries their undelivered finishes.
- A Run admitted with `prestart_runtime_stages` can publish queued model retry
  and context compaction stages before its native turn starts. Delivery to a
  connection without the feature uses working status at the retained sequence.
  An unsuccessful startup compaction retains its verdict until native handoff,
  where the Daemon publishes its recovery activity and outcome.
- When `runner.welcome` advertises `activity_progress`, managed local Pi sessions
  use the loaded Kit's `prefill_progress` header and SSE event key and
  forward stage/total/percent updates over the local pipe to the Daemon, which
  owns `prefilling_context` projection with bounded structured `progress` fields
  until the first output delta arrives. To prevent UI flicker on fast cached
  turns, `lifecycle_projection.go` holds `prefilling_context` behind a 1.8 s
  grace delay (`prefillGraceDelay`), unconditionally suppresses tiny incremental
  workloads (`< 800` uncached tokens), and suppresses surfacing at grace expiry
  when progress is already near completion (`>= 85%` or `< 1 s` estimated
  remaining). Delivery to connections without `activity_progress` strips
  `progress`.

## Provider Runtime, Background Model Calls & Prefix Warm-Up

- Antigravity checks skip credential preparation when the discovery budget
  has expired. Auth-only checks stop after opening an authenticated ACP
  session. Catalog discovery can retry once in the same process and accepts
  late options from either session, including options received before a
  transient retry error. An explicit login requirement takes precedence over
  model options and cleanup errors. Local failure logs include the probe
  stage, elapsed time and effective budget.
- Antigravity background calls and resident Claude model sessions retire the
  process as soon as a frame exceeds 4 MiB, even without a newline. The
  newline counts toward the limit. Antigravity output-limit logs identify
  the frame, stream or final result without logging reply content.
- Antigravity publishes non-terminal tool updates as redacted progress on the
  open activity. The adapter caps detail at 200 Unicode characters and skips
  empty and repeated detail. Terminal updates finish the activity once.
  While streaming, Antigravity retries native turn linking when the transcript
  size changes and checks again at completion. Antigravity and Pi parse only
  entries appended since the turn began when writing these links.
- On Windows an npm-launched Runtime starts on the Node the bundle ships in
  `runtime/bin`, so an engine requirement a Runtime declares is independent of
  the Node installed on the machine; the machine's `PATH` stays the user's.
- Background model calls (`execute` `model_invoke`) follow the same model as
  Agent Runs when the Agent Service supplies `model` (Computer `0.62.0` or
  later), passing it explicitly to Codex (`-m` / `--config model=...` and
  resident `CodexModelSessions` reuse), Claude (`--model`, `--system-prompt-file`
  for non-workspace calls, and resident headless `ClaudeModelSessions` reuse for
  streaming/multi-turn `SessionKey` calls),
  Pi (`--model`, keeping `--system-prompt` purely static, injecting
  `response_format: json_schema` via `before_provider_request` for Kit-confirmed
  managed deployments and probed `openai-chat` BYOK endpoints that enforce it.
  Require streaming support for `stream_deltas: true` so buffered servers
  keep low-TTFT token streaming. Use only provider-declared reasoning
  parameters for BYOK. Non-streaming
  structured calls can switch thinking off when the active profile permits
  it and Pi enforces the native schema, leaving BYOK endpoints without a
  saved thinking control untouched, and falling back once to prompt-level
  schema instructions (`PiNativeJSONSchema: false`) if a non-streaming
  native `json_schema` call fails —
  keeping prompt-level schema instructions when enforcement or requested
  streaming is unavailable, and resident `PiModelSessions` reuse over
  `pi --mode rpc --no-session --no-tools` for streaming/multi-turn `SessionKey`-scoped calls;
  `PiModelCall.Warmup` is excluded from the session signature so Turn 1 reuses
  a warmed process, a warm-up that starts a structured session on a local
  or remote Kit model only reads the prompt (its one request is capped at one output token
  and reports empty text). Only that intentional one-token `length` stop
  skips Pi's automatic compaction and retry. Real overflow and normal turns
  retain recovery. Recoverable warm-up outcomes (empty text, `length`, or
  `no_assistant`) retain the session only after verifying idle state, wiping
  Pi's in-memory transcript via `new_session`, re-verifying managed idle state
  via `get_state`, and re-applying any clamped `set_thinking_level` (retiring
  via `abortAndStop` on any reset failure) while reporting `stateful_session` /
  `session_instance_id` on retained outcomes (including retained warm-up
  failures), and structured `StopReason` / `InternalReason` fields drive
  sentinel background failure messages without forwarding unsanitized provider
  prose), and
  Antigravity (isolated headless `agy`
  `--input-format text|stream-json --output-format stream-json` without
  `--json-schema`, embedding the JSON schema and a no-native-tools directive in
  prompt-guided instructions for all structured calls, `--gemini_dir`, a
  `PreToolUse` hook denying all tools, a 2-agent-step / 8-tool-step internal
  tool-loop circuit breaker, per-step usage deduplication and reconciliation, and
  resident `AntigravityModelSessions` reuse for streaming/multi-turn
  `SessionKey`-scoped structured or text calls), normalizing reasoning effort against that model,
  sharing a stable empty working directory across non-workspace calls, and
  calling `ensureLocalModel` for Pi library models on demand.
- A failed resident Pi model call logs only allowlisted assistant stop reasons,
  token counts and reuse state alongside sanitized failure diagnostics. Never
  log the prompt, reply, raw provider errors or arbitrary stop reason strings.
- Managed local and remote Kit Pi requests (`localmodels-lib-*`, `openai-completions`)
  accept an opt-in `X-Skydive-Priority` HTTP header (`foreground` or `background`)
  forwarded via `LINGER_PI_SKYDIVE_PRIORITY` (consumed once on extension load)
  without mutating JSON request bodies: interactive managed-Kit Runs (`run.start`
  and `provider.prepare` via `applyPiBinding`), streaming (`stream_deltas`), and
  pinned-session (`expected_session_instance_id`) `model_invoke` calls send
  `foreground`, prefix warm-ups (`WarmupPiPrefixWithResult`) and non-streaming
  stateless or background `session_key` `model_invoke` calls (such as
  `memory-agent`) send `background`, `pi-mcp.mjs` demotes non-foreground
  `CacheWarmer` and idle compaction requests within `foreground` Runs to
  `background`, and both `pi-mcp.mjs` and `pi_structured_output.mjs` strip
  stray `X-Skydive-Priority` headers and leave BYOK (`localmodels-byok*`) and
  cloud endpoints untouched.
- For legacy callers that omit `model`, a Pi background model call runs on
  whatever model Pi's profile selects by default (refused when no library model
  is loaded), and a Codex call runs the model its `config.toml` selects or the
  signed-in account's catalog default when `config.toml` names none. A call the
  provider rejects with `model_not_found` is reported as
  `runtime_incompatible`, not as a transient failure.
- Codex turn cleanup keeps receiving a process's notifications after its
  Operation detaches, so a retried stop sees the turn complete. After an
  invalid-request interrupt rejection the Daemon also accepts an idle status on
  the same thread. Terminal cleanup and process exit checks still apply.
- On `thread/resume`, the Daemon compares the resumed thread's `modelProvider`
  (or the provider previously recorded for that thread in this Daemon process
  when an older Codex CLI omits `modelProvider`) against the active
  `model_provider` from `config/read` (default `"openai"`, honoring active
  profiles) and refuses a mismatch with `session_not_found` so Agent Service
  recovers in a fresh thread; declared `model_provider` and normalized launch
  config args also participate in resident mismatch checks and thread binding
  fingerprints. Retryable `error` notifications (`willRetry: true`) and input
  echoes (`userMessage`, `hookPrompt`) never reset the silence timer or disarm
  first-progress timeout; progress and retry timestamps are tracked
  synchronously in notification order. Item progress refreshes liveness only
  while that tool is open. The event backlog is limited to 8,192 queued events
  and 64 MiB of payload. Retry streaks after first progress are
  bounded by a dedicated retry timeout, structured `network_error` /
  `rate_limited` / `model_service_error` diagnostics carry through to timeouts
  and generic turn failures, and `recovery` activities (`model_retry`) carry
  only structured allowlisted metadata (never raw upstream error details) after
  `run.started` until real progress resumes or the Run ends.

- An explicit `user_stop` during a Pi model request may leave a resident for
  the same session. Require an empty confirmed queue, the matching abort and
  aborted settle, no pending steer, and the usual idle, transcript and release
  checks. A stopped first turn can reuse the same reserved ID until its first
  successful Run. Report cancellation with confirmed turn cleanup, without
  claiming process exit. Tool execution, uncertain cleanup, legacy cancellation,
  scheduler yield and shutdown keep the process retirement path.
- A Pi assistant message with `stopReason: "aborted"` interrupts the turn.
  A scheduler cancellation resumes the same Run only after the native turn
  stops for that cancellation and cleanup is confirmed. If Pi reports an abort
  while the cancellation RPC is pending, the Daemon gives Pi a bounded grace
  period to report whether the cancellation stopped that turn. An independent Pi
  abort ends the Run as interrupted, including when a yield arrives late, unless
  the managed extension previously reported an unexecutable pre-run or mid-run
  compaction with `abortRequested: true` via `linger.compaction_failure` (then
  the Daemon classifies the abort as `failed` with `context_too_long` /
  `contextWindowExceeded`, while caller/scheduler cancellation still takes
  precedence).
- For every completed Pi assistant turn with usage data, the managed extension
  (`tools/pi-mcp.mjs`) emits fire-and-forget `linger.kv_cache` status telemetry
  and the Daemon logs `pi.turn.kv_cache` (`operation_id`, 0-based `turn_index`,
  `provider`, `model`, `engine` distinguishing `polystrata`, `mlx`, `llama.cpp`, `splash`, and
  cloud/provider IDs, `input_tokens`, `cache_read_tokens`, `cache_write_tokens`,
  `prompt_tokens`, `output_tokens`, `kv_hit_ratio`, and `deferred_tools_loaded`)
  without mutating prompts, tool declarations, or request routing.
- On Pi, managed loopback MCP servers (including `computer`, which exposes
  `ui_exec` with a compact OS-scoped static stub and `ui_reset`, injecting the
  full `ui_guide` playbook lazily on the first `ui_exec` call) default to
  `exposure: "direct"` and reorder lexicographically at the tail of `tools[]`
  (`applyOrderedActiveTools`), while `--tools` retains `tool_search,mcp__*` for
  deferred-server and rolling-upgrade compatibility and `pi-mcp.mjs` strips
  `tool_search` whenever no deferred server is configured so `WarmupPiPrefix`
  and every turn of a Run declare an identical static tool schema.
- Typing-intent Layer-2 cold-Room prefix warm-up (`internal/daemon/room_prefix_warmup.go`,
  `internal/localmodels/prefix_warmup.go`, `internal/provider/native/pi_prefix_warmup.go`):
  only runs when `provider.prepare` carries `warm_prefix: true` (handled across
  cold prepare, upgrading an in-flight prepare, and already-parked Pi residents;
  read-only `parkedOnly` compose resolves never hold a runtime home claim and
  are canceled and skipped immediately with zero join wait on `operation.start`
  or `session.compact`) for a single-Agent Meta Room on a Kit-supported engine
  or a loaded direct oMLX backend with no persisted Pi session history
  (`Executor.PiSessionHasHistory`, failing closed
  on errors). Source builds reporting `dev` follow the current wire contract
  (upgrading together with Agent Service), while released Daemons `< 0.80.0`
  never receive `warm_prefix`.
  After a 300 ms debounce, managed loads require a fresh `room_warmup` plan.
  Use the Kit HTTP client for a bounded metadata request and keep credentials
  local. The Kit owns eligibility, transactional support, resource thresholds and
  prefill options. Check the load identity before accepting the plan and
  execute at most one prefill-only Pi turn. Cache only conclusive skips
  for 30 s and clear them on invalidation.
  Direct oMLX uses OpenAI `max_tokens=1` prefill without a Kit probe. Hybrid GDN
  models use two forked prompts (`a` and `b`) sharing the same system prompt.
  Match the live context window, skill index, effort and MCP exposure on both
  paths. Deduplicate the latest warmed fingerprint per model for 5 minutes
  (a cache hit still establishes the newest compose sequence and cancels any
  pending older warm-up,
  pre-admission skips keep the prior cached fingerprint intact, and admitting a
  different prefix to prefill retires that model's prior cached fingerprint so
  returning to Room A after Room B was admitted re-warms A), leaves an in-flight
  Layer-2 warm-up intact when another Room sends a bare browse
  (`warm_prefix: false`) hint (including for another runtime) to avoid
  cross-window cancellation, assigns compose arrival order on the receive loop
  before per-Context worker dispatch so an older queued or delayed compose
  completion cannot cancel or overwrite a newer eligible Room's warm-up (while
  bare browse hints and ineligible composes remain independent), replaces an
  obsolete in-flight Pi prepare (model mismatch or invalidated epoch) instead of
  coalescing when a fresh local Pi compose arrives (preserving `parkedOnly` with
  zero foreground join wait when replacing a `parkedOnly` entry while Pi remains
  parked), invalidates outstanding prepare epochs and cancels any matching pending or active Pi
  warm-up slot on a same-context switch to another runtime or another Pi model
  as well as on local model changes (`InvalidateRoomPrefixWarmups`), and cancels
  immediately on a newer eligible Room's compose warm-up, `operation.start`,
  `session.compact`, `model_invoke`, Agent stop, same-Room multi-Agent fan-out,
  connection loss, or Daemon drain.

- Default tests use deterministic providers and real fixture child processes;
  they never call a live model.
- Process-test watchdogs are harness budgets for loaded developer machines, not
  product startup or shutdown SLAs. Do not add retries or weaken lifecycle,
  process-identity, or cleanup assertions to handle timing variance.
- A wire request never supplies a local path, executable, environment, or
  credential. Resolve canonical workspace grants before invoking an
  installed Runtime provider.
- The `feishu_mail` Computer tool (`localtools.FeishuMail`) runs the owner's
  own lark-cli for TeamHub's Feishu Mail. It finds lark-cli where Runtime
  discovery looks (`provider.ExecutableCandidates`: PATH, `~/.local/bin`,
  `~/.claude/local`, `~/.npm-global/bin`, and `%APPDATA%\npm` on Windows) or
  where its installers put it, and runs
  the native binary beside npm's Node launcher, so Node need not be on a
  short Daemon PATH. A request names only a
  method and an API path under `/open-apis/mail/v1/user_mailboxes/me`, never
  lark-cli's other Feishu scopes. A started login's device code stays in the
  Daemon's memory under the caller's login name, so a restart drops it and
  the owner connects again. Results carry lark-cli's error type, subtype,
  Feishu code, never a decision made from its message; a
  `config` error, a lark-cli never set up with a Feishu app, is
  `not_configured`.
- Do not commit runtime state, PID files, sockets, logs, credentials, or build
  output.
