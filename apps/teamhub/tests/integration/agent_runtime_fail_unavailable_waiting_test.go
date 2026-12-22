package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

var testUnavailableFailureJSON = json.RawMessage(
	`{"code":"computer_unavailable","runtime_type":"antigravity","detail":"stage=runtime_admission; code=runtime_not_ready; error=LocalRuntimeAdmissionUnavailableError; status=error; reason=RUNTIME_DIAGNOSTIC_FAILED"}`,
)

func TestFailUnavailableWaitingAtomicallyFailsMultiInboxRunsAndSuspends(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	// Queue 5 distinct Runs across separate trusted turns/inboxes, all aged > 10m.
	runIDs := make([]string, 0, 5)
	for i := range 5 {
		res, err := env.service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
			ContextKey: env.contextKey,
			Epoch:      env.epoch,
			Inputs: []agentruntimestate.RuntimeInput{
				runtimeInput(
					fmt.Sprintf("multi-old-input-%d", i),
					"trusted_turn",
					"",
					fmt.Sprintf("hello %d", i),
				),
			},
		})
		if err != nil {
			t.Fatalf("submit trusted turn %d: %v", i, err)
		}
		runIDs = append(runIDs, res.RunID)
	}
	ageQueuedWork(t, env.pool, env.contextKey, 15*time.Minute)

	result, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:     env.contextKey,
		Epoch:          env.epoch,
		MinWaitMs:      600_000,
		Error:          "Local Computer runtime antigravity remained unavailable",
		Failure:        testUnavailableFailureJSON,
		SuspendIfEmpty: true,
	})
	if err != nil {
		t.Fatalf("FailUnavailableWaiting: %v", err)
	}
	if result.SkippedRunning || !result.Suspended || result.RemainingWaitingCount != 0 || result.NextEligibleAt != nil {
		t.Fatalf("unexpected FailUnavailableWaiting result: %+v", result)
	}
	slices.Sort(runIDs)
	slices.Sort(result.FailedRunIDs)
	if !slices.Equal(result.FailedRunIDs, runIDs) {
		t.Fatalf("failed run IDs=%v want=%v", result.FailedRunIDs, runIDs)
	}
	if result.Context == nil || result.Context.TargetResidency != "suspended" {
		t.Fatalf("context residency not suspended: %+v", result.Context)
	}

	// Every failed Run transitioned directly queued -> failed with NULL started_at/claim_id.
	for _, runID := range runIDs {
		var status string
		var startedAt, claimID *string
		var terminal json.RawMessage
		if err := env.pool.QueryRow(t.Context(), `
			SELECT status, started_at::text, claim_id, terminal
			FROM agent_local_runs WHERE run_id=$1`, runID).Scan(&status, &startedAt, &claimID, &terminal); err != nil {
			t.Fatalf("read failed run %s: %v", runID, err)
		}
		if status != "failed" || startedAt != nil || claimID != nil {
			t.Fatalf("run %s status=%q started_at=%v claim_id=%v, want failed/nil/nil", runID, status, startedAt, claimID)
		}
		if failure := agentruntimestate.ExtractPublicRuntimeFailure(terminal); failure == nil ||
			failure.Code != "computer_unavailable" || failure.RuntimeType != "antigravity" {
			t.Fatalf("run %s unexpected public failure: %+v raw=%s", runID, failure, terminal)
		}
	}

	// Idempotent retry: no duplicate events, no revision bump, still suspended.
	revAfterFirst := result.Context.StateRevision
	replay, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:     env.contextKey,
		Epoch:          env.epoch,
		MinWaitMs:      600_000,
		Error:          "Local Computer runtime antigravity remained unavailable",
		Failure:        testUnavailableFailureJSON,
		SuspendIfEmpty: true,
	})
	if err != nil {
		t.Fatalf("idempotent replay: %v", err)
	}
	if len(replay.FailedRunIDs) != 0 || replay.SettledSteerCount != 0 ||
		replay.RemainingWaitingCount != 0 || !replay.Suspended ||
		replay.Context == nil || replay.Context.StateRevision != revAfterFirst {
		t.Fatalf("replay was not cleanly idempotent: firstRev=%d replay=%+v", revAfterFirst, replay)
	}

	waiting, err := env.service.ListWaitingContexts(t.Context())
	if err != nil {
		t.Fatalf("ListWaitingContexts: %v", err)
	}
	if slices.Contains(waiting, env.contextKey) {
		t.Fatalf("context %s still listed in waiting contexts after settlement: %v", env.contextKey, waiting)
	}
}

func TestFailUnavailableWaitingProtectsCoalescedAndSeparateFreshRuns(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	// 1. Old inbox message A creates queued Run A.
	msgA := queueRuntimeInboxMessage(t, env, "coalesce-old-a", "1", "first", false)
	ageQueuedWork(t, env.pool, env.contextKey, 15*time.Minute)

	// 2. Fresh message B on the same inbox coalesces into Run A.
	msgB := queueRuntimeInboxMessage(t, env, "coalesce-fresh-b", "2", "second", false)
	if msgB.RunID != msgA.RunID {
		t.Fatalf("expected same-inbox message B to coalesce into Run A (%s), got %s", msgA.RunID, msgB.RunID)
	}

	// Because MAX(input.created_at) > cutoff, Run A must be protected and NOT suspended.
	res1, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:     env.contextKey,
		Epoch:          env.epoch,
		MinWaitMs:      600_000,
		Error:          "runtime unavailable",
		Failure:        testUnavailableFailureJSON,
		SuspendIfEmpty: true,
	})
	if err != nil {
		t.Fatalf("FailUnavailableWaiting with coalesced fresh input: %v", err)
	}
	if len(res1.FailedRunIDs) != 0 || res1.RemainingWaitingCount != 1 || res1.Suspended || res1.NextEligibleAt == nil {
		t.Fatalf("coalesced fresh input was not protected: %+v", res1)
	}

	// 3. Separate old Run A (trusted turn) + separate fresh Run B: fail only A, keep B, do not suspend.
	oldTrusted, err := env.service.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: env.contextKey,
		Epoch:      env.epoch,
		Inputs:     []agentruntimestate.RuntimeInput{runtimeInput("sep-old", "trusted_turn", "", "old")},
	})
	if err != nil {
		t.Fatalf("submit old trusted turn: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_local_runs SET created_at=clock_timestamp()-interval '15 minutes' WHERE run_id=$1;
	`, oldTrusted.RunID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_runtime_inputs SET created_at=clock_timestamp()-interval '15 minutes' WHERE local_run_id=$1;
	`, oldTrusted.RunID); err != nil {
		t.Fatal(err)
	}

	res2, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:     env.contextKey,
		Epoch:          env.epoch,
		MinWaitMs:      600_000,
		Error:          "runtime unavailable",
		Failure:        testUnavailableFailureJSON,
		SuspendIfEmpty: true,
	})
	if err != nil {
		t.Fatalf("FailUnavailableWaiting mixed old/fresh runs: %v", err)
	}
	if !slices.Equal(res2.FailedRunIDs, []string{oldTrusted.RunID}) ||
		res2.RemainingWaitingCount != 1 || res2.Suspended || res2.NextEligibleAt == nil {
		t.Fatalf("expected only old run failed and fresh run preserved: %+v", res2)
	}
	freshRun, err := env.service.GetLocalRun(t.Context(), env.contextKey, msgA.RunID)
	if err != nil || freshRun.Status != "queued" {
		t.Fatalf("fresh run status=%q err=%v, want queued", freshRun.Status, err)
	}
}

func TestFailUnavailableWaitingSettlesOrphanedSteersAndSkipsRunning(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	// Start a running Run and queue a steer beside it.
	first := queueRuntimeInboxMessage(t, env, "steer-seed-run", "1", "seed", true)
	claimed, err := env.service.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, ClaimID: "claim-seed",
	})
	if err != nil || claimed.Run == nil {
		t.Fatalf("claim seed run: %+v err=%v", claimed, err)
	}
	steered := queueRuntimeInboxMessageWithMode(t, env, "steer-orphan-old", "2", "follow up", true, "steer")
	if steered.Status != "steering" {
		t.Fatalf("expected steering input, got %+v", steered)
	}

	// While a Run is running, FailUnavailableWaiting must skip safely without touching anything.
	skipped, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:     env.contextKey,
		Epoch:          env.epoch,
		MinWaitMs:      0,
		Error:          "runtime unavailable",
		Failure:        testUnavailableFailureJSON,
		SuspendIfEmpty: true,
	})
	if err != nil {
		t.Fatalf("FailUnavailableWaiting while running: %v", err)
	}
	if !skipped.SkippedRunning || len(skipped.FailedRunIDs) != 0 || skipped.SettledSteerCount != 0 || skipped.Suspended {
		t.Fatalf("expected skipped_running=true while Run is active: %+v", skipped)
	}

	// Finish the running Run, leaving the steer orphaned. Age it past 10m so it is eligible and visible in ListWaitingContexts.
	if _, err := env.service.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: env.contextKey, Epoch: env.epoch, RunID: first.RunID,
		Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatalf("finish seed run: %v", err)
	}
	ageQueuedWork(t, env.pool, env.contextKey, 15*time.Minute)

	beforeWaiting, err := env.service.ListWaitingContexts(t.Context())
	if err != nil || !slices.Contains(beforeWaiting, env.contextKey) {
		t.Fatalf("expected orphaned steer context in ListWaitingContexts before settlement: %v err=%v", beforeWaiting, err)
	}

	settled, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:     env.contextKey,
		Epoch:          env.epoch,
		MinWaitMs:      600_000,
		Error:          "runtime unavailable",
		Failure:        testUnavailableFailureJSON,
		SuspendIfEmpty: true,
	})
	if err != nil {
		t.Fatalf("FailUnavailableWaiting orphaned steer: %v", err)
	}
	if settled.SkippedRunning || settled.SettledSteerCount != 1 || len(settled.FailedRunIDs) != 1 ||
		settled.RemainingWaitingCount != 0 || !settled.Suspended {
		t.Fatalf("unexpected orphaned steer settlement: %+v", settled)
	}

	// Verify the failed steer Run recorded a Room status event, non-NULL visibility_kind,
	// and Room event projection, and cleared ListWaitingContexts.
	var statusEventCount int
	if err := env.pool.QueryRow(t.Context(), `
		SELECT count(*) FROM agent_runtime_status_events
		WHERE local_run_id=$1 AND event_type='status.changed' AND payload->>'status'='stopped'`,
		settled.FailedRunIDs[0]).Scan(&statusEventCount); err != nil {
		t.Fatal(err)
	}
	if statusEventCount != 1 {
		t.Fatalf("expected 1 stopped status event for failed steer Run %s, got %d", settled.FailedRunIDs[0], statusEventCount)
	}
	var visibilityKind, statusRoomID string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT coalesce(visibility_kind, ''), coalesce(status_room_id, '')
		FROM agent_local_runs
		WHERE run_id=$1`, settled.FailedRunIDs[0]).Scan(&visibilityKind, &statusRoomID); err != nil {
		t.Fatal(err)
	}
	if visibilityKind != "starting" || statusRoomID != testRuntimeInboxRoom {
		t.Fatalf("expected steer-converted Run %s visibility_kind=starting status_room_id=%s, got visibility_kind=%q status_room_id=%q",
			settled.FailedRunIDs[0], testRuntimeInboxRoom, visibilityKind, statusRoomID)
	}
	var projectedVisibilityKind string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT coalesce(payload->'run'->>'visibility_kind', '')
		FROM room_events
		WHERE room_id=$1 AND event_type='agent_run.status_changed' AND resource_id=$2
		ORDER BY room_seq DESC LIMIT 1`, testRuntimeInboxRoom, settled.FailedRunIDs[0]).Scan(&projectedVisibilityKind); err != nil {
		t.Fatal(err)
	}
	if projectedVisibilityKind != "starting" {
		t.Fatalf("expected room_events projection visibility_kind=starting for steer Run %s, got %q",
			settled.FailedRunIDs[0], projectedVisibilityKind)
	}

	afterWaiting, err := env.service.ListWaitingContexts(t.Context())
	if err != nil {
		t.Fatalf("ListWaitingContexts after settlement: %v", err)
	}
	if slices.Contains(afterWaiting, env.contextKey) {
		t.Fatalf("context %s still in ListWaitingContexts after steer settlement: %v", env.contextKey, afterWaiting)
	}

	// Fresh steer (created_at > cutoff) must be preserved and reported via next_eligible_at,
	// while an aged non-inbox runtime_response steer is settled as discarded.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,status,selection_result,steer_group_id,created_at)
		VALUES
			($1,'orphan-runtime-resp','{"messageId":"orphan-runtime-resp"}'::jsonb,sha256('a'::bytea),'internal','steering','{"selected":"runtime_response"}'::jsonb,'steer-old-resp',clock_timestamp()-interval '15 minutes'),
			($1,'fresh-inbox-steer','{"messageId":"fresh-inbox-steer"}'::jsonb,sha256('b'::bytea),'inbox','steering','{"selected":"trusted_inbox_notification"}'::jsonb,'steer-fresh-inbox',clock_timestamp())
	`, env.contextKey); err != nil {
		t.Fatalf("seed mixed steers: %v", err)
	}
	mixed, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:     env.contextKey,
		Epoch:          env.epoch,
		MinWaitMs:      600_000,
		Error:          "runtime unavailable",
		Failure:        testUnavailableFailureJSON,
		SuspendIfEmpty: true,
	})
	if err != nil {
		t.Fatalf("FailUnavailableWaiting mixed steers: %v", err)
	}
	if mixed.SettledSteerCount != 1 || len(mixed.FailedRunIDs) != 0 || mixed.RemainingWaitingCount != 1 || mixed.Suspended || mixed.NextEligibleAt == nil || mixed.RetryAfterMs == nil || *mixed.RetryAfterMs <= 0 || *mixed.RetryAfterMs > 600_000 {
		t.Fatalf("expected old non-inbox steer settled and fresh steer preserved with server retry_after_ms: %+v", mixed)
	}
}

func TestFailUnavailableWaitingMaxInputSequenceLockCoalesceAndReplay(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	useAllActionableRuntimeAgent(t, env)

	// 1) Enqueue message A and capture authoritative max_input_sequence from service.
	runA := queueRuntimeInboxMessage(t, env, "seq-lock-msg-a", "1", "msg A", true)
	seqA, err := env.service.MaxWaitingInputSequence(t.Context(), env.contextKey)
	if err != nil || seqA <= 0 {
		t.Fatalf("MaxWaitingInputSequence(A): seq=%d err=%v", seqA, err)
	}

	// Start a concurrent transaction that coalesces message B into Run A (seqB > seqA)
	// and holds its row lock for 30ms while FailUnavailableWaiting(min_wait_ms=0, max_input_sequence=seqA) runs.
	tx, err := env.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err := tx.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments)
		VALUES('seq-lock-msg-b','tenant_acme',$1,'actor_acme_alice','msg B','[{"type":"text","content":"msg B"}]'::jsonb)
	`, testRuntimeInboxRoom); err != nil {
		t.Fatalf("tx insert msg B: %v", err)
	}
	if _, err := tx.Exec(t.Context(), `
		SELECT queue_agent_inbox_notification($1,$2,'tenant_acme','seq-lock-msg-b',2,true)
	`, env.contextKey, "room:"+testRuntimeInboxRoom); err != nil {
		t.Fatalf("tx coalesce msg B: %v", err)
	}

	type callOutcome struct {
		res agentruntimestate.FailUnavailableWaitingResult
		err error
	}
	doneCh := make(chan callOutcome, 1)
	go func() {
		res, callErr := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
			ContextKey:       env.contextKey,
			Epoch:            env.epoch,
			MinWaitMs:        0,
			Error:            "Runtime authentication required",
			Failure:          json.RawMessage(`{"code":"authentication_required","runtime_type":"antigravity"}`),
			SuspendIfEmpty:   true,
			MaxInputSequence: &seqA,
		})
		doneCh <- callOutcome{res: res, err: callErr}
	}()

	time.Sleep(30 * time.Millisecond)
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatalf("commit msg B tx: %v", err)
	}
	outcome := <-doneCh
	if outcome.err != nil {
		t.Fatalf("FailUnavailableWaiting after lock wait: %v", outcome.err)
	}
	if len(outcome.res.FailedRunIDs) != 0 || outcome.res.RemainingWaitingCount != 1 || outcome.res.Suspended {
		t.Fatalf("coalesced fresh message B must protect Run A+B under max_input_sequence=%d: %+v", seqA, outcome.res)
	}

	// Verify Run A+B is still queued and zero stopped events were written.
	var statusAfterLock string
	if err := env.pool.QueryRow(t.Context(), `SELECT status FROM agent_local_runs WHERE run_id=$1`, runA.RunID).Scan(&statusAfterLock); err != nil {
		t.Fatal(err)
	}
	if statusAfterLock != "queued" {
		t.Fatalf("expected Run A+B to stay queued after lock wait, got %q", statusAfterLock)
	}
	var stoppedCount int
	if err := env.pool.QueryRow(t.Context(), `
		SELECT count(*) FROM agent_runtime_status_events
		WHERE local_run_id=$1 AND event_type='status.changed' AND payload->>'status'='stopped'`, runA.RunID).Scan(&stoppedCount); err != nil {
		t.Fatal(err)
	}
	if stoppedCount != 0 {
		t.Fatalf("expected 0 stopped events for protected coalesced Run, got %d", stoppedCount)
	}

	// 2) Capture updated boundary seqAB, commit failure of Run A+B, enqueue fresh Run C after 20ms,
	//    and replay the EXACT same request (min_wait_ms=0, max_input_sequence=seqAB).
	seqAB, err := env.service.MaxWaitingInputSequence(t.Context(), env.contextKey)
	if err != nil || seqAB <= seqA {
		t.Fatalf("MaxWaitingInputSequence(AB): seqAB=%d seqA=%d err=%v", seqAB, seqA, err)
	}
	firstCommit, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:       env.contextKey,
		Epoch:            env.epoch,
		MinWaitMs:        0,
		Error:            "Runtime authentication required",
		Failure:          json.RawMessage(`{"code":"authentication_required","runtime_type":"antigravity"}`),
		SuspendIfEmpty:   false,
		MaxInputSequence: &seqAB,
	})
	if err != nil {
		t.Fatalf("commit Run A+B failure: %v", err)
	}
	if len(firstCommit.FailedRunIDs) != 1 || firstCommit.FailedRunIDs[0] != runA.RunID {
		t.Fatalf("expected Run A+B failed, got %+v", firstCommit)
	}

	// Fresh Run C arrives after A+B was committed; replay the exact same request 20ms later.
	runC := queueRuntimeInboxMessage(t, env, "seq-replay-msg-c", "3", "msg C", true)
	time.Sleep(20 * time.Millisecond)
	replayed, err := env.service.FailUnavailableWaiting(t.Context(), agentruntimestate.FailUnavailableWaitingInput{
		ContextKey:       env.contextKey,
		Epoch:            env.epoch,
		MinWaitMs:        0,
		Error:            "Runtime authentication required",
		Failure:          json.RawMessage(`{"code":"authentication_required","runtime_type":"antigravity"}`),
		SuspendIfEmpty:   true,
		MaxInputSequence: &seqAB,
	})
	if err != nil {
		t.Fatalf("replay FailUnavailableWaiting: %v", err)
	}
	if len(replayed.FailedRunIDs) != 0 || replayed.RemainingWaitingCount != 1 || replayed.Suspended {
		t.Fatalf("replayed request must NEVER kill fresher Run C: %+v", replayed)
	}
	var statusC string
	if err := env.pool.QueryRow(t.Context(), `SELECT status FROM agent_local_runs WHERE run_id=$1`, runC.RunID).Scan(&statusC); err != nil {
		t.Fatal(err)
	}
	if statusC != "queued" {
		t.Fatalf("expected Run C to stay queued on replay, got %q", statusC)
	}
	var stoppedCountA, stoppedCountC int
	if err := env.pool.QueryRow(t.Context(), `
		SELECT count(*) FROM agent_runtime_status_events
		WHERE local_run_id=$1 AND event_type='status.changed' AND payload->>'status'='stopped'`, runA.RunID).Scan(&stoppedCountA); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `
		SELECT count(*) FROM agent_runtime_status_events
		WHERE local_run_id=$1 AND event_type='status.changed' AND payload->>'status'='stopped'`, runC.RunID).Scan(&stoppedCountC); err != nil {
		t.Fatal(err)
	}
	if stoppedCountA != 1 || stoppedCountC != 0 {
		t.Fatalf("expected stopped counts A=1 C=0 on replay, got A=%d C=%d", stoppedCountA, stoppedCountC)
	}
}

func TestSetContextResidencyOnlyIfNoWaitingWorkGuardAndHTTPEndpoints(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	t.Cleanup(pool.Close)
	seedReadyFixtureComputers(t, pool)
	application, err := newTestApp(context.Background(), config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
		c.ArtifactStorageRoot = t.TempDir()
		c.ArtifactMaxBytes = 1 << 20
	}), skipping(app.SkillInstall), skipping(app.SkillPackageProbe),
		skipping(app.RoomDocumentJobs), skipping(app.AgentCredentialSweep), skipping(app.PersonalWikiJobs))
	if err != nil {
		t.Fatalf("start TeamHub app: %v", err)
	}
	t.Cleanup(application.Close)

	handler := application.Handler()
	insertRuntimeRoomMembership(t, pool, "atomic-residency-room")
	status, body := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/contexts", teamHubInternalToken, map[string]any{
		"target_residency": "active",
		"ref":              map[string]any{"kind": "meta", "agent_id": testRuntimeAgentID, "room_id": "atomic-residency-room"},
	})
	if status != http.StatusOK {
		t.Fatalf("ensure context status=%d body=%s", status, body)
	}
	var ensured teamhubinternal.EnsureAgentExecutionContextResult
	decode(t, body, &ensured)
	contextKey := ensured.Context.ContextKey
	revBefore := ensured.Context.StateRevision

	const epoch = "atomic-http-epoch"
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/epochs", teamHubInternalToken, map[string]any{
		"epoch": epoch,
	})
	if status != http.StatusOK {
		t.Fatalf("start epoch status=%d body=%s", status, body)
	}

	// Queue an ordinary Inbox message directly (does NOT advance context.state_revision).
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments)
		VALUES('atomic-inbox-msg','tenant_acme','atomic-residency-room','actor_acme_alice','ping','[{"type":"text","content":"ping"}]'::jsonb)
	`); err != nil {
		t.Fatalf("insert inbox message: %v", err)
	}
	if _, err := pool.Exec(t.Context(), `
		SELECT queue_agent_inbox_notification($1,'room:atomic-residency-room','tenant_acme','atomic-inbox-msg',1,true)
	`, contextKey); err != nil {
		t.Fatalf("queue inbox message: %v", err)
	}

	// Verify GET /v0/agent-runtime/work-state exposes authoritative max_input_sequence.
	status, body = agentRuntimeStateRequest(t, handler, http.MethodGet, "/v0/agent-runtime/work-state?context_key="+url.QueryEscape(contextKey), teamHubInternalToken, nil)
	if status != http.StatusOK {
		t.Fatalf("get work-state status=%d body=%s", status, body)
	}
	var workState teamhubinternal.AgentRuntimeWorkState
	decode(t, body, &workState)
	if !workState.HasPendingWork || workState.MaxInputSequence == nil || parsePositiveInt64(t, *workState.MaxInputSequence) <= 0 {
		t.Fatalf("expected positive max_input_sequence in work-state, got %+v", workState)
	}

	// Verify strict HTTP 400 validation for omitted / null / negative required fields (P2-3)
	// while preserving valid zero/false values and leaving the queued Run untouched.
	invalidPayloads := []map[string]any{
		{ // missing min_wait_ms
			"context_key":      contextKey,
			"epoch":            epoch,
			"error":            "unavailable",
			"failure":          testUnavailableFailureJSON,
			"suspend_if_empty": true,
		},
		{ // null min_wait_ms
			"context_key":      contextKey,
			"epoch":            epoch,
			"min_wait_ms":      nil,
			"error":            "unavailable",
			"failure":          testUnavailableFailureJSON,
			"suspend_if_empty": true,
		},
		{ // negative min_wait_ms
			"context_key":      contextKey,
			"epoch":            epoch,
			"min_wait_ms":      -1,
			"error":            "unavailable",
			"failure":          testUnavailableFailureJSON,
			"suspend_if_empty": true,
		},
		{ // missing suspend_if_empty
			"context_key": contextKey,
			"epoch":       epoch,
			"min_wait_ms": 600_000,
			"error":       "unavailable",
			"failure":     testUnavailableFailureJSON,
		},
		{ // null suspend_if_empty
			"context_key":      contextKey,
			"epoch":            epoch,
			"min_wait_ms":      600_000,
			"error":            "unavailable",
			"failure":          testUnavailableFailureJSON,
			"suspend_if_empty": nil,
		},
		{ // null failure
			"context_key":      contextKey,
			"epoch":            epoch,
			"min_wait_ms":      600_000,
			"error":            "unavailable",
			"failure":          nil,
			"suspend_if_empty": true,
		},
		{ // null max_input_sequence
			"context_key":        contextKey,
			"epoch":              epoch,
			"min_wait_ms":        0,
			"error":              "unavailable",
			"failure":            testUnavailableFailureJSON,
			"suspend_if_empty":   false,
			"max_input_sequence": nil,
		},
	}
	for idx, payload := range invalidPayloads {
		badStatus, badBody := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/contexts/fail-unavailable-waiting", teamHubInternalToken, payload)
		assertAgentRuntimeHTTPError(t, badStatus, badBody, http.StatusBadRequest, "INVALID_REQUEST")
		_ = idx
	}

	// Verify fresh queued Run returns server-computed retry_after_ms via HTTP (P2-8).
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/contexts/fail-unavailable-waiting", teamHubInternalToken, map[string]any{
		"context_key":      contextKey,
		"epoch":            epoch,
		"min_wait_ms":      600_000,
		"error":            "Local Computer runtime antigravity remained unavailable",
		"failure":          testUnavailableFailureJSON,
		"suspend_if_empty": false,
	})
	if status != http.StatusOK {
		t.Fatalf("fail-unavailable-waiting fresh HTTP status=%d body=%s", status, body)
	}
	var freshResp teamhubinternal.FailUnavailableWaitingAgentContextWorkResult
	decode(t, body, &freshResp)
	if len(freshResp.FailedRunIds) != 0 || freshResp.RemainingWaitingCount != 1 || freshResp.Suspended || freshResp.RetryAfterMs == nil || *freshResp.RetryAfterMs <= 0 || *freshResp.RetryAfterMs > 600_000 {
		t.Fatalf("expected fresh Run preserved with server retry_after_ms in (0, 600000], got %+v", freshResp)
	}

	// Guarded suspend with matching expected_revision MUST be rejected atomically with 409 CONTEXT_HAS_WAITING_WORK.
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/contexts/residency", teamHubInternalToken, map[string]any{
		"context_key":             contextKey,
		"expected_revision":       revBefore,
		"target_residency":        "suspended",
		"only_if_no_waiting_work": true,
	})
	assertAgentRuntimeHTTPError(t, status, body, http.StatusConflict, "CONTEXT_HAS_WAITING_WORK")

	// Also prove serialization against an uncommitted concurrent place_agent_inbox_input transaction!
	svc := agentruntimestate.New(pool)
	// First settle the queued inbox message via the new HTTP endpoint.
	ageQueuedWork(t, pool, contextKey, 15*time.Minute)
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/contexts/fail-unavailable-waiting", teamHubInternalToken, map[string]any{
		"context_key":      contextKey,
		"epoch":            epoch,
		"min_wait_ms":      600_000,
		"error":            "Local Computer runtime antigravity remained unavailable",
		"failure":          testUnavailableFailureJSON,
		"suspend_if_empty": true,
	})
	if status != http.StatusOK {
		t.Fatalf("fail-unavailable-waiting HTTP status=%d body=%s", status, body)
	}
	var settledResp teamhubinternal.FailUnavailableWaitingAgentContextWorkResult
	decode(t, body, &settledResp)
	if !settledResp.Suspended || settledResp.RemainingWaitingCount != 0 || len(settledResp.FailedRunIds) != 1 || settledResp.Context == nil {
		t.Fatalf("unexpected HTTP fail-unavailable-waiting result: %+v", settledResp)
	}

	// Activate again, then start an uncommitted tx inserting an inbox message and race guarded suspend against it.
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/contexts/residency", teamHubInternalToken, map[string]any{
		"context_key":       contextKey,
		"expected_revision": settledResp.Context.StateRevision,
		"target_residency":  "active",
	})
	if status != http.StatusOK {
		t.Fatalf("reactivate context status=%d body=%s", status, body)
	}
	var activeCtx teamhubinternal.AgentExecutionContext
	decode(t, body, &activeCtx)

	tx, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err := tx.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments)
		VALUES('atomic-race-msg','tenant_acme','atomic-residency-room','actor_acme_alice','race','[{"type":"text","content":"race"}]'::jsonb)
	`); err != nil {
		t.Fatalf("tx insert inbox message: %v", err)
	}
	if _, err := tx.Exec(t.Context(), `
		SELECT queue_agent_inbox_notification($1,'room:atomic-residency-room','tenant_acme','atomic-race-msg',2,true)
	`, contextKey); err != nil {
		t.Fatalf("tx queue inbox message: %v", err)
	}

	errCh := make(chan error, 1)
	go func() {
		_, callErr := svc.SetContextResidency(t.Context(), agentruntimestate.SetContextResidencyInput{
			ContextKey:          contextKey,
			ExpectedRevision:    parsePositiveInt64(t, activeCtx.StateRevision),
			TargetResidency:     "suspended",
			OnlyIfNoWaitingWork: true,
		})
		errCh <- callErr
	}()

	// Give SetContextResidency a moment to block on FOR UPDATE waiting on tx's FOR KEY SHARE.
	select {
	case earlyErr := <-errCh:
		t.Fatalf("SetContextResidency returned before concurrent inbox tx committed: %v", earlyErr)
	case <-time.After(100 * time.Millisecond):
	}
	if err := tx.Commit(t.Context()); err != nil {
		t.Fatalf("commit concurrent inbox tx: %v", err)
	}
	raceErr := <-errCh
	if !errors.Is(raceErr, agentruntimestate.ErrContextHasWaitingWork) {
		t.Fatalf("guarded suspend after concurrent inbox commit err=%v, want ErrContextHasWaitingWork", raceErr)
	}
}

func ageQueuedWork(t *testing.T, pool *pgxpool.Pool, contextKey string, age time.Duration) {
	t.Helper()
	secs := int64(age.Seconds())
	if _, err := pool.Exec(t.Context(), `
		UPDATE agent_local_runs
		SET created_at=clock_timestamp()-make_interval(secs => $2::double precision)
		WHERE context_key=$1 AND status='queued'`, contextKey, secs); err != nil {
		t.Fatalf("age queued runs: %v", err)
	}
	if _, err := pool.Exec(t.Context(), `
		UPDATE agent_runtime_inputs
		SET created_at=clock_timestamp()-make_interval(secs => $2::double precision)
		WHERE context_key=$1`, contextKey, secs); err != nil {
		t.Fatalf("age runtime inputs: %v", err)
	}
}

func parsePositiveInt64(t *testing.T, raw string) int64 {
	t.Helper()
	var n int64
	if _, err := fmt.Sscan(raw, &n); err != nil || n <= 0 {
		t.Fatalf("invalid positive int64 %q: %v", raw, err)
	}
	return n
}
