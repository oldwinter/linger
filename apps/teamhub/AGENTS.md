# TeamHub: Collaboration and persistence authority

Go service owning Human HTTP/SSE, Agent callbacks, and active product state.

## Common Commands

- `go test ./internal/<feature> -run <TestName>`: run one focused Go test from `apps/teamhub`.
- `make -C apps/teamhub check`: run formatting, unit, script, and contract checks (doc links run in root `make check-docs`).
- Before opening a PR: run `make -C apps/teamhub fmt-check` and `go test ./tests/integration/layout -count=1`.
- `make -C apps/teamhub test-integration`: run the default PostgreSQL integration suite with plain `go test` (`PARALLEL` overrides `-parallel`, default `GOMAXPROCS`; CI does not run this suite).
- `make -C apps/teamhub test-integration-process` and `make -C apps/teamhub test-integration-migrations`: build-tagged process and fresh-install migration suites (CI runs neither suite; its `check (teamhub-migrations)` job checks fresh installs and local plugin upgrades).
- `make -C apps/teamhub generate`: regenerate OpenAPI and sqlc outputs after source changes.

## Directory Boundaries

- `internal/app`: HTTP routing, auth, request decoding, response encoding, and error mapping. `app.go` and `feature*.go` wire domain services.
- `internal/<feature>`: domain logic, transactions, and data access with package tests (`collaboration`, `agentregistry`, `voice`, `imchannel`, `document`, `feishu`, `mailcanvas`, `urlpreview`, `websearch`, `mobilegateway`, `permissionreview`, `skill`, etc.).
- `internal/store/queries`: sqlc SQL sources; generated files live in `internal/store`.
- `migrations`: TeamHub-owned SQL schema migrations.
- `tests/integration/<feature>`: independent PostgreSQL business test packages.
- `tests/testsupport`: shared DB lifecycle and pure harness utilities (keep business fixtures in their owning test package).

## Hard Constraints and Guardrails

- **Layering & boundaries**:
  - `internal/app` must never open a transaction or call store queries directly; handlers delegate to feature services.
  - Never import another app's source or log Runtime/plugin/credential secrets.
  - Keep TeamHub an independent Go module; do not introduce `go.work` without explicit approval.
  - Call Agent management through the single handwritten adapter over the generated Go client.
  - New data access must use sqlc queries in `internal/store/queries` (no ad-hoc raw SQL in feature packages).
  - Go generates only types for contracts TeamHub serves; generated contracts module ID is pinned.
  - User-facing text TeamHub writes stays English and ships with the binary.
- **Persistence, transactions & async work**:
  - PostgreSQL is the recovery authority for collaboration state and Agent Runtime config; SSE is only a low-latency wake signal.
  - Commit a persisted collaboration fact and its Room Event in the same transaction.
  - New asynchronous, retried, or periodic work runs on River; do not add custom tables/columns for job leases, attempts, retry schedules, or write-only audit/provenance tables.
  - V2 upgrade write fence: when `TEAMHUB_WRITE_FENCE_FILE` is set and present, mutating requests fail closed.
- **HTTP security & isolation**:
  - Document previews on the main HTTP listener ALWAYS fail closed with full `CSP: sandbox` headers; only the dedicated `TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS` listener with matching isolated `TEAMHUB_DOCUMENT_PREVIEW_PUBLIC_ORIGIN` omits sandbox. `cors.go` strips the preview origin and rejects `Origin: null` or untrusted origins on cookie-authenticated state-changing requests with `403 Forbidden`.
  - `internal/urlpreview` probes only public IPs on ports 80/443 (max 5 redirects, 64 KiB headers, 5s timeout, 8 concurrent probes).
  - Browser takeover, Mobile Gateway, permission cards, and delegated Connected App grants enforce strict owner/policy checks (see detailed docs below).
- **Agents, Rooms & Connected Apps**:
  - An Agent writes only in its Context Room unless explicitly authorized to act in another Room.
  - A Room permits at most 100 Routines.
  - Default Another Me Agent is named `Linger`; changing the Human's name updates only the delegate description, never the Agent's display name.
  - Feishu Mail runs exclusively via the owner's online Computer (`lark-cli`); TeamHub stores no Feishu credentials and binds each connection to its mailbox address (`feishu.ErrMailboxChanged` refuses mismatched mailboxes).
  - Outlook uncertain sends (empty HTTP 202) are never replayed automatically.
  - Live voice writes require explicit user confirmation from a turn after the question.
  - Local IM pairing locks Computer before existing binding and binding before pairing; abandoned attempts clean up after deadline.
- **Migrations & integration tests**:
  - Before opening/updating a long-lived branch with SQL migrations, fetch `origin/main` and verify migration sequence numbers do not collide.
  - Do not add empty-database goose `UpTo`/`DownTo` integration tests for every migration.
  - Every default top-level `TestXxx` in `tests/integration` must start with `allowParallelIntegrationTest(t)` or `serialIntegrationTest(t, reason)` (raw `t.Parallel()` is forbidden), own its DB/server/storage, and never invoke another top-level `TestYyy`. Plain `go test` only (no shard planner).

## Detailed Architecture References

Read the relevant reference doc before modifying a subsystem:

| Topic                                                                                                                                                                                                                                                                   | Reference Doc                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `internal/app` local plugins, document preview CSP/CORS/CSRF, URL framing probes, browser takeover, Mobile Gateway, session retention, permission cards, V2 write fence                                                                                                 | `docs/architecture/teamhub/http-security-and-previews.md`         |
| Connector OAuth callbacks, Google Calendar, Feishu Mail, Slack/Composio, Gmail/Outlook mail canvases, `internal/websearch`, delegated Connected App grants                                                                                                              | `docs/architecture/teamhub/connected-apps-and-mail.md`            |
| `imchannel` local pairing, `internal/document` batch moves/trash, Another Me & starter/general Agents, Tracking Items, Routines, Skills, Context Rooms, Personal Profile sync, duplicate message guard, room activity, background tasks, progress screenshots, presence | `docs/architecture/teamhub/agents-rooms-and-collaboration.md`     |
| Live voice instructions/persona/confirmation rules, recording timestamps, stopped Capture & archive transcript recovery, Quick Notes, `TEAMHUB_VOICE_MEDIA`                                                                                                             | `docs/architecture/teamhub/voice-and-live-media.md`               |
| `local_computer_model_snapshots`, decoupled localmodels kit updates, per-model engine upgrades, Computer model sources                                                                                                                                                  | `docs/architecture/teamhub/local-models-and-computers.md`         |
| Contract generation, layering, sqlc, PostgreSQL/SSE authority, Meta wake, migrations, integration test rules, River jobs, audit table policy                                                                                                                            | `docs/architecture/teamhub/persistence-migrations-and-testing.md` |
