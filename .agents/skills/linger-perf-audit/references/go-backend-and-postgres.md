# Go Backend & PostgreSQL Playbook

Use this reference when auditing or optimizing `apps/teamhub`, `apps/relay`, `services/companion-cloud`, `packages/secguard-go`, and `apps/teamhub/migrations`.

## 1. PostgreSQL Transactions & Async Decoupling

### Never Hold a DB Transaction Across External I/O (`#416`)

- **Anti-pattern**: Calling outbound HTTP/LLM APIs, voice RPCs, object storage, or filesystem imports inside `pgx.BeginTx` / `WithTx` / `BeginFunc`. Slow upstreams pin connection pool slots and stall unrelated requests across the tenant.
- **Lossless fix (`L0`)**: Split into three phases — (1) short read/claim transaction, (2) external I/O with zero DB connections acquired, (3) short commit/reconcile transaction using optimistic version or lease checks.
- **Proof pattern**: Run a unit/integration test against a `pgxpool` configured with `MaxConns = 2` and assert `pool.Stat().AcquiredConns() == 0` inside the stubbed outbound HTTP/RPC handler.

### Decouple Long-Running Sweeps onto River (`#417`)

- **Anti-pattern**: Running multi-room or periodic sweeps (such as Look Around scans) inline inside HTTP handlers or request-scoped goroutines/timers.
- **Lossless fix (`L0`)**: Enqueue durable River jobs with explicit lease reclamation, idempotency keys, and bounded batch sizes. Keep HTTP endpoints strictly O(1) enqueue + state read.

## 2. Goose-Up-Only Active Index Replay & Redundancy

### Replay Rules

- **Critical trap**: Grepping `apps/teamhub/migrations/*.sql` naively includes `-- +goose Down` `DROP INDEX` statements, hiding almost every post-baseline index.
- **Required procedure**: Strip everything at and after `(?im)^--\s*\+goose\s+Down\b` before parsing. Replay `CREATE TABLE` (inline and table-level `PRIMARY KEY` / `UNIQUE`), `ALTER TABLE ... ADD/DROP CONSTRAINT`, `CREATE [UNIQUE] INDEX`, and `DROP INDEX` strictly in migration filename order.
- **Redundant indexes safe to drop (`L0`, always via a new forward migration)**:
  1. **Exact duplicate**: Same `(table, method, columns, normalized WHERE)` where at least one is non-unique (e.g., `document_placements_personal_list_idx` duplicating `document_placements_active_personal_document_key`).
  2. **Strict left-prefix**: Non-unique B-tree index `A` whose leading key columns are a strict prefix of active B-tree index `B` on the same table with the **exact same `WHERE` predicate** and `A.INCLUDE ⊆ (B.cols ∪ B.INCLUDE)` (e.g., `task_subscriptions_routing_idx` covered by `task_subscriptions_active_unique_idx`).
  3. **Equality-prefix trailing-`DESC` duplicate**: Non-unique `(c1, ..., ck DESC)` covered by `PK`/`UNIQUE (c1, ..., ck, ...)` when queries equality-filter `c1..c(k-1)`.

### Never Auto-Drop Partial Protective Indexes

- **Verified non-issue example**: `webhook_deliveries_rate_limit_idx` (`WHERE status NOT IN ('signature_failed', 'disabled', 'rate_limited')`) vs unconditional `webhook_deliveries_hook_time_idx`.
- Under invalid-signature or rate-limit flood attacks where 99% of rows are rejected, the partial index stays compact and enables an **Index-Only Scan** inside `pg_advisory_xact_lock` without heap-fetching rejected rows. Never drop a partial index solely because an unconditional index shares its key columns.
- Always inspect selectivity, write amplification, and `EXPLAIN (ANALYZE, BUFFERS)` before dropping any partial index.

## 3. Query Shape, JSONB, Sort Alignment & N+1 Elimination

### Index & Query Alignment

- **JSONB predicates**: Never filter with `jsonb_array_elements_text(...)` or unindexed `col->'a'->>'b'` inside `WHERE`. Add an expression B-tree or `GIN` index and rewrite membership filters with `?|` or `@>`.
- **Sort-column alignment on append-only tables**: For `ORDER BY col DESC LIMIT $N`, ensure the matching composite index ends with `col DESC` immediately after equality-filter columns (avoids top-N heap sort over wide partitions).
- **Retained-row soft-state tables**: When rows are retained with `acked_at`, `consumed_at`, or `delivered_at` timestamps instead of deleted, polling/count indexes MUST be partial (`WHERE acked_at IS NULL` / `WHERE delivered_at IS NULL`).
- **Leading constant keys & `NULLS FIRST`**: Omit constant equality predicates from the B-tree key when already fixed in `WHERE` (for example, index `(next_eligible_at ASC NULLS FIRST) WHERE recovery_state = 'scheduled'` so `IS NULL OR <= $1` is one contiguous range scan).
- **Sargability**: Move arithmetic to the parameter side (`reported_at >= $1 - interval '5 seconds'`, never `reported_at + interval '5 seconds' >= $1`). Avoid `LOWER(col)` without a matching expression index or `COALESCE(col, ...)` on indexed columns.
- **Unbounded `:many` queries**: Every `:many` query or raw `SELECT ... ORDER BY` on growing tables (`messages`, `events`, `deliveries`, `runs`, `memories`, `tokens`, `envelopes`) must carry an explicit `LIMIT`.

### Batch Hydration Over N+1 Loops (`#418`, `#423`)

- **Anti-pattern**: Calling `QueryRow`, `Get*`, `List*`, or `Count*` inside `for _, item := range items`.
- **Lossless fix (`L0`)**: Collect IDs and execute a single batched query using `WHERE id = ANY($1::uuid[])` or `ANY($1::text[])` (proven on `BenchmarkDocumentList50`: `1.36 ms/op` in 3–4 SQL queries instead of `2N+1`).

## 4. Streaming, Backpressure & Bounded Memory (`#424`–`#426`)

- **Bounded stream reads (`L1`)**: Never call `bufio.Reader.ReadBytes('\n')`, `ReadString('\n')`, `io.ReadAll(resp.Body)`, or `json.NewDecoder(resp.Body)` directly on untrusted/remote streams. Wrap in `io.LimitReader(body, maxBytes+1)` or use a `ReadSlice('\n')` loop with explicit `maxLineBytes` and discard state. Check the exact argument expression — an earlier `LimitReader` on an error branch does not cap the success branch.
- **HTTP request body caps (`L1`)**: Every Gin handler calling `c.ShouldBindJSON(...)` on routes without global body-limit middleware must wrap `c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBytes)` first. Defer JSON body buffering past auth/RBAC checks.
- **SSE write deadlines & accumulators (`L1`)**: When `http.Server.WriteTimeout == 0`, every `text/event-stream` handler and streaming proxy must route through `newSSEWriter` or call `http.NewResponseController(w).SetWriteDeadline(time.Now().Add(10 * time.Second))` before each write/flush. Accumulate multi-line SSE payloads in a bounded `bytes.Buffer` using `scanner.Bytes()` instead of unbounded `[]string` slices.
- **Graceful shutdown & event fan-out (`L0`)**: Wake long-poll waiters immediately in `BeginShutdown` in parallel with WebSocket drain (achieves `0.06–0.08s` Relay shutdown). Shard `/v0/events` hubs by tenant to eliminate cross-tenant lock contention.

## 5. Concurrency, Leaks & Hot-Path Allocations

- **No strong global registries**: Package-level `map[*http.Transport]struct{}` registries leak every transient transport unless deleted or stored with Go 1.24+ `weak.Pointer` and `runtime.AddCleanup`.
- **No mutex across I/O**: Never hold `sync.Mutex` across `os.ReadFile`, `os.WriteFile`, `os.Rename`, `http.Client.Do`, `pgxpool` queries, or `time.Sleep`. Snapshot under lock, run I/O lock-free, reconcile under lock; coalesce concurrent refreshes with `golang.org/x/sync/singleflight`.
- **Hot-path JSON, regex & UTF-8**:
  - Use `map[string]json.RawMessage` when inspecting or mutating 1–2 top-level keys of a large JSON payload instead of `map[string]any`.
  - Hoist `regexp.Compile` / `regexp.MustCompile` out of handlers and loops.
  - Replace `len([]rune(s))` with `utf8.RuneCountInString(s)`.
- **Timers, HTTP clients & semaphores**:
  - Ban `time.Tick` (leaks forever) and `time.After` inside `for` loops (allocates a live timer every iteration); use a reusable `time.NewTimer` with explicit `Stop()` and drain.
  - Set explicit `Timeout` on every non-streaming `http.Client`.
  - Wrap semaphore sends in `select { case sem <- struct{}{}: ... case <-ctx.Done(): return ctx.Err() }`.

## 6. Measurement & Proof Commands

```bash
# Race + benchmark baseline/after comparison (run inside apps/teamhub, apps/relay, or services/companion-cloud)
CGO_ENABLED=1 go test -race -count=20 ./internal/<pkg>/...
CGO_ENABLED=0 go test -trimpath -run='^$' -bench='Benchmark<Name>' -benchmem -count=5 ./internal/<pkg>/... | tee /tmp/bench-before.txt
benchstat /tmp/bench-before.txt /tmp/bench-after.txt

# CPU & heap profiling
go test -run='^$' -bench='Benchmark<Name>' -cpuprofile=/tmp/cpu.out -memprofile=/tmp/mem.out ./internal/<pkg>/...
go tool pprof -top -cum /tmp/cpu.out

# Isolated PostgreSQL 17 migration + EXPLAIN proof (never point at host LingerX DB)
./apps/teamhub/scripts/with-test-database.sh go test -tags=integration_migration_history ./tests/integration -count=1 -run '^TestFreshPostgresMigration$'
```

When verifying SQL changes with `EXPLAIN (ANALYZE, BUFFERS)`, seed realistic table cardinality (at least 10k rows or skewed status distributions) and confirm zero `Seq Scan`, minimal shared buffer hits, and no external `Sort` spills.
