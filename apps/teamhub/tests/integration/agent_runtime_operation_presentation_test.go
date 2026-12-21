package integration_test

import (
	"context"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

func TestAgentRuntimeOperationAndPresentationLockOrder(t *testing.T) {
	allowParallelIntegrationTest(t)
	for _, first := range []string{"operations", "offer"} {
		t.Run(first, func(t *testing.T) {
			env, _ := newAgentRunEnv(t, "")
			ctx := t.Context()
			const room = "room_compaction"
			insertRuntimeStatusAuthorityFixture(t, env.pool, room, "message_compaction")
			runtime := useRuntimeRoomContext(t, runtimeStateTestEnv{
				pool: env.pool, service: agentruntimestate.New(env.pool), epoch: testRuntimeEpoch,
			}, room)
			startRuntimeEpoch(t, runtime.service, runtime.epoch)
			input := runtimeInput("input-compaction", "trusted_turn", "room:"+room, "compact")
			input.SourceMessageID = "message_compaction"
			submitted, err := runtime.service.SubmitTrustedTurn(ctx, agentruntimestate.SubmitTrustedTurnInput{
				ContextKey: runtime.contextKey, Epoch: runtime.epoch, Inputs: []agentruntimestate.RuntimeInput{input},
			})
			if err != nil {
				t.Fatal(err)
			}
			run := submitted.RunID
			claimed, err := runtime.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
				ContextKey: runtime.contextKey, Epoch: runtime.epoch, ClaimID: "claim-compaction",
			})
			if err != nil || claimed.Run == nil || claimed.Run.RunID != run {
				t.Fatalf("claim: %+v %v", claimed, err)
			}
			var seq, ordinal int64
			if err := env.pool.QueryRow(ctx, `SELECT next_room_seq,
				(SELECT coalesce(max(event_ordinal),0) FROM agent_runtime_status_events WHERE local_run_id=$1)
				FROM rooms WHERE id=$2`, run, room).Scan(&seq, &ordinal); err != nil {
				t.Fatal(err)
			}

			results := make(chan asyncHTTPResult, 2)
			post := func(name, path string, payload any) {
				t.Helper()
				if err := startAsyncJSONRequestWithHeaders(results, name, env.server.Client(), http.MethodPost,
					env.server.URL+"/v0/agent-runtime/"+path, "", payload,
					http.Header{"Authorization": {"Bearer " + teamHubInternalToken}}); err != nil {
					t.Fatal(err)
				}
			}
			operation := func() {
				post("operations", "runs/operations", map[string]any{
					"context_key": runtime.contextKey, "epoch": runtime.epoch, "run_id": run,
					"operation_id": "op-compact", "turn_id": "turn-compact", "runtime_type": "codex",
					"usage": []map[string]any{{
						"provider": "openai", "model": "compact-test", "compaction_count": 1,
						"input": 100, "cache_read": 0, "cache_write": 0, "output": 10,
					}},
				})
			}
			offer := func() {
				post("offer", "presentation-events/offer", map[string]any{
					"local_run_id": run, "events": []map[string]any{
						{"command_id": "compact-start", "event": map[string]any{
							"type": "activity.started", "activity_id": "compact", "kind": "tool", "title": "Inspect",
						}},
						{"command_id": "compact-finish", "event": map[string]any{
							"type": "activity.finished", "activity_id": "compact", "outcome": "succeeded",
						}},
					},
				})
			}

			// Pause one real request after it holds the Run or Room. SHARE blocks
			// the INSERT but still lets the other transaction read the table.
			gate, err := env.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer gate.Rollback(context.Background())
			if first == "offer" {
				if _, err := gate.Exec(ctx, "LOCK TABLE agent_runtime_status_events IN SHARE MODE"); err != nil {
					t.Fatal(err)
				}
				offer()
				waitForBlockedQuery(t, env, "InsertAgentRuntimePresentationEvent")
				operation()
				waitForBlockedQuery(t, env, "AllocateRoomSeq")
			} else {
				if _, err := gate.Exec(ctx, "LOCK TABLE agent_usage_totals IN SHARE MODE"); err != nil {
					t.Fatal(err)
				}
				operation()
				waitForBlockedQuery(t, env, "AddAgentUsageTotals")
				offer()
				// A compatible foreign-key check can finish before we release
				// operations. On regression release it at the actual FK wait.
				waitForPresentationInsertOrResponse(t, env, results)
			}
			if err := gate.Commit(ctx); err != nil {
				t.Fatal(err)
			}

			for attempt := range 2 {
				if attempt == 1 {
					operation()
					offer()
				}
				for range 2 {
					result := receiveWithin(t, results, 10*time.Second)
					if result.err != nil || result.status != http.StatusOK {
						t.Errorf("%s attempt %d: status=%d err=%v body=%s", result.name, attempt+1, result.status, result.err, result.body)
						continue
					}
					if result.name == "operations" {
						var receipt teamhubinternal.AgentRuntimeSuccessResult
						decode(t, result.body, &receipt)
						if !receipt.Success {
							t.Error("operation was not acknowledged")
						}
					} else {
						var receipt teamhubinternal.OfferAgentRuntimePresentationEventsResult
						decode(t, result.body, &receipt)
						if !receipt.Accepted || receipt.EventOrdinal != strconv.FormatInt(ordinal+2, 10) {
							t.Errorf("offer receipt: %+v, want ordinal %d", receipt, ordinal+2)
						}
					}
				}
				assertCompactionEffects(t, env, run, room, seq, ordinal)
			}
		})
	}
}

func waitForPresentationInsertOrResponse(t *testing.T, env *testEnv, results <-chan asyncHTTPResult) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	for len(results) == 0 {
		var waiting bool
		if err := env.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity
			WHERE datname=current_database() AND wait_event='transactionid'
			AND position('InsertAgentRuntimePresentationEvent' in query)>0)`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			t.Error("presentation event foreign key blocked on the operation's Run lock")
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func assertCompactionEffects(t *testing.T, env *testEnv, run, room string, seq, ordinal int64) {
	t.Helper()
	if got := countRows(t, env, `SELECT count(*) FROM agent_runtime_status_events
		WHERE local_run_id=$1 AND event_ordinal>$2`, run, ordinal); got != 2 {
		t.Errorf("new presentation events = %d, want 2", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM agent_runtime_status_events WHERE local_run_id=$1
		AND ((command_id='compact-start' AND event_ordinal=$2) OR (command_id='compact-finish' AND event_ordinal=$3))`,
		run, ordinal+1, ordinal+2); got != 2 {
		t.Error("missing or out-of-order activity events")
	}
	if got := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1 AND room_seq>$2`, room, seq); got != 2 {
		t.Errorf("new Room events = %d, want 2", got)
	}
	if got := countRows(t, env, `SELECT next_room_seq FROM rooms WHERE id=$1`, room); int64(got) != seq+2 {
		t.Errorf("Room sequence = %d, want %d", got, seq+2)
	}
	if got := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1 AND room_seq=$2
		AND event_type='agent_run.status_changed' AND resource_id=$3 AND (payload->'run'->>'event_ordinal')::bigint=$4`,
		room, seq+1, run, ordinal+2); got != 1 {
		t.Error("expected the status announcement to publish the batch tail first")
	}
	if got := countRows(t, env, `SELECT count(*) FROM messages m JOIN room_events e
		ON e.room_id=m.room_id AND e.resource_id=m.id AND e.room_seq=m.room_seq
		WHERE m.room_id=$1 AND m.room_seq=$2 AND e.event_type='message.created' AND m.notice->>'type'='context_compacted'`,
		room, seq+2); got != 1 {
		t.Error("missing compaction notice or incorrect Room sequence")
	}
	if got := countRows(t, env, `SELECT count(*) FROM agent_local_runs
		WHERE run_id=$1 AND jsonb_array_length(usage->'op-compact')=1 AND usage->'op-compact'->0->>'input'='100'
		AND turn_ids=ARRAY['turn-compact']`, run); got != 1 {
		t.Error("incorrect stored operation or turn")
	}
	for _, query := range []string{
		"SELECT count(*) FROM agent_usage_totals WHERE model='compact-test' AND input_tokens=100 AND compaction_count=1",
		"SELECT count(*) FROM agent_usage_buckets WHERE model='compact-test' AND input_tokens=100 AND compaction_count=1",
	} {
		if got := countRows(t, env, query); got != 1 {
			t.Errorf("usage must land exactly once: %s, got %d", query, got)
		}
	}
}
