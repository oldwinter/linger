package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestAgentRuntimePresentationOfferUsageUpdatedAndMixedBatch verifies #943:
// single usage.updated offers and mixed [activity.started, activity.finished,
// usage.updated] batches persist atomically over HTTP and can be read back,
// while invalid non-null metadata columns remain rejected by CHECK constraints.
func TestAgentRuntimePresentationOfferUsageUpdatedAndMixedBatch(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("open database: %v", err)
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
		t.Fatalf("start TeamHub: %v", err)
	}
	t.Cleanup(application.Close)

	handler := application.Handler()
	const roomID = "http-usage-updated-room"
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

	const epoch = "epoch-usage-updated-1"
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/epochs", teamHubInternalToken, map[string]any{
		"epoch": epoch,
	})
	if status != http.StatusOK {
		t.Fatalf("register epoch status=%d body=%s", status, body)
	}

	const msgID = "message_usage_updated_1"
	insertRuntimeStatusMessageFixture(t, pool, roomID, msgID, "Inspect token usage telemetry")
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/trusted-turns", teamHubInternalToken, map[string]any{
		"context_key": contextKey,
		"epoch":       epoch,
		"inputs": []map[string]any{{
			"input_id":          "input-usage-updated-1",
			"source_kind":       "trusted_turn",
			"source_inbox_id":   "room:" + roomID,
			"source_message_id": msgID,
			"payload": map[string]any{
				"messageId":      "input-usage-updated-1",
				"body":           "Inspect token usage telemetry",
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
	if submitted.RunID == "" {
		t.Fatalf("expected non-empty run_id, body=%s", body)
	}

	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/runs/claim", teamHubInternalToken, map[string]any{
		"context_key": contextKey,
		"epoch":       epoch,
		"claim_id":    "http-claim-usage-updated-1",
	})
	if status != http.StatusOK {
		t.Fatalf("claim run status=%d body=%s", status, body)
	}

	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/statuses/open", teamHubInternalToken, map[string]any{
		"context_key":        contextKey,
		"epoch":              epoch,
		"local_run_id":       submitted.RunID,
		"initial_source_ids": []string{"room:" + roomID},
	})
	if status != http.StatusOK {
		t.Fatalf("open status status=%d body=%s", status, body)
	}

	// 1. Single usage.updated presentation event via HTTP offer endpoint.
	singleUsageEvent := map[string]any{
		"type":             "usage.updated",
		"model":            "group/auto",
		"granularity":      "item",
		"final":            false,
		"request_count":    1,
		"tool_count":       0,
		"tool_error_count": 0,
		"tool_total_ms":    0,
		"kv_hit_ratio":     0.72,
		"last_usage": map[string]any{
			"input":       1200,
			"cache_read":  800,
			"cache_write": 100,
			"output":      150,
		},
		"cumulative_usage": map[string]any{
			"input":       1200,
			"cache_read":  800,
			"cache_write": 100,
			"output":      150,
		},
	}
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/presentation-events/offer", teamHubInternalToken, map[string]any{
		"local_run_id": submitted.RunID,
		"events": []map[string]any{
			{
				"command_id": "offer-usage-single-01",
				"event":      singleUsageEvent,
			},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("offer single usage.updated status=%d body=%s", status, body)
	}
	var offerResp struct {
		Accepted     bool   `json:"accepted"`
		EventOrdinal string `json:"event_ordinal"`
	}
	decode(t, body, &offerResp)
	if !offerResp.Accepted || offerResp.EventOrdinal == "" {
		t.Fatalf("unexpected single offer response: %+v", offerResp)
	}

	// 2. Mixed batch [activity.started, activity.finished, usage.updated] must
	//    persist atomically without rolling back the activity.* rows.
	mixedUsageEvent := map[string]any{
		"type":                    "usage.updated",
		"model":                   "group/auto",
		"granularity":             "item",
		"final":                   true,
		"request_count":           2,
		"tool_count":              1,
		"tool_error_count":        0,
		"tool_total_ms":           42,
		"kv_hit_ratio":            0.85,
		"cumulative_kv_hit_ratio": 0.79,
		"last_usage": map[string]any{
			"input":       400,
			"cache_read":  600,
			"cache_write": 0,
			"output":      210,
		},
		"cumulative_usage": map[string]any{
			"input":       1600,
			"cache_read":  1400,
			"cache_write": 100,
			"output":      360,
		},
	}
	status, body = agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/presentation-events/offer", teamHubInternalToken, map[string]any{
		"local_run_id": submitted.RunID,
		"events": []map[string]any{
			{
				"command_id": "offer-mixed-activity-start-01",
				"event": map[string]any{
					"type":        "activity.started",
					"activity_id": "act-usage-batch-1",
					"kind":        "tool",
					"title":       "Inspect metrics",
				},
			},
			{
				"command_id": "offer-mixed-activity-finish-01",
				"event": map[string]any{
					"type":        "activity.finished",
					"activity_id": "act-usage-batch-1",
					"outcome":     "succeeded",
				},
			},
			{
				"command_id": "offer-mixed-usage-01",
				"event":      mixedUsageEvent,
			},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("offer mixed batch status=%d body=%s", status, body)
	}
	decode(t, body, &offerResp)
	if !offerResp.Accepted {
		t.Fatalf("expected mixed batch accepted, got %+v", offerResp)
	}

	// 3. Read back all persisted presentation events and verify both activity.*
	//    and usage.updated rows exist in order, and latest usage.updated query returns final payload.
	rows, err := pool.Query(ctx, `
		SELECT event_type, activity_id, outcome, invocation_id, message_id
		FROM public.agent_runtime_status_events
		WHERE local_run_id = $1
		ORDER BY event_ordinal ASC
	`, submitted.RunID)
	if err != nil {
		t.Fatalf("query persisted status events: %v", err)
	}
	defer rows.Close()
	var persistedTypes []string
	for rows.Next() {
		var eventType string
		var activityID, outcome, invocationID, messageID *string
		if err := rows.Scan(&eventType, &activityID, &outcome, &invocationID, &messageID); err != nil {
			t.Fatalf("scan status event: %v", err)
		}
		persistedTypes = append(persistedTypes, eventType)
		if eventType == "usage.updated" {
			if activityID != nil || outcome != nil || invocationID != nil || messageID != nil {
				t.Fatalf("usage.updated row must have null metadata columns, got activity=%v outcome=%v inv=%v msg=%v",
					activityID, outcome, invocationID, messageID)
			}
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate persisted status events: %v", err)
	}
	var usageCount, activityStartCount, activityFinishCount int
	for _, et := range persistedTypes {
		switch et {
		case "usage.updated":
			usageCount++
		case "activity.started":
			activityStartCount++
		case "activity.finished":
			activityFinishCount++
		}
	}
	if usageCount != 2 || activityStartCount != 1 || activityFinishCount != 1 {
		t.Fatalf("unexpected persisted event counts: usage=%d start=%d finish=%d all=%v",
			usageCount, activityStartCount, activityFinishCount, persistedTypes)
	}

	queries := store.New(pool)
	latestUsage, err := queries.ListLatestAgentRuntimeUsageUpdatedByRunIDs(ctx, []string{submitted.RunID})
	if err != nil {
		t.Fatalf("ListLatestAgentRuntimeUsageUpdatedByRunIDs: %v", err)
	}
	if len(latestUsage) != 1 {
		t.Fatalf("expected 1 latest usage row, got %d", len(latestUsage))
	}
	var decodedUsage struct {
		Type         string   `json:"type"`
		Final        bool     `json:"final"`
		RequestCount int      `json:"request_count"`
		KVHitRatio   *float64 `json:"kv_hit_ratio"`
	}
	if err := json.Unmarshal(latestUsage[0].Payload, &decodedUsage); err != nil {
		t.Fatalf("decode latest usage payload: %v", err)
	}
	if decodedUsage.Type != "usage.updated" || !decodedUsage.Final || decodedUsage.RequestCount != 2 || decodedUsage.KVHitRatio == nil || *decodedUsage.KVHitRatio != 0.85 {
		t.Fatalf("unexpected latest usage payload: %+v", decodedUsage)
	}

	// 4. Negative check: metadata_check must still reject usage.updated with
	//    non-null activity_id / outcome / invocation_id.
	var segmentID string
	var maxOrdinal int64
	if err := pool.QueryRow(ctx, `
		SELECT segment_id, max(event_ordinal)
		FROM public.agent_runtime_status_events
		WHERE local_run_id = $1
		GROUP BY segment_id
		ORDER BY max(event_ordinal) DESC
		LIMIT 1
	`, submitted.RunID).Scan(&segmentID, &maxOrdinal); err != nil {
		t.Fatalf("read segment/ordinal: %v", err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO public.agent_runtime_status_events
			(local_run_id, event_ordinal, command_id, event_type, payload, activity_id, segment_id)
		VALUES
			($1, $2, 'invalid-usage-activity-01', 'usage.updated', '{"type":"usage.updated"}'::jsonb, 'act-bad', $3)
	`, submitted.RunID, maxOrdinal+10, segmentID)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23514" || pgErr.ConstraintName != "agent_runtime_status_events_metadata_check" {
		t.Fatalf("expected metadata_check 23514 violation for usage.updated with activity_id, got err=%v", err)
	}
}
