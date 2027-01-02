# Node Services Conventions

## Boundary and Ownership

- One Node process hosting six roles: `memory`, `llm-wiki`, `agent`, `voice`, `channels`, `document` (`NODE_SERVICES_ROLES` CSV; empty = all; unknown fails startup).
- **Shared HTTP listener** (`src/http-host.ts`, `NODE_SERVICES_HTTP_ADDRESS`, default `127.0.0.1:4319`):
  - `agent`: `/v1/`, `/internal/v1/voice/{local-asr/transcribe,local-tts/synthesize,local-tts/stream,live-llm/stream}`, WS `/v1/runner-gateway`
  - `channels`: `/v1/channels` | `memory`: `/internal/v1/` | `llm-wiki`: `/v0/document-normalizations`, `/internal/v1/wiki-refreshes/` | `voice`: WS `/v1/voice-bridge`
  - Longest prefix wins; prefixes must not collide. WS upgrades route by exact path via `mountUpgrade` (unmounted -> 404).
- `document` runs on its own worker thread and port (`DOCUMENT_RUNTIME_HTTP_ADDRESS`, default `127.0.0.1:4321`, installs jsdom + replaces global `Request`/`Response`). Other roles stay on the main thread and must not install process globals.
- `voice` supervises ASR, recorder, Live, `--openai-live`, and Voice Bridge (`start --bridge`) child processes (no main-thread audio jobs).
- `channels` keeps no disk state (TeamHub `im_channel_bindings`), runs as a single active replica, and requires `agent` + `channels` in one instance for local plugins. Deploy Channels before TeamHub.

## Common Commands

- `pnpm --filter @linger/node-services check` (`make check-node-services`): concurrent typecheck + lint, then tests.
- `make check-node-services-static`: concurrent `typecheck` (verifies `src/agent/agent-features/catalog.generated.ts`) + `lint`.
- `make check-node-services-tests` (`[PROJECTS="<project> ..."]`): Vitest (`roles`, `agent`, `document`, `agent-process`).
- `make check-node-services-postgres`: serial PostgreSQL tests (`--no-file-parallelism --maxWorkers=1`); fails closed (exit 2) if `MEMORY_CHUNK_TEST_DATABASE_URL` or `MEMORY_SOURCE_TEST_DATABASE_URL` is unset/empty. CI job `check (node-services)` runs static, unit, and Postgres checks (also on TeamHub migration changes).
- `pnpm --filter @linger/node-services exec vitest run <test-file>`: run one test file.
- `pnpm dev:node-services` (root): `scripts/dev-supervisor.ts` (waits for TeamHub, regenerates catalog, restarts on crash; no file watch; `--compiled` spawns `dist/main.js --wait-teamhub`).
- `pnpm --filter @linger/node-services dev`: watch mode (`NODE_SERVICES_ROLES=agent` etc. narrows).
- `pnpm --filter @linger/node-services memory:<command>`: Memory CLIs.

## Hard Constraints and Invariants

- **Process lifecycle**: `src/main.ts` is the sole entrypoint, SIGINT/SIGTERM owner (`src/process-lifecycle.ts`, 95s `SHUTDOWN_TIMEOUT_MS`), and `process.exit` caller. Roles export `start*Service` -> `Promise<{ stop(): Promise<void> }>` and must not register signal handlers, call `process.exit`, read `.env`, or depend on `process.cwd()`.
- **Host vs. roles**: only the host serves `/healthz`, `/startupz`, `/readyz` and owns the shared listener — roles must not register probes or close the listener (call the unmount returned by `mount()`). Keep role code under `src/<role>/`; never import another role's runtime modules. Cross-role data flows only via host-owned seams (e.g., `src/flashback.ts`); cross-role background work starts in `started()` and stops in `stopping()`.
- **Paths, bundling, logging, helpers**: resolve paths/assets/modules via `src/paths.ts` (`resolveConfiguredPath`, `contextHostRoot`, `packageRoot`, `promptsRoot`, `serviceModule`, `isMainModule`), never `import.meta.url` directly (breaks desktop single-file bundling). Resolve model-data packages via `src/model-packages.ts` (`models.json`). Use host-passed `JsonLogger` (`<area>.<what>`, snake_case) and `@linger/service-kit` helpers (`isRecord`, `isNodeError`, `sleep`, `sha256Hex`).
- **HTTP, ASR, Channels**: bounded request-body reads must retain their own bytes per chunk. Forward `X-Linger-ASR-Final` as `is_final` only to Computer >= 0.82.0; omit opt-in fields when absent. In Channels, log Computer refusals by code only (never text/session), advance cursors only after persistence (skip only on explicit inbound `IDEMPOTENCY_KEY_REUSED`), ack cleanup only after Computer confirms deletion, and cap local attachment names at 255 chars preserving extension.
- **Document conversion**: keep code/JSON/XML/YAML literal without closing fences or breaking opening lines; validate/pretty-print JSON in the queued worker retaining exact numeric literals (`DOCUMENT_SOURCE_INVALID` on error); prefer extractable HTML over plain-text in MIME (headers alone are not indexable); enforce `DOCUMENT_MARKDOWN_TOO_LARGE` on CSV/TSV byte budget; escape CSV/TSV/XLSX cells via the shared helper (CR/LF/CRLF -> space).
- **Vitest order**: `roles` + `agent` parallel -> `document` (`groupOrder: 1`) -> `agent-process` alone last.

## Reference Documentation

| Topic                                                                           | Document                                                                                             |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Host boundary, voice/channels supervision, paths, conversion, tests, Dockerfile | [`docs/architecture/node-services/reference.md`](../../docs/architecture/node-services/reference.md) |
| Agent role conventions & protocol gates                                         | [`src/agent/AGENTS.md`](src/agent/AGENTS.md)                                                         |
| Document role conventions                                                       | [`src/document/AGENTS.md`](src/document/AGENTS.md)                                                   |
| Memory CLI & behavior                                                           | [`src/memory/README.md`](src/memory/README.md)                                                       |
