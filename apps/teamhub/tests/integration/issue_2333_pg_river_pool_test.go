package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

// TestEnqueueDocumentTextSyncConcurrentSerializableZero40001 proves that
// concurrent Serializable and RepeatableRead transactions invoking
// enqueue_document_text_sync (both for distinct documents and on synchronized
// snapshots targeting the exact same brand-new document) hit zero PostgreSQL
// 40001 serialization failures, deduplicate unattempted jobs via
// river_job_document_text_sync_pending_idx, and never break River's
// retry/snooze transitions on previously attempted rows.
func TestEnqueueDocumentTextSyncConcurrentSerializableZero40001(t *testing.T) {
	allowParallelIntegrationTest(t)

	const workers = 16

	databaseURL := newIntegrationDatabase(t)
	poolCfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse database url: %v", err)
	}
	poolCfg.MaxConns = workers + 8
	pool, err := pgxpool.NewWithConfig(t.Context(), poolCfg)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	defer pool.Close()

	// Pre-seed background river_job rows (available + completed) so the table
	// has realistic index pages before the concurrent bursts.
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO public.river_job (kind, queue, state, args, max_attempts, finalized_at)
		SELECT 'document_text.sync', 'indexing', 'completed', jsonb_build_object('document_id', 'doc_seed_done_' || g), 6, now() - interval '1 hour'
		FROM generate_series(1, 200) g;
		INSERT INTO public.river_job (kind, queue, state, args, max_attempts)
		SELECT 'document_text.sync', 'indexing', 'available', jsonb_build_object('document_id', 'doc_seed_avail_' || g), 6
		FROM generate_series(1, 20) g;
	`); err != nil {
		t.Fatalf("seed river_job rows: %v", err)
	}

	// Case 1: 16 concurrent SERIALIZABLE transactions on distinct documents.
	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			tx, beginErr := pool.BeginTx(t.Context(), pgx.TxOptions{IsoLevel: pgx.Serializable})
			if beginErr != nil {
				errs <- fmt.Errorf("worker %d begin: %w", idx, beginErr)
				return
			}
			defer func() { _ = tx.Rollback(context.Background()) }()

			docID := fmt.Sprintf("doc_serializable_%02d", idx)
			if _, execErr := tx.Exec(t.Context(), `SELECT public.enqueue_document_text_sync($1)`, docID); execErr != nil {
				errs <- fmt.Errorf("worker %d enqueue %s: %w", idx, docID, execErr)
				return
			}
			// Second call in the same transaction must be absorbed via unique_violation handler.
			if _, execErr := tx.Exec(t.Context(), `SELECT public.enqueue_document_text_sync($1)`, docID); execErr != nil {
				errs <- fmt.Errorf("worker %d duplicate enqueue %s: %w", idx, docID, execErr)
				return
			}
			if commitErr := tx.Commit(t.Context()); commitErr != nil {
				errs <- fmt.Errorf("worker %d commit %s: %w", idx, docID, commitErr)
				return
			}
		}(i)
	}
	close(start)
	wg.Wait()
	close(errs)

	for err := range errs {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "40001" {
			t.Fatalf("unexpected 40001 serialization conflict in distinct-doc enqueue_document_text_sync: %v", err)
		}
		t.Fatalf("concurrent Serializable distinct-doc enqueue failed: %v", err)
	}

	var insertedCount int
	if err := pool.QueryRow(t.Context(), `
		SELECT count(*) FROM public.river_job
		WHERE kind = 'document_text.sync'
		  AND state = 'available'
		  AND args->>'document_id' LIKE 'doc_serializable_%'
	`).Scan(&insertedCount); err != nil {
		t.Fatalf("count inserted jobs: %v", err)
	}
	if insertedCount != workers {
		t.Fatalf("inserted document_text.sync jobs = %d, want %d", insertedCount, workers)
	}

	// Case 2 & 3: 16 synchronized snapshots targeting the EXACT SAME brand-new
	// document_id under both REPEATABLE READ and SERIALIZABLE isolation.
	for _, tc := range []struct {
		name  string
		level pgx.TxIsoLevel
		docID string
	}{
		{name: "repeatable_read_same_new_doc", level: pgx.RepeatableRead, docID: "doc_sync_same_rr"},
		{name: "serializable_same_new_doc", level: pgx.Serializable, docID: "doc_sync_same_ser"},
	} {
		var snapWG sync.WaitGroup
		snapWG.Add(workers)
		goAll := make(chan struct{})
		caseErrs := make(chan error, workers)
		var runWG sync.WaitGroup

		for i := range workers {
			runWG.Add(1)
			go func(idx int) {
				defer runWG.Done()
				tx, beginErr := pool.BeginTx(t.Context(), pgx.TxOptions{IsoLevel: tc.level})
				if beginErr != nil {
					snapWG.Done()
					caseErrs <- fmt.Errorf("%s worker %d begin: %w", tc.name, idx, beginErr)
					return
				}
				defer func() { _ = tx.Rollback(context.Background()) }()

				// Force PostgreSQL to establish the transaction snapshot before
				// any worker inserts the shared brand-new document_id.
				var one int
				if scanErr := tx.QueryRow(t.Context(), `SELECT 1`).Scan(&one); scanErr != nil {
					snapWG.Done()
					caseErrs <- fmt.Errorf("%s worker %d snapshot: %w", tc.name, idx, scanErr)
					return
				}
				snapWG.Done()
				<-goAll

				if _, execErr := tx.Exec(t.Context(), `SELECT public.enqueue_document_text_sync($1)`, tc.docID); execErr != nil {
					caseErrs <- fmt.Errorf("%s worker %d enqueue: %w", tc.name, idx, execErr)
					return
				}
				if commitErr := tx.Commit(t.Context()); commitErr != nil {
					caseErrs <- fmt.Errorf("%s worker %d commit: %w", tc.name, idx, commitErr)
					return
				}
			}(i)
		}
		snapWG.Wait()
		close(goAll)
		runWG.Wait()
		close(caseErrs)

		for cErr := range caseErrs {
			var pgErr *pgconn.PgError
			if errors.As(cErr, &pgErr) && pgErr.Code == "40001" {
				t.Fatalf("%s hit unexpected 40001 serialization failure: %v", tc.name, cErr)
			}
			t.Fatalf("%s failed: %v", tc.name, cErr)
		}

		var sameDocRows int
		if err := pool.QueryRow(t.Context(), `
			SELECT count(*) FROM public.river_job
			WHERE kind = 'document_text.sync'
			  AND state = 'available'
			  AND attempted_at IS NULL
			  AND args->>'document_id' = $1
		`, tc.docID).Scan(&sameDocRows); err != nil {
			t.Fatalf("%s count rows: %v", tc.name, err)
		}
		if sameDocRows != 1 {
			t.Fatalf("%s pending jobs = %d, want 1", tc.name, sameDocRows)
		}
	}

	// Prove River's retryable->available and running->scheduled transitions on
	// an already-attempted job never collide (23505) with a newly queued
	// unattempted job for the same document_id.
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO public.river_job (kind, queue, state, args, max_attempts, attempt, attempted_at, scheduled_at)
		VALUES ('document_text.sync', 'indexing', 'retryable', '{"document_id":"doc_serializable_00"}'::jsonb, 6, 1, now() - interval '1 minute', now());
		UPDATE public.river_job
		SET state = 'available'
		WHERE kind = 'document_text.sync'
		  AND state = 'retryable'
		  AND args->>'document_id' = 'doc_serializable_00';
		UPDATE public.river_job
		SET state = 'scheduled', scheduled_at = now() + interval '10 minutes'
		WHERE kind = 'document_text.sync'
		  AND attempted_at IS NOT NULL
		  AND args->>'document_id' = 'doc_serializable_00';
	`); err != nil {
		t.Fatalf("River state transition on attempted row collided with partial unique index: %v", err)
	}
}

type sqlOrderTracer struct {
	mu      sync.Mutex
	queries []string
}

func (tr *sqlOrderTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	tr.mu.Lock()
	tr.queries = append(tr.queries, data.SQL)
	tr.mu.Unlock()
	return ctx
}

func (tr *sqlOrderTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (tr *sqlOrderTracer) reset() {
	tr.mu.Lock()
	tr.queries = nil
	tr.mu.Unlock()
}

func (tr *sqlOrderTracer) snapshot() []string {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	out := make([]string, len(tr.queries))
	copy(out, tr.queries)
	return out
}

// TestPresentationEventsOfferSkipsPreLockGetAgentRunStatus verifies on real
// PostgreSQL 17 that POST /v0/agent-runtime/presentation-events/offer resolves
// status_room_id via GetAgentRunStatusRoomID before taking LockAgentRunStatusRoom
// (never executing a redundant full GetAgentRunStatus pre-lock) while preserving
// exact idempotency replay and conflict semantics.
func TestPresentationEventsOfferSkipsPreLockGetAgentRunStatus(t *testing.T) {
	allowParallelIntegrationTest(t)

	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatalf("open database: %v", err)
	}
	defer pool.Close()
	seedReadyFixtureComputers(t, pool)

	tracer := &sqlOrderTracer{}
	application, err := newTestApp(context.Background(), config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
		c.ArtifactStorageRoot = t.TempDir()
		c.ArtifactMaxBytes = 1 << 20
	}), withQueryTracer(tracer),
		skipping(app.JobQueue), skipping(app.SkillInstall), skipping(app.SkillPackageProbe),
		skipping(app.RoomDocumentJobs), skipping(app.AgentCredentialSweep), skipping(app.PersonalWikiJobs))
	if err != nil {
		t.Fatalf("start TeamHub: %v", err)
	}
	t.Cleanup(application.Close)

	handler := application.Handler()
	const roomID = "http-offer-2333-room"
	insertRuntimeRoomMembership(t, pool, roomID)

	status, body := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/contexts", teamHubInternalToken, map[string]any{
		"target_residency": "active",
		"ref":              map[string]any{"kind": "meta", "agent_id": testRuntimeAgentID, "room_id": roomID},
	})
	if status != http.StatusOK {
		t.Fatalf("ensure context status=%d body=%s", status, body)
	}
	var ensured struct {
		Context struct {
			ContextKey string `json:"context_key"`
		} `json:"context"`
	}
	decode(t, body, &ensured)
	contextKey := ensured.Context.ContextKey

	const epoch = "epoch-offer-2333-1"
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/epochs", teamHubInternalToken, map[string]any{
		"epoch": epoch,
	})
	if status != http.StatusOK {
		t.Fatalf("register epoch status=%d body=%s", status, body)
	}

	const msgID = "message_offer_2333_1"
	insertRuntimeStatusMessageFixture(t, pool, roomID, msgID, "Verify pre-lock offer query plan")
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/trusted-turns", teamHubInternalToken, map[string]any{
		"context_key": contextKey,
		"epoch":       epoch,
		"inputs": []map[string]any{{
			"input_id":          "input-offer-2333-1",
			"source_kind":       "trusted_turn",
			"source_inbox_id":   "room:" + roomID,
			"source_message_id": msgID,
			"payload": map[string]any{
				"messageId":      "input-offer-2333-1",
				"body":           "Verify pre-lock offer query plan",
				"sourceInboxIds": []string{"room:" + roomID},
			},
		}},
	})
	if status != http.StatusOK {
		t.Fatalf("submit trusted turn status=%d body=%s", status, body)
	}
	var submitted struct {
		RunID string `json:"run_id"`
	}
	decode(t, body, &submitted)
	runID := submitted.RunID
	if runID == "" {
		t.Fatalf("expected non-empty run_id, body=%s", body)
	}

	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/runs/claim", teamHubInternalToken, map[string]any{
		"context_key": contextKey,
		"epoch":       epoch,
		"claim_id":    "http-claim-offer-2333-1",
	})
	if status != http.StatusOK {
		t.Fatalf("claim run status=%d body=%s", status, body)
	}

	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/statuses/open", teamHubInternalToken, map[string]any{
		"context_key":        contextKey,
		"epoch":              epoch,
		"local_run_id":       runID,
		"initial_source_ids": []string{"room:" + roomID},
	})
	if status != http.StatusOK {
		t.Fatalf("open status status=%d body=%s", status, body)
	}

	offerBody := map[string]any{
		"local_run_id": runID,
		"events": []map[string]any{{
			"command_id": "cmd-offer-2333-01",
			"event": map[string]any{
				"type":        "activity.started",
				"activity_id": "act-offer-2333-1",
				"kind":        "tool",
				"title":       "Check presentation offer path",
			},
		}},
	}

	tracer.reset()
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost,
		"/v0/agent-runtime/presentation-events/offer", teamHubInternalToken, offerBody)
	if status != http.StatusOK {
		t.Fatalf("offer presentation event status=%d body=%s", status, body)
	}
	var offerResp struct {
		Accepted     bool   `json:"accepted"`
		EventOrdinal string `json:"event_ordinal"`
	}
	if err := json.Unmarshal(body, &offerResp); err != nil || !offerResp.Accepted || offerResp.EventOrdinal == "" {
		t.Fatalf("unexpected offer response=%s err=%v", body, err)
	}

	queries := tracer.snapshot()
	roomIDIdx, lockIdx, firstStatusIdx, preLockStatusCount := -1, -1, -1, 0
	for idx, q := range queries {
		if roomIDIdx < 0 && strings.Contains(q, "-- name: GetAgentRunStatusRoomID ") {
			roomIDIdx = idx
		}
		if lockIdx < 0 && strings.Contains(q, "-- name: LockAgentRunStatusRoom ") {
			lockIdx = idx
		}
		if strings.Contains(q, "-- name: GetAgentRunStatus ") {
			if firstStatusIdx < 0 {
				firstStatusIdx = idx
			}
			if lockIdx < 0 {
				preLockStatusCount++
			}
		}
	}
	if roomIDIdx < 0 || lockIdx < 0 || firstStatusIdx < 0 {
		t.Fatalf("expected GetAgentRunStatusRoomID, LockAgentRunStatusRoom, and GetAgentRunStatus in trace; got indices roomID=%d lock=%d status=%d",
			roomIDIdx, lockIdx, firstStatusIdx)
	}
	if preLockStatusCount != 0 || !(roomIDIdx < lockIdx && lockIdx < firstStatusIdx) {
		t.Fatalf("expected 0 pre-lock GetAgentRunStatus queries and order GetAgentRunStatusRoomID (%d) < LockAgentRunStatusRoom (%d) < GetAgentRunStatus (%d); preLockCount=%d",
			roomIDIdx, lockIdx, firstStatusIdx, preLockStatusCount)
	}

	// Exact idempotent replay returns the same ordinal.
	status, replayBody := agentRuntimeStateRequest(t, handler, http.MethodPost,
		"/v0/agent-runtime/presentation-events/offer", teamHubInternalToken, offerBody)
	if status != http.StatusOK {
		t.Fatalf("idempotent replay status=%d body=%s", status, replayBody)
	}
	var replayResp struct {
		Accepted     bool   `json:"accepted"`
		EventOrdinal string `json:"event_ordinal"`
	}
	if err := json.Unmarshal(replayBody, &replayResp); err != nil || !replayResp.Accepted || replayResp.EventOrdinal != offerResp.EventOrdinal {
		t.Fatalf("unexpected replay response=%s want ordinal=%s err=%v", replayBody, offerResp.EventOrdinal, err)
	}

	// Conflicting payload for the same command_id must return 409 conflict.
	conflictBody := map[string]any{
		"local_run_id": runID,
		"events": []map[string]any{{
			"command_id": "cmd-offer-2333-01",
			"event": map[string]any{
				"type":        "activity.started",
				"activity_id": "act-offer-2333-1",
				"kind":        "tool",
				"title":       "Conflicting title payload",
			},
		}},
	}
	status, conflictResp := agentRuntimeStateRequest(t, handler, http.MethodPost,
		"/v0/agent-runtime/presentation-events/offer", teamHubInternalToken, conflictBody)
	if status != http.StatusConflict {
		t.Fatalf("conflicting replay status=%d want 409 body=%s", status, conflictResp)
	}
}
