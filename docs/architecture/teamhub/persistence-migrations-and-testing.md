# TeamHub Persistence, Migrations, River Jobs, and Testing

Verbatim reference extracted from `apps/teamhub/AGENTS.md` covering contract generation, layering boundaries, sqlc, PostgreSQL recovery authority, SSE, migrations, integration test conventions, River jobs, and audit table rules.

- Go generates only types for the contracts TeamHub serves. Mount each
  operation in the caller's route table in `internal/app/routes_*.go`;
  `TestRoutesMountEveryContractOperationExactlyOnce` fails on a missing,
  extra, or wrongly bound route. Handlers are `App` methods that read bound
  query and header parameters with `contractParams[T]` and path parameters
  with `c.Param`.
- Text TeamHub writes for a person to read stays English and ships with the
  meaning the client words it from: a status or error with a stable code, a
  card with its kind and fields, catalog text with its id. Add the code (an
  enum in `contracts/openapi`) beside the English rather than wording it per
  language here; the client keeps the English for a code it does not know.
- `internal/app` opens no transaction and calls no store queries: handlers
  call a domain service and map its errors. `TestAppLayerHoldsNoTransactionsOrQueries`
  (`tests/integration/layout`) fails on a transaction, SQL, a `store.Queries` or
  `pgx.Tx` reference, or the pool outside `app.go` and `feature*.go`. The Task
  and Work Item handlers listed in that test are the only exception.
- New data access uses sqlc queries in `internal/store/queries`; do not add
  hand-written SQL.
- `app.New(ctx, cfg, deps)` builds the App from a complete Config and starts
  nothing; `App.StartWorkers(ctx, skip...)` starts background work. Tests use
  `config.ForTest(...)`, inject fakes through `app.Deps`, and skip the
  `app.Worker` parts they drive; do not add per-test options to `app` or
  default-filling to `New`.
- Call Agent management through one handwritten adapter over the generated Go client.
- Keep TeamHub as an independent Go module; do not introduce `go.work` without a
  second handwritten Go module. Use the repository-local `replace` for the
  generated contracts module.
- The generated contracts module ID is
  `github.com/simplexai-labs/linger/contracts-go`; it resolves only
  through that `replace`.
- Commit a persisted collaboration fact and its Room Event in the same transaction.
- Artifact uploads check cancellation after reading the source and before
  publishing the flushed object. A cancelled upload removes its staging file
  instead of returning an object; an already-blocked source read still has to
  return before cancellation can be observed.
- Room Message attachments use `GET` and `HEAD` on
  `/v0/document-versions/{documentVersionId}/content`. Check Document access
  and current participation for Room grants before evaluating validators.
  The strong ETag is the quoted lowercase SHA-256. Check `If-None-Match`
  before opening storage. A single byte range on GET can resume with that
  exact `If-Range` tag. Repeated ranges, multipart ranges, unknown units and
  mismatched validators select the full response. Return 416 for invalid
  single byte ranges. Both 304 and 416 use only authorized metadata.
- PostgreSQL is recovery authority; SSE is a low-latency wake signal.
- Realtime subscribers may close while a full queue disconnects them;
  concurrent shutdown must not block delivery to other Topics. The Done
  signal marks closure, while the Events channel stays open.
- PostgreSQL is also the recovery authority for Agent Runtime configuration,
  Execution Context, accepted input, Inbox cursor, Local Run, RuntimeSession,
  Runtime status coordination, and Local Computer state. Expose
  command-oriented generated APIs; never expose generic table CRUD to Agent
  Service.
- The waiting-Run scan uses the same Document comment eligibility check as
  claim. Keep eligible Runs discoverable even when the Context is already
  active so a failed executor bind can recover without another revision.
- Requeuing an exclusively background Meta wake
  (`agent_local_run_is_background_only`, derived from `agent_local_run_inputs`
  rather than mutable `visibility_kind`) sets durable exponential
  `claim_not_before` backoff (30s-300s) unless cancellation is requested. Claim,
  work-state (`has_queued_runs` / `has_pending_work`), epoch-start, and
  waiting-Run queries all honor `claim_not_before` so backed-off wakes stay
  hidden until due and wake through the existing waiting-Run scan;
  `place_agent_inbox_input` only coalesces new Inbox messages into unattempted
  queued Runs (`attempt_count = 0`). Reclaimed Run claims (`attempt_count > 1`)
  emit `serves_chat` and `background_only` with `CASE WHEN` short-circuiting so
  attempt 1 adds no extra query work.
- Never import another app's source or log Runtime secrets.
- Before opening or updating a long-lived branch with SQL migrations, fetch
  the current target branch, sync its migrations, and run
  `bash apps/teamhub/scripts/check-migration-history.sh <target-ref>` from the
  repository root; the script requires the target ref. The local check includes uncommitted and new SQL files.
  `00852_baseline.sql` is the schema baseline; nothing below it remains. It
  reuses the version of the last migration it replaced, so a database already
  at 852 skips it and an older one must be recreated.
  Target migration filenames, versions and SQL are immutable; add a
  forward migration above the target's latest version instead of rewriting or
  deleting an existing file. The only exceptions are a migration whose published
  body failed on every database (so no database recorded its version) or an
  idempotent repair migration whose schema is unchanged and whose in-place fix
  prevents a lossy data rewrite on databases that have not yet applied it;
  `corrected_migrations` in the checker pins the corrected bytes. Renumber only
  unpublished branch migrations and update their test fixtures and release
  references.
  Pull request validation checks changed SQL against the current remote target
  tip, not the older diff base. A missing upstream migration requires syncing
  the target; Git conflict resolution alone does not prove version uniqueness.
  The check compares Git trees, not deployment or Goose database state. If a
  deployment has already applied a branch's version, provide a new forward
  repair rather than editing its recorded history.
- The `check (teamhub-migrations)` CI job applies every migration to an empty
  PostgreSQL service container. It checks fresh installs, plugin upgrades and Channel sessions through
  `scripts/with-test-database.sh` with a caller-managed `TEST_DATABASE_URL`.
  It runs when `migrations/`, the migration runner, channel SQL, the test harness,
  `with-test-database.sh`, or `go.mod` change; `scripts/check-plan.mjs` holds
  the paths. Run the same test locally before pushing a migration:
  `./scripts/with-test-database.sh go test -tags=integration_migration_history ./tests/integration -count=1 -run '^Test(FreshPostgresMigration|LocalPluginMigrationUpgrade|ChannelPluginMigrationUpgrade|ChannelSessionLifecycle)$'`
  from `apps/teamhub`.
- Do not add an empty-database goose UpTo/DownTo integration test for every
  migration. Prove current behavior on the template clone. Fresh-install
  tests use `//go:build integration_migration_history` and stay off the
  default pull request suite. The baseline installs only into an empty database and
  refuses a database that already holds a TeamHub schema; databases created
  before the baseline are recreated, not upgraded. Later versions append
  normal forward migrations.
- Ordinary tests in the main integration package use `newIntegrationDatabase(t)`;
  independent business packages use `tests/testsupport/database.Suite` and call
  its `Run` from `TestMain`. Each test owns a private clone; never seed or migrate
  a caller-supplied database. Only
  `integration_migration_history` tests may use `newEmptyDatabase`
  or call goose `Up`, `UpTo`, or `DownTo` directly.
- Keep integration coverage for PostgreSQL transactions, locks, constraints,
  migrations, and HTTP boundaries. Test pure validation, normalization, state
  transitions, and stable ID generation in the owning package instead.
- A top-level `TestXxx` must not invoke another top-level `TestYyy`; extract a
  non-Test helper when scenarios share setup or assertions.
- Every default top-level `TestXxx` in `tests/integration` must start with exactly
  one marker: `allowParallelIntegrationTest(t)` (runs beside other tests under
  go test's `-parallel`) or
  `serialIntegrationTest(t, reason)`, where `reason` is one of the
  `serialIntegrationReason` constants (`processEnv`, `processLogger`,
  `suiteMeta`, `wallClockBound`, `subprocess`). The Go layout
  test (`tests/integration/layout`) enforces the marker, the reason set, and the
  forbidden body patterns; it caps neither the parallel count nor the test count
  and does not match test names.
- The suite is plain `go test`; there is no shard planner, timing file, test
  binary artifact, or database prefetch pipeline.
  The control connection pool is sized from the effective `-parallel` value + 2.
- A parallel test owns its database, HTTP server, temporary object storage, and
  provider fakes. Its object root comes from `integrationArtifactRoot(t)`, a
  per-test directory of hard links to the template Skill objects;
  `integrationSkillArtifactRoot()` is only the template source. A top-level test
  stays parallel unless it (1) mutates process-global state: environment
  variables, the default slog logger, `GOMAXPROCS`, or the integration
  database suite and its template inspection; (2) spawns subprocesses whose CPU load or shared resources matter; or (3) asserts a
  wall-clock upper bound that load can break. Criterion (3) keeps only the tests
  whose bound is the behavior under test, marked `wallClockBound`; a receive or
  poll used only as a hang guard uses a 30s window instead. Test names never
  decide concurrency. Lock and activity introspection (`pg_locks`,
  `pg_stat_activity`, `pg_blocking_pids`, `pg_terminate_backend`) is allowed in
  parallel tests only when scoped to the test's own database
  (`database = (SELECT oid FROM pg_database WHERE datname = current_database())`
  for `pg_locks`, `datname = current_database()` for `pg_stat_activity`) or to
  PIDs taken from the test's own pool. Raw `t.Parallel()` calls are forbidden.
- New asynchronous, retried, or periodic TeamHub work runs on River through
  `internal/jobs`. Enqueue with `jobs.InsertTx` in the transaction that commits
  the fact requiring the work, and use River periodic jobs for sweeps.
- Do not add tables or columns for job leases, attempts, retry schedules, or
  outbox delivery, and do not start new polling goroutines in `app.go`.
  Exceptions need sub-second latency or a long-lived connection (realtime/SSE,
  voice, presentation sequence pacing, the River due notifier);
  state the reason in the pull request. SQL that inserts River rows calls
  `notify_river_queue` so the job does not wait for the queue's poll. Such a
  loop is woken on commit and sleeps until its next due time, with a fallback
  of at least one minute; it never polls on a short fixed interval.

- Do not add write-only audit, event, or provenance tables. A new audit table
  needs a named product or compliance reader in the same pull request.
