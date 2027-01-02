# Agent Service: Execution, Lifecycle, Memory, and Structure

Detailed execution authority, executor/RunLoop behavior, activation pipeline, reply delivery guard, Context Views, Agent Memory, durable compaction, module layout, and testing conventions for `apps/node-services/src/agent`. Paths are relative to `apps/node-services`.

## Active Execution Context V0 Authority

Ordinary Room execution uses Local Run plus live-latest reads, without
Invocation admission or exact Document input staging. Preserve the current
orchestration and Human notification prompts. Dedicated delegated actions remain
separate; their Invocation identities must not enter the ordinary Room path.

Never restore Room-owned Artifact identity, per-replacement automatic Version
creation, or an Artifact write authority beside the unified Document module.

When older Agent documentation conflicts with the records above, the records
take precedence.

Cascaded Live may recover a resident session by resending full history.
The worker passes the remaining timeout and `allow_retry: false` on that
request. The Live route must not retry it again, with or without tools.

## Persistence, State Ownership, and Configuration

- TeamHub owns persisted Agent Runtime configuration, Execution Context,
  accepted input, Inbox cursor, Local Run, RuntimeSession, Runtime status,
  Local Computer and Agent placement state. Agent Runners and Operations live
  only in the Runner Gateway's memory. Agent
  Service accesses it only through generated domain APIs and must not create a
  second production persistence authority.
- Server-assigned native sessions use `threadId` at start, completion and
  restore. Never start a fresh thread to recover a retained identity.
- Persisted Agent configuration contains canonical serializable JSON only.
  Never persist archives, secrets, live clients, callbacks, or caller-owned host
  paths. Existing inline tools remain a process-local test seam and are not
  accepted by the Agent Management HTTP protocol.
- Agents execute only on the user's own Local Computer over the Runner
  Gateway; each Computer owns its native Runtime home. There is no
  platform-managed cloud Computer. Never restore in-pod Host execution, a
  service-wide native home or shared app-server, E2B, or the Kubernetes cloud
  sandbox. Every Agent registration, update, and stored Ghost carries a Local
  placement; one without it is rejected.

## Executor, RunLoop, and Reply Delivery

- The executor registry (`ExecutorRegistry`, behind the `AgentManager`
  contract) owns Agent identities, restore, preparation, deletion, and the
  per-Context-key state that outlives one Context instance. Each Context
  instance is one `ContextExecutor`: its residency transitions, feature
  composition, serialized admission boundary, and Runtime. A configuration or
  Runtime change replaces the whole executor. The registry consumes TeamHub
  configuration/Context snapshots; an executor reaches registry state only
  through `ExecutorHost`.
- AgentContextHost owns Context workspace and Runtime View plans, including the
  dedicated Document Comment input. Ordinary product resources use the CLI.
  TeamHub owns message bodies, stable Message identities, database Inbox state,
  product authorization and Context availability.
- The `ContextExecutor` and its Run loop (`run-loop.ts`) own the durable
  Local Run queue, active execution, steer,
  cancellation, and the only Runtime execution path. A durable stop of an
  active Run uses `user_stop` in the existing gateway cancellation reason.
  Older Computers still retire the process. Internal failures and scheduler
  yields keep their own cancellation semantics. In a Meta Context a chat
  steers the running Run from any Inbox; a Run not yet sent to its Runtime,
  first or after a yield, goes back to the queue once the chat is queued, and
  TeamHub claims the chat first. Do not add a second
  scheduler, execution store, or Runtime executor beside it, and do not
  restore TeamHub Run admission.
- `RunLoop` bounds exclusively background Meta wakes (`routine` / `proactive`
  with no non-background steer or prior input) to five attempts across
  resumable restarts, chat preemptions, and single-claim `scheduler_yield`
  loops (at most two in-place yields per attempt before persisting the session
  and requeuing or terminating as `failed / interrupted`). On reclaimed Runs,
  `servesChat` governs `"chat"` priority while `backgroundOnly` governs
  retry/yield exemption; when an older TeamHub omits `backgroundOnly`, `RunLoop`
  falls back to `getLocalRun(runId).steerMessageIds` inside a `try/catch` that
  exempts conservatively on error.
- A trusted turn commits the queued Run and active residency together. A ready
  executor can claim that work directly. Cache its acknowledged revision
  without waking the same executor again for an unchanged residency.
- The executor assembles the latest response in memory with a limit of one million
  Unicode code points per retained message. Above 4 MiB of UTF-16 IDs and text it evicts the
  least recently active messages. A delta for an evicted ID starts fresh.
  Each presentation offer that receives a detail-free runtime conflict rechecks
  Run revocation before isolating a conflicting event.
- A Room Agent speaks only through TeamHub message writes, which the Computer
  classifies as `message` activities (`reply-delivery.ts`). Before a Room Run
  ends, the `room-reply-guard` feature (`onRunBeforeStop`) checks TeamHub's
  persisted reply status (`GET /v0/agent-runtime/runs/reply-status`) for each
  Inbox where a Human mentioned the Agent, so a chat steered in from another
  Inbox needs its own reply, and blocks the Runtime's Stop hook at most once
  so the model can still send a visible reply in the same turn. A Run woken
  only by a Task report is blocked once too when it sent no visible message,
  since the report is private. TeamHub does not count a message sent with
  `--continuing` as the reply, unless the Run also delegated or messaged a
  background Task for this Context (so a visible handoff message satisfies the
  check instead of failing with `reply_not_sent`). When the Stop
  hook confirms delivery (`replyConfirmed`), the Run loop skips both
  `reply_undelivered` and `reply_not_sent` and avoids a redundant post-hoc check.
  Otherwise (for instance, when a Stop hook blocked once, its check failed, or
  an older Daemon/Runtime never ran Stop hooks), before failing a Room Run for
  a missing reply while a Human's Message that mentioned the Agent (a direct
  chat always does) waits, the Run loop re-checks TeamHub's persisted reply
  status so compound scripts, decision cards, presentation sequences, and
  reactions that activity classification missed are not misreported. When no
  reply reached the Room while such a Human waits, a Run with at least one
  failed write attempt finishes failed with `reply_undelivered`, and one with
  no failed write attempt finishes failed with `reply_not_sent`. After a Stop
  hook block that no reply confirmed, a delivered write may be only a
  `--continuing` acknowledgement, so the Run loop asks TeamHub as well and
  fails the Run with `reply_not_sent` only when TeamHub answers that no reply
  landed; a failed check keeps the Run succeeded. Runs where no
  Human waits on a reply are not failed as `reply_undelivered` or
  `reply_not_sent`. The Runtime's final text is private scratch and is never
  posted for it.

## Context Activation, Context Views, Skills, and Prompts

- Ordinary Room/Meta execution reads effective Agent configuration before a new
  Local Run. Skill saves do not activate idle Contexts. If versions changed,
  reuse graceful activation to resume the same native history; running/steered
  and recovered executions retain their exact versions in RuntimeSession
  metadata. This metadata is not a resource grant. Contexts other than ordinary
  Meta run one read-only Context resolve before a Run; it issues no session or
  credential.
- Fixed Context activation prepares the Context workspace, publishes the
  Context View, configures CLI, and creates or resumes the Provider Runtime.
  When the Computer does not offer the Agent's model or reasoning effort, or
  the Runtime requires authentication, activation finishes every queued Run as
  failed with `model_not_offered` or `authentication_required`, so
  the Room shows the cause; the next input activates again. Ordinary
  resource reads do not repeat activation or replace filesystem policy. Keep
  this a fixed pipeline, not a dynamic hook registry.
- A Context View is named by the SHA-256 of its content manifest. The manifest
  names each Skill by its TeamHub package manifest and digest; the Computer
  daemon fetches the package from TeamHub with the Agent CLI credential,
  verifies the digest and projects it read-only into the Context workspace.
  Agent Service stores no Skill bytes. TeamHub configuration still selects
  versions; cached bytes confer no authority. Do not reintroduce Run Tokens,
  Run grants, Run-scoped resource snapshots, staging, or checkpoint hooks.
- `/static-prefixes/v1` serves the prompts a Computer prefills after a model
  loads. Its optional `voice` entry is the system prompt of a browser Standard
  Live call, rendered from the `voice_prefix` TeamHub returns on connect with
  the functions a call itself uses. It is absent while TeamHub sends none.
- A delegated AlterEgo reads its frozen Skill pointers and effort from its
  Execution Context. The Context instructions put the Skill reminder after
  the static prefix marker. The initial brief carries the same reminder in
  its rendered input. Tasks combine the Skill effort with the Agent's effort
  by taking the higher level, then step down to the nearest advertised level
  when needed. These settings travel on the operation while Runner readiness
  uses the Agent's base configuration. This adds no network round trip or
  file walk before `provider_ready`.
- Local Runner Runtimes read collaboration resources through the
  standalone TeamHub CLI, authorized by current Agent identity on each request.
  Tenant workers, resource roots, file deltas, topology registration and
  transferManifest are retired. Do not restore members/team.md/documents/fragment
  mounts or per-Run Tenant reconciliation. Keep Context-owned Skill installations, Memory,
  Playground and native Provider state; Document Comment retains its trusted
  comments.md snapshot. First use of a new view deletes only known retired Tenant
  entries, preserving user files and the other owned resources.
- General Agent Room sessions on Pi keep the original name and role in
  `lingerPiProfile` inside the TeamHub native session checkpoint. Agent Service
  strips this field before handing the session to the Computer. On resume it
  renders the original identity with live capabilities and permissions, and
  supplies the current profile through the existing hidden input update when
  it differs. The update repeats until a Run carrying it succeeds; the
  checkpoint then records its revision, so later resumes do not send it again.
  A successful compaction schedules the latest update again.
  Fresh or legacy sessions start with the current profile.
- The connected-apps prompt routes new Gmail, Outlook and Feishu Mail emails
  to the canvas Skill and the Human's Send card; replies keep the reply command.

## Agent Memory and Durable Compaction

- Agent Memory files and the recall summary come from one published document
  read at Context activation. The read-only files are inline Context View
  content, retained with the View rather than backed by a shared directory.
  Before-run synchronization neither rereads Agent Memory nor walks those files.
  The shared Coordinator schedules extraction after ten successful Meta Runs.
  Setting `LINGER_DISABLE_AGENT_MEMORY_MAINTENANCE` to `1` or `true` at startup
  disables extraction, consolidation and automatic Context compaction.
  Published memory remains readable and other model calls stay enabled.
- `context-restart` durable compaction lifecycle: `succeeded_runs`,
  `period_started_at_ms`, `last_run_at_ms`, `notice_pending`, and
  `notice_message_id` persist on TeamHub `agent_execution_contexts.compaction_state`
  without bumping `state_revision`, hydrating synchronously from the already-loaded
  Context record so `user message -> provider_ready` adds zero network round
  trips. State survives 20-minute `idle_suspend` and Agent Service restarts
  (`IDLE_TIMER` restores remaining future delay on Context bind, and timers
  marked `surviveIdleRelease` hand off to `ExecutorRegistry` on `releaseIfIdle`
  so an idle-released Context can re-bind once when due if the Computer is
  online, without retrying on offline/unavailable or scanning across process
  restarts), retries a
  failed write on `flush()` before maintenance suspend, idle teardown (which
  rechecks ownership and pending activations after `flush()`), shutdown close
  (`ContextExecutor.stop()` before Runtime state closes), or stale-session clears
  (`onBeforeClear` / `onBeforeSessionClear`, only when clearing), fences compaction
  writes with `epoch` and Meta `expected_session_revision`, and resets atomically
  when the native Runtime Session is cleared.
- Append-only prompt delivery watermarks: `<user-memory>` / `<user-memory-update>`
  and `<context-resources>` / `<context-resources-update>` (per-user connected
  apps, connectable apps, `<connected-app-sources>`, and saved web search
  backends) stay out of `developerInstructions` (`messages[0]`) and are
  delivered through `prepareInput` so `messages[0]` remains byte-identical
  across sleep/reactivation and live resource changes do not recycle the active
  Runtime. `parseAgentEffectiveResources` prefers `runtime_effective_sha256`
  (covering only Skills and deployment-level `connected_apps`) when present and
  falls back to legacy `effective_sha256` against older TeamHub builds; TeamHub
  keeps legacy `effective_sha256` folding per-user app keys and web search
  backends for rolling-deploy and rollback compatibility with older Agent
  Services. Ordinary Meta Contexts check `effectiveSha256` and refresh
  `ContextResourcesTracker` on both activation and `prepareNextRun`;
  `alter_ego` Task Contexts refresh `ContextResourcesTracker` on activation and
  each `prepareNextRun` without Skill-digest Runtime replacement (frozen Task
  Skills stay fixed for the activation); `document` Contexts skip
  `<context-resources>` and add no `prepareNextRun` resource read.
  `PromptDeliveryCoordinator` (`agent-features/prompt-delivery.ts`, composing
  `prompt-delivery-ledger.ts` and `prompt-delivery-store.ts` over the shared
  CAS queue in `context-state-store.ts` also used by `context-restart`) shares
  one per-Context 3-state (`absent` / `confirmed(sha)` / `resend_required`)
  watermark slot across `user-memory-update` and `context-instructions`,
  hydrating synchronously from `agent_execution_contexts.prompt_delivery_state`
  and `last_claimed_run_id` (zero added round trips on
  `user message -> provider_ready`), hydrating cleanly as `absent` when
  `session_revision === "0"`, trusting persisted SHA-256 digests on resume only
  when `prompt_delivery_state.confirmed_run_id` matches `last_claimed_run_id`,
  coalescing terminal promotions, `confirmed_run_id` advancement, and
  ambiguous-failure / uncertain-steer resend markers into one async
  `POST /v0/agent-runtime/contexts/prompt-delivery` write fenced by `epoch` and
  `expected_session_revision`, confirming durable `*_resend_required: true`
  markers before idle maintenance compaction inside `RunLoop.compactSession`'s
  `#maintenance` lock via `prepareMaintenance`, retaining durable
  `*_resend_required: true` across both completed idle maintenance compaction
  and successful in-run / pre-start compaction (resetting to `absent`/`NULL`
  only on `onSessionCleared`), marking active Run offers `compacted` on
  `succeeded` in-run compaction, and marking active Run offers `uncertain`
  alongside held-channel `resend_required` escalation on `canceled` or unclosed
  compactions.

## Structure

- `src/agent/executor`: the Agent executor. The process assembly
  (`application.ts`) builds the registry (`registry.ts`), which creates one
  `ContextExecutor` (`context-executor.ts`) per Context instance; the
  executor composes its features (`context-features.ts`), reaches registry
  state through `executor-host.ts`, and runs its Run loop (`run-loop.ts`).
  Around them: Context identity (`context-ref.ts`), domain types, Ghost
  configuration, the Provider seam, Runtime History, the public contract
  (`agent-manager-api.ts`), lifecycle locks (`lifecycle-coordinator.ts`),
  restart restore (`restart-restore.ts`), the TeamHub Runtime State layer
  (`teamhub-runtime-state-client.ts`, `context-store.ts`, `ghost-store.ts`,
  `context-runtime-state.ts`, `runtime-status.ts`), the activation layer
  (`workspace.ts`, `activation.ts`, `local-backend.ts`,
  `teamhub-context-resolvers.ts`), and the HTTP adapters (`http/`).
  Internal business operations use the standalone TeamHub CLI.
- `src/agent/agent-features`: feature declarations, the generated static catalog,
  scope composition, and the explicit builtin assembly; Context-bound sources
  and interaction features live here.
- `src/agent/prompt`: Agent Service-owned prompt templates and pure prompt rendering.
- `tests/agent/executor`: tests of the executor modules, the public
  AgentManager behavior, and the real process test.
- `tests/agent/executor-hook-trace.test.ts`: golden traces of feature hook
  timing against the executor's own steps, in `tests/agent/__golden__/`.

## Conventions and Testing

- Implement generated Agent management routes and use one handwritten adapter
  over the generated TeamHub callback client.
- TeamHub configuration snapshots contain JSON Agent configuration only.
  Canonical V0 Skill/MCP descriptors may enter the generated protocol; Skill
  archives, secrets, live objects, and caller-owned host paths may not.
- Resolve immutable Skill archives below the trusted Agent dependency root,
  then project verified independent copies into the Runtime workspace. Never
  expose cache directories as writable mounts or share mutable projections.
- Default unit, integration, and fixture smoke tests use deterministic adapters
  and do not call a live model provider. Explicitly named live suites such as
  `smoke:local-runner:live` may use an authenticated provider and must remain
  outside the default gate.
- Default tests use deterministic providers and fake model calls, and never
  call a live model.
- A structural executor change must reproduce the hook-trace goldens exactly;
  update them with `-u` only for an intended behavior change and say so in
  the commit.
- Keep `agent-manager-process.test.ts` in the `agent-process` Vitest project,
  which runs alone after every other project. It starts the real host with
  `NODE_SERVICES_ROLES=agent`. Its startup wait is a test watchdog, not a
  product SLA; do not mask load contention with retries or by changing product
  Runner, MCP, or WebSocket deadlines.
- Runtime secrets stay in process environment and must not be logged.
