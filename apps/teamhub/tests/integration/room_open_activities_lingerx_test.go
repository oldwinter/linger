package integration_test

import (
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Verifies P2-1 (yield/reclaim and waiting_background boundary resets without
// activity.finished), P2-2 (strict account/epoch/live-room/registration
// authorization parity with ListRunningRoomIDsForTenantAccount), and P2-4
// (redacted delegated Task Python-via-Bash classification) end-to-end on PG17.
func TestRunningRoomOpenActivitiesLifecycleAndAuthorization(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRuntimeStateTestEnv(t)
	ctx := t.Context()
	queries := store.New(env.pool)

	const visibleRoomID = "room_activity_visible"
	const hiddenRoomID = "room_activity_hidden"
	const askVisibleID = "message_activity_visible_ask"
	const askHiddenID = "message_activity_hidden_ask"

	insertRuntimeStatusAuthorityFixture(t, env.pool, visibleRoomID, askVisibleID)
	insertRuntimeStatusAuthorityFixture(t, env.pool, hiddenRoomID, askHiddenID)

	var accountID string
	if err := env.pool.QueryRow(ctx, `SELECT account_id FROM actors WHERE id='actor_acme_alice'`).Scan(&accountID); err != nil {
		t.Fatal(err)
	}

	// Remove Alice from hiddenRoomID so hiddenRoomID is unauthorized for her even
	// if its Room ID were passed or a sibling room is visible.
	if _, err := env.pool.Exec(ctx, `
		DELETE FROM active_room_members
		WHERE room_id = $1 AND actor_id = 'actor_acme_alice'
	`, hiddenRoomID); err != nil {
		t.Fatalf("remove alice from hidden room: %v", err)
	}

	startRun := func(roomID, askID, suffix string) string {
		t.Helper()
		roomEnv := useRuntimeRoomContext(t, env, roomID)
		input := runtimeInput("activity-input-"+suffix, "trusted_turn", "room:"+roomID, "run check")
		input.SourceMessageID = askID
		submitted, err := env.service.SubmitTrustedTurn(ctx, agentruntimestate.SubmitTrustedTurnInput{
			ContextKey: roomEnv.contextKey,
			Epoch:      roomEnv.epoch,
			Inputs:     []agentruntimestate.RuntimeInput{input},
		})
		if err != nil {
			t.Fatalf("submit %s: %v", suffix, err)
		}
		if claimed, err := env.service.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
			ClaimID: "claim-activity-" + suffix, ContextKey: roomEnv.contextKey, Epoch: roomEnv.epoch,
		}); err != nil || claimed.Run == nil {
			t.Fatalf("claim %s: %+v err=%v", suffix, claimed, err)
		}
		if opened, err := env.service.OpenRuntimeStatus(ctx, agentruntimestate.OpenStatusInput{
			ContextKey: roomEnv.contextKey, Epoch: roomEnv.epoch,
			LocalRunID: submitted.RunID, InitialSourceIDs: []string{"room:" + roomID},
		}); err != nil || !opened.Opened {
			t.Fatalf("open status %s: %+v err=%v", suffix, opened, err)
		}
		return submitted.RunID
	}

	offer := func(runID, commandID string, event map[string]any) {
		t.Helper()
		payload, err := json.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := env.service.OfferRuntimePresentationEvents(ctx, agentruntimestate.OfferPresentationEventsInput{
			LocalRunID: runID,
			Events:     []agentruntimestate.OfferedPresentationEvent{{CommandID: commandID, Event: payload}},
		}); err != nil {
			t.Fatalf("offer %s: %v", commandID, err)
		}
	}

	queryActivities := func(roomIDs []string) map[string]httpapi.RoomRunningActivityKind {
		t.Helper()
		rows, err := queries.ListRunningRoomOpenActivitiesForTenantAccount(ctx, store.ListRunningRoomOpenActivitiesForTenantAccountParams{
			AccountID: accountID,
			TenantID:  "tenant_acme",
			RoomIds:   roomIDs,
		})
		if err != nil {
			t.Fatalf("ListRunningRoomOpenActivitiesForTenantAccount: %v", err)
		}
		return collaboration.DeriveRunningRoomActivities(rows, roomIDs)
	}

	visibleRunID := startRun(visibleRoomID, askVisibleID, "visible")
	hiddenRunID := startRun(hiddenRoomID, askHiddenID, "hidden")

	// Start Python on both visible and hidden rooms; hidden room MUST NOT leak.
	offer(visibleRunID, "vis-py-1", map[string]any{
		"type":        "activity.started",
		"activity_id": "cmd-py-1",
		"kind":        "command",
		"title":       "Bash",
		"content":     []map[string]string{{"format": "code", "label": "Command", "content": "python3 analyze.py"}},
	})
	offer(hiddenRunID, "hid-py-1", map[string]any{
		"type":        "activity.started",
		"activity_id": "cmd-hid-1",
		"kind":        "command",
		"title":       "Bash",
		"content":     []map[string]string{{"format": "code", "label": "Command", "content": "python3 secret.py"}},
	})

	got := queryActivities([]string{visibleRoomID, hiddenRoomID})
	if got[visibleRoomID] != httpapi.RoomRunningActivityKindPython {
		t.Fatalf("visible room activity = %q, want python", got[visibleRoomID])
	}
	if _, leaked := got[hiddenRoomID]; leaked {
		t.Fatalf("unauthorized hidden room leaked into running room activities: %+v", got)
	}

	// P2-1: Yield/reclaim without activity.finished clears the pre-yield open command.
	offer(visibleRunID, "vis-yield-1", map[string]any{
		"type":        "status.changed",
		"status":      "queued",
		"stage":       "yielded",
		"queue_ahead": 1,
	})
	offer(visibleRunID, "vis-resume-1", map[string]any{
		"type":   "status.changed",
		"status": "working",
	})
	if afterYield := queryActivities([]string{visibleRoomID}); len(afterYield) != 0 {
		t.Fatalf("pre-yield command leaked after reclaim without activity.finished: %+v", afterYield)
	}

	// New activity.started AFTER the reclaim boundary IS detected.
	offer(visibleRunID, "vis-sh-after-reclaim", map[string]any{
		"type":        "activity.started",
		"activity_id": "cmd-sh-2",
		"kind":        "command",
		"title":       "Bash",
		"content":     []map[string]string{{"format": "code", "label": "Command", "content": "pnpm test"}},
	})
	if afterNewStart := queryActivities([]string{visibleRoomID}); afterNewStart[visibleRoomID] != httpapi.RoomRunningActivityKindShell {
		t.Fatalf("post-reclaim activity = %+v, want shell", afterNewStart)
	}

	// P2-1: waiting_background without post-wait progress suppresses the prior activity,
	// while a post-wait activity.started resumes detection.
	offer(visibleRunID, "vis-wait-bg", map[string]any{
		"type":   "status.changed",
		"status": "waiting_background",
	})
	if duringWait := queryActivities([]string{visibleRoomID}); len(duringWait) != 0 {
		t.Fatalf("pre-wait activity leaked during waiting_background: %+v", duringWait)
	}
	offer(visibleRunID, "vis-py-after-wait", map[string]any{
		"type":        "activity.started",
		"activity_id": "cmd-py-3",
		"kind":        "command",
		"title":       "Bash",
		"content":     []map[string]string{{"format": "code", "label": "Command", "content": "pytest -q"}},
	})
	if afterWaitStart := queryActivities([]string{visibleRoomID}); afterWaitStart[visibleRoomID] != httpapi.RoomRunningActivityKindPython {
		t.Fatalf("post-wait activity = %+v, want python", afterWaitStart)
	}

	// P2-2: Changing the agent's active membership epoch excludes the stale-epoch run.
	if _, err := env.pool.Exec(ctx, `
		UPDATE active_room_members
		SET membership_epoch_id = 'epoch_rotated_out'
		WHERE room_id = $1 AND actor_id = 'actor_acme_official'
	`, visibleRoomID); err != nil {
		t.Fatalf("rotate agent membership epoch: %v", err)
	}
	if afterEpochRotate := queryActivities([]string{visibleRoomID}); len(afterEpochRotate) != 0 {
		t.Fatalf("stale-epoch run leaked into open activities: %+v", afterEpochRotate)
	}
}
