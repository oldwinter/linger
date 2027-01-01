# Agent Service: Agent Lifecycle and Runtime Execution

The `agent` role of Node Services (`src/agent/main.ts` exports `startAgentService`, mounting Agent HTTP routes and WS `/v1/runner-gateway` on the shared listener). Host rules: `apps/node-services/AGENTS.md`. Paths below are relative to `apps/node-services`.

## Active Execution Context V0 Authority

- Ordinary Room execution uses Local Run + live-latest reads, without Invocation admission or exact Document input staging. Preserve current orchestration and Human notification prompts. Dedicated delegated actions stay separate; their Invocation identities must never enter the ordinary Room path.
- Never restore Room-owned Artifact identity, per-replacement automatic Version creation, or an Artifact write authority beside the unified Document module.
- When older Agent docs conflict with these rules, these rules take precedence.

## Common Commands

- `pnpm --filter @linger/node-services exec vitest run <test-file>`: run one test.
- `pnpm --filter @linger/node-services exec vitest run --project agent`: run Agent suite (`--project agent-process` runs real process test alone).
- `pnpm --filter @linger/node-services typecheck`: typecheck + verify `src/agent/agent-features/catalog.generated.ts`.
- `make check-node-services`: run full boundary gate.

## Hard Constraints and Guardrails

### State Ownership, Placement, and Execution

- **Single persistence authority**: TeamHub owns persisted Agent config, Execution Context, Inbox cursor, Local Run, RuntimeSession, Runtime status, Computer, and placement state. Use generated domain APIs + one handwritten callback adapter; never add a second store/scheduler/executor or restore TeamHub Run admission. Runners and Operations live only in Runner Gateway memory.
- **Local Computer only**: execute only on the user's Local Computer over Runner Gateway. Never restore in-pod Host execution, shared app-server/service-wide native home, E2B, or K8s cloud sandbox; reject registrations/updates/Ghosts without Local placement.
- **Config & secrets**: persisted config is canonical serializable JSON only (no archives, secrets, live clients, callbacks, or host paths; inline tools are a test-only seam). Keep runtime env secrets, BYOK keys, and `submit_code` OAuth codes transient — never log, store, or echo them.
- **Sessions & RunLoop**: server-assigned native sessions use `threadId` at start, completion, and restore — never start a fresh thread to recover a retained identity. `ContextExecutor` + `run-loop.ts` own the sole execution path (`user_stop` durable stop; background-only Meta wakes capped at 5 attempts and 2 in-place `scheduler_yield`s/attempt; response assembly capped at 1M Unicode code points/message and 4 MiB UTF-16 LRU eviction).
- **Room reply guard**: Room Agents speak only via TeamHub message writes; final text is private scratch and never auto-posted. `room-reply-guard` blocks Stop hooks at most once per unaddressed Human mention or Task-report wake; `--continuing` counts only when a background Task was delegated/messaged.

### Activation, Context Views, Skills, and Memory

- Keep Context activation a fixed pipeline (not a dynamic hook registry). Never restore Run Tokens, Run grants, Run-scoped snapshots, staging, checkpoint hooks, or retired Tenant workers/mounts (`members`/`team.md`/`documents`/`fragment`; Document Comment keeps `comments.md`).
- Context Views are SHA-256 manifest-addressed; Agent Service stores no Skill bytes. Resolve immutable Skill archives under the trusted root and project verified read-only copies (never writable cache mounts or shared mutable projections).
- Agent Memory loads once at activation as inline View content (never re-read per run). `LINGER_DISABLE_AGENT_MEMORY_MAINTENANCE=1|true` disables extraction, consolidation, and auto-compaction while keeping published memory readable.
- Connected-apps prompt routes new Gmail/Outlook/Feishu Mail emails to the canvas Skill and Human Send card; replies keep the reply command.

### Stateless `model.invoke`, Voice Live, Protocol Gates, and Local Models

- `src/runtime-model-call.ts` is the sole exception outside runtime interfaces (stateless one-shot `model.invoke`; never creates Context/Run/Operation; callers pass owner/placement + effort, never model name/gateway/env vars; Pi never falls back to Codex/Claude). Never retry Cascaded Live recovery requests with `allow_retry: false`, with or without tools.
- **Strict Computer version gating**: older Computers close the connection on unknown command kinds, runtime values, or envelope fields. Gate every outgoing feature via `FIRST_*_COMPUTER_VERSION` (0.54–0.87; see reference docs). Key fallbacks: downgrade effort `"none"` -> `"low"` (< 0.72), return 501 `LOCAL_TTS_STREAM_UNSUPPORTED` (< 0.74), fail fast with `session_mismatch: true` for `expected_session_instance_id` (< 0.78), emit Pi `warm_prefix` only >= 0.80/`dev`.
- **Deploy order for `service_features`**: TeamHub must accept new failure codes, snapshot fields, or routes before Agent Service advertises them in `runner.welcome`.
- **Plugins & local skills**: send `local_plugins` config only to connections that reported `plugin_inventory` on the current connection (never by version/snapshot). Gate `execute:skills_scan`/`skills_package` on Daemon protocol version; target Runtime need not be live.
- **Local models & `ModelQueue`**: trust `LocalModel.concurrency` only >= 0.64.0 (pins `{initial: N, max: N}`; else `{1, 8}`); BYOK cooldown applies only to BYOK; BYOK accounts and self-hosted servers queue separately. Background/presence/empty-restore activations skip `ensureLocalModelLoaded()`.

### Testing and Goldens

- Default unit/integration/fixture tests use deterministic adapters and never call live models (`smoke:local-runner:live` stays outside the default gate).
- Structural executor changes must match `tests/agent/__golden__/` hook-trace goldens; update via `-u` only for intended behavior changes and note in commit.
- Keep `agent-manager-process.test.ts` alone in `agent-process`; never alter product Runner/MCP/WS deadlines to mask test contention.

## Reference Documentation

| When working on...                                                                                                                                                   | Read                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Executor/RunLoop, activation, reply guard, Context Views, AlterEgo, Pi profile, Memory, durable compaction, module map                                               | [`execution-and-lifecycle.md`](../../../../docs/architecture/node-services-agent/execution-and-lifecycle.md)         |
| `runtime-model-call.ts`, `model_invoke` version gates/usage/outcomes, Another Me reports, Voice Live LLM stream, local TTS                                           | [`model-calls-and-voice-live.md`](../../../../docs/architecture/node-services-agent/model-calls-and-voice-live.md)   |
| Runner Gateway liveness, `local_plugins`, `model_source`, `runtime_setup`, `service_features`, background waits, `previous_session`, compaction & local skills gates | [`runner-gateway-and-protocol.md`](../../../../docs/architecture/node-services-agent/runner-gateway-and-protocol.md) |
| Local model library snapshots, `ModelQueue`, concurrency probing, kit/engine upgrades, `ensureLocalModelLoaded`, pre-start/recovery status                           | [`local-models-and-queue.md`](../../../../docs/architecture/node-services-agent/local-models-and-queue.md)           |
