package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

func lookupActorAccountID(t *testing.T, env *testEnv, actorID string) string {
	t.Helper()
	var accountID string
	if err := env.pool.QueryRow(t.Context(), `SELECT account_id FROM actors WHERE id=$1`, actorID).Scan(&accountID); err != nil {
		t.Fatalf("lookup account_id for %s: %v", actorID, err)
	}
	return accountID
}

func setupOfficialAgentRoutineExecution(
	t *testing.T,
	env *testEnv,
	alice *http.Client,
	suffix string,
	claimRun bool,
) (roomID, routineID, routineRunID, messageID, contextKey, epoch, localRunID string) {
	t.Helper()
	ctx := t.Context()
	roomID = env.createRoom(alice, acmeTenant, "Audit Room "+suffix, "audit-room-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}
	minutes := 10
	agentActor := "actor_acme_official"
	svc := reminder.New(env.pool)
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	created, err := svc.Create(ctx, reminder.HumanCaller(accountID), roomID, "create-audit-"+suffix, requestHash("create-audit-"+suffix), reminder.CreateInput{
		Name:           "Audit routine " + suffix,
		Instruction:    "Run audit task " + suffix,
		MentionActorID: &agentActor,
		Cadence: reminder.Cadence{
			Kind:            "every_n_minutes",
			Timezone:        "UTC",
			IntervalMinutes: &minutes,
		},
	})
	if err != nil {
		t.Fatalf("create routine: %v", err)
	}
	routineID = created.Value.ID

	runtime := agentruntimestate.New(env.pool)
	ensured, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{
			Kind:    "meta",
			AgentID: acmeOfficialAgentManagementID,
			RoomID:  roomID,
		},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatalf("EnsureContext: %v", err)
	}
	contextKey = ensured.Context.ContextKey
	epoch = "audit-epoch-" + suffix
	startRuntimeEpoch(t, runtime, epoch)

	fired := fireReminderOccurrence(t, env, routineID)
	messageID = fired.MessageID
	if messageID == "" {
		t.Fatalf("fired routine produced empty MessageID: %+v", fired)
	}
	if err := env.pool.QueryRow(ctx, `SELECT id FROM routine_runs WHERE routine_id=$1 AND message_id=$2`, routineID, messageID).Scan(&routineRunID); err != nil {
		t.Fatalf("lookup routine_run_id: %v", err)
	}

	requeueCommittedRoomMessage(t, env.pool, messageID)
	localRunID = queuedRuntimeInbox(t, env.pool, contextKey, messageID).RunID
	if localRunID == "" {
		t.Fatalf("expected queued LocalRun for fired routine message %s", messageID)
	}
	if claimRun {
		if _, err := runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
			ClaimID:    "claim-" + suffix,
			ContextKey: contextKey,
			Epoch:      epoch,
		}); err != nil {
			t.Fatalf("ClaimLocalRun: %v", err)
		}
	}
	return roomID, routineID, routineRunID, messageID, contextKey, epoch, localRunID
}

// TestCancelRunAuthOrderArchiveIdempotencyAndTenantIDReplay proves P1-1 and P2-3:
//  1. Archived Rooms fail before any external RunCanceler invocation.
//  2. Concurrent CancelRun calls with the same idempotency key invoke external
//     RunCanceler strictly once (in-flight duplicate returns ErrConflict).
//  3. Idempotent replay after completion preserves non-empty TenantID.
func TestCancelRunAuthOrderArchiveIdempotencyAndTenantIDReplay(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Subtest 1: Archived Room rejects before any external RunCanceler call.
	t.Run("archived_room_rejects_with_zero_external_cancel_calls", func(t *testing.T) {
		roomID, routineID, routineRunID, _, _, _, _ := setupOfficialAgentRoutineExecution(t, env, alice, "arch-"+suffix, true)
		if _, err := env.pool.Exec(ctx, `UPDATE rooms SET archived_at = now(), archived_by_actor_id = 'actor_acme_alice' WHERE id = $1`, roomID); err != nil {
			t.Fatalf("archive room: %v", err)
		}
		var cancelCalls atomic.Int32
		svc := reminder.New(env.pool)
		svc.SetRunCanceler(func(context.Context, reminder.RunCancelRequest) (string, error) {
			cancelCalls.Add(1)
			return "canceled", nil
		})
		_, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, routineRunID, "cancel-arch-"+suffix, requestHash("cancel-arch-"+suffix))
		if !errors.Is(err, reminder.ErrRoomArchived) {
			t.Fatalf("CancelRun on archived room err = %v, want ErrRoomArchived", err)
		}
		if got := cancelCalls.Load(); got != 0 {
			t.Fatalf("external RunCanceler called %d times on archived room, want 0", got)
		}
	})

	// Subtest 2: Concurrent same-key cancel invokes external RunCanceler once,
	// and subsequent idempotent replay preserves TenantID (P2-3).
	t.Run("concurrent_same_key_single_external_cancel_and_replay_tenant_id", func(t *testing.T) {
		roomID, routineID, routineRunID, _, contextKey, epoch, localRunID := setupOfficialAgentRoutineExecution(t, env, alice, "idem-"+suffix, true)
		runtime := agentruntimestate.New(env.pool)
		var cancelCalls atomic.Int32
		entered := make(chan struct{})
		release := make(chan struct{})
		svc := reminder.New(env.pool)
		svc.SetRunCanceler(func(callCtx context.Context, _ reminder.RunCancelRequest) (string, error) {
			if cancelCalls.Add(1) == 1 {
				close(entered)
				<-release
			}
			// Simulate the Runner synchronously finishing the LocalRun as canceled.
			if _, err := runtime.FinishLocalRun(callCtx, agentruntimestate.FinishLocalRunInput{
				ContextKey: contextKey,
				Epoch:      epoch,
				RunID:      localRunID,
				Terminal:   json.RawMessage(`{"type":"canceled","reason":"runner_canceled"}`),
			}); err != nil {
				return "", err
			}
			return "canceled", nil
		})

		agentCaller := reminder.AgentCaller(reminder.Authority{
			TenantID: acmeTenant,
			RoomID:   roomID,
			ActorID:  "actor_acme_official",
		})
		idemKey := "cancel-idem-" + suffix
		reqHash := requestHash(idemKey)
		var res1 reminder.CancelRunResult
		var err1 error
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			res1, err1 = svc.CancelRun(ctx, agentCaller, routineID, routineRunID, idemKey, reqHash)
		}()

		<-entered
		// Second concurrent caller with the exact same idempotency key must see the
		// atomic reservation and fail with ErrConflict instead of firing a second cancel.
		_, err2 := svc.CancelRun(ctx, agentCaller, routineID, routineRunID, idemKey, reqHash)
		close(release)
		wg.Wait()

		if err1 != nil {
			t.Fatalf("first CancelRun err = %v", err1)
		}
		if !errors.Is(err2, reminder.ErrConflict) {
			t.Fatalf("concurrent duplicate CancelRun err = %v, want ErrConflict", err2)
		}
		if got := cancelCalls.Load(); got != 1 {
			t.Fatalf("external RunCanceler invoked %d times, want 1", got)
		}
		if res1.Status != http.StatusOK || res1.Run.Status != reminder.RunStatusCanceled || res1.Run.TenantID != acmeTenant {
			t.Fatalf("first cancel result = %+v, want 200 canceled with tenant %q", res1, acmeTenant)
		}

		// Replay after completion must succeed from idempotency cache with TenantID intact and 0 extra cancel calls.
		replay, err := svc.CancelRun(ctx, agentCaller, routineID, routineRunID, idemKey, reqHash)
		if err != nil {
			t.Fatalf("replay CancelRun err = %v", err)
		}
		if !replay.Replay || replay.Status != http.StatusOK {
			t.Fatalf("expected 200 replay=true on idempotent replay, got %+v", replay)
		}
		if replay.Run.TenantID != acmeTenant {
			t.Fatalf("replay Run.TenantID = %q, want %q (P2-3)", replay.Run.TenantID, acmeTenant)
		}
		if got := cancelCalls.Load(); got != 1 {
			t.Fatalf("replay invoked external RunCanceler (%d total), want 1", got)
		}
	})
}

// TestCancelRunQueuedLocalRunAndPreLocalRunMessage proves P1-2:
//  1. Canceling a queued LocalRun withdraws its pending input and transitions
//     agent_local_runs to canceled so it can never be claimed.
//  2. Canceling a fired routine whose message has not yet formed a LocalRun
//     cancels the message via room_agent_message_cancellations and marks the run canceled.
func TestCancelRunQueuedLocalRunAndPreLocalRunMessage(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	t.Run("queued_local_run_is_canceled_and_unclaimable", func(t *testing.T) {
		_, routineID, routineRunID, _, contextKey, epoch, localRunID := setupOfficialAgentRoutineExecution(t, env, alice, "queued-"+suffix, false)
		svc := reminder.New(env.pool)
		res, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, routineRunID, "cancel-q-"+suffix, requestHash("cancel-q-"+suffix))
		if err != nil {
			t.Fatalf("CancelRun(queued) err = %v", err)
		}
		if res.Run.Status != reminder.RunStatusCanceled {
			t.Fatalf("routine_runs status = %q, want canceled", res.Run.Status)
		}

		var localStatus string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id=$1`, localRunID).Scan(&localStatus); err != nil {
			t.Fatalf("query local run status: %v", err)
		}
		if localStatus != "canceled" {
			t.Fatalf("agent_local_runs status = %q, want canceled", localStatus)
		}

		var activeInputs int
		if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM agent_runtime_inputs WHERE local_run_id=$1 AND status IN ('queued','steering','handled')`, localRunID).Scan(&activeInputs); err != nil {
			t.Fatalf("query active inputs: %v", err)
		}
		if activeInputs != 0 {
			t.Fatalf("expected 0 active runtime inputs after canceling queued run, got %d", activeInputs)
		}

		claimed, err := agentruntimestate.New(env.pool).ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
			ClaimID:    "claim-after-cancel-" + suffix,
			ContextKey: contextKey,
			Epoch:      epoch,
		})
		if err != nil {
			t.Fatalf("ClaimLocalRun: %v", err)
		}
		if claimed.Run != nil {
			t.Fatalf("canceled queued LocalRun was still claimed: %+v", claimed.Run)
		}
	})

	t.Run("pre_local_run_message_is_withdrawn_and_blocked", func(t *testing.T) {
		roomID := env.createRoom(alice, acmeTenant, "PreLocalRun "+suffix, "pre-local-run-"+suffix)
		if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
			t.Fatalf("add official Agent: %d %s", status, body)
		}
		minutes := 10
		agentActor := "actor_acme_official"
		svc := reminder.New(env.pool)
		created, err := svc.Create(ctx, reminder.HumanCaller(accountID), roomID, "create-pre-"+suffix, requestHash("create-pre-"+suffix), reminder.CreateInput{
			Name:           "PreLocalRun routine",
			Instruction:    "Run pre-local task",
			MentionActorID: &agentActor,
			Cadence:        reminder.Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes},
		})
		if err != nil {
			t.Fatalf("create routine: %v", err)
		}
		fired := fireReminderOccurrence(t, env, created.Value.ID)
		var routineRunID string
		if err := env.pool.QueryRow(ctx, `SELECT id FROM routine_runs WHERE routine_id=$1 AND message_id=$2`, created.Value.ID, fired.MessageID).Scan(&routineRunID); err != nil {
			t.Fatalf("lookup routine_run_id: %v", err)
		}

		// No LocalRun exists yet for fired.MessageID.
		res, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), created.Value.ID, routineRunID, "cancel-pre-"+suffix, requestHash("cancel-pre-"+suffix))
		if err != nil {
			t.Fatalf("CancelRun(pre-LocalRun) err = %v", err)
		}
		if res.Run.Status != reminder.RunStatusCanceled {
			t.Fatalf("routine_runs status = %q, want canceled", res.Run.Status)
		}
		var canceledRows int
		if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM room_agent_message_cancellations WHERE room_id=$1 AND message_id=$2`, roomID, fired.MessageID).Scan(&canceledRows); err != nil {
			t.Fatalf("query message cancellations: %v", err)
		}
		if canceledRows == 0 {
			t.Fatal("expected room_agent_message_cancellations row to block pre-LocalRun message")
		}
	})
}

// TestCancelRunVsFinishLocalRunRaceNoDeadlock proves P1-3a and P1-3b under go test -race:
// concurrent CancelRun and FinishLocalRun obey one canonical lock order without
// deadlocks, never fabricate terminal canceled while the LocalRun is still running,
// and converge on the true database terminal state.
func TestCancelRunVsFinishLocalRunRaceNoDeadlock(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	runtime := agentruntimestate.New(env.pool)
	baseSuffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	for iter := range 5 {
		suffix := baseSuffix + "-" + strconv.Itoa(iter)
		_, routineID, routineRunID, _, contextKey, epoch, localRunID := setupOfficialAgentRoutineExecution(t, env, alice, "race-"+suffix, true)
		svc := reminder.New(env.pool)
		svc.SetRunCanceler(func(context.Context, reminder.RunCancelRequest) (string, error) {
			return "cancel_requested", nil
		})

		start := make(chan struct{})
		var cancelRes reminder.CancelRunResult
		var cancelErr, finishErr error
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			cancelRes, cancelErr = svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, routineRunID, "race-cancel-"+suffix, requestHash("race-cancel-"+suffix))
		}()
		go func() {
			defer wg.Done()
			<-start
			_, finishErr = runtime.FinishLocalRun(ctx, agentruntimestate.FinishLocalRunInput{
				ContextKey: contextKey,
				Epoch:      epoch,
				RunID:      localRunID,
				Terminal:   json.RawMessage(`{"type":"succeeded"}`),
			})
		}()
		close(start)
		wg.Wait()

		if finishErr != nil {
			t.Fatalf("iter %d unexpected finishErr: %v", iter, finishErr)
		}
		var dbRunStatus string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, routineRunID).Scan(&dbRunStatus); err != nil {
			t.Fatalf("iter %d query routine_runs status: %v", iter, err)
		}
		// Because the LocalRun truly finished as succeeded and CancelRun never fabricates
		// terminal canceled while LocalRun is still running (P1-3a), DB MUST converge to succeeded.
		if dbRunStatus != reminder.RunStatusSucceeded {
			t.Fatalf("iter %d final routine_runs status = %q, want succeeded (cancelErr=%v cancelRes=%+v)", iter, dbRunStatus, cancelErr, cancelRes)
		}
		if cancelErr != nil && !errors.Is(cancelErr, reminder.ErrConflict) {
			t.Fatalf("iter %d unexpected cancelErr = %v, want nil (202 accepted) or ErrConflict", iter, cancelErr)
		}
		if cancelErr == nil && (cancelRes.Status != http.StatusAccepted || cancelRes.Run.Status != reminder.RunStatusRunning || cancelRes.Run.CancellationRequestedAt == nil) {
			t.Fatalf("iter %d cancelRes = %+v, want 202 running with cancellation_requested_at", iter, cancelRes)
		}
	}
}

// TestRoutineRunsFinalizeOnEpochRestartRevocationAndUTF8Failure proves P1-4 and P1-8:
//  1. StartEpoch restart atomically settles running routine_runs (no zombie running rows).
//  2. Room membership revocation settles running routine_runs.
//  3. FinishLocalRun persists 500-rune UTF-8-safe public failure (never raw terminal.error)
//     and idempotent duplicate FinishLocalRun heals any unfinalized routine_runs row.
func TestRoutineRunsFinalizeOnEpochRestartRevocationAndUTF8Failure(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	runtime := agentruntimestate.New(env.pool)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	t.Run("epoch_restart_terminates_linked_routine_run", func(t *testing.T) {
		_, _, routineRunID, _, _, _, _ := setupOfficialAgentRoutineExecution(t, env, alice, "epoch-"+suffix, true)
		if _, err := runtime.StartEpoch(ctx, "restarted-epoch-"+suffix); err != nil {
			t.Fatalf("StartEpoch: %v", err)
		}
		var status string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, routineRunID).Scan(&status); err != nil {
			t.Fatalf("query routine_runs: %v", err)
		}
		if status == reminder.RunStatusRunning {
			t.Fatalf("routine_run %s remained stuck in running after StartEpoch", routineRunID)
		}
	})

	t.Run("membership_revocation_terminates_linked_routine_run", func(t *testing.T) {
		roomID, _, routineRunID, _, _, _, _ := setupOfficialAgentRoutineExecution(t, env, alice, "revoke-"+suffix, true)
		tx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		defer tx.Rollback(ctx)
		queries := store.New(tx)
		member, err := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
			RoomID:  roomID,
			ActorID: "actor_acme_official",
		})
		if err != nil {
			t.Fatalf("GetRoomMemberForUpdate: %v", err)
		}
		if err := queries.DeleteRoomMemberForMembershipEpoch(ctx, member.MembershipEpochID); err != nil {
			t.Fatalf("DeleteRoomMemberForMembershipEpoch: %v", err)
		}
		if err := agentruntimestate.SuspendRoomContextsForMembershipRevocation(ctx, queries, member.ActorID, roomID, member.MembershipEpochID); err != nil {
			t.Fatalf("SuspendRoomContextsForMembershipRevocation: %v", err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit revocation tx: %v", err)
		}

		var status string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, routineRunID).Scan(&status); err != nil {
			t.Fatalf("query routine_runs: %v", err)
		}
		if status == reminder.RunStatusRunning {
			t.Fatalf("routine_run %s remained stuck in running after membership revocation", routineRunID)
		}
	})

	t.Run("utf8_chinese_failure_and_duplicate_finish_healing", func(t *testing.T) {
		_, _, routineRunID, _, contextKey, epoch, localRunID := setupOfficialAgentRoutineExecution(t, env, alice, "utf8-"+suffix, true)
		chinese334 := strings.Repeat("\u754c", 334)
		terminal := json.RawMessage(`{"type":"failed","error":"postgres://internal:secret@db/prod","failure":{"code":"execution_failed","runtime_type":"codex","detail":"` + chinese334 + `"}}`)
		if _, err := runtime.FinishLocalRun(ctx, agentruntimestate.FinishLocalRunInput{
			ContextKey: contextKey,
			Epoch:      epoch,
			RunID:      localRunID,
			Terminal:   terminal,
		}); err != nil {
			t.Fatalf("FinishLocalRun(utf8): %v", err)
		}

		var status, errMsg string
		if err := env.pool.QueryRow(ctx, `SELECT status, COALESCE(error_message, '') FROM routine_runs WHERE id=$1`, routineRunID).Scan(&status, &errMsg); err != nil {
			t.Fatalf("query routine_runs: %v", err)
		}
		if status != reminder.RunStatusFailed {
			t.Fatalf("status = %q, want failed", status)
		}
		if strings.Contains(errMsg, "postgres://internal") {
			t.Fatalf("routine_runs.error_message leaked raw terminal.error: %q", errMsg)
		}
		if !utf8.ValidString(errMsg) || utf8.RuneCountInString(errMsg) > agentruntimestate.MaxRoutineRunTextRunes {
			t.Fatalf("invalid UTF-8 or >500 runes in error_message: valid=%v runes=%d", utf8.ValidString(errMsg), utf8.RuneCountInString(errMsg))
		}

		// Simulate a straggler routine_runs row still running and verify idempotent
		// duplicate FinishLocalRun heals it cleanly without error.
		if _, err := env.pool.Exec(ctx, `UPDATE routine_runs SET status='running', finished_at=NULL WHERE id=$1`, routineRunID); err != nil {
			t.Fatalf("reset routine_runs: %v", err)
		}
		if _, err := runtime.FinishLocalRun(ctx, agentruntimestate.FinishLocalRunInput{
			ContextKey: contextKey,
			Epoch:      epoch,
			RunID:      localRunID,
			Terminal:   terminal,
		}); err != nil {
			t.Fatalf("duplicate FinishLocalRun: %v", err)
		}
		if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, routineRunID).Scan(&status); err != nil {
			t.Fatalf("re-query routine_runs: %v", err)
		}
		if status != reminder.RunStatusFailed {
			t.Fatalf("duplicate FinishLocalRun did not heal straggler routine_run: status=%q", status)
		}
	})
}

// TestQuietWakeUniqueRoutineRunBindingSingleCancelAndRevocation proves P1-5:
// two queued quiet wakes for one routine bind to distinct routine_run_ids,
// canceling one deletes only its wake while the second delivers to its own run,
// and revoking undelivered wakes atomically cancels the linked routine_run.
func TestQuietWakeUniqueRoutineRunBindingSingleCancelAndRevocation(t *testing.T) {
	allowParallelIntegrationTest(t)
	anotherEnv, pool := newConnectedAnotherMeEnv(t, nil, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	var agentID string
	if err := pool.QueryRow(ctx, `SELECT actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&agentID); err != nil {
		t.Fatalf("lookup anotherme actor: %v", err)
	}
	postConversation(t, pool, "actor_acme_alice", directRoom, "actively chatting so wakes stay queued")

	svc := reminder.New(pool)
	authority := reminder.Authority{TenantID: acmeTenant, RoomID: directRoom, ActorID: agentID}
	created, err := svc.UpsertWatchPR(ctx, reminder.AgentCaller(authority), directRoom, "watch-pr-p15-"+suffix, requestHash("watch-pr-p15-"+suffix), reminder.WatchPRUpsertInput{
		PR:             "oldwinter/linger#99",
		MentionActorID: &agentID,
		ForDuration:    "2h",
	})
	if err != nil {
		t.Fatalf("UpsertWatchPR: %v", err)
	}
	routineID := created.Value.ID

	enqueueBoundWake := func(runID, body string) string {
		t.Helper()
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		defer tx.Rollback(ctx)
		q := store.New(tx)
		if _, err := q.InsertRoutineRun(ctx, store.InsertRoutineRunParams{
			ID:                    runID,
			TenantID:              acmeTenant,
			RoomID:                directRoom,
			RoutineID:             routineID,
			TriggerKind:           "watch_pr",
			Status:                reminder.RunStatusRunning,
			StartedAt:             pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
			Summary:               "queued quiet wake",
			TriggerPayloadSummary: `{"source":"github"}`,
		}); err != nil {
			t.Fatalf("InsertRoutineRun %s: %v", runID, err)
		}
		if err := reminder.EnqueueTx(ctx, tx, reminder.Wake{
			Source:       reminder.SourceRoutine,
			TenantID:     acmeTenant,
			RoomID:       directRoom,
			Author:       store.Actor{ID: "actor_acme_alice"},
			Agent:        store.Actor{ID: agentID},
			FiredRoutine: &messagecreation.FiredRoutine{ID: routineID, Instruction: body},
			RoutineRunID: runID,
			Body:         body,
		}); err != nil {
			t.Fatalf("EnqueueTx %s: %v", runID, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit enqueue tx: %v", err)
		}
		var wakeID string
		if err := pool.QueryRow(ctx, `SELECT id FROM proactive_pending_wakes WHERE routine_run_id=$1`, runID).Scan(&wakeID); err != nil {
			t.Fatalf("lookup wake for %s: %v", runID, err)
		}
		return wakeID
	}

	run1 := "rrun_p15_1_" + suffix
	run2 := "rrun_p15_2_" + suffix
	wake1 := enqueueBoundWake(run1, "watch-pr wake 1")
	wake2 := enqueueBoundWake(run2, "watch-pr wake 2")

	// Cancel ONLY run1: wake1 must disappear while wake2 remains intact.
	if _, err := svc.CancelRun(ctx, reminder.AgentCaller(authority), routineID, run1, "cancel-r1-"+suffix, requestHash("cancel-r1-"+suffix)); err != nil {
		t.Fatalf("CancelRun(run1): %v", err)
	}
	if got := countRows(t, anotherEnv, `SELECT count(*) FROM proactive_pending_wakes WHERE id=$1`, wake1); got != 0 {
		t.Fatalf("wake1 still present after canceling run1")
	}
	if got := countRows(t, anotherEnv, `SELECT count(*) FROM proactive_pending_wakes WHERE id=$1 AND delivered_at IS NULL`, wake2); got != 1 {
		t.Fatalf("wake2 must remain queued after canceling run1, got count=%d", got)
	}

	// Deliver wake2 after quiet window: its message_id must attach to run2, NOT run1.
	later := time.Now().Add(reminder.Window + time.Minute)
	if wait, err := reminder.Deliver(ctx, pool, wake2, later, reminder.Window); err != nil || wait != 0 {
		t.Fatalf("Deliver(wake2) wait=%v err=%v", wait, err)
	}
	var run1Status, run2Status string
	var run1Msg, run2Msg pgtype.Text
	if err := pool.QueryRow(ctx, `SELECT status, message_id FROM routine_runs WHERE id=$1`, run1).Scan(&run1Status, &run1Msg); err != nil {
		t.Fatalf("query run1: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT status, message_id FROM routine_runs WHERE id=$1`, run2).Scan(&run2Status, &run2Msg); err != nil {
		t.Fatalf("query run2: %v", err)
	}
	if run1Status != reminder.RunStatusCanceled || run1Msg.Valid {
		t.Fatalf("run1 = (%q, %+v), want canceled with no message_id", run1Status, run1Msg)
	}
	if !run2Msg.Valid || run2Msg.String == "" {
		t.Fatalf("run2 did not receive delivered wake2 message_id: status=%q msg=%+v", run2Status, run2Msg)
	}

	// Enqueue wake3 and revoke all room undelivered wakes -> run3 must atomically settle to canceled.
	run3 := "rrun_p15_3_" + suffix
	_ = enqueueBoundWake(run3, "watch-pr wake 3")
	if err := store.New(pool).DeleteRoomUndeliveredWakes(ctx, directRoom); err != nil {
		t.Fatalf("DeleteRoomUndeliveredWakes: %v", err)
	}
	var run3Status string
	if err := pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, run3).Scan(&run3Status); err != nil {
		t.Fatalf("query run3: %v", err)
	}
	if run3Status != reminder.RunStatusCanceled {
		t.Fatalf("run3 status after wake revocation = %q, want canceled", run3Status)
	}
}

// TestWorkItemActiveAutomationsFilteredByViewerPrivateRoomMembership proves P1-6:
// an Agent viewing a Work Item cannot see automations linked from a private Room
// it does not participate in; once added to that Room, visibility appears.
func TestWorkItemActiveAutomationsFilteredByViewerPrivateRoomMembership(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	sharedRoomID := env.createRoom(alice, acmeTenant, "Shared "+suffix, "shared-p16-"+suffix)
	if status, body := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent to shared room: %d %s", status, body)
	}
	wi := createLinkedWorkItem(t, env, alice, "p16-"+suffix, sharedRoomID)
	if _, err := env.pool.Exec(ctx, `INSERT INTO work_item_assignments(work_item_id, tenant_id, actor_id, assigned_by_actor_id) VALUES ($1,$2,$3,$4)`, wi.ID, acmeTenant, "actor_acme_official", "actor_acme_alice"); err != nil {
		t.Fatalf("assign official Agent to work item: %v", err)
	}

	// Private room owned by Alice ONLY (actor_acme_official is NOT a member).
	privateRoomID := createPrivateRoom(t, env, alice, "Top Secret "+suffix, "secret-p16-"+suffix)
	minutes := 60
	remSvc := reminder.New(env.pool)
	secretRoutine, err := remSvc.Create(ctx, reminder.HumanCaller(accountID), privateRoomID, "secret-auto-"+suffix, requestHash("secret-auto-"+suffix), reminder.CreateInput{
		Name:        "Secret Private Ops Automation",
		Instruction: "Classified workflow",
		WorkItemID:  &wi.ID,
		Cadence:     reminder.Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes},
	})
	if err != nil {
		t.Fatalf("create secret routine: %v", err)
	}

	wiSvc := workitem.New(env.pool)
	gotItem, err := wiSvc.GetForAgent(ctx, acmeOfficialAgentManagementID, wi.ID)
	if err != nil {
		t.Fatalf("GetForAgent: %v", err)
	}
	if len(gotItem.ActiveAutomations) != 0 {
		t.Fatalf("GetForAgent leaked private-room automations to non-member agent: %+v", gotItem.ActiveAutomations)
	}

	page, err := wiSvc.ListForAgent(ctx, acmeOfficialAgentManagementID, workitem.ListFilter{Limit: 50})
	if err != nil {
		t.Fatalf("ListForAgent: %v", err)
	}
	for _, item := range page.Items {
		if item.ID == wi.ID && len(item.ActiveAutomations) != 0 {
			t.Fatalf("ListForAgent leaked private-room automations to non-member agent: %+v", item.ActiveAutomations)
		}
	}

	// Once actor_acme_official joins the private room, the linked automation becomes visible.
	if status, body := putRoomMember(t, env, alice, privateRoomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent to private room: %d %s", status, body)
	}
	gotAfterJoin, err := wiSvc.GetForAgent(ctx, acmeOfficialAgentManagementID, wi.ID)
	if err != nil {
		t.Fatalf("GetForAgent after join: %v", err)
	}
	if len(gotAfterJoin.ActiveAutomations) != 1 || gotAfterJoin.ActiveAutomations[0].ID != secretRoutine.Value.ID {
		t.Fatalf("expected visible automation %s after joining private room, got %+v", secretRoutine.Value.ID, gotAfterJoin.ActiveAutomations)
	}
}

// TestSkippedInactiveHistoryAndWatchPRWorkItemRebindAndWatchdogIsolation proves
// P2-2 (skipped_inactive history), P2-4 (watch-pr work_item_id rebind & clear),
// and P2-5 (waiting watchdog isolates legacy once_wait from FK-bound routines).
func TestSkippedInactiveHistoryAndWatchPRWorkItemRebindAndWatchdogIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := env.createRoom(alice, acmeTenant, "P2 Ops "+suffix, "p2-ops-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}
	remSvc := reminder.New(env.pool)

	// P2-4: Rebind watch-pr work_item_id wiA -> wiB -> nil and verify both FK and embedded state sync.
	t.Run("watch_pr_work_item_rebind_and_clear", func(t *testing.T) {
		wiA := createLinkedWorkItem(t, env, alice, "p24a-"+suffix, roomID)
		wiB := createLinkedWorkItem(t, env, alice, "p24b-"+suffix, roomID)
		agentActor := "actor_acme_official"

		created, err := remSvc.UpsertWatchPR(ctx, reminder.HumanCaller(accountID), roomID, "wpr-p24-"+suffix, requestHash("wpr-p24-"+suffix), reminder.WatchPRUpsertInput{
			PR:             "oldwinter/linger#77",
			MentionActorID: &agentActor,
			WorkItemID:     wiA.ID,
			ForDuration:    "2h",
		})
		if err != nil {
			t.Fatalf("UpsertWatchPR: %v", err)
		}
		if created.Value.WorkItemID == nil || *created.Value.WorkItemID != wiA.ID {
			t.Fatalf("initial WorkItemID = %v, want %s", created.Value.WorkItemID, wiA.ID)
		}

		// Rebind A -> B.
		wiBPtr := &wiB.ID
		updatedB, err := remSvc.Update(ctx, reminder.HumanCaller(accountID), created.Value.ID, "wpr-rebind-b-"+suffix, requestHash("wpr-rebind-b-"+suffix), reminder.UpdateInput{
			ExpectedRevision: created.Value.Revision,
			WorkItemID:       &wiBPtr,
		})
		if err != nil {
			t.Fatalf("Update rebind wiB: %v", err)
		}
		if updatedB.Value.WorkItemID == nil || *updatedB.Value.WorkItemID != wiB.ID {
			t.Fatalf("rebound WorkItemID = %v, want %s", updatedB.Value.WorkItemID, wiB.ID)
		}
		if updatedB.Value.WatchPR == nil || updatedB.Value.WatchPR.WorkItemID != wiB.ID {
			t.Fatalf("rebound WatchPR.WorkItemID = %+v, want %s", updatedB.Value.WatchPR, wiB.ID)
		}
		var rawInst string
		if err := env.pool.QueryRow(ctx, `SELECT instruction FROM room_reminders WHERE id=$1`, created.Value.ID).Scan(&rawInst); err != nil {
			t.Fatalf("query instruction: %v", err)
		}
		parsedState, ok := reminder.ParseWatchPRState(rawInst)
		if !ok || parsedState.WorkItemID != wiB.ID {
			t.Fatalf("persisted WatchPRState after rebind = %+v ok=%v, want %s", parsedState, ok, wiB.ID)
		}

		// Clear work_item_id -> nil.
		var nilWorkItem *string
		cleared, err := remSvc.Update(ctx, reminder.HumanCaller(accountID), created.Value.ID, "wpr-clear-"+suffix, requestHash("wpr-clear-"+suffix), reminder.UpdateInput{
			ExpectedRevision: updatedB.Value.Revision,
			WorkItemID:       &nilWorkItem,
		})
		if err != nil {
			t.Fatalf("Update clear work_item_id: %v", err)
		}
		if cleared.Value.WorkItemID != nil {
			t.Fatalf("cleared WorkItemID = %v, want nil", *cleared.Value.WorkItemID)
		}
		if err := env.pool.QueryRow(ctx, `SELECT instruction FROM room_reminders WHERE id=$1`, created.Value.ID).Scan(&rawInst); err != nil {
			t.Fatalf("query cleared instruction: %v", err)
		}
		parsedCleared, ok := reminder.ParseWatchPRState(rawInst)
		if !ok || parsedCleared.WorkItemID != "" {
			t.Fatalf("persisted WatchPRState after clear = %+v ok=%v, want empty WorkItemID", parsedCleared, ok)
		}
	})

	// P2-5: Active once_wait explicitly bound to wiA must NOT suppress watchdog for wiB in the same Room.
	t.Run("waiting_watchdog_legacy_branch_isolated_from_bound_work_items", func(t *testing.T) {
		wdRoom := env.createRoom(alice, acmeTenant, "WD Room "+suffix, "wd-room-"+suffix)
		wiA := createLinkedWorkItem(t, env, alice, "wda-"+suffix, wdRoom)
		wiB := createLinkedWorkItem(t, env, alice, "wdb-"+suffix, wdRoom)

		staleAt := time.Now().UTC().Add(-48 * time.Hour)
		for _, id := range []string{wiA.ID, wiB.ID} {
			if _, err := env.pool.Exec(ctx, `UPDATE work_items SET state='waiting', wait_reason='waiting on CI', wake_source='github', updated_at=$1 WHERE id=$2`, staleAt, id); err != nil {
				t.Fatalf("mark %s waiting: %v", id, err)
			}
		}

		deadline := time.Now().UTC().Add(24 * time.Hour)
		_, err := remSvc.Create(ctx, reminder.HumanCaller(accountID), wdRoom, "wd-wait-a-"+suffix, requestHash("wd-wait-a-"+suffix), reminder.CreateInput{
			Name:        "Wait for wiA only",
			Instruction: "Check wiA CI",
			WorkItemID:  &wiA.ID,
			Cadence: reminder.Cadence{
				Kind:            "once_wait",
				Timezone:        "UTC",
				RunAt:           &deadline,
				WaitEventSource: "github",
				WaitEventKey:    "oldwinter/linger#run:555",
				WaitEventKinds:  []string{"workflow_finished"},
			},
		})
		if err != nil {
			t.Fatalf("create bound once_wait for wiA: %v", err)
		}

		now := time.Now().UTC()
		rows, err := store.New(env.pool).ListStrandedWaitingWorkItemsForWatchdog(ctx, store.ListStrandedWaitingWorkItemsForWatchdogParams{
			Cutoff:     pgtype.Timestamptz{Time: now.Add(-12 * time.Hour), Valid: true},
			Now:        pgtype.Timestamptz{Time: now, Valid: true},
			BatchLimit: 100,
		})
		if err != nil {
			t.Fatalf("ListStrandedWaitingWorkItemsForWatchdog: %v", err)
		}
		var sawA, sawB bool
		for _, row := range rows {
			if row.ID == wiA.ID {
				sawA = true
			}
			if row.ID == wiB.ID {
				sawB = true
			}
		}
		if sawA {
			t.Fatalf("wiA has an active bound once_wait and should be suppressed from watchdog")
		}
		if !sawB {
			t.Fatalf("wiB must NOT be suppressed by wiA's FK-bound once_wait routine (P2-5)")
		}
	})

	// P2-2: Firing a routine whose mentioned agent is inactive records a skipped_inactive history row.
	t.Run("inactive_agent_records_skipped_inactive_history_row", func(t *testing.T) {
		inactRoom := env.createRoom(alice, acmeTenant, "Inactive "+suffix, "inactive-"+suffix)
		if status, body := putRoomMember(t, env, alice, inactRoom, "actor_acme_official", "member"); status != http.StatusOK {
			t.Fatalf("add official Agent: %d %s", status, body)
		}
		minutes := 10
		agentActor := "actor_acme_official"
		created, err := remSvc.Create(ctx, reminder.HumanCaller(accountID), inactRoom, "inact-r-"+suffix, requestHash("inact-r-"+suffix), reminder.CreateInput{
			Name:           "Inactive agent routine",
			Instruction:    "Should skip inactive",
			MentionActorID: &agentActor,
			Cadence:        reminder.Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes},
		})
		if err != nil {
			t.Fatalf("create routine: %v", err)
		}
		// Mark mentioned agent revoked in agent_registrations so firing skips with skipped_inactive.
		if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET status='revoked' WHERE actor_id=$1`, agentActor); err != nil {
			t.Fatalf("disable agent registration: %v", err)
		}
		markReminderOverdue(t, env, created.Value.ID)
		_ = runReminderWorker(t, env)

		var skippedCount int
		if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM routine_runs WHERE routine_id=$1 AND status='skipped_inactive'`, created.Value.ID).Scan(&skippedCount); err != nil {
			t.Fatalf("query skipped_inactive routine_runs: %v", err)
		}
		if skippedCount != 1 {
			t.Fatalf("expected 1 skipped_inactive routine_runs row, got %d", skippedCount)
		}
	})
}
