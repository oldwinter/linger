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

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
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

// TestCancelRunRoutineChangedContractTimeoutRecoveryAndAsyncSemantics proves
// P1-1a (OpenAPI-compliant routine.changed events), P1-1b (detached-context
// timeout cleanup and stale reservation/claim recovery), P1-2 (cancellation
// record verification when 0 inputs/agents affected), and P1-3a (never
// fabricating terminal canceled while a LocalRun is still running).
func TestCancelRunRoutineChangedContractTimeoutRecoveryAndAsyncSemantics(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	runtime := agentruntimestate.New(env.pool)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	assertOpenAPIRoutineChangedEvents := func(t *testing.T, roomID, routineID string, afterSeq int64, wantMin int) {
		t.Helper()
		rows, err := env.pool.Query(ctx, `SELECT event_type, payload FROM room_events WHERE room_id=$1 AND event_type='routine.changed' AND room_seq > $2 ORDER BY room_seq ASC`, roomID, afterSeq)
		if err != nil {
			t.Fatalf("query room_events: %v", err)
		}
		defer rows.Close()
		validChangeKinds := map[string]bool{
			"created": true,
			"updated": true,
			"deleted": true,
			"fired":   true,
		}
		allowedKeys := map[string]bool{
			"kind":        true,
			"routine_id":  true,
			"change_kind": true,
			"revision":    true,
		}
		var matched int
		for rows.Next() {
			var evType string
			var raw []byte
			if err := rows.Scan(&evType, &raw); err != nil {
				t.Fatalf("scan room_events: %v", err)
			}
			var payload map[string]any
			if err := json.Unmarshal(raw, &payload); err != nil {
				t.Fatalf("unmarshal room_event payload %s: %v", raw, err)
			}
			if payload["routine_id"] != routineID {
				continue
			}
			matched++
			for k := range payload {
				if !allowedKeys[k] {
					t.Fatalf("routine.changed cancel payload has non-OpenAPI extra key %q: %s", k, raw)
				}
			}
			if payload["kind"] != "routine.changed" {
				t.Fatalf("routine.changed payload kind = %v, want routine.changed", payload["kind"])
			}
			changeKind, _ := payload["change_kind"].(string)
			if !validChangeKinds[changeKind] || changeKind != "updated" {
				t.Fatalf("routine.changed cancel payload change_kind = %q, want updated (OpenAPI enum): %s", changeKind, raw)
			}
			rev, ok := payload["revision"].(float64)
			if !ok || rev < 1 {
				t.Fatalf("routine.changed payload missing valid revision: %s", raw)
			}
		}
		if err := rows.Err(); err != nil {
			t.Fatalf("rows.Err: %v", err)
		}
		if matched < wantMin {
			t.Fatalf("expected at least %d routine.changed events for %s after seq %d, got %d", wantMin, routineID, afterSeq, matched)
		}
	}

	// P1-1a: Both queued cancel and completer-settled cancel emit strictly OpenAPI-valid routine.changed events.
	t.Run("p1_1a_routine_changed_event_contract", func(t *testing.T) {
		roomID, routineID, routineRunID, _, contextKey, epoch, localRunID := setupOfficialAgentRoutineExecution(t, env, alice, "p11a-"+suffix, true)
		var beforeSeq int64
		if err := env.pool.QueryRow(ctx, `SELECT COALESCE(MAX(room_seq), 0) FROM room_events WHERE room_id=$1`, roomID).Scan(&beforeSeq); err != nil {
			t.Fatalf("query beforeSeq: %v", err)
		}
		svc := reminder.New(env.pool)
		svc.SetRunCanceler(func(callCtx context.Context, _ reminder.RunCancelRequest) (string, error) {
			// Completer settles routine_runs as canceled before Phase 2 runs.
			if _, err := runtime.FinishLocalRun(callCtx, agentruntimestate.FinishLocalRunInput{
				ContextKey: contextKey,
				Epoch:      epoch,
				RunID:      localRunID,
				Terminal:   json.RawMessage(`{"type":"canceled","reason":"completer_first"}`),
			}); err != nil {
				return "", err
			}
			return "canceled", nil
		})
		res, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, routineRunID, "p11a-key-"+suffix, requestHash("p11a-key-"+suffix))
		if err != nil {
			t.Fatalf("CancelRun: %v", err)
		}
		if res.Status != http.StatusOK || res.Run.Status != reminder.RunStatusCanceled {
			t.Fatalf("unexpected result: %+v", res)
		}
		assertOpenAPIRoutineChangedEvents(t, roomID, routineID, beforeSeq, 1)
	})

	// P1-1b: External cancel timeout with canceled caller ctx cleans up via detached ctx,
	// and abandoned Phase-1 reservation/claim recovers cleanly for both same-key and different-key retries.
	t.Run("p1_1b_timeout_cleanup_and_stale_lease_recovery", func(t *testing.T) {
		// Part A: Caller ctx times out inside RunCanceler -> detached cleanup frees claim + reservation immediately.
		_, routineID, routineRunID, _, _, _, localRunID := setupOfficialAgentRoutineExecution(t, env, alice, "p11b-to-"+suffix, true)
		var attempt atomic.Int32
		svc := reminder.New(env.pool)
		svc.SetRunCanceler(func(callCtx context.Context, _ reminder.RunCancelRequest) (string, error) {
			if attempt.Add(1) == 1 {
				<-callCtx.Done()
				return "", callCtx.Err()
			}
			return "cancel_requested", nil
		})
		shortCtx, cancel := context.WithTimeout(ctx, 25*time.Millisecond)
		defer cancel()
		sameKey := "p11b-same-" + suffix
		_, err := svc.CancelRun(shortCtx, reminder.HumanCaller(accountID), routineID, routineRunID, sameKey, requestHash(sameKey))
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected DeadlineExceeded on timed-out external cancel, got %v", err)
		}
		var cancelRequested bool
		if err := env.pool.QueryRow(ctx, `SELECT cancellation_requested FROM agent_local_runs WHERE run_id=$1`, localRunID).Scan(&cancelRequested); err != nil {
			t.Fatalf("query cancellation_requested: %v", err)
		}
		if cancelRequested {
			t.Fatal("abortExternalCancelClaim failed to reset cancellation_requested after caller ctx expired")
		}
		// Immediate retry with the exact SAME idempotency key succeeds.
		retryRes, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, routineRunID, sameKey, requestHash(sameKey))
		if err != nil {
			t.Fatalf("same-key retry after timeout failed: %v", err)
		}
		if retryRes.Status != http.StatusAccepted || retryRes.Run.Status != reminder.RunStatusRunning || retryRes.Run.CancellationRequestedAt == nil {
			t.Fatalf("unexpected retry result: %+v", retryRes)
		}

		// Part B: Timeout followed by immediate DIFFERENT-key retry also succeeds.
		_, routineID2, routineRunID2, _, _, _, _ := setupOfficialAgentRoutineExecution(t, env, alice, "p11b-diff-"+suffix, true)
		var attempt2 atomic.Int32
		svc2 := reminder.New(env.pool)
		svc2.SetRunCanceler(func(callCtx context.Context, _ reminder.RunCancelRequest) (string, error) {
			if attempt2.Add(1) == 1 {
				<-callCtx.Done()
				return "", callCtx.Err()
			}
			return "cancel_requested", nil
		})
		shortCtx2, cancel2 := context.WithTimeout(ctx, 25*time.Millisecond)
		defer cancel2()
		_, err = svc2.CancelRun(shortCtx2, reminder.HumanCaller(accountID), routineID2, routineRunID2, "p11b-k1-"+suffix, requestHash("p11b-k1-"+suffix))
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected DeadlineExceeded, got %v", err)
		}
		diffRes, err := svc2.CancelRun(ctx, reminder.HumanCaller(accountID), routineID2, routineRunID2, "p11b-k2-"+suffix, requestHash("p11b-k2-"+suffix))
		if err != nil {
			t.Fatalf("different-key retry after timeout failed: %v", err)
		}
		if diffRes.Status != http.StatusAccepted {
			t.Fatalf("expected 202 Accepted on different-key retry, got %+v", diffRes)
		}

		// Part C: Stranded Phase-1 reservation + cancellation_requested=true (simulated crash) recovers after lease TTL.
		_, routineID3, routineRunID3, _, contextKey3, _, localRunID3 := setupOfficialAgentRoutineExecution(t, env, alice, "p11b-crash-"+suffix, true)
		baseNow := time.Now().UTC()
		crashedKey := "p11b-crashed-" + suffix
		crashedHash := requestHash(crashedKey)
		stalePayload, _ := json.Marshal(map[string]any{
			"token":        "rcan_crashed_" + suffix,
			"owner":        "rsvc_dead_instance",
			"local_run_id": localRunID3,
			"context_key":  contextKey3,
			"expires_at":   baseNow.Add(15 * time.Second),
		})
		rTx, err := env.pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin seed reservation tx: %v", err)
		}
		if err := idempotency.Reserve(ctx, rTx, idempotency.AccountKey(accountID, "cancelRoutineRun:"+routineID3+":"+routineRunID3, crashedKey), crashedHash, idempotency.Record{
			ResourceID: routineRunID3,
			Status:     http.StatusAccepted,
			Body:       stalePayload,
		}); err != nil {
			_ = rTx.Rollback(ctx)
			t.Fatalf("seed stranded reservation: %v", err)
		}
		if err := rTx.Commit(ctx); err != nil {
			t.Fatalf("commit seed reservation: %v", err)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET cancellation_requested=true, updated_at=$1 WHERE run_id=$2`, baseNow, localRunID3); err != nil {
			t.Fatalf("seed stranded cancellation_requested: %v", err)
		}
		svc3 := reminder.New(env.pool)
		svc3.SetRunCanceler(func(context.Context, reminder.RunCancelRequest) (string, error) {
			return "cancel_requested", nil
		})
		// Within active lease (+5s): both same-key and different-key observe in-progress conflict.
		svc3.SetClock(func() time.Time { return baseNow.Add(5 * time.Second) })
		if _, err := svc3.CancelRun(ctx, reminder.HumanCaller(accountID), routineID3, routineRunID3, crashedKey, crashedHash); !errors.Is(err, reminder.ErrConflict) {
			t.Fatalf("expected ErrConflict for active foreign reservation, got %v", err)
		}
		if _, err := svc3.CancelRun(ctx, reminder.HumanCaller(accountID), routineID3, routineRunID3, "p11b-fresh-"+suffix, requestHash("p11b-fresh-"+suffix)); !errors.Is(err, reminder.ErrConflict) {
			t.Fatalf("expected ErrConflict for active foreign cancellation_requested claim, got %v", err)
		}
		// After lease expiry (+30s): same-key retry recovers cleanly!
		svc3.SetClock(func() time.Time { return baseNow.Add(30 * time.Second) })
		recRes, err := svc3.CancelRun(ctx, reminder.HumanCaller(accountID), routineID3, routineRunID3, crashedKey, crashedHash)
		if err != nil {
			t.Fatalf("same-key recovery after lease expiry failed: %v", err)
		}
		if recRes.Status != http.StatusAccepted || recRes.Run.CancellationRequestedAt == nil {
			t.Fatalf("unexpected recovered result: %+v", recRes)
		}

		// Also verify different-key recovery after lease expiry when cancellation_requested=true was stranded.
		_, routineID4, routineRunID4, _, _, _, localRunID4 := setupOfficialAgentRoutineExecution(t, env, alice, "p11b-crashdiff-"+suffix, true)
		if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET cancellation_requested=true, updated_at=$1 WHERE run_id=$2`, baseNow, localRunID4); err != nil {
			t.Fatalf("seed stranded claim 4: %v", err)
		}
		svc4 := reminder.New(env.pool)
		svc4.SetRunCanceler(func(context.Context, reminder.RunCancelRequest) (string, error) {
			return "cancel_requested", nil
		})
		svc4.SetClock(func() time.Time { return baseNow.Add(30 * time.Second) })
		recDiffRes, err := svc4.CancelRun(ctx, reminder.HumanCaller(accountID), routineID4, routineRunID4, "p11b-diffrec-"+suffix, requestHash("p11b-diffrec-"+suffix))
		if err != nil {
			t.Fatalf("different-key recovery after lease expiry failed: %v", err)
		}
		if recDiffRes.Status != http.StatusAccepted || recDiffRes.Run.CancellationRequestedAt == nil {
			t.Fatalf("unexpected different-key recovered result: %+v", recDiffRes)
		}
	})

	// P1-2: Pre-LocalRun message with 0 withdrawn inputs and 0 room agent cancellations
	// must verify room_agent_message_cancellations instead of reporting false success.
	t.Run("p1_2_zero_withdrawn_requires_cancellation_record", func(t *testing.T) {
		roomID := env.createRoom(alice, acmeTenant, "P12 Room "+suffix, "p12-room-"+suffix)
		if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
			t.Fatalf("add official Agent: %d %s", status, body)
		}
		minutes := 10
		agentActor := "actor_acme_official"
		svc := reminder.New(env.pool)
		created, err := svc.Create(ctx, reminder.HumanCaller(accountID), roomID, "create-p12-"+suffix, requestHash("create-p12-"+suffix), reminder.CreateInput{
			Name:           "P1-2 Routine",
			Instruction:    "Check cancellation record verification",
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
		// Remove any auto-created execution contexts/runs/inputs and all agent members from the
		// room so there is no LocalRun, no runtime input, and CancelRoutineMessageForRoomAgents
		// inserts 0 rows (canceledAgents=0, withdrawn=0, while the message still exists).
		for _, stmt := range []string{
			`DELETE FROM agent_local_run_inputs WHERE context_key IN (SELECT context_key FROM agent_execution_contexts WHERE room_id=$1)`,
			`DELETE FROM agent_runtime_inputs WHERE context_key IN (SELECT context_key FROM agent_execution_contexts WHERE room_id=$1)`,
			`DELETE FROM agent_local_runs WHERE context_key IN (SELECT context_key FROM agent_execution_contexts WHERE room_id=$1)`,
			`DELETE FROM agent_execution_contexts WHERE room_id=$1`,
			`DELETE FROM room_members WHERE room_id=$1 AND actor_id IN (SELECT id FROM actors WHERE kind='agent')`,
		} {
			if _, err := env.pool.Exec(ctx, stmt, roomID); err != nil {
				t.Fatalf("cleanup %q: %v", stmt, err)
			}
		}
		if _, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), created.Value.ID, routineRunID, "p12-fail-"+suffix, requestHash("p12-fail-"+suffix)); !errors.Is(err, reminder.ErrConflict) {
			t.Fatalf("expected ErrConflict when 0 inputs withdrawn and no cancellation record exists, got %v", err)
		}
		// Once a cancellation record exists for that message, CancelRun confirms withdrawal and succeeds.
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO room_agent_message_cancellations (tenant_id, room_id, message_id, agent_actor_id)
			VALUES ($1, $2, $3, 'actor_acme_official')
		`, acmeTenant, roomID, fired.MessageID); err != nil {
			t.Fatalf("insert cancellation record: %v", err)
		}
		okRes, err := svc.CancelRun(ctx, reminder.HumanCaller(accountID), created.Value.ID, routineRunID, "p12-ok-"+suffix, requestHash("p12-ok-"+suffix))
		if err != nil {
			t.Fatalf("CancelRun with existing cancellation record failed: %v", err)
		}
		if okRes.Status != http.StatusOK || okRes.Run.Status != reminder.RunStatusCanceled {
			t.Fatalf("unexpected result: %+v", okRes)
		}
	})

	// P1-3a: Neither nil RunCanceler nor async cancel_requested fabricates terminal canceled;
	// routine_runs stays running with cancellation_requested_at until FinishLocalRun settles true outcome.
	t.Run("p1_3a_async_cancel_preserves_running_until_finish_local_run", func(t *testing.T) {
		// Case 1: nil RunCanceler -> 202 Accepted, stays running -> FinishLocalRun(succeeded) -> succeeded.
		_, routineID1, runID1, _, ctxKey1, epoch1, localRunID1 := setupOfficialAgentRoutineExecution(t, env, alice, "p13a-nil-"+suffix, true)
		svcNil := reminder.New(env.pool)
		res1, err := svcNil.CancelRun(ctx, reminder.HumanCaller(accountID), routineID1, runID1, "p13a-nil-k-"+suffix, requestHash("p13a-nil-k-"+suffix))
		if err != nil {
			t.Fatalf("CancelRun(nil canceler): %v", err)
		}
		if res1.Status != http.StatusAccepted || res1.Run.Status != reminder.RunStatusRunning || res1.Run.CancellationRequestedAt == nil || res1.Run.FinishedAt != nil {
			t.Fatalf("nil canceler returned %+v, want 202 running with cancellation_requested_at and nil finished_at", res1)
		}
		if _, err := runtime.FinishLocalRun(ctx, agentruntimestate.FinishLocalRunInput{
			ContextKey: ctxKey1,
			Epoch:      epoch1,
			RunID:      localRunID1,
			Terminal:   json.RawMessage(`{"type":"succeeded"}`),
		}); err != nil {
			t.Fatalf("FinishLocalRun(succeeded): %v", err)
		}
		var status1 string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, runID1).Scan(&status1); err != nil {
			t.Fatalf("query status1: %v", err)
		}
		if status1 != reminder.RunStatusSucceeded {
			t.Fatalf("after FinishLocalRun(succeeded), routine_runs status = %q, want succeeded", status1)
		}

		// Case 2: External cancel_requested -> 202 Accepted, second cancel key returns idempotent 202 without
		// re-calling canceler -> FinishLocalRun(failed) transitions routine_runs to failed.
		_, routineID2, runID2, _, ctxKey2, epoch2, localRunID2 := setupOfficialAgentRoutineExecution(t, env, alice, "p13a-async-"+suffix, true)
		var cancelCalls atomic.Int32
		svcAsync := reminder.New(env.pool)
		svcAsync.SetRunCanceler(func(context.Context, reminder.RunCancelRequest) (string, error) {
			cancelCalls.Add(1)
			return "cancel_requested", nil
		})
		res2, err := svcAsync.CancelRun(ctx, reminder.HumanCaller(accountID), routineID2, runID2, "p13a-a1-"+suffix, requestHash("p13a-a1-"+suffix))
		if err != nil {
			t.Fatalf("CancelRun(async): %v", err)
		}
		if res2.Status != http.StatusAccepted || res2.Run.Status != reminder.RunStatusRunning || res2.Run.CancellationRequestedAt == nil {
			t.Fatalf("async cancel returned %+v, want 202 running with cancellation_requested_at", res2)
		}
		res2Again, err := svcAsync.CancelRun(ctx, reminder.HumanCaller(accountID), routineID2, runID2, "p13a-a2-"+suffix, requestHash("p13a-a2-"+suffix))
		if err != nil {
			t.Fatalf("second CancelRun(async) with fresh key: %v", err)
		}
		if res2Again.Status != http.StatusAccepted || res2Again.Run.Status != reminder.RunStatusRunning || cancelCalls.Load() != 1 {
			t.Fatalf("second cancel should return 202 without re-calling canceler: res=%+v calls=%d", res2Again, cancelCalls.Load())
		}
		if _, err := runtime.FinishLocalRun(ctx, agentruntimestate.FinishLocalRunInput{
			ContextKey: ctxKey2,
			Epoch:      epoch2,
			RunID:      localRunID2,
			Terminal:   json.RawMessage(`{"type":"failed","error":"internal error","failure":{"code":"execution_failed","runtime_type":"codex","detail":"boom"}}`),
		}); err != nil {
			t.Fatalf("FinishLocalRun(failed): %v", err)
		}
		var status2 string
		if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, runID2).Scan(&status2); err != nil {
			t.Fatalf("query status2: %v", err)
		}
		if status2 != reminder.RunStatusFailed {
			t.Fatalf("after FinishLocalRun(failed), routine_runs status = %q, want failed", status2)
		}
	})
}

// TestCancelRunConcurrentRoomMessageSendNoDeadlock proves P1-3b under real PG + -race:
// locking agent_execution_contexts and agent_local_runs with FOR NO KEY UPDATE
// eliminates deferred-FK FOR KEY SHARE reverse-wait deadlocks (SQLSTATE 40P01)
// when Room messages are sent concurrently with queued or running CancelRun calls.
func TestCancelRunConcurrentRoomMessageSendNoDeadlock(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	baseSuffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	for iter := range 6 {
		claimRun := iter%2 == 1
		suffix := baseSuffix + "-" + strconv.Itoa(iter)
		roomID, routineID, routineRunID, _, _, _, _ := setupOfficialAgentRoutineExecution(t, env, alice, "fkdl-"+suffix, claimRun)
		svc := reminder.New(env.pool)
		svc.SetRunCanceler(func(context.Context, reminder.RunCancelRequest) (string, error) {
			return "cancel_requested", nil
		})
		author, err := store.New(env.pool).GetActor(ctx, store.GetActorParams{ID: "actor_acme_alice", TenantID: acmeTenant})
		if err != nil {
			t.Fatalf("GetActor: %v", err)
		}

		start := make(chan struct{})
		var cancelErr, msgErr error
		var sentMsgID string
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, cancelErr = svc.CancelRun(ctx, reminder.HumanCaller(accountID), routineID, routineRunID, "fkdl-c-"+suffix, requestHash("fkdl-c-"+suffix))
		}()
		go func() {
			defer wg.Done()
			<-start
			tx, err := env.pool.Begin(ctx)
			if err != nil {
				msgErr = err
				return
			}
			defer func() { _ = tx.Rollback(ctx) }()
			q := store.New(tx)
			content, err := messagecreation.Normalize([]messagecreation.Segment{
				{Type: "text", Content: "Concurrent room message " + suffix},
			})
			if err != nil {
				msgErr = err
				return
			}
			created, err := messagecreation.Create(ctx, q, messagecreation.Draft{
				TenantID: acmeTenant,
				RoomID:   roomID,
				Author:   author,
				Content:  content,
			})
			if err != nil {
				msgErr = err
				return
			}
			sentMsgID = created.Message.ID
			msgErr = tx.Commit(ctx)
		}()
		close(start)
		wg.Wait()

		var pgErr *pgconn.PgError
		if errors.As(cancelErr, &pgErr) && pgErr.Code == "40P01" {
			t.Fatalf("iter %d CancelRun hit PG deadlock 40P01: %v", iter, cancelErr)
		}
		if errors.As(msgErr, &pgErr) && pgErr.Code == "40P01" {
			t.Fatalf("iter %d concurrent message send hit PG deadlock 40P01: %v", iter, msgErr)
		}
		if cancelErr != nil {
			t.Fatalf("iter %d unexpected CancelRun error: %v", iter, cancelErr)
		}
		if msgErr != nil {
			t.Fatalf("iter %d unexpected message send error: %v", iter, msgErr)
		}
		// Ensure the concurrent human message itself was never canceled by CancelRun.
		var canceledHumanMsg int
		if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM room_agent_message_cancellations WHERE room_id=$1 AND message_id=$2`, roomID, sentMsgID).Scan(&canceledHumanMsg); err != nil {
			t.Fatalf("iter %d query cancellations: %v", iter, err)
		}
		if canceledHumanMsg != 0 {
			t.Fatalf("iter %d concurrent human message %s was unexpectedly canceled", iter, sentMsgID)
		}
	}
}

// TestEmptyQueueCleanupSettlesUnclaimedMessageOnlyRoutineRun proves P1-4:
// when CancelQueuedRoomMessage removes the last input from an unclaimed queued
// LocalRun, capturing the affected message_ids BEFORE deleting agent_local_run_inputs
// ensures the linked routine_runs row (which only has message_id, run_session_id IS NULL)
// is 100% settled to canceled.
func TestEmptyQueueCleanupSettlesUnclaimedMessageOnlyRoutineRun(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	runtime := agentruntimestate.New(env.pool)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID, _, routineRunID, messageID, _, _, localRunID := setupOfficialAgentRoutineExecution(t, env, alice, "p14-qclean-"+suffix, false)

	var runSessionID pgtype.Text
	if err := env.pool.QueryRow(ctx, `SELECT run_session_id FROM routine_runs WHERE id=$1`, routineRunID).Scan(&runSessionID); err != nil {
		t.Fatalf("query routine_runs.run_session_id: %v", err)
	}
	if runSessionID.Valid && runSessionID.String != "" {
		t.Fatalf("expected unclaimed routine_run to have NULL run_session_id before cleanup, got %q", runSessionID.String)
	}

	cancelRes, err := runtime.CancelQueuedRoomMessage(ctx, acmeTenant, roomID, messageID)
	if err != nil {
		t.Fatalf("CancelQueuedRoomMessage: %v", err)
	}
	if cancelRes.Status != "canceled" {
		t.Fatalf("CancelQueuedRoomMessage status = %q, want canceled", cancelRes.Status)
	}

	var localStatus, routineRunStatus string
	if err := env.pool.QueryRow(ctx, `SELECT status FROM agent_local_runs WHERE run_id=$1`, localRunID).Scan(&localStatus); err != nil {
		t.Fatalf("query local run status: %v", err)
	}
	if err := env.pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, routineRunID).Scan(&routineRunStatus); err != nil {
		t.Fatalf("query routine run status: %v", err)
	}
	if localStatus != "canceled" {
		t.Fatalf("agent_local_runs status = %q, want canceled", localStatus)
	}
	if routineRunStatus != reminder.RunStatusCanceled {
		t.Fatalf("unclaimed message-only routine_runs status = %q, want canceled (P1-4)", routineRunStatus)
	}
}

// TestWebhookDeletePendingWakesUniqueRunBindingRedactionAndFilterPatch proves:
//   - P1-5a: Deleting a webhook endpoint settles cascaded pending wakes' routine_runs in the same tx.
//   - P1-5b: Unique partial index on proactive_pending_wakes(routine_run_id), no legacy guess-attach,
//     and Deliver rolls back when AttachRoutineRunMessageIDByID updates 0 rows.
//   - P1-7: End-to-end once_wait triggered by webhook strips real wh_... IDs and secrets from
//     last_fire_detail, routine_runs summary/payload, and delivered wake message body.
//   - P2-9: Concurrent webhook PATCH filter_patch merges under row lock without clobbering sibling fields.
func TestWebhookDeletePendingWakesUniqueRunBindingRedactionAndFilterPatch(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	var anotherMeActorID string
	if err := pool.QueryRow(ctx, `SELECT actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme actor: %v", err)
	}

	// P1-5a: Deleting a webhook endpoint atomically settles linked undelivered wake routine_runs.
	t.Run("p1_5a_delete_webhook_endpoint_settles_undelivered_wake_runs", func(t *testing.T) {
		postConversation(t, pool, "actor_acme_alice", directRoom, "keep wakes queued for webhook delete test")
		status, _, whRaw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
			"name":    "Delete Cascade Hook " + suffix,
			"adapter": "standard",
		}, "")
		if status != http.StatusCreated {
			t.Fatalf("create webhook status=%d body=%s", status, whRaw)
		}
		var createdHook struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
		}
		decode(t, whRaw, &createdHook)
		hookID := createdHook.Endpoint.ID

		svc := reminder.New(pool)
		authority := reminder.Authority{TenantID: acmeTenant, RoomID: directRoom, ActorID: anotherMeActorID}
		wpr, err := svc.UpsertWatchPR(ctx, reminder.AgentCaller(authority), directRoom, "wpr-p15a-"+suffix, requestHash("wpr-p15a-"+suffix), reminder.WatchPRUpsertInput{
			PR:             "oldwinter/linger#150",
			MentionActorID: &anotherMeActorID,
			ForDuration:    "2h",
		})
		if err != nil {
			t.Fatalf("UpsertWatchPR: %v", err)
		}
		runID := "rrun_p15a_" + suffix
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if _, err := store.New(tx).InsertRoutineRun(ctx, store.InsertRoutineRunParams{
			ID:                    runID,
			TenantID:              acmeTenant,
			RoomID:                directRoom,
			RoutineID:             wpr.Value.ID,
			TriggerKind:           "webhook",
			Status:                reminder.RunStatusRunning,
			StartedAt:             pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
			Summary:               "queued webhook wake",
			TriggerPayloadSummary: `{"source":"webhook"}`,
		}); err != nil {
			t.Fatalf("InsertRoutineRun: %v", err)
		}
		if err := reminder.EnqueueTx(ctx, tx, reminder.Wake{
			Source:            reminder.SourceEvent,
			TenantID:          acmeTenant,
			RoomID:            directRoom,
			Author:            store.Actor{ID: "actor_acme_alice"},
			Agent:             store.Actor{ID: anotherMeActorID},
			WebhookEndpointID: hookID,
			FiredRoutine:      &messagecreation.FiredRoutine{ID: wpr.Value.ID, Instruction: "webhook wake"},
			RoutineRunID:      runID,
			Body:              "webhook wake pending",
		}); err != nil {
			t.Fatalf("EnqueueTx: %v", err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatalf("commit tx: %v", err)
		}

		delStatus, _, delBody := env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/webhooks/"+hookID, nil, "")
		if delStatus != http.StatusNoContent && delStatus != http.StatusOK {
			t.Fatalf("delete webhook status=%d body=%s", delStatus, delBody)
		}
		var runStatus string
		if err := pool.QueryRow(ctx, `SELECT status FROM routine_runs WHERE id=$1`, runID).Scan(&runStatus); err != nil {
			t.Fatalf("query routine_runs after webhook delete: %v", err)
		}
		if runStatus != reminder.RunStatusCanceled {
			t.Fatalf("routine_run %s status after webhook delete = %q, want canceled (P1-5a)", runID, runStatus)
		}
		if wakes := countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE routine_run_id=$1`, runID); wakes != 0 {
			t.Fatalf("expected 0 pending wakes after webhook delete, got %d", wakes)
		}
	})

	// P1-5b: Unique routine_run_id index, no legacy NULL guess-attach, and 0-row attach rollback.
	t.Run("p1_5b_unique_routine_run_id_no_guess_and_execrows_check", func(t *testing.T) {
		postConversation(t, pool, "actor_acme_alice", directRoom, "keep wakes queued for p1-5b test")
		svc := reminder.New(pool)
		authority := reminder.Authority{TenantID: acmeTenant, RoomID: directRoom, ActorID: anotherMeActorID}
		wpr, err := svc.UpsertWatchPR(ctx, reminder.AgentCaller(authority), directRoom, "wpr-p15b-"+suffix, requestHash("wpr-p15b-"+suffix), reminder.WatchPRUpsertInput{
			PR:             "oldwinter/linger#151",
			MentionActorID: &anotherMeActorID,
			ForDuration:    "2h",
		})
		if err != nil {
			t.Fatalf("UpsertWatchPR: %v", err)
		}
		routineID := wpr.Value.ID

		insertRun := func(runID, status string) {
			t.Helper()
			if _, err := store.New(pool).InsertRoutineRun(ctx, store.InsertRoutineRunParams{
				ID:                    runID,
				TenantID:              acmeTenant,
				RoomID:                directRoom,
				RoutineID:             routineID,
				TriggerKind:           "watch_pr",
				Status:                status,
				StartedAt:             pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
				Summary:               "p1-5b run",
				TriggerPayloadSummary: `{"source":"github"}`,
			}); err != nil {
				t.Fatalf("InsertRoutineRun %s: %v", runID, err)
			}
		}

		// (a) Duplicate non-NULL routine_run_id must fail with unique_violation (23505).
		dupRunID := "rrun_p15b_dup_" + suffix
		insertRun(dupRunID, reminder.RunStatusRunning)
		_, err = pool.Exec(ctx, `
			INSERT INTO proactive_pending_wakes (id, tenant_id, room_id, agent_actor_id, author_actor_id, source, connection_grant, body, fired_routine_id, fired_routine_instruction, routine_run_id)
			VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'routine', 'null'::jsonb, 'wake 1', $5, 'instr 1', $6)
		`, ids.New("wake"), acmeTenant, directRoom, anotherMeActorID, routineID, dupRunID)
		if err != nil {
			t.Fatalf("insert first wake: %v", err)
		}
		_, dupErr := pool.Exec(ctx, `
			INSERT INTO proactive_pending_wakes (id, tenant_id, room_id, agent_actor_id, author_actor_id, source, connection_grant, body, fired_routine_id, fired_routine_instruction, routine_run_id)
			VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'routine', 'null'::jsonb, 'wake 2', $5, 'instr 2', $6)
		`, ids.New("wake"), acmeTenant, directRoom, anotherMeActorID, routineID, dupRunID)
		var pgErr *pgconn.PgError
		if !errors.As(dupErr, &pgErr) || pgErr.Code != "23505" {
			t.Fatalf("expected PG unique_violation (23505) on duplicate routine_run_id, got %v", dupErr)
		}
		// Clean up dup wake so later Deliver checks only target the intended wake.
		if _, err := pool.Exec(ctx, `DELETE FROM proactive_pending_wakes WHERE routine_run_id=$1`, dupRunID); err != nil {
			t.Fatalf("cleanup dup wake: %v", err)
		}

		// (b) Legacy wake with NULL routine_run_id must deliver without guess-attaching to dupRunID.
		legacyWakeID := ids.New("wake")
		if _, err := pool.Exec(ctx, `
			INSERT INTO proactive_pending_wakes (id, tenant_id, room_id, agent_actor_id, author_actor_id, source, connection_grant, body, fired_routine_id, fired_routine_instruction, routine_run_id)
			VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'routine', 'null'::jsonb, 'legacy null run wake', $5, 'legacy instr', NULL)
		`, legacyWakeID, acmeTenant, directRoom, anotherMeActorID, routineID); err != nil {
			t.Fatalf("insert legacy wake: %v", err)
		}
		later := time.Now().Add(reminder.Window + time.Minute)
		if wait, err := reminder.Deliver(ctx, pool, legacyWakeID, later, reminder.Window); err != nil || wait != 0 {
			t.Fatalf("Deliver(legacyWake): wait=%v err=%v", wait, err)
		}
		var legacyDelivered pgtype.Timestamptz
		if err := pool.QueryRow(ctx, `SELECT delivered_at FROM proactive_pending_wakes WHERE id=$1`, legacyWakeID).Scan(&legacyDelivered); err != nil {
			t.Fatalf("query legacyWake delivered_at: %v", err)
		}
		if !legacyDelivered.Valid {
			t.Fatal("expected legacyWake to be delivered")
		}
		var guessedMsg pgtype.Text
		if err := pool.QueryRow(ctx, `SELECT message_id FROM routine_runs WHERE id=$1`, dupRunID).Scan(&guessedMsg); err != nil {
			t.Fatalf("query dupRunID message_id: %v", err)
		}
		if guessedMsg.Valid {
			t.Fatalf("legacy NULL routine_run_id wake wrongly guess-attached message_id %q to unrelated run %s", guessedMsg.String, dupRunID)
		}

		// (c) Deliver against an already-canceled routine_run_id updates 0 rows -> must return error and roll back.
		canceledRunID := "rrun_p15b_canc_" + suffix
		insertRun(canceledRunID, reminder.RunStatusCanceled)
		staleWakeID := ids.New("wake")
		if _, err := pool.Exec(ctx, `
			INSERT INTO proactive_pending_wakes (id, tenant_id, room_id, agent_actor_id, author_actor_id, source, connection_grant, body, fired_routine_id, fired_routine_instruction, routine_run_id)
			VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'routine', 'null'::jsonb, 'stale canceled run wake', $5, 'stale instr', $6)
		`, staleWakeID, acmeTenant, directRoom, anotherMeActorID, routineID, canceledRunID); err != nil {
			t.Fatalf("insert stale wake: %v", err)
		}
		if _, err := reminder.Deliver(ctx, pool, staleWakeID, later.Add(time.Minute), reminder.Window); err == nil {
			t.Fatal("expected Deliver to fail when AttachRoutineRunMessageIDByID updates 0 rows")
		}
		var deliveredAt pgtype.Timestamptz
		if err := pool.QueryRow(ctx, `SELECT delivered_at FROM proactive_pending_wakes WHERE id=$1`, staleWakeID).Scan(&deliveredAt); err != nil {
			t.Fatalf("query stale wake delivered_at: %v", err)
		}
		if deliveredAt.Valid {
			t.Fatalf("Deliver silently marked stale wake delivered despite 0 rows attached: delivered_at=%v", deliveredAt.Time)
		}
	})

	// P1-7: End-to-end once_wait webhook firing strips real wh_... hook IDs everywhere outward.
	t.Run("p1_7_once_wait_webhook_redacts_wh_id_everywhere", func(t *testing.T) {
		opsRoom := env.createRoom(alice, acmeTenant, "P17 Redact "+suffix, "p17-redact-"+suffix)
		if status, body := putRoomMember(t, env, alice, opsRoom, "actor_acme_official", "member"); status != http.StatusOK {
			t.Fatalf("add official Agent: %d %s", status, body)
		}
		status, _, whRaw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
			"name":    "Deploy Hook " + suffix,
			"adapter": "standard",
			"filters": map[string]any{
				"subject_from": "service",
			},
		}, "")
		if status != http.StatusCreated {
			t.Fatalf("create webhook status=%d body=%s", status, whRaw)
		}
		var hook struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
			Secret string `json:"secret"`
		}
		decode(t, whRaw, &hook)
		hookID := hook.Endpoint.ID

		deadline := time.Now().UTC().Add(2 * time.Hour).Truncate(time.Second)
		status, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+opsRoom+"/routines", map[string]any{
			"name":             "Wait Deploy 42",
			"instruction":      "Verify deployment 42 rollout.",
			"mention_actor_id": "actor_acme_official",
			"cadence": map[string]any{
				"kind":              "once_wait",
				"timezone":          "UTC",
				"run_at":            deadline.Format(time.RFC3339),
				"wait_event_source": "webhook",
				"wait_event_key":    hookID + ":deploy-42",
				"wait_event_kinds":  []string{"deploy.done"},
			},
		}, "")
		if status != http.StatusCreated {
			t.Fatalf("create once_wait status=%d body=%s", status, raw)
		}
		var waitRoutine reminder.Reminder
		decode(t, raw, &waitRoutine)

		body := []byte(`{"type":"deploy.done","service":"deploy-42","note":"ok"}`)
		msgID := "msg_p17_" + suffix
		ts := strconv.FormatInt(time.Now().UTC().Unix(), 10)
		whCode, whResp := postRawWebhook(t, env, hookID, body, map[string]string{
			"webhook-id":        msgID,
			"webhook-timestamp": ts,
			"webhook-signature": signStandardWebhook(hook.Secret, msgID, ts, body),
		})
		if whCode != http.StatusAccepted || !strings.Contains(string(whResp), waitRoutine.ID) {
			t.Fatalf("expected webhook to trigger once_wait %s, status=%d body=%s", waitRoutine.ID, whCode, whResp)
		}

		var lastDetail, runSummary, triggerSummary, msgBody string
		if err := pool.QueryRow(ctx, `SELECT COALESCE(last_fire_detail, '') FROM room_reminders WHERE id=$1`, waitRoutine.ID).Scan(&lastDetail); err != nil {
			t.Fatalf("query last_fire_detail: %v", err)
		}
		if err := pool.QueryRow(ctx, `SELECT COALESCE(summary, ''), COALESCE(trigger_payload_summary::text, '') FROM routine_runs WHERE routine_id=$1 ORDER BY started_at DESC LIMIT 1`, waitRoutine.ID).Scan(&runSummary, &triggerSummary); err != nil {
			t.Fatalf("query routine_runs: %v", err)
		}
		var msgSegments string
		if err := pool.QueryRow(ctx, `SELECT body, segments::text FROM messages WHERE room_id=$1 AND fired_routine_id=$2 ORDER BY room_seq DESC LIMIT 1`, opsRoom, waitRoutine.ID).Scan(&msgBody, &msgSegments); err != nil {
			t.Fatalf("query fired message: %v", err)
		}
		for label, text := range map[string]string{
			"room_reminders.last_fire_detail":      lastDetail,
			"routine_runs.summary":                 runSummary,
			"routine_runs.trigger_payload_summary": triggerSummary,
			"messages.body":                        msgBody,
			"messages.segments":                    msgSegments,
		} {
			if strings.Contains(text, hookID) || strings.Contains(text, "wh_") {
				t.Fatalf("%s leaked raw webhook ID %q: %q", label, hookID, text)
			}
		}
	})

	// P2-9: Concurrent PATCH filter_patch calls merge atomically under FOR UPDATE row lock.
	t.Run("p2_9_concurrent_webhook_filter_patch_preserves_both_fields", func(t *testing.T) {
		status, _, whRaw := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/webhooks", map[string]any{
			"name":    "Patch Merge Hook " + suffix,
			"adapter": "standard",
			"filters": map[string]any{
				"pick": []string{"env", "service"},
			},
		}, "")
		if status != http.StatusCreated {
			t.Fatalf("create webhook status=%d body=%s", status, whRaw)
		}
		var hook struct {
			Endpoint struct {
				ID string `json:"id"`
			} `json:"endpoint"`
		}
		decode(t, whRaw, &hook)
		hookID := hook.Endpoint.ID

		// Reject simultaneous filters + filter_patch.
		badStatus, _, _ := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/webhooks/"+hookID, map[string]any{
			"filters":      map[string]any{"contains": "a"},
			"filter_patch": map[string]any{"contains": "b"},
		}, "")
		if badStatus != http.StatusBadRequest {
			t.Fatalf("expected 400 when both filters and filter_patch supplied, got %d", badStatus)
		}

		start := make(chan struct{})
		var statusA, statusB int
		var bodyA, bodyB []byte
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			statusA, _, bodyA = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/webhooks/"+hookID, map[string]any{
				"filter_patch": map[string]any{"contains": "critical"},
			}, "")
		}()
		go func() {
			defer wg.Done()
			<-start
			statusB, _, bodyB = env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/webhooks/"+hookID, map[string]any{
				"filter_patch": map[string]any{
					"where": []map[string]any{{"path": "env", "op": "eq", "value": "prod"}},
				},
			}, "")
		}()
		close(start)
		wg.Wait()

		if statusA != http.StatusOK || statusB != http.StatusOK {
			t.Fatalf("concurrent filter_patch statuses = (%d, %d) bodyA=%s bodyB=%s", statusA, statusB, bodyA, bodyB)
		}
		getStatus, _, getRaw := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/webhooks/"+hookID, nil, "")
		if getStatus != http.StatusOK {
			t.Fatalf("get webhook status=%d body=%s", getStatus, getRaw)
		}
		var fetched struct {
			Filters struct {
				Contains string   `json:"contains"`
				Pick     []string `json:"pick"`
				Where    []struct {
					Path  string `json:"path"`
					Op    string `json:"op"`
					Value any    `json:"value"`
				} `json:"where"`
			} `json:"filters"`
		}
		decode(t, getRaw, &fetched)
		if fetched.Filters.Contains != "critical" {
			t.Fatalf("concurrent filter_patch lost contains: got %+v", fetched.Filters)
		}
		if len(fetched.Filters.Where) != 1 || fetched.Filters.Where[0].Path != "env" || fetched.Filters.Where[0].Value != "prod" {
			t.Fatalf("concurrent filter_patch lost where: got %+v", fetched.Filters)
		}
		if len(fetched.Filters.Pick) != 2 {
			t.Fatalf("concurrent filter_patch lost initial pick: got %+v", fetched.Filters)
		}
	})
}

// TestWatchPRWorkItemUpdateRequiresProtectedAuthorization proves P1-authz:
// an Agent cannot bypass protected-field authorization to mutate a Human-created
// watch-pr routine's embedded instruction/state by updating only work_item_id.
func TestWatchPRWorkItemUpdateRequiresProtectedAuthorization(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	ctx := t.Context()
	accountID := lookupActorAccountID(t, env, "actor_acme_alice")
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	roomID := env.createRoom(alice, acmeTenant, "Authz WPR "+suffix, "authz-wpr-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official Agent: %d %s", status, body)
	}
	wiA := createLinkedWorkItem(t, env, alice, "authza-"+suffix, roomID)
	wiB := createLinkedWorkItem(t, env, alice, "authzb-"+suffix, roomID)

	remSvc := reminder.New(env.pool)
	agentActor := "actor_acme_official"
	created, err := remSvc.UpsertWatchPR(ctx, reminder.HumanCaller(accountID), roomID, "wpr-authz-"+suffix, requestHash("wpr-authz-"+suffix), reminder.WatchPRUpsertInput{
		PR:             "oldwinter/linger#403",
		MentionActorID: &agentActor,
		WorkItemID:     wiA.ID,
		ForDuration:    "2h",
	})
	if err != nil {
		t.Fatalf("Human UpsertWatchPR: %v", err)
	}
	var origInstruction string
	if err := env.pool.QueryRow(ctx, `SELECT instruction FROM room_reminders WHERE id=$1`, created.Value.ID).Scan(&origInstruction); err != nil {
		t.Fatalf("query original instruction: %v", err)
	}

	agentCaller := reminder.AgentCaller(reminder.Authority{
		TenantID: acmeTenant,
		RoomID:   roomID,
		ActorID:  agentActor,
	})

	// Agent attempting to rebind work_item_id on Human-created watch-pr must be forbidden.
	wiBPtr := &wiB.ID
	if _, err := remSvc.Update(ctx, agentCaller, created.Value.ID, "wpr-agent-rebind-"+suffix, requestHash("wpr-agent-rebind-"+suffix), reminder.UpdateInput{
		ExpectedRevision: created.Value.Revision,
		WorkItemID:       &wiBPtr,
	}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("Agent rebinding work_item_id on Human watch-pr err = %v, want ErrForbidden", err)
	}

	// Agent attempting to clear work_item_id on Human-created watch-pr must also be forbidden.
	var nilWorkItem *string
	if _, err := remSvc.Update(ctx, agentCaller, created.Value.ID, "wpr-agent-clear-"+suffix, requestHash("wpr-agent-clear-"+suffix), reminder.UpdateInput{
		ExpectedRevision: created.Value.Revision,
		WorkItemID:       &nilWorkItem,
	}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("Agent clearing work_item_id on Human watch-pr err = %v, want ErrForbidden", err)
	}

	// Verify DB remained untouched.
	var curWorkItemID pgtype.Text
	var curInstruction string
	if err := env.pool.QueryRow(ctx, `SELECT work_item_id, instruction FROM room_reminders WHERE id=$1`, created.Value.ID).Scan(&curWorkItemID, &curInstruction); err != nil {
		t.Fatalf("re-query watch-pr: %v", err)
	}
	if !curWorkItemID.Valid || curWorkItemID.String != wiA.ID || curInstruction != origInstruction {
		t.Fatalf("rejected Agent update mutated DB: work_item_id=%+v instructionChanged=%v", curWorkItemID, curInstruction != origInstruction)
	}

	// Creator Human succeeds.
	updated, err := remSvc.Update(ctx, reminder.HumanCaller(accountID), created.Value.ID, "wpr-human-rebind-"+suffix, requestHash("wpr-human-rebind-"+suffix), reminder.UpdateInput{
		ExpectedRevision: created.Value.Revision,
		WorkItemID:       &wiBPtr,
	})
	if err != nil {
		t.Fatalf("Human rebinding work_item_id failed: %v", err)
	}
	if updated.Value.WorkItemID == nil || *updated.Value.WorkItemID != wiB.ID {
		t.Fatalf("Human updated WorkItemID = %v, want %s", updated.Value.WorkItemID, wiB.ID)
	}
}
