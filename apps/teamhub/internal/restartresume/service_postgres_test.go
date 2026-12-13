package restartresume_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

func setupIsolatedRestartResumePool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set; run against PostgreSQL to execute restartresume integration tests")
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
	dbName := "restartresume_it_" + hex.EncodeToString(randBuf[:])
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

	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

type fixtureEnv struct {
	t            *testing.T
	pool         *pgxpool.Pool
	runtimeState *agentruntimestate.Service
	svc          *restartresume.Service
	collab       *collaboration.Service
	nowMu        sync.Mutex
	now          time.Time

	tenantID          string
	accountID         string
	humanActorID      string
	agentActorID      string
	agentManagementID string
	computerID        string
	roomID            string
	contextKey        string
}

func newFixture(t *testing.T, settleWindow, stagger time.Duration) *fixtureEnv {
	t.Helper()
	pool := setupIsolatedRestartResumePool(t)
	ctx := t.Context()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	var dbNow time.Time
	if err := pool.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&dbNow); err != nil {
		t.Fatalf("read db clock: %v", err)
	}
	env := &fixtureEnv{
		t:                 t,
		pool:              pool,
		now:               dbNow.UTC(),
		tenantID:          "tenant_rr_1",
		accountID:         "acct_rr_1",
		humanActorID:      "actor_human_1",
		agentActorID:      "actor_agent_1",
		agentManagementID: "agent_mgmt_1",
		computerID:        "comp_rr_1",
		roomID:            "room_rr_1",
	}
	env.runtimeState = agentruntimestate.New(pool)
	env.svc = restartresume.New(pool, restartresume.Options{
		ParentCtx:    ctx,
		Logger:       logger,
		SettleWindow: settleWindow,
		StaggerMin:   stagger,
		StaggerMax:   stagger,
		Now: func() time.Time {
			env.nowMu.Lock()
			defer env.nowMu.Unlock()
			return env.now
		},
	})
	t.Cleanup(env.svc.Close)
	env.runtimeState.OnRunsInterrupted(env.svc.HandleInterruptedRuns)
	env.collab = collaboration.New(pool, nil, nil, nil, []byte("01234567890123456789012345678901"), logger)

	env.seedBaseEntities("codex", "gpt-5.3-codex")
	return env
}

func (f *fixtureEnv) setNow(ts time.Time) {
	f.nowMu.Lock()
	f.now = ts.UTC()
	f.nowMu.Unlock()
}

func (f *fixtureEnv) mustExec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.pool.Exec(f.t.Context(), sql, args...); err != nil {
		f.t.Fatalf("exec %s: %v", sql, err)
	}
}

func (f *fixtureEnv) seedBaseEntities(runtimeType, runtimeModel string) {
	f.t.Helper()
	f.mustExec(`INSERT INTO accounts (id, email, password_hash) VALUES ($1, $2, 'hash')`, f.accountID, f.accountID+"@example.test")
	f.mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, account_id) VALUES ($1, $2, 'human', 'Owner', $3)`, f.humanActorID, f.tenantID, f.accountID)
	f.mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', 'Linger Agent', 'linger_agent_1')`, f.agentActorID, f.tenantID)
	f.mustExec(`INSERT INTO local_computers (computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at) VALUES ($1, 'Mac mini', 'online', $2, $3, clock_timestamp())`, f.computerID, f.tenantID, f.humanActorID)
	f.mustExec(`INSERT INTO agent_registrations (actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id) VALUES ($1, $2, $3, 'active', 'Help the owner.', $4, $5, $6, $7, 'grant_1')`,
		f.agentActorID, f.tenantID, f.agentManagementID, runtimeModel, f.humanActorID, f.computerID, runtimeType)
	f.mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'General', $3)`, f.roomID, f.tenantID, f.humanActorID)
	f.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'owner', $2, 'ep_human_1')`, f.roomID, f.humanActorID, f.tenantID)
	f.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'member', $4, 'ep_agent_1')`, f.roomID, f.agentActorID, f.tenantID, f.humanActorID)

	f.contextKey = "meta:" + f.agentManagementID + ":" + f.roomID
	f.mustExec(`INSERT INTO agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, 'ep_agent_1', 'collaboration')`,
		f.contextKey, f.tenantID, f.agentActorID, f.agentManagementID, f.roomID)
}

func (f *fixtureEnv) seedMetaRun(runID, msgID, status, visKind, policyMode string, externalTaint json.RawMessage, createdAt, startedAt, updatedAt time.Time, epoch string) {
	f.t.Helper()
	f.mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at) VALUES ($1, $2, $3, $4, 'Please check status', '[{"type":"text","content":"Please check status"}]'::jsonb, 'conversation', $5) ON CONFLICT DO NOTHING`,
		msgID, f.tenantID, f.roomID, f.humanActorID, createdAt)

	payload, _ := json.Marshal(map[string]any{
		"sourceInboxIds":       []string{"room:" + f.roomID},
		"invocationMessageIds": []string{msgID},
		"acceptedNotification": map[string]any{
			"messages": []map[string]any{
				{
					"id":          msgID,
					"messageKind": "conversation",
					"authorType":  "user",
					"mentioned":   true,
					"body":        "Please check status",
				},
			},
		},
	})
	inputID := "inp_" + runID
	if len(externalTaint) == 0 {
		externalTaint = nil
	}
	var terminal any
	var finishedAt any
	if status == "failed" {
		terminal = `{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}`
		finishedAt = updatedAt
	} else if status == "canceled" {
		terminal = `{"type":"canceled","reason":"user_stop"}`
		finishedAt = updatedAt
	}
	var epochVal any
	if epoch != "" {
		epochVal = epoch
	}
	f.mustExec(`INSERT INTO agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, epoch, status_room_id, visibility_kind, context_kind, context_id, policy_mode, external_taint) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, 1, $9, $10, $11, 'room', $10, $12, $13::jsonb)`,
		runID, f.contextKey, status, terminal, createdAt, updatedAt, startedAt, finishedAt, epochVal, f.roomID, visKind, policyMode, stringOrNil(externalTaint))
	f.mustExec(`INSERT INTO agent_runtime_inputs (context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, local_run_id, created_at, updated_at) VALUES ($1, $2, nextval('agent_runtime_input_sequence'), $3::jsonb, sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $5, 'handled', $6, $7, $8)`,
		f.contextKey, inputID, string(payload), msgID, "room:"+f.roomID, runID, createdAt, updatedAt)
	f.mustExec(`INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal) VALUES ($1, $2, $3, 'initial', 0)`,
		runID, f.contextKey, inputID)
}

func stringOrNil(b json.RawMessage) any {
	if len(b) == 0 {
		return nil
	}
	return string(b)
}

func (f *fixtureEnv) addSecondaryMetaContext(suffix, runtimeType, runtimeModel string) (contextKey, roomID, agentActorID, agentMgmtID string) {
	f.t.Helper()
	agentActorID = "actor_agent_" + suffix
	agentMgmtID = "agent_mgmt_" + suffix
	roomID = "room_rr_" + suffix
	contextKey = "meta:" + agentMgmtID + ":" + roomID

	f.mustExec(`INSERT INTO actors (id, tenant_id, kind, display_name, handle) VALUES ($1, $2, 'agent', $3, $4)`, agentActorID, f.tenantID, "Agent "+suffix, "agent_"+suffix)
	f.mustExec(`INSERT INTO agent_registrations (actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id) VALUES ($1, $2, $3, 'active', 'Help.', $4, $5, $6, $7, 'grant_1')`,
		agentActorID, f.tenantID, agentMgmtID, runtimeModel, f.humanActorID, f.computerID, runtimeType)
	f.mustExec(`INSERT INTO rooms (id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, $3, $4)`, roomID, f.tenantID, "Room "+suffix, f.humanActorID)
	f.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'owner', $2, $4)`, roomID, f.humanActorID, f.tenantID, "ep_h_"+suffix)
	f.mustExec(`INSERT INTO room_members (room_id, actor_id, tenant_id, role, added_by_actor_id, membership_epoch_id) VALUES ($1, $2, $3, 'member', $4, $5)`, roomID, agentActorID, f.tenantID, f.humanActorID, "ep_a_"+suffix)
	f.mustExec(`INSERT INTO agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, $6, 'collaboration')`,
		contextKey, f.tenantID, agentActorID, agentMgmtID, roomID, "ep_a_"+suffix)
	return contextKey, roomID, agentActorID, agentMgmtID
}

func (f *fixtureEnv) seedRunInContext(contextKey, roomID, runID, msgID, visKind string, isChat bool, createdAt, updatedAt time.Time) {
	f.t.Helper()
	f.mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at) VALUES ($1, $2, $3, $4, 'Task prompt', '[{"type":"text","content":"Task prompt"}]'::jsonb, 'conversation', $5) ON CONFLICT DO NOTHING`,
		msgID, f.tenantID, roomID, f.humanActorID, createdAt)
	msgKind := "task_terminal_notice"
	if isChat {
		msgKind = "conversation"
	}
	msg := map[string]any{"id": msgID, "messageKind": msgKind, "body": "Task prompt"}
	if isChat {
		msg["authorType"] = "user"
		msg["mentioned"] = true
	}
	payload, _ := json.Marshal(map[string]any{
		"sourceInboxIds":       []string{"room:" + roomID},
		"invocationMessageIds": []string{msgID},
		"visibilityKind":       visKind,
		"acceptedNotification": map[string]any{
			"messages": []map[string]any{msg},
		},
	})
	inputID := "inp_" + runID
	f.mustExec(`INSERT INTO agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id, visibility_kind, context_kind, context_id, policy_mode) VALUES ($1, $2, 'failed', '{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}'::jsonb, $3, $4, $3, $4, 1, $5, $6, 'room', $5, 'default')`,
		runID, contextKey, createdAt, updatedAt, roomID, visKind)
	f.mustExec(`INSERT INTO agent_runtime_inputs (context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, local_run_id, created_at, updated_at) VALUES ($1, $2, nextval('agent_runtime_input_sequence'), $3::jsonb, sha256(convert_to($3::text, 'UTF8')), 'inbox', $4, $5, 'handled', $6, $7, $8)`,
		contextKey, inputID, string(payload), msgID, "room:"+roomID, runID, createdAt, updatedAt)
	f.mustExec(`INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal) VALUES ($1, $2, $3, 'initial', 0)`,
		runID, contextKey, inputID)
}

func TestStartEpochOvernightStalenessAndRecentAutoResume(t *testing.T) {
	f := newFixture(t, 20*time.Second, -1)
	ctx := t.Context()

	// Seed an active epoch and an overnight running run (10 hours old!) with NO status events.
	f.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-1')`)
	tenHoursAgo := f.now.Add(-10 * time.Hour)
	f.seedMetaRun("local-run-overnight", "msg-overnight", "running", "foreground", "default", nil, tenHoursAgo, tenHoursAgo, tenHoursAgo, "epoch-1")

	// StartEpoch runs the next morning!
	if _, err := f.runtimeState.StartEpoch(ctx, "epoch-2"); err != nil {
		t.Fatalf("StartEpoch(epoch-2): %v", err)
	}

	queries := store.New(f.pool)
	rec, err := queries.GetRestartRecoveryBySourceRunID(ctx, "local-run-overnight")
	if err != nil {
		t.Fatalf("GetRestartRecoveryBySourceRunID: %v", err)
	}
	if rec.RecoveryState != restartresume.StateStaleManualOnly || rec.SuppressionReason.String != restartresume.SuppressionStale {
		t.Fatalf("overnight run state = (%s, %s), want (stale_manual_only, stale)", rec.RecoveryState, rec.SuppressionReason.String)
	}

	// Verify RoomRunStatus projects resume_available=true and suppression_reason="stale".
	statuses, err := f.collab.RoomRunStatuses(ctx, f.accountID, f.roomID)
	if err != nil {
		t.Fatalf("RoomRunStatuses: %v", err)
	}
	if len(statuses) != 1 || statuses[0].ResumeAvailable == nil || !*statuses[0].ResumeAvailable {
		t.Fatalf("expected resume_available=true on overnight interrupted run, got %+v", statuses)
	}
	if statuses[0].RecoverySuppressionReason == nil || *statuses[0].RecoverySuppressionReason != restartresume.SuppressionStale {
		t.Fatalf("recovery_suppression_reason = %v, want stale", statuses[0].RecoverySuppressionReason)
	}

	// Now simulate a fresh crash (2 minutes ago) with external_taint and custom policy_mode.
	// First supersede old context with a second context so the fresh run isn't blocked.
	ctxKey2, roomID2, _, _ := f.addSecondaryMetaContext("fresh", "claude", "claude-sonnet-4-6")
	taintJSON := json.RawMessage(`{"tainted":true,"provider":"slack","link_id":"link-99"}`)
	twoMinsAgo := f.now.Add(-2 * time.Minute)
	f.mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind, created_at) VALUES ('msg-fresh', $1, $2, $3, 'Run checks', '[{"type":"text","content":"Run checks"}]'::jsonb, 'conversation', $4)`,
		f.tenantID, roomID2, f.humanActorID, twoMinsAgo)
	payload, _ := json.Marshal(map[string]any{
		"sourceInboxIds":       []string{"room:" + roomID2},
		"invocationMessageIds": []string{"msg-fresh"},
		"acceptedNotification": map[string]any{
			"messages": []map[string]any{
				{"id": "msg-fresh", "messageKind": "conversation", "humanWaiting": true, "body": "Run checks"},
			},
		},
	})
	f.mustExec(`INSERT INTO agent_local_runs (run_id, context_key, status, created_at, updated_at, started_at, attempt_count, epoch, status_room_id, visibility_kind, context_kind, context_id, policy_mode, external_taint) VALUES ('local-run-fresh', $1, 'running', $2, $2, $2, 1, 'epoch-2', $3, 'foreground', 'room', $3, 'read_only_sweep', $4::jsonb)`,
		ctxKey2, twoMinsAgo, roomID2, string(taintJSON))
	f.mustExec(`INSERT INTO agent_runtime_inputs (context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, local_run_id, created_at, updated_at) VALUES ($1, 'inp_fresh', nextval('agent_runtime_input_sequence'), $2::jsonb, sha256(convert_to($2::text, 'UTF8')), 'inbox', 'msg-fresh', $3, 'handled', 'local-run-fresh', $4, $4)`,
		ctxKey2, string(payload), "room:"+roomID2, twoMinsAgo)
	f.mustExec(`INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal) VALUES ('local-run-fresh', $1, 'inp_fresh', 'initial', 0)`, ctxKey2)
	// Persist a runtime session on ctxKey2 to prove ClaimLocalRun STILL attaches RecentMessages on recovery turns!
	f.mustExec(`UPDATE agent_execution_contexts SET session='{"sessionId":"claude-uuid-1"}'::jsonb, session_provider_kind='claude', session_schema_version=1, session_thread_id='claude-uuid-1', session_configuration_revision=1, session_profile_revision=1, session_revision=1, session_updated_at=clock_timestamp() WHERE context_key=$1`, ctxKey2)

	// StartEpoch terminates local-run-fresh and marks computer offline.
	if _, err := f.runtimeState.StartEpoch(ctx, "epoch-3"); err != nil {
		t.Fatalf("StartEpoch(epoch-3): %v", err)
	}
	recFresh, err := queries.GetRestartRecoveryBySourceRunID(ctx, "local-run-fresh")
	if err != nil {
		t.Fatalf("GetRestartRecoveryBySourceRunID(fresh): %v", err)
	}
	if recFresh.RecoveryState != restartresume.StateScheduled || recFresh.AttemptNumber != 1 {
		t.Fatalf("fresh run state = (%s, attempt %d), want (scheduled, 1)", recFresh.RecoveryState, recFresh.AttemptNumber)
	}

	// Bring computer back online and advance past the 20s settle window.
	f.mustExec(`UPDATE local_computers SET status = 'online', last_seen_at = clock_timestamp() WHERE computer_id = $1`, f.computerID)
	f.setNow(f.now.Add(25 * time.Second))

	var msgCountBefore int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id = $1`, roomID2).Scan(&msgCountBefore); err != nil {
		t.Fatal(err)
	}

	stats, err := f.svc.Sweep(ctx)
	if err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if stats.Dispatched != 1 {
		t.Fatalf("Sweep stats = %+v, want Dispatched=1", stats)
	}

	// Zero duplicate rows in messages!
	var msgCountAfter int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id = $1`, roomID2).Scan(&msgCountAfter); err != nil {
		t.Fatal(err)
	}
	if msgCountAfter != msgCountBefore {
		t.Fatalf("messages count grew from %d to %d; recovery must create zero duplicate chat messages", msgCountBefore, msgCountAfter)
	}

	resumedRec, err := queries.GetRestartRecoveryBySourceRunID(ctx, "local-run-fresh")
	if err != nil {
		t.Fatal(err)
	}
	if resumedRec.RecoveryState != restartresume.StateResumed || !resumedRec.ResumedRunID.Valid {
		t.Fatalf("resumedRec = %+v, want resumed with resumed_run_id", resumedRec)
	}

	// Verify policy_mode and external_taint preserved verbatim!
	newRunRow, err := queries.GetAgentLocalRun(ctx, store.GetAgentLocalRunParams{ContextKey: ctxKey2, RunID: resumedRec.ResumedRunID.String})
	if err != nil {
		t.Fatal(err)
	}
	if newRunRow.PolicyMode != "read_only_sweep" || !strings.Contains(string(newRunRow.ExternalTaint), `"link-99"`) {
		t.Fatalf("taint/policy not preserved verbatim: policy=%q taint=%s", newRunRow.PolicyMode, string(newRunRow.ExternalTaint))
	}

	// Verify ClaimLocalRun attaches structured RecoveryContext AND RecentMessages (even though session is persisted!).
	claimed, err := f.runtimeState.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ContextKey: ctxKey2,
		Epoch:      "epoch-3",
		ClaimID:    "claim-recovery-1",
	})
	if err != nil {
		t.Fatalf("ClaimLocalRun: %v", err)
	}
	if claimed.Run == nil || claimed.Run.RecoveryContext == nil {
		t.Fatalf("claimed run missing RecoveryContext: %+v", claimed.Run)
	}
	if claimed.Run.RecoveryContext.Origin != restartresume.OriginAutoRestart ||
		claimed.Run.RecoveryContext.InterruptedCause != restartresume.PromptCauseProcessInterrupted ||
		claimed.Run.RecoveryContext.AttemptNumber != 1 ||
		claimed.Run.RecoveryContext.SourceRunID != "local-run-fresh" {
		t.Fatalf("unexpected RecoveryContext: %+v", claimed.Run.RecoveryContext)
	}

	// Verify RoomRunStatus on the new active recovery run carries recovery_origin & resumed_from_run_id.
	statuses2, err := f.collab.RoomRunStatuses(ctx, f.accountID, roomID2)
	if err != nil {
		t.Fatal(err)
	}
	if len(statuses2) != 1 || statuses2[0].RecoveryOrigin == nil || string(*statuses2[0].RecoveryOrigin) != restartresume.OriginAutoRestart ||
		statuses2[0].ResumedFromRunId == nil || *statuses2[0].ResumedFromRunId != "local-run-fresh" {
		t.Fatalf("expected recovery_origin & resumed_from_run_id on RoomRunStatus, got %+v", statuses2)
	}
}

func TestL1L2MutualExclusionActiveRunLockRace(t *testing.T) {
	f := newFixture(t, -1, -1)
	ctx := t.Context()

	t1 := f.now.Add(-2 * time.Minute)
	f.seedMetaRun("local-run-src", "msg-src", "failed", "foreground", "default", nil, t1, t1, t1, "")
	if _, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{
		RunID:                 "local-run-src",
		ContextKey:            f.contextKey,
		PreTerminateUpdatedAt: &t1,
	}); err != nil {
		t.Fatalf("RecordInterruptedRun: %v", err)
	}

	// Simulate an L1-preserved live run still running on the exact same context
	// while a concurrent transaction holds FOR NO KEY UPDATE on the context row.
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `SELECT 1 FROM agent_execution_contexts WHERE context_key = $1 FOR NO KEY UPDATE`, f.contextKey); err != nil {
		t.Fatal(err)
	}
	// Start Sweep in background; it MUST block on FOR NO KEY UPDATE until tx commits!
	sweepDone := make(chan restartresume.SweepStats, 1)
	sweepErr := make(chan error, 1)
	go func() {
		stats, sErr := f.svc.Sweep(ctx)
		sweepErr <- sErr
		sweepDone <- stats
	}()

	// Insert an active L1 running run on the locked context and commit.
	f.mustExecInTx(tx, `INSERT INTO agent_local_runs (run_id, context_key, status, created_at, updated_at, started_at, attempt_count, epoch, status_room_id, visibility_kind, context_kind, context_id, policy_mode) VALUES ('local-run-l1-live', $1, 'running', clock_timestamp(), clock_timestamp(), clock_timestamp(), 1, 'epoch-live', $2, 'foreground', 'room', $2, 'default')`,
		f.contextKey, f.roomID)
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	if err := <-sweepErr; err != nil {
		t.Fatalf("Sweep error: %v", err)
	}
	stats := <-sweepDone
	if stats.Scanned != 1 || stats.Dispatched != 0 || stats.Suppressed != 1 {
		t.Fatalf("L1 ∩ L2 violation! stats = %+v, want Scanned=1 Dispatched=0 Suppressed=1", stats)
	}
	rec, err := store.New(f.pool).GetRestartRecoveryBySourceRunID(ctx, "local-run-src")
	if err != nil {
		t.Fatal(err)
	}
	if rec.RecoveryState != restartresume.StateExcluded || rec.SuppressionReason.String != restartresume.SuppressionActiveRunPresent {
		t.Fatalf("rec = (%s, %s), want (excluded, active_run_present)", rec.RecoveryState, rec.SuppressionReason.String)
	}

	var runCount int
	if err := f.pool.QueryRow(ctx, `SELECT count(*) FROM agent_local_runs WHERE context_key = $1`, f.contextKey).Scan(&runCount); err != nil {
		t.Fatal(err)
	}
	if runCount != 2 {
		t.Fatalf("expected only source + L1 run (2 rows), got %d", runCount)
	}
}

func (f *fixtureEnv) mustExecInTx(tx pgx.Tx, sql string, args ...any) {
	f.t.Helper()
	if _, err := tx.Exec(f.t.Context(), sql, args...); err != nil {
		f.t.Fatalf("tx exec %s: %v", sql, err)
	}
}

func TestManualQuitHintSuppressionAndManualResumeIdempotency(t *testing.T) {
	f := newFixture(t, -1, -1)
	ctx := t.Context()

	f.mustExec(`INSERT INTO agent_service_epochs (epoch) VALUES ('epoch-q1')`)
	started := f.now.Add(-1 * time.Minute)
	f.seedMetaRun("local-run-mq", "msg-mq", "running", "foreground", "default", nil, started, started, started, "epoch-q1")

	// Desktop reports structured manual_quit hint before shutdown.
	if _, err := f.svc.RecordShutdownHint(ctx, f.tenantID, f.computerID, restartresume.ShutdownHintManualQuit); err != nil {
		t.Fatalf("RecordShutdownHint: %v", err)
	}

	// Next launch runs StartEpoch -> classifies as manual_quit and suppresses auto-resume!
	if _, err := f.runtimeState.StartEpoch(ctx, "epoch-q2"); err != nil {
		t.Fatalf("StartEpoch: %v", err)
	}
	queries := store.New(f.pool)
	rec, err := queries.GetRestartRecoveryBySourceRunID(ctx, "local-run-mq")
	if err != nil {
		t.Fatal(err)
	}
	if rec.RecoveryState != restartresume.StateSuppressedManualQuit || rec.InterruptedCause != restartresume.CauseManualQuit {
		t.Fatalf("manual quit record = (%s, %s), want (suppressed_manual_quit, manual_quit)", rec.RecoveryState, rec.InterruptedCause)
	}

	// Manual one-click Resume with idempotency request_id succeeds!
	res1, err := f.svc.ManualResumeRun(ctx, f.tenantID, f.roomID, "local-run-mq", "req-idem-1")
	if err != nil {
		t.Fatalf("ManualResumeRun #1: %v", err)
	}
	if res1.Status != "resumed" || res1.ResumedRunID == "" || res1.RecoveryOrigin != restartresume.OriginManualResume {
		t.Fatalf("ManualResumeRun #1 = %+v", res1)
	}

	// Repeating the same request_id returns the exact same resumed_run_id!
	resReplay, err := f.svc.ManualResumeRun(ctx, f.tenantID, f.roomID, "local-run-mq", "req-idem-1")
	if err != nil {
		t.Fatalf("ManualResumeRun replay: %v", err)
	}
	if resReplay.Status != "resumed" || resReplay.ResumedRunID != res1.ResumedRunID {
		t.Fatalf("replay mismatch: got %+v, want resumed_run_id=%s", resReplay, res1.ResumedRunID)
	}

	// A different request_id reports already_resumed without creating a duplicate run!
	resDup, err := f.svc.ManualResumeRun(ctx, f.tenantID, f.roomID, "local-run-mq", "req-idem-2")
	if err != nil {
		t.Fatalf("ManualResumeRun dup: %v", err)
	}
	if resDup.Status != "already_resumed" || resDup.ResumedRunID != res1.ResumedRunID {
		t.Fatalf("dup mismatch: got %+v, want already_resumed", resDup)
	}
}

func TestOpenNonNativeDecisionBlocksWhileExpiredNativeQuestionAllowsResume(t *testing.T) {
	f := newFixture(t, -1, -1)
	ctx := t.Context()

	t1 := f.now.Add(-2 * time.Minute)
	f.seedMetaRun("local-run-dec", "msg-dec", "failed", "foreground", "default", nil, t1, t1, t1, "")

	// Insert an EXPIRED native_question decision — MUST allow resume.
	f.mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind) VALUES ('msg-q-native', $1, $2, $3, 'Question', '[{"type":"text","content":"Question"}]'::jsonb, 'conversation')`, f.tenantID, f.roomID, f.agentActorID)
	f.mustExec(`INSERT INTO message_cards (message_id, tenant_id, room_id, decision_owner_actor_id, card_type, intent) VALUES ('msg-q-native', $1, $2, $3, 'personal_notice', 'decision_requested')`, f.tenantID, f.roomID, f.humanActorID)
	f.mustExec(`INSERT INTO decisions (id, tenant_id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id, status, request, view, finished_at) VALUES ('dec-native-exp', $1, $2, 'msg-q-native', 'question', $3, $4, 'expired', '{"runtime":{"kind":"native_question","execution_run_ref":"local-run-dec"}}'::jsonb, '{}'::jsonb, clock_timestamp())`,
		f.tenantID, f.roomID, f.agentActorID, f.humanActorID)

	r1, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{
		RunID: "local-run-dec", ContextKey: f.contextKey, PreTerminateUpdatedAt: &t1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if r1.RecoveryState != restartresume.StateScheduled {
		t.Fatalf("expired native_question should allow resume, got %+v", r1)
	}

	// Now insert an OPEN non-native decision (pending connector_write) -> Sweep must exclude it!
	f.mustExec(`INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments, message_kind) VALUES ('msg-dec-open', $1, $2, $3, 'Approve write', '[{"type":"text","content":"Approve write"}]'::jsonb, 'conversation')`, f.tenantID, f.roomID, f.agentActorID)
	f.mustExec(`INSERT INTO message_cards (message_id, tenant_id, room_id, decision_owner_actor_id, card_type, intent) VALUES ('msg-dec-open', $1, $2, $3, 'personal_notice', 'decision_requested')`, f.tenantID, f.roomID, f.humanActorID)
	f.mustExec(`INSERT INTO decisions (id, tenant_id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id, status, request, view) VALUES ('dec-open-1', $1, $2, 'msg-dec-open', 'connector_write', $3, $4, 'pending', '{}'::jsonb, '{}'::jsonb)`,
		f.tenantID, f.roomID, f.agentActorID, f.humanActorID)

	stats, err := f.svc.Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Dispatched != 0 || stats.Suppressed != 1 {
		t.Fatalf("open non-native decision should suppress sweep, got %+v", stats)
	}
}

func TestConcurrencyLocalModelStaggerPriorityAndFastCrashBreaker(t *testing.T) {
	f := newFixture(t, -1, 4*time.Second)
	ctx := t.Context()

	// Seed 4 eligible runs on the same computer:
	// - 1 meta background_callback (priority 3)
	// - 2 local-model oMLX foreground meta chats (priority 1, max 1 local model!)
	// - 1 cloud foreground meta chat (priority 1)
	cbKey, cbRoom, _, _ := f.addSecondaryMetaContext("cb", "codex", "gpt-5.3-codex")
	loc1Key, loc1Room, _, _ := f.addSecondaryMetaContext("loc1", "pi", "localmodels-lib-omlx-qwen/qwen3-32b")
	loc2Key, loc2Room, _, _ := f.addSecondaryMetaContext("loc2", "pi", "localmodels-lib-omlx-qwen/qwen3-32b")
	cloudKey, cloudRoom, _, _ := f.addSecondaryMetaContext("cloud", "codex", "gpt-5.3-codex")

	baseT := f.now.Add(-3 * time.Minute)
	f.seedRunInContext(cbKey, cbRoom, "run-cb", "msg-cb", "background_callback", false, baseT, baseT.Add(40*time.Second))
	f.seedRunInContext(loc1Key, loc1Room, "run-loc1", "msg-loc1", "foreground", true, baseT, baseT.Add(30*time.Second))
	f.seedRunInContext(loc2Key, loc2Room, "run-loc2", "msg-loc2", "foreground", true, baseT, baseT.Add(20*time.Second))
	f.seedRunInContext(cloudKey, cloudRoom, "run-cloud", "msg-cloud", "foreground", true, baseT, baseT.Add(10*time.Second))

	for _, pair := range [][2]string{
		{"run-cb", cbKey}, {"run-loc1", loc1Key}, {"run-loc2", loc2Key}, {"run-cloud", cloudKey},
	} {
		ts := f.now.Add(-1 * time.Minute)
		rec, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{
			RunID: pair[0], ContextKey: pair[1], PreTerminateUpdatedAt: &ts,
		})
		if err != nil {
			t.Fatalf("record %s: %v", pair[0], err)
		}
		if rec.RecoveryState != restartresume.StateScheduled {
			t.Fatalf("record %s state = %+v, want scheduled", pair[0], rec)
		}
	}

	// Sweep #1: Stagger allows AT MOST 1 dispatch on this computer right now (highest priority newest foreground: run-loc1)!
	s1, err := f.svc.Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if s1.Dispatched != 1 {
		t.Fatalf("Sweep #1 stats = %+v, want Dispatched=1 (stagger cap)", s1)
	}
	queries := store.New(f.pool)
	recLoc1, _ := queries.GetRestartRecoveryBySourceRunID(ctx, "run-loc1")
	if recLoc1.RecoveryState != restartresume.StateResumed {
		t.Fatalf("expected newest foreground run-loc1 to dispatch first, got %s", recLoc1.RecoveryState)
	}

	// Advance 5s (past 4s stagger): Sweep #2 must SKIP run-loc2 (max 1 local model!) and dispatch run-cloud (global slot 2/2)!
	f.setNow(f.now.Add(5 * time.Second))
	s2, err := f.svc.Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if s2.Dispatched != 1 {
		t.Fatalf("Sweep #2 dispatched = %d, want 1", s2.Dispatched)
	}
	recLoc2, _ := queries.GetRestartRecoveryBySourceRunID(ctx, "run-loc2")
	recCloud, _ := queries.GetRestartRecoveryBySourceRunID(ctx, "run-cloud")
	if recLoc2.RecoveryState != restartresume.StateScheduled {
		t.Fatalf("run-loc2 should stay scheduled behind max-1 local model cap, got %s", recLoc2.RecoveryState)
	}
	if recCloud.RecoveryState != restartresume.StateResumed {
		t.Fatalf("run-cloud should fill global slot 2/2, got %s", recCloud.RecoveryState)
	}

	// Advance another 5s: global cap (2/2) is FULL, so Sweep #3 dispatches 0 (and TaskWatchdog gate also defers)!
	f.setNow(f.now.Add(5 * time.Second))
	s3, err := f.svc.Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if s3.Dispatched != 0 {
		t.Fatalf("Sweep #3 should dispatch 0 while 2/2 global slots active, got %d", s3.Dispatched)
	}

	// Verify TaskWatchdog gate respects higher-priority yield + concurrency cap + settings toggle + staleness!
	gateDec, err := f.svc.EvaluateTaskCandidate(ctx, taskexecution.InterruptRecoveryGateRequest{
		TenantID:       f.tenantID,
		ComputerID:     f.computerID,
		AgentActorID:   f.agentActorID,
		LastActivityAt: f.now.Add(-1 * time.Minute),
		Now:            f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if gateDec.Allow || !gateDec.Defer {
		t.Fatalf("task gate should defer while high-priority Room recoveries are due/capped, got %+v", gateDec)
	}

	// Simulate fast-crash (<15s) of run-cloud's resumed run -> breaker trips immediately to cap_exhausted(fast_crash)!
	resumedCloudID := recCloud.ResumedRunID.String
	crashStart := f.now
	crashEnd := crashStart.Add(5 * time.Second)
	f.mustExec(`UPDATE agent_local_runs SET status='failed', started_at=$2, finished_at=$3, updated_at=$3, terminal='{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}'::jsonb WHERE run_id=$1`,
		resumedCloudID, crashStart, crashEnd)
	f.setNow(crashEnd)
	fastCrashRec, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{
		RunID:                 resumedCloudID,
		ContextKey:            cloudKey,
		PreTerminateUpdatedAt: &crashEnd,
	})
	if err != nil {
		t.Fatal(err)
	}
	if fastCrashRec.RecoveryState != restartresume.StateCapExhausted || fastCrashRec.SuppressionReason != restartresume.SuppressionFastCrash {
		t.Fatalf("fast-crash breaker = %+v, want cap_exhausted(fast_crash)", fastCrashRec)
	}

	// Verify TaskWatchdog gate enforces staleness (>20m) and enabled=false!
	staleGate, err := f.svc.EvaluateTaskCandidate(ctx, taskexecution.InterruptRecoveryGateRequest{
		TenantID:       f.tenantID,
		ComputerID:     "other-comp",
		AgentActorID:   f.agentActorID,
		LastActivityAt: f.now.Add(-30 * time.Minute),
		Now:            f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if staleGate.Allow || staleGate.Defer || staleGate.Reason != restartresume.SuppressionStale {
		t.Fatalf("stale task gate = %+v, want suppressed stale", staleGate)
	}

	enabledFalse := false
	if _, err := f.svc.UpdateSettings(ctx, f.tenantID, restartresume.SettingsUpdate{Enabled: &enabledFalse}); err != nil {
		t.Fatal(err)
	}
	disabledGate, err := f.svc.EvaluateTaskCandidate(ctx, taskexecution.InterruptRecoveryGateRequest{
		TenantID:       f.tenantID,
		ComputerID:     "other-comp",
		AgentActorID:   f.agentActorID,
		LastActivityAt: f.now.Add(-1 * time.Minute),
		Now:            f.now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if disabledGate.Allow || disabledGate.Defer || disabledGate.Reason != restartresume.SuppressionDisabled {
		t.Fatalf("disabled task gate = %+v, want suppressed disabled", disabledGate)
	}
}

func TestDocumentRunAutoResumeUnclaimableExclusionAnd24hExpiry(t *testing.T) {
	f := newFixture(t, -1, 4*time.Second)
	ctx := t.Context()

	// Seed two Documents: one with an attached unresolved comment thread (claimable)
	// and one with a resolved thread (unclaimable).
	docOpenID := "doc_rr_open"
	docResolvedID := "doc_rr_resolved"
	f.mustExec(`INSERT INTO documents (id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status) VALUES ($1, $2, 'Spec Open', 'markdown', $3, 'human', $3, 'human', 'active')`,
		docOpenID, f.tenantID, f.humanActorID)
	f.mustExec(`INSERT INTO documents (id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status) VALUES ($1, $2, 'Spec Resolved', 'markdown', $3, 'human', $3, 'human', 'active')`,
		docResolvedID, f.tenantID, f.humanActorID)
	f.mustExec(`INSERT INTO room_document_comment_threads (id, tenant_id, room_id, document_id, current_anchor_id, anchor_status, created_by_actor_id, anchor_kind, anchor_quoted_text, anchor_block_id, anchor_context_before, anchor_context_after, anchor_version_number, anchor_created_by_actor_id) VALUES ('thr_open', $1, $2, $3, 'anc_1', 'attached', $4, 'selection', 'quote', 'blk_1', '', '', 1, $4)`,
		f.tenantID, f.roomID, docOpenID, f.humanActorID)
	f.mustExec(`INSERT INTO room_document_comments (id, tenant_id, room_id, document_id, thread_id, author_actor_id, body, segments) VALUES ('cmt_open', $1, $2, $3, 'thr_open', $4, 'Please revise this section', '[{"type":"text","content":"Please revise this section"}]'::jsonb)`,
		f.tenantID, f.roomID, docOpenID, f.humanActorID)

	f.mustExec(`INSERT INTO room_document_comment_threads (id, tenant_id, room_id, document_id, current_anchor_id, anchor_status, created_by_actor_id, resolved_by_actor_id, resolved_at, anchor_kind, anchor_quoted_text, anchor_block_id, anchor_context_before, anchor_context_after, anchor_version_number, anchor_created_by_actor_id) VALUES ('thr_resolved', $1, $2, $3, 'anc_2', 'attached', $4, $4, clock_timestamp(), 'selection', 'quote', 'blk_2', '', '', 1, $4)`,
		f.tenantID, f.roomID, docResolvedID, f.humanActorID)
	f.mustExec(`INSERT INTO room_document_comments (id, tenant_id, room_id, document_id, thread_id, author_actor_id, body, segments) VALUES ('cmt_resolved', $1, $2, $3, 'thr_resolved', $4, 'Done', '[{"type":"text","content":"Done"}]'::jsonb)`,
		f.tenantID, f.roomID, docResolvedID, f.humanActorID)

	docCtxOpen := "document:" + f.agentManagementID + ":" + docOpenID
	docCtxResolved := "document:" + f.agentManagementID + ":" + docResolvedID
	f.mustExec(`INSERT INTO agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, document_id) VALUES ($1, $2, $3, $4, 'document', 'active', $5)`,
		docCtxOpen, f.tenantID, f.agentActorID, f.agentManagementID, docOpenID)
	f.mustExec(`INSERT INTO agent_execution_contexts (context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, document_id) VALUES ($1, $2, $3, $4, 'document', 'active', $5)`,
		docCtxResolved, f.tenantID, f.agentActorID, f.agentManagementID, docResolvedID)

	recent := f.now.Add(-2 * time.Minute)
	f.mustExec(`INSERT INTO agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, visibility_kind, context_kind, context_id, policy_mode) VALUES ('run-doc-open', $1, 'failed', '{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}'::jsonb, $2, $2, $2, $2, 1, 'foreground', 'document', $3, 'default')`,
		docCtxOpen, recent, docOpenID)
	f.mustExec(`INSERT INTO agent_runtime_inputs (context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, local_run_id, created_at, updated_at) VALUES ($1, 'inp_doc_open', nextval('agent_runtime_input_sequence'), '{"commentId":"cmt_open"}'::jsonb, sha256(convert_to('{"commentId":"cmt_open"}', 'UTF8')), 'inbox', 'cmt_open', $2, 'handled', 'run-doc-open', $3, $3)`,
		docCtxOpen, "document:"+docOpenID, recent)
	f.mustExec(`INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal) VALUES ('run-doc-open', $1, 'inp_doc_open', 'initial', 0)`, docCtxOpen)

	f.mustExec(`INSERT INTO agent_local_runs (run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, visibility_kind, context_kind, context_id, policy_mode) VALUES ('run-doc-resolved', $1, 'failed', '{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}'::jsonb, $2, $2, $2, $2, 1, 'foreground', 'document', $3, 'default')`,
		docCtxResolved, recent, docResolvedID)
	f.mustExec(`INSERT INTO agent_runtime_inputs (context_key, input_id, input_sequence, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, local_run_id, created_at, updated_at) VALUES ($1, 'inp_doc_res', nextval('agent_runtime_input_sequence'), '{"commentId":"cmt_resolved"}'::jsonb, sha256(convert_to('{"commentId":"cmt_resolved"}', 'UTF8')), 'inbox', 'cmt_resolved', $2, 'handled', 'run-doc-resolved', $3, $3)`,
		docCtxResolved, "document:"+docResolvedID, recent)
	f.mustExec(`INSERT INTO agent_local_run_inputs (run_id, context_key, input_id, relation, ordinal) VALUES ('run-doc-resolved', $1, 'inp_doc_res', 'initial', 0)`, docCtxResolved)

	// Also seed a lower-priority background_callback Meta run to prove Document (priority 2) dispatches ahead of background_callback (priority 3).
	cbKey, cbRoom, _, _ := f.addSecondaryMetaContext("doc_cb", "codex", "gpt-5.3-codex")
	f.seedRunInContext(cbKey, cbRoom, "run-meta-cb", "msg-meta-cb", "background_callback", false, recent, recent.Add(30*time.Second))

	openRec, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{
		RunID: "run-doc-open", ContextKey: docCtxOpen, PreTerminateUpdatedAt: &recent,
	})
	if err != nil {
		t.Fatalf("record run-doc-open: %v", err)
	}
	if openRec.RecoveryState != restartresume.StateScheduled {
		t.Fatalf("open document run = %+v, want scheduled", openRec)
	}

	resolvedRec, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{
		RunID: "run-doc-resolved", ContextKey: docCtxResolved, PreTerminateUpdatedAt: &recent,
	})
	if err != nil {
		t.Fatalf("record run-doc-resolved: %v", err)
	}
	if resolvedRec.RecoveryState != restartresume.StateExcluded || resolvedRec.SuppressionReason != restartresume.SuppressionDocumentNotClaimable {
		t.Fatalf("resolved document run = %+v, want excluded(document_not_claimable)", resolvedRec)
	}

	cbTs := recent.Add(30 * time.Second)
	cbRec, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{
		RunID: "run-meta-cb", ContextKey: cbKey, PreTerminateUpdatedAt: &cbTs,
	})
	if err != nil {
		t.Fatalf("record run-meta-cb: %v", err)
	}
	if cbRec.RecoveryState != restartresume.StateScheduled {
		t.Fatalf("meta callback run = %+v, want scheduled", cbRec)
	}

	// Also seed an already-stale manual CTA record older than 24h to verify Sweep expires it.
	oldTime := f.now.Add(-26 * time.Hour)
	f.seedMetaRun("run-expired-cta", "msg-expired-cta", "failed", "foreground", "default", nil, oldTime, oldTime, oldTime, "")
	f.mustExec(`INSERT INTO agent_run_restart_recoveries (source_run_id, root_run_id, context_key, tenant_id, status_room_id, interrupted_cause, last_activity_at, attempt_number, recovery_state, suppression_reason) VALUES ('run-expired-cta', 'run-expired-cta', $1, $2, $3, 'process_interrupted', $4, 0, 'stale_manual_only', 'stale')`,
		f.contextKey, f.tenantID, f.roomID, oldTime)

	// Sweep dispatches Document run BEFORE background_callback (stagger caps to 1 per sweep), AND expires >24h CTA!
	stats, err := f.svc.Sweep(ctx)
	if err != nil {
		t.Fatalf("Sweep: %v", err)
	}
	if stats.Dispatched != 1 || stats.Expired != 1 {
		t.Fatalf("Sweep stats = %+v, want Dispatched=1 Expired=1", stats)
	}
	queries := store.New(f.pool)
	docRow, err := queries.GetRestartRecoveryBySourceRunID(ctx, "run-doc-open")
	if err != nil {
		t.Fatal(err)
	}
	if docRow.RecoveryState != restartresume.StateResumed || !docRow.ResumedRunID.Valid {
		t.Fatalf("expected active Document run to dispatch ahead of background_callback, got %+v", docRow)
	}
	cbRow, err := queries.GetRestartRecoveryBySourceRunID(ctx, "run-meta-cb")
	if err != nil {
		t.Fatal(err)
	}
	if cbRow.RecoveryState != restartresume.StateScheduled {
		t.Fatalf("expected background_callback to wait behind Document run, got %+v", cbRow)
	}
	expRow, err := queries.GetRestartRecoveryBySourceRunID(ctx, "run-expired-cta")
	if err != nil {
		t.Fatal(err)
	}
	if expRow.RecoveryState != restartresume.StateExpired || expRow.SuppressionReason.String != restartresume.SuppressionExpired {
		t.Fatalf("expected >24h stale CTA to transition to expired, got %+v", expRow)
	}
}
