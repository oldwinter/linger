package agentruntimestate_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type epochSQLTraceKey struct{}

type epochSQLTrace struct {
	before  func(sql string)
	inserts atomic.Int64
}

type epochSQLTracer struct{}

func (epochSQLTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	trace, _ := ctx.Value(epochSQLTraceKey{}).(*epochSQLTrace)
	if trace == nil {
		return ctx
	}
	if strings.HasPrefix(data.SQL, "-- name: InsertAgentServiceEpoch ") {
		trace.inserts.Add(1)
	}
	if trace.before != nil {
		trace.before(data.SQL)
	}
	return ctx
}

func (epochSQLTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

type epochTestEnv struct {
	t            testing.TB
	pool         *pgxpool.Pool
	service      *agentruntimestate.Service
	restartSvc   *restartresume.Service
	tenantID     string
	accountID    string
	humanActorID string
	agentActorID string
	agentMgmtID  string
	computerID   string
	roomID       string
	contextKey   string
	now          time.Time
}

func newEpochTestEnv(t testing.TB) *epochTestEnv {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; run against PostgreSQL to execute epoch concurrency tests")
	}

	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "epoch_race_it_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	parsed, err := url.Parse(controlURL)
	if err != nil {
		t.Fatalf("parse TEST_DATABASE_URL: %v", err)
	}
	parsed.Path = "/" + dbName
	testDBURL := parsed.String()

	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrations.Up(%s): %v", dbName, err)
	}

	cfg, err := pgxpool.ParseConfig(testDBURL)
	if err != nil {
		t.Fatalf("parse pool config: %v", err)
	}
	cfg.MaxConns = 16
	cfg.ConnConfig.Tracer = epochSQLTracer{}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)

	var dbNow time.Time
	if err := pool.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&dbNow); err != nil {
		t.Fatalf("read db clock: %v", err)
	}

	svc := agentruntimestate.New(pool)
	t.Cleanup(svc.Close)

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	rrSvc := restartresume.New(pool, restartresume.Options{
		ParentCtx:    ctx,
		Logger:       logger,
		SettleWindow: -1,
		StaggerMin:   -1,
		StaggerMax:   -1,
	})
	t.Cleanup(rrSvc.Close)
	svc.OnRunsInterrupted(rrSvc.HandleInterruptedRuns)

	env := &epochTestEnv{
		t:            t,
		pool:         pool,
		service:      svc,
		restartSvc:   rrSvc,
		tenantID:     "tenant_ep_1",
		accountID:    "acct_ep_1",
		humanActorID: "actor_ep_human_1",
		agentActorID: "actor_ep_agent_1",
		agentMgmtID:  "mgmt_ep_1",
		computerID:   "comp_ep_1",
		roomID:       "room_ep_1",
		contextKey:   "meta:mgmt_ep_1:room_ep_1",
		now:          dbNow.UTC(),
	}
	env.seedBase()
	return env
}

func (e *epochTestEnv) mustExec(sql string, args ...any) {
	e.t.Helper()
	if _, err := e.pool.Exec(e.t.Context(), sql, args...); err != nil {
		e.t.Fatalf("exec %s: %v", sql, err)
	}
}

func (e *epochTestEnv) seedBase() {
	e.t.Helper()
	e.mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'hash')`, e.accountID, e.accountID+"@example.test")
	e.mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Owner', $3)`, e.humanActorID, e.tenantID, e.accountID)
	e.mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', 'Linger Agent', 'linger_ep_1')`, e.agentActorID, e.tenantID)
	e.mustExec(`INSERT INTO local_computers (computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at) VALUES ($1, 'Host', 'online', $2, $3, clock_timestamp())`, e.computerID, e.tenantID, e.humanActorID)
	e.mustExec(`INSERT INTO agent_registrations (actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id) VALUES ($1, $2, $3, 'active', 'Help.', 'gpt-5.3-codex', $4, $5, 'codex', 'grant_1')`,
		e.agentActorID, e.tenantID, e.agentMgmtID, e.humanActorID, e.computerID)
	e.mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'General', $3)`, e.roomID, e.tenantID, e.humanActorID)
	e.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'owner', $2, 'ep_' || $2::text)`, e.roomID, e.humanActorID, e.tenantID)
	e.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'member', $4, 'ep_' || $2::text)`, e.roomID, e.agentActorID, e.tenantID, e.humanActorID)
	e.mustExec(`INSERT INTO agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, 'ep_' || $3::text, 'collaboration')`,
		e.contextKey, e.tenantID, e.agentActorID, e.agentMgmtID, e.roomID)
}

func (e *epochTestEnv) addSecondRoomContext(suffix string) (contextKey, roomID string) {
	e.t.Helper()
	roomID = "room_ep_" + suffix
	contextKey = "meta:" + e.agentMgmtID + ":" + roomID
	e.mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, $3, $4)`, roomID, e.tenantID, "Room "+suffix, e.humanActorID)
	e.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'owner', $2, 'ep_' || $1::text || '_' || $2::text)`, roomID, e.humanActorID, e.tenantID)
	e.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'member', $4, 'ep_' || $1::text || '_' || $2::text)`, roomID, e.agentActorID, e.tenantID, e.humanActorID)
	e.mustExec(`INSERT INTO agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, 'ep_' || $5::text || '_' || $3::text, 'collaboration')`,
		contextKey, e.tenantID, e.agentActorID, e.agentMgmtID, roomID)
	return contextKey, roomID
}

func (e *epochTestEnv) seedRunInContext(contextKey, roomID, runID, msgID, status, epoch string) {
	e.t.Helper()
	at := e.now.Add(-time.Minute)
	e.mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at) VALUES ($1, $2, $3, $4, 'Check status', '[{"type":"text","content":"Check status"}]'::jsonb, 'conversation', $5) ON CONFLICT DO NOTHING`,
		msgID, e.tenantID, roomID, e.humanActorID, at)
	payload, _ := json.Marshal(map[string]any{
		"sourceInboxIds":       []string{"room:" + roomID},
		"invocationMessageIds": []string{msgID},
		"acceptedNotification": map[string]any{
			"messages": []map[string]any{{
				"id": msgID, "messageKind": "conversation", "authorType": "user", "mentioned": true, "body": "Check status",
			}},
		},
	})
	var epochVal any
	var startedAt any
	if epoch != "" {
		epochVal = epoch
	}
	if status == "running" {
		startedAt = at
	}
	e.mustExec(`INSERT INTO agent_local_runs (run_id, context_key, status, created_at, updated_at, started_at, attempt_count, epoch, status_room_id, visibility_kind, context_kind, context_id, policy_mode) VALUES ($1, $2, $3, $4, $4, $5, 1, $6, $7, 'foreground', 'room', $7, 'default')`,
		runID, contextKey, status, at, startedAt, epochVal, roomID)
	inputID := "inp_" + runID
	e.mustExec(`INSERT INTO agent_runtime_inputs (context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, local_run_id, created_at, updated_at) VALUES ($1, $2, nextval('agent_runtime_input_sequence'), $3::jsonb, sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $5, 'handled', $6, $7, $7)`,
		contextKey, inputID, string(payload), msgID, "room:"+roomID, runID, at)
	e.mustExec(`INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal) VALUES ($1, $2, $3, 'initial', 0)`,
		runID, contextKey, inputID)
}

func (e *epochTestEnv) seedRun(runID, msgID, status, epoch string) {
	e.t.Helper()
	e.seedRunInContext(e.contextKey, e.roomID, runID, msgID, status, epoch)
}

func (e *epochTestEnv) activeEpoch() (string, time.Time) {
	e.t.Helper()
	var ep string
	var startedAt time.Time
	if err := e.pool.QueryRow(e.t.Context(), `SELECT epoch, started_at FROM agent_service_epochs`).Scan(&ep, &startedAt); err != nil {
		e.t.Fatalf("read active epoch: %v", err)
	}
	return ep, startedAt
}

func (e *epochTestEnv) countRows(query string, args ...any) int {
	e.t.Helper()
	var count int
	if err := e.pool.QueryRow(e.t.Context(), query, args...).Scan(&count); err != nil {
		e.t.Fatalf("countRows(%s): %v", query, err)
	}
	return count
}

func (e *epochTestEnv) waitForBlockedLock(ctx context.Context, lockType string, earlyDone <-chan struct{}) string {
	e.t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		var gotLockType string
		var err error
		if lockType == "" {
			err = e.pool.QueryRow(ctx, `SELECT l.locktype
				FROM pg_locks l
				JOIN pg_stat_activity a ON a.pid = l.pid
				WHERE a.datname = current_database()
				  AND NOT l.granted
				LIMIT 1`).Scan(&gotLockType)
		} else {
			err = e.pool.QueryRow(ctx, `SELECT l.locktype
				FROM pg_locks l
				JOIN pg_stat_activity a ON a.pid = l.pid
				WHERE a.datname = current_database()
				  AND l.locktype = $1
				  AND NOT l.granted
				LIMIT 1`, lockType).Scan(&gotLockType)
		}
		if err == nil {
			return gotLockType
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			e.t.Fatalf("query pg_locks: %v", err)
		}
		select {
		case <-earlyDone:
			return ""
		default:
		}
		if time.Now().After(deadline) {
			e.t.Fatalf("timed out waiting for blocked pg_locks entry (lockType=%q)", lockType)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (e *epochTestEnv) assertEpochFenced(ctx context.Context, staleEpoch string) {
	e.t.Helper()
	_, err := e.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ContextKey: e.contextKey,
		Epoch:      staleEpoch,
		ClaimID:    "fenced-probe-" + staleEpoch,
	})
	if !errors.Is(err, agentruntimestate.ErrFenced) {
		e.t.Fatalf("ClaimLocalRun(stale=%q) err = %v, want ErrFenced", staleEpoch, err)
	}
}

type startEpochOutcome struct {
	result agentruntimestate.EpochStart
	err    error
}

type pauseGate struct {
	paused   chan struct{}
	released chan struct{}
	once     sync.Once
}

func newPauseGate() *pauseGate {
	return &pauseGate{
		paused:   make(chan struct{}),
		released: make(chan struct{}),
	}
}

func (g *pauseGate) release() {
	g.once.Do(func() {
		close(g.released)
	})
}

func (g *pauseGate) pause(ctx context.Context) {
	close(g.paused)
	select {
	case <-g.released:
	case <-ctx.Done():
	}
}

func (e *epochTestEnv) startPausedBeforeCommit(ctx context.Context, epoch string) (*pauseGate, *epochSQLTrace, <-chan startEpochOutcome) {
	gate := newPauseGate()
	trace := &epochSQLTrace{
		before: func(sql string) {
			if sql == "commit" {
				gate.pause(ctx)
			}
		},
	}
	resCh := make(chan startEpochOutcome, 1)
	go func() {
		res, err := e.service.StartEpoch(context.WithValue(ctx, epochSQLTraceKey{}, trace), epoch)
		resCh <- startEpochOutcome{result: res, err: err}
	}()
	<-gate.paused
	return gate, trace, resCh
}

func (e *epochTestEnv) startBlockedWaiter(ctx context.Context, epoch string) (*epochSQLTrace, <-chan startEpochOutcome) {
	trace := &epochSQLTrace{}
	done := make(chan struct{})
	resCh := make(chan startEpochOutcome, 1)
	go func() {
		defer close(done)
		res, err := e.service.StartEpoch(context.WithValue(ctx, epochSQLTraceKey{}, trace), epoch)
		resCh <- startEpochOutcome{result: res, err: err}
	}()
	if lockType := e.waitForBlockedLock(ctx, "advisory", done); lockType != "advisory" {
		e.t.Fatalf("expected waiter to block on advisory lock, got %q", lockType)
	}
	return trace, resCh
}

func TestStartEpochConcurrentDistinctEpochsFromExistingEpoch(t *testing.T) {
	env := newEpochTestEnv(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	queuedCtx, queuedRoom := env.addSecondRoomContext("queued")
	env.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-old')`)
	env.seedRun("run-running", "msg-running", "running", "epoch-old")
	env.seedRunInContext(queuedCtx, queuedRoom, "run-queued", "msg-queued", "queued", "")
	if _, err := env.restartSvc.RecordShutdownHint(ctx, env.tenantID, env.humanActorID, env.computerID, restartresume.ShutdownHintManualQuit); err != nil {
		t.Fatalf("record shutdown hint: %v", err)
	}

	gate, t1Trace, res1Ch := env.startPausedBeforeCommit(ctx, "epoch-a")
	defer gate.release()
	t2Trace, res2Ch := env.startBlockedWaiter(ctx, "epoch-b")
	gate.release()

	out1 := <-res1Ch
	out2 := <-res2Ch
	if out1.err != nil || out2.err != nil {
		t.Fatalf("concurrent StartEpoch errors: out1=%+v out2=%+v", out1, out2)
	}
	if !slices.Equal(out1.result.InterruptedRunIDs, []string{"run-running"}) {
		t.Fatalf("T1 interrupted = %v, want [run-running]", out1.result.InterruptedRunIDs)
	}
	if len(out2.result.InterruptedRunIDs) != 0 {
		t.Fatalf("T2 interrupted = %v, want empty", out2.result.InterruptedRunIDs)
	}
	if !slices.Equal(out1.result.WaitingContextKeys, []string{queuedCtx}) || !slices.Equal(out2.result.WaitingContextKeys, []string{queuedCtx}) {
		t.Fatalf("waiting contexts mismatch: T1=%v T2=%v", out1.result.WaitingContextKeys, out2.result.WaitingContextKeys)
	}
	if t1Trace.inserts.Load() != 1 || t2Trace.inserts.Load() != 1 {
		t.Fatalf("expected zero retries under advisory serialization: inserts T1=%d T2=%d", t1Trace.inserts.Load(), t2Trace.inserts.Load())
	}

	active, _ := env.activeEpoch()
	if active != "epoch-b" {
		t.Fatalf("active epoch = %q, want epoch-b", active)
	}
	env.assertEpochFenced(ctx, "epoch-old")
	env.assertEpochFenced(ctx, "epoch-a")

	if got := env.countRows(`SELECT count(*) FROM agent_run_restart_recoveries`); got != 1 {
		t.Fatalf("restart recovery rows = %d, want 1", got)
	}
	rec, err := store.New(env.pool).GetRestartRecoveryBySourceRunID(ctx, "run-running")
	if err != nil || rec.RecoveryState != restartresume.StateSuppressedManualQuit {
		t.Fatalf("recovery state = %q err = %v, want suppressed_manual_quit", rec.RecoveryState, err)
	}
	if got := env.countRows(`SELECT count(*) FROM restart_resume_shutdown_hints WHERE consumed_at IS NULL`); got != 0 {
		t.Fatalf("unconsumed shutdown hints = %d, want 0", got)
	}
	if got := env.countRows(`SELECT count(*) FROM local_computers WHERE computer_id=$1 AND status='offline'`, env.computerID); got != 1 {
		t.Fatalf("computer offline rows = %d, want 1", got)
	}
	claimed, err := env.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ContextKey: queuedCtx, Epoch: "epoch-b", ClaimID: "claim-after-race",
	})
	if err != nil || claimed.Run == nil || claimed.Run.RunID != "run-queued" {
		t.Fatalf("winning epoch claim queued run = %+v err=%v", claimed, err)
	}
}

func TestStartEpochConcurrentDistinctEpochsFromEmptyTable(t *testing.T) {
	env := newEpochTestEnv(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	gate, t1Trace, res1Ch := env.startPausedBeforeCommit(ctx, "epoch-empty-a")
	defer gate.release()
	t2Trace, res2Ch := env.startBlockedWaiter(ctx, "epoch-empty-b")
	gate.release()

	out1 := <-res1Ch
	out2 := <-res2Ch
	if out1.err != nil || out2.err != nil {
		t.Fatalf("empty-table race errors: out1=%+v out2=%+v", out1, out2)
	}
	if t1Trace.inserts.Load() != 1 || t2Trace.inserts.Load() != 1 {
		t.Fatalf("inserts T1=%d T2=%d, want 1 each", t1Trace.inserts.Load(), t2Trace.inserts.Load())
	}
	active, _ := env.activeEpoch()
	if active != "epoch-empty-b" {
		t.Fatalf("active epoch = %q, want epoch-empty-b", active)
	}
	env.assertEpochFenced(ctx, "epoch-empty-a")
}

func TestStartEpochConcurrentSameEpochIdempotent(t *testing.T) {
	env := newEpochTestEnv(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	queuedCtx, queuedRoom := env.addSecondRoomContext("same_queued")
	env.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-old')`)
	env.seedRun("run-running", "msg-running", "running", "epoch-old")
	env.seedRunInContext(queuedCtx, queuedRoom, "run-queued", "msg-queued", "queued", "")

	gate, t1Trace, res1Ch := env.startPausedBeforeCommit(ctx, "epoch-same")
	defer gate.release()
	t2Trace, res2Ch := env.startBlockedWaiter(ctx, "epoch-same")
	gate.release()

	out1 := <-res1Ch
	out2 := <-res2Ch
	if out1.err != nil || out2.err != nil {
		t.Fatalf("same-epoch concurrent errors: out1=%+v out2=%+v", out1, out2)
	}
	if !slices.Equal(out1.result.InterruptedRunIDs, []string{"run-running"}) || len(out2.result.InterruptedRunIDs) != 0 {
		t.Fatalf("interrupted runs mismatch: T1=%v T2=%v", out1.result.InterruptedRunIDs, out2.result.InterruptedRunIDs)
	}
	if !slices.Equal(out2.result.WaitingContextKeys, []string{queuedCtx}) {
		t.Fatalf("T2 waiting contexts = %v, want [%s]", out2.result.WaitingContextKeys, queuedCtx)
	}
	if t1Trace.inserts.Load() != 1 || t2Trace.inserts.Load() != 0 {
		t.Fatalf("expected idempotent retry to skip insert: T1=%d T2=%d", t1Trace.inserts.Load(), t2Trace.inserts.Load())
	}
	active, initialStartedAt := env.activeEpoch()
	if active != "epoch-same" {
		t.Fatalf("active epoch = %q, want epoch-same", active)
	}
	if got := env.countRows(`SELECT count(*) FROM agent_run_restart_recoveries WHERE recovery_state='scheduled'`); got != 1 {
		t.Fatalf("scheduled recovery rows = %d, want 1", got)
	}

	// Simulate live progress under epoch-same (reconnected computer, active run,
	// live steer) and verify a delayed duplicate retry does not disturb it.
	env.mustExec(`UPDATE local_computers SET status='online', last_seen_at=clock_timestamp() WHERE computer_id=$1`, env.computerID)
	claimed, err := env.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ContextKey: queuedCtx, Epoch: "epoch-same", ClaimID: "claim-live-same",
	})
	if err != nil || claimed.Run == nil || claimed.Run.RunID != "run-queued" {
		t.Fatalf("claim run under epoch-same = %+v err=%v", claimed, err)
	}
	steerRes, err := env.service.AcceptTrustedNotification(ctx, agentruntimestate.AcceptTrustedNotificationInput{
		ContextKey:      queuedCtx,
		Epoch:           "epoch-same",
		ExecutionRunRef: claimed.Run.RunID,
		Input: agentruntimestate.RuntimeInput{
			InputID:    "steer-live-1",
			SourceKind: "internal",
			Payload:    json.RawMessage(`{"messageId":"steer-live-1","text":"keep going"}`),
		},
	})
	if err != nil || steerRes.Status != "committed" {
		t.Fatalf("accept live steer = %+v err=%v", steerRes, err)
	}

	retryTrace := &epochSQLTrace{}
	retryRes, err := env.service.StartEpoch(context.WithValue(ctx, epochSQLTraceKey{}, retryTrace), "epoch-same")
	if err != nil || len(retryRes.InterruptedRunIDs) != 0 || retryTrace.inserts.Load() != 0 {
		t.Fatalf("delayed same-epoch retry = %+v err=%v inserts=%d", retryRes, err, retryTrace.inserts.Load())
	}
	_, afterRetryStartedAt := env.activeEpoch()
	if !afterRetryStartedAt.Equal(initialStartedAt) {
		t.Fatalf("same-epoch retry altered started_at: before=%v after=%v", initialStartedAt, afterRetryStartedAt)
	}
	if got := env.countRows(`SELECT count(*) FROM local_computers WHERE computer_id=$1 AND status='online'`, env.computerID); got != 1 {
		t.Fatalf("same-epoch retry knocked reconnected computer offline")
	}
	liveRun, err := env.service.GetLocalRun(ctx, queuedCtx, "run-queued")
	if err != nil || liveRun.Status != "running" {
		t.Fatalf("same-epoch retry disturbed running run: %+v err=%v", liveRun, err)
	}
	if got := env.countRows(`SELECT count(*) FROM agent_runtime_inputs WHERE context_key=$1 AND input_id='steer-live-1' AND status='steering'`, queuedCtx); got != 1 {
		t.Fatalf("same-epoch retry settled live steering input")
	}
}

func TestStartEpochFirstTransactionRollbackAllowsWaiterToComplete(t *testing.T) {
	env := newEpochTestEnv(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	queuedCtx, queuedRoom := env.addSecondRoomContext("rollback_queued")
	env.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-old')`)
	env.seedRun("run-running", "msg-running", "running", "epoch-old")
	env.seedRunInContext(queuedCtx, queuedRoom, "run-queued", "msg-queued", "queued", "")
	if _, err := env.restartSvc.RecordShutdownHint(ctx, env.tenantID, env.humanActorID, env.computerID, restartresume.ShutdownHintCleanRestartUpdate); err != nil {
		t.Fatalf("record shutdown hint: %v", err)
	}

	ctx1, cancel1 := context.WithCancel(ctx)
	defer cancel1()
	gate := newPauseGate()
	defer gate.release()
	t1Trace := &epochSQLTrace{
		before: func(sql string) {
			if sql == "commit" {
				gate.pause(ctx1)
			}
		},
	}

	res1Ch := make(chan startEpochOutcome, 1)
	go func() {
		res, err := env.service.StartEpoch(context.WithValue(ctx1, epochSQLTraceKey{}, t1Trace), "epoch-aborted")
		res1Ch <- startEpochOutcome{result: res, err: err}
	}()

	<-gate.paused

	t2Done := make(chan struct{})
	res2Ch := make(chan startEpochOutcome, 1)
	go func() {
		defer close(t2Done)
		res, err := env.service.StartEpoch(ctx, "epoch-winner")
		res2Ch <- startEpochOutcome{result: res, err: err}
	}()

	if lockType := env.waitForBlockedLock(ctx, "advisory", t2Done); lockType != "advisory" {
		t.Fatalf("expected waiter to block on advisory lock, got %q", lockType)
	}
	// Cancel T1 right before commit so T1 rolls back and releases the advisory lock.
	cancel1()

	out1 := <-res1Ch
	out2 := <-res2Ch
	if out1.err == nil {
		t.Fatalf("expected T1 to fail on cancellation before commit, got %+v", out1.result)
	}
	if out2.err != nil {
		t.Fatalf("expected T2 to succeed after T1 rollback, got %v", out2.err)
	}
	if !slices.Equal(out2.result.InterruptedRunIDs, []string{"run-running"}) {
		t.Fatalf("T2 interrupted = %v, want [run-running]", out2.result.InterruptedRunIDs)
	}
	if !slices.Equal(out2.result.WaitingContextKeys, []string{queuedCtx}) {
		t.Fatalf("T2 waiting contexts = %v, want [%s]", out2.result.WaitingContextKeys, queuedCtx)
	}
	active, _ := env.activeEpoch()
	if active != "epoch-winner" {
		t.Fatalf("active epoch = %q, want epoch-winner", active)
	}
	env.assertEpochFenced(ctx, "epoch-old")
	env.assertEpochFenced(ctx, "epoch-aborted")

	if got := env.countRows(`SELECT count(*) FROM agent_run_restart_recoveries`); got != 1 {
		t.Fatalf("recovery rows = %d, want 1", got)
	}
	rec, err := store.New(env.pool).GetRestartRecoveryBySourceRunID(ctx, "run-running")
	if err != nil || rec.RecoveryState != restartresume.StateScheduled || rec.InterruptedCause != restartresume.CauseCleanRestartUpdate {
		t.Fatalf("recovery = %+v err=%v", rec, err)
	}
}

func TestStartEpochWaiterContextCancelRespectsCancellationWithoutBlockingHolder(t *testing.T) {
	env := newEpochTestEnv(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	env.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-old')`)

	gate := newPauseGate()
	defer gate.release()
	t1Trace := &epochSQLTrace{
		before: func(sql string) {
			if sql == "commit" {
				gate.pause(ctx)
			}
		},
	}

	res1Ch := make(chan startEpochOutcome, 1)
	go func() {
		res, err := env.service.StartEpoch(context.WithValue(ctx, epochSQLTraceKey{}, t1Trace), "epoch-holder")
		res1Ch <- startEpochOutcome{result: res, err: err}
	}()

	<-gate.paused

	ctx2, cancel2 := context.WithCancel(ctx)
	defer cancel2()
	t2Done := make(chan struct{})
	res2Ch := make(chan startEpochOutcome, 1)
	go func() {
		defer close(t2Done)
		res, err := env.service.StartEpoch(ctx2, "epoch-canceled")
		res2Ch <- startEpochOutcome{result: res, err: err}
	}()

	if lockType := env.waitForBlockedLock(ctx, "advisory", t2Done); lockType != "advisory" {
		t.Fatalf("expected waiter to block on advisory lock, got %q", lockType)
	}
	cancel2()

	select {
	case out2 := <-res2Ch:
		if !errors.Is(out2.err, context.Canceled) {
			t.Fatalf("canceled waiter err = %v, want context.Canceled", out2.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("canceled waiter did not abort pg_advisory_xact_lock wait promptly")
	}

	gate.release()
	out1 := <-res1Ch
	if out1.err != nil {
		t.Fatalf("holder failed after waiter cancellation: %v", out1.err)
	}
	active, _ := env.activeEpoch()
	if active != "epoch-holder" {
		t.Fatalf("active epoch = %q, want epoch-holder", active)
	}
	if _, err := env.service.StartEpoch(ctx, "epoch-after-cancel"); err != nil {
		t.Fatalf("subsequent StartEpoch failed (possible leaked advisory lock): %v", err)
	}
}

func TestStartEpochWithInFlightOldEpochWriterAndConcurrentStartEpoch(t *testing.T) {
	env := newEpochTestEnv(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	env.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-old')`)
	env.seedRun("run-inflight", "msg-inflight", "queued", "")

	writerGate := newPauseGate()
	defer writerGate.release()
	writerTrace := &epochSQLTrace{
		before: func(sql string) {
			if sql == "commit" {
				writerGate.pause(ctx)
			}
		},
	}

	type claimOutcome struct {
		result agentruntimestate.ClaimLocalRunResult
		err    error
	}
	writerCh := make(chan claimOutcome, 1)
	go func() {
		res, err := env.service.ClaimLocalRun(context.WithValue(ctx, epochSQLTraceKey{}, writerTrace), agentruntimestate.ClaimLocalRunInput{
			ContextKey: env.contextKey, Epoch: "epoch-old", ClaimID: "claim-inflight-old",
		})
		writerCh <- claimOutcome{result: res, err: err}
	}()

	<-writerGate.paused

	t1Done := make(chan struct{})
	res1Ch := make(chan startEpochOutcome, 1)
	go func() {
		defer close(t1Done)
		res, err := env.service.StartEpoch(ctx, "epoch-a")
		res1Ch <- startEpochOutcome{result: res, err: err}
	}()

	// T1 acquires the advisory lock and then waits for writer's FOR KEY SHARE on epoch-old.
	if lockType := env.waitForBlockedLock(ctx, "transactionid", t1Done); lockType != "transactionid" {
		t.Fatalf("expected T1 to block waiting on old-epoch writer, got %q", lockType)
	}

	t2Done := make(chan struct{})
	res2Ch := make(chan startEpochOutcome, 1)
	go func() {
		defer close(t2Done)
		res, err := env.service.StartEpoch(ctx, "epoch-b")
		res2Ch <- startEpochOutcome{result: res, err: err}
	}()

	if lockType := env.waitForBlockedLock(ctx, "advisory", t2Done); lockType != "advisory" {
		t.Fatalf("expected T2 to block on advisory lock behind T1, got %q", lockType)
	}

	writerGate.release()

	writerOut := <-writerCh
	out1 := <-res1Ch
	out2 := <-res2Ch
	if writerOut.err != nil || writerOut.result.Run == nil || writerOut.result.Run.RunID != "run-inflight" {
		t.Fatalf("old-epoch writer failed: %+v", writerOut)
	}
	if out1.err != nil || out2.err != nil {
		t.Fatalf("concurrent StartEpoch behind old-epoch writer failed: T1=%+v T2=%+v", out1, out2)
	}
	if !slices.Equal(out1.result.InterruptedRunIDs, []string{"run-inflight"}) {
		t.Fatalf("T1 must interrupt run claimed by in-flight old-epoch writer: got %v", out1.result.InterruptedRunIDs)
	}
	if len(out2.result.InterruptedRunIDs) != 0 {
		t.Fatalf("T2 interrupted = %v, want empty", out2.result.InterruptedRunIDs)
	}
	active, _ := env.activeEpoch()
	if active != "epoch-b" {
		t.Fatalf("active epoch = %q, want epoch-b", active)
	}
	env.assertEpochFenced(ctx, "epoch-old")
	env.assertEpochFenced(ctx, "epoch-a")

	runState, err := env.service.GetLocalRun(ctx, env.contextKey, "run-inflight")
	if err != nil || runState.Status != "failed" {
		t.Fatalf("in-flight run state = %+v err=%v, want failed", runState, err)
	}
	if got := env.countRows(`SELECT count(*) FROM agent_run_restart_recoveries WHERE source_run_id='run-inflight'`); got != 1 {
		t.Fatalf("recovery rows for run-inflight = %d, want 1", got)
	}
}

func TestStartEpochUncoordinatedExternalInsertRetryAndNonSwallowing(t *testing.T) {
	t.Run("single_external_race_retries_and_succeeds", func(t *testing.T) {
		env := newEpochTestEnv(t)
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()

		var injected atomic.Bool
		trace := &epochSQLTrace{
			before: func(sql string) {
				if strings.HasPrefix(sql, "-- name: InsertAgentServiceEpoch ") && injected.CompareAndSwap(false, true) {
					// Simulate an uncoordinated writer committing a row right before insert.
					if _, err := env.pool.Exec(ctx, `INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-legacy-race')`); err != nil {
						t.Errorf("inject external epoch row: %v", err)
					}
				}
			},
		}

		res, err := env.service.StartEpoch(context.WithValue(ctx, epochSQLTraceKey{}, trace), "epoch-recovered")
		if err != nil {
			t.Fatalf("expected bounded retry to recover from uncoordinated singleton conflict, got %v", err)
		}
		if len(res.InterruptedRunIDs) != 0 || trace.inserts.Load() != 2 {
			t.Fatalf("res=%+v inserts=%d, want 2 attempts", res, trace.inserts.Load())
		}
		active, _ := env.activeEpoch()
		if active != "epoch-recovered" {
			t.Fatalf("active epoch = %q, want epoch-recovered", active)
		}
	})

	t.Run("exhausted_external_races_return_err_conflict", func(t *testing.T) {
		env := newEpochTestEnv(t)
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()

		env.mustExec(`CREATE FUNCTION fail_singleton_epoch_insert() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'simulated continuous singleton conflict'
				USING ERRCODE = '23505', CONSTRAINT = 'agent_service_epochs_single';
		END $$`)
		env.mustExec(`CREATE TRIGGER fail_singleton_epoch_insert BEFORE INSERT ON agent_service_epochs FOR EACH ROW EXECUTE FUNCTION fail_singleton_epoch_insert()`)

		trace := &epochSQLTrace{}
		_, err := env.service.StartEpoch(context.WithValue(ctx, epochSQLTraceKey{}, trace), "epoch-starved")
		if !errors.Is(err, agentruntimestate.ErrConflict) {
			t.Fatalf("exhausted conflict err = %v, want ErrConflict", err)
		}
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" || pgErr.ConstraintName != "agent_service_epochs_single" {
			t.Fatalf("exhausted conflict should retain wrapped 23505 cause, got %v", err)
		}
		if trace.inserts.Load() != 4 {
			t.Fatalf("expected exactly 4 bounded attempts, got %d", trace.inserts.Load())
		}
	})

	t.Run("other_23505_constraint_is_never_swallowed_or_retried", func(t *testing.T) {
		env := newEpochTestEnv(t)
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()

		env.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-old')`)
		env.seedRun("run-running", "msg-running", "running", "epoch-old")
		env.mustExec(`CREATE FUNCTION fail_unrelated_unique() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			RAISE EXCEPTION 'unrelated unique violation'
				USING ERRCODE = '23505', CONSTRAINT = 'unrelated_unique_idx';
		END $$`)
		env.mustExec(`CREATE TRIGGER fail_unrelated_unique BEFORE INSERT ON agent_run_restart_recoveries FOR EACH ROW EXECUTE FUNCTION fail_unrelated_unique()`)

		trace := &epochSQLTrace{}
		_, err := env.service.StartEpoch(context.WithValue(ctx, epochSQLTraceKey{}, trace), "epoch-other-err")
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" || pgErr.ConstraintName != "unrelated_unique_idx" {
			t.Fatalf("expected raw unrelated 23505 error, got %v", err)
		}
		if errors.Is(err, agentruntimestate.ErrConflict) {
			t.Fatalf("unrelated 23505 must not be mapped to ErrConflict: %v", err)
		}
		if trace.inserts.Load() != 1 {
			t.Fatalf("unrelated 23505 must not retry: inserts=%d", trace.inserts.Load())
		}
		active, _ := env.activeEpoch()
		if active != "epoch-old" {
			t.Fatalf("rollback failed: active epoch = %q, want epoch-old", active)
		}
	})
}

func TestStartEpochParallelBurstMaintainsSingletonAndRecoveryInvariants(t *testing.T) {
	env := newEpochTestEnv(t)
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()

	secondCtx, secondRoom := env.addSecondRoomContext("burst2")
	queuedCtx, queuedRoom := env.addSecondRoomContext("burst_queued")
	env.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-old')`)
	env.seedRun("run-1", "msg-1", "running", "epoch-old")
	env.seedRunInContext(secondCtx, secondRoom, "run-2", "msg-2", "running", "epoch-old")
	env.seedRunInContext(queuedCtx, queuedRoom, "run-queued", "msg-queued", "queued", "")
	if _, err := env.restartSvc.RecordShutdownHint(ctx, env.tenantID, env.humanActorID, env.computerID, restartresume.ShutdownHintCleanRestartUpdate); err != nil {
		t.Fatalf("record shutdown hint: %v", err)
	}

	epochs := []string{"burst-a", "burst-b", "burst-a", "burst-c", "burst-b", "burst-d"}
	startBarrier := make(chan struct{})
	outcomes := make([]startEpochOutcome, len(epochs))
	var wg sync.WaitGroup
	for i, ep := range epochs {
		wg.Add(1)
		go func(idx int, epoch string) {
			defer wg.Done()
			<-startBarrier
			res, err := env.service.StartEpoch(ctx, epoch)
			outcomes[idx] = startEpochOutcome{result: res, err: err}
		}(i, ep)
	}
	close(startBarrier)
	wg.Wait()

	var allInterrupted []string
	for i, out := range outcomes {
		if out.err != nil {
			t.Fatalf("burst caller %d (%s) failed: %v", i, epochs[i], out.err)
		}
		if !slices.Contains(out.result.WaitingContextKeys, queuedCtx) {
			t.Fatalf("burst caller %d (%s) missed queued context %q: %v", i, epochs[i], queuedCtx, out.result.WaitingContextKeys)
		}
		allInterrupted = append(allInterrupted, out.result.InterruptedRunIDs...)
	}
	slices.Sort(allInterrupted)
	if !slices.Equal(allInterrupted, []string{"run-1", "run-2"}) {
		t.Fatalf("interrupted runs across burst = %v, want exactly [run-1 run-2]", allInterrupted)
	}

	if got := env.countRows(`SELECT count(*) FROM agent_service_epochs`); got != 1 {
		t.Fatalf("agent_service_epochs row count = %d, want 1", got)
	}
	winner, _ := env.activeEpoch()
	if !slices.Contains(epochs, winner) {
		t.Fatalf("unexpected winning epoch %q", winner)
	}
	for _, ep := range append([]string{"epoch-old"}, epochs...) {
		if ep != winner {
			env.assertEpochFenced(ctx, ep)
		}
	}
	if got := env.countRows(`SELECT count(*) FROM agent_run_restart_recoveries WHERE recovery_state='scheduled'`); got != 2 {
		t.Fatalf("scheduled recovery rows = %d, want 2", got)
	}
	if got := env.countRows(`SELECT count(*) FROM restart_resume_shutdown_hints WHERE consumed_at IS NULL`); got != 0 {
		t.Fatalf("unconsumed shutdown hints = %d, want 0", got)
	}
	claimed, err := env.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ContextKey: queuedCtx, Epoch: winner, ClaimID: "claim-after-burst",
	})
	if err != nil || claimed.Run == nil || claimed.Run.RunID != "run-queued" {
		t.Fatalf("winner %q failed to claim queued run: %+v err=%v", winner, claimed, err)
	}
}
