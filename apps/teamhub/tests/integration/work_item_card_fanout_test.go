package integration_test

import (
	"bufio"
	"encoding/json"
	"net/http"
	"strconv"
	"testing"
	"time"
)

func TestWorkItemMutationHintsEverySessionOfTheHuman(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	otherDevice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := createPrivateRoom(t, env, alice, "Tenant Work Item wake "+suffix, "tenant-work-item-wake-"+suffix)
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind": "issue", "title": "Tenant wake " + suffix, "origin_room_id": roomID,
	}, "tenant-wake-create-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create Work Item status=%d body=%s", status, body)
	}
	var item workItemResponse
	decode(t, body, &item)

	stream := openSSE(t, otherDevice, env.server.URL+"/v0/events", 10*time.Second)
	defer stream.Body.Close()
	reader := bufio.NewReader(stream.Body)
	requireSSEReady(t, "other device", reader)
	status, _, body = env.request(alice, http.MethodPatch, "/v0/work-items/"+item.ID, map[string]any{
		"expected_version": item.Version, "title": "Tenant wake changed " + suffix,
	}, "tenant-wake-update-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("update Work Item status=%d body=%s", status, body)
	}
	// The other session is not watching the Origin Room; the room hint still reaches it.
	awaitInvalidation(t, reader, "room", roomID)
}

func TestAgentWorkItemTransitionPublishesLiveWorkItemChange(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := createPrivateRoom(t, env, alice, "Agent transition SSE "+suffix, "agent-transition-sse-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add Agent status=%d body=%s", status, body)
	}
	agentBase := "/v0/agents/" + acmeOfficialAgentManagementID
	status, _, body := agentWorkItemRequest(t, env, http.MethodPost, agentBase+"/work-items", teamHubInternalToken,
		"agent-transition-item-"+suffix, map[string]any{
			"kind": "issue", "title": "Agent transition publishes live events", "origin_room_id": roomID,
			"assignee_actor_ids": []string{"actor_acme_official"},
		})
	if status != http.StatusCreated {
		t.Fatalf("create Agent Work Item status=%d body=%s", status, body)
	}
	var created workItemResponse
	decode(t, body, &created)
	item := getGuardWorkItemResponse(t, env, alice, created.ID)
	nextState := map[string]string{"open": "in_progress", "in_progress": "open"}[item.State]
	if nextState == "" {
		t.Fatalf("unexpected new Work Item state %q", item.State)
	}

	after := currentEventWatermark(t, env, alice, "/v0/rooms/"+roomID+"/events", "latest_room_seq")
	stream := openSSE(t, alice, eventsStreamURL(env.server.URL, roomID, after), 3*time.Second)
	defer stream.Body.Close()
	reader := bufio.NewReader(stream.Body)
	requireSSEReady(t, "alice", reader)

	status, _, body = agentWorkItemRequest(t, env, http.MethodPost, agentBase+"/work-items/"+item.ID+"/transitions",
		teamHubInternalToken, "agent-transition-live-"+suffix, map[string]any{
			"expected_version": item.Version, "state": nextState,
		})
	if status != http.StatusOK {
		t.Fatalf("transition Agent Work Item status=%d body=%s", status, body)
	}
	for {
		record := nextRoomEvent(t, reader)
		var event struct {
			EventType string          `json:"event_type"`
			Payload   json.RawMessage `json:"payload"`
		}
		if err := json.Unmarshal([]byte(record.Data), &event); err != nil {
			t.Fatal(err)
		}
		if event.EventType != "work_item.changed" {
			continue
		}
		if !payloadHasIDAndVersion(t, event.Payload, "work_item_id", item.ID, item.Version+1) {
			t.Fatalf("unexpected work_item.changed payload: %s", event.Payload)
		}
		break
	}
}

func payloadHasIDAndVersion(t *testing.T, payload json.RawMessage, idField, id string, version int64) bool {
	t.Helper()
	var value map[string]any
	if err := json.Unmarshal(payload, &value); err != nil {
		t.Fatal(err)
	}
	return value[idField] == id && value["version"] == float64(version)
}

func TestWorkItemCommentPublishesLiveWorkItemChangedEvents(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	otherDevice := env.login("alice", alicePassword)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	roomID := createPrivateRoom(t, env, alice, "Comment SSE "+suffix, "comment-sse-"+suffix)
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add Agent status=%d body=%s", status, body)
	}

	// 1. Work Item with an Origin Room emits work_item.changed Room Event + room invalidation hint.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind": "issue", "title": "Comment live SSE " + suffix, "origin_room_id": roomID,
		"assignee_actor_ids": []string{"actor_acme_official"},
	}, "comment-sse-create-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create Work Item status=%d body=%s", status, body)
	}
	var item workItemResponse
	decode(t, body, &item)

	after := currentEventWatermark(t, env, alice, "/v0/rooms/"+roomID+"/events", "latest_room_seq")
	roomStream := openSSE(t, alice, eventsStreamURL(env.server.URL, roomID, after), 5*time.Second)
	defer roomStream.Body.Close()
	roomReader := bufio.NewReader(roomStream.Body)
	requireSSEReady(t, "alice room stream", roomReader)

	globalStream := openSSE(t, otherDevice, env.server.URL+"/v0/events", 5*time.Second)
	defer globalStream.Body.Close()
	globalReader := bufio.NewReader(globalStream.Body)
	requireSSEReady(t, "other device global stream", globalReader)

	awaitWorkItemChanged := func(expectedVersion int64) {
		t.Helper()
		for {
			record := nextRoomEvent(t, roomReader)
			var event struct {
				EventType string          `json:"event_type"`
				Payload   json.RawMessage `json:"payload"`
			}
			if err := json.Unmarshal([]byte(record.Data), &event); err != nil {
				t.Fatal(err)
			}
			if event.EventType != "work_item.changed" {
				continue
			}
			if !payloadHasIDAndVersion(t, event.Payload, "work_item_id", item.ID, expectedVersion) {
				t.Fatalf("unexpected work_item.changed payload: %s", event.Payload)
			}
			return
		}
	}

	commentPayload := map[string]any{
		"body":     "Live comment from popover",
		"segments": []map[string]any{{"type": "text", "content": "Live comment from popover"}},
	}
	commentKey := "comment-sse-human-" + suffix
	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+item.ID+"/comments", commentPayload, commentKey)
	if status != http.StatusCreated {
		t.Fatalf("create Human Comment status=%d body=%s", status, body)
	}
	var createdComment workItemCommentResponse
	decode(t, body, &createdComment)

	awaitWorkItemChanged(item.Version)
	awaitInvalidation(t, globalReader, "room", roomID)

	eventsAfterCreate := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1 AND event_type='work_item.changed' AND resource_id=$2`, roomID, item.ID)

	// Idempotent replay must NOT emit a duplicate work_item.changed event.
	status, replayHeaders, _ := env.request(alice, http.MethodPost, "/v0/work-items/"+item.ID+"/comments", commentPayload, commentKey)
	if status != http.StatusCreated || replayHeaders.Get("Idempotent-Replay") != "true" {
		t.Fatalf("expected idempotent replay, got status=%d header=%q", status, replayHeaders.Get("Idempotent-Replay"))
	}
	if eventsAfterReplay := countRows(t, env, `SELECT count(*) FROM room_events WHERE room_id=$1 AND event_type='work_item.changed' AND resource_id=$2`, roomID, item.ID); eventsAfterReplay != eventsAfterCreate {
		t.Fatalf("idempotent replay emitted duplicate work_item.changed event: before=%d after=%d", eventsAfterCreate, eventsAfterReplay)
	}

	// Update and delete comment also publish work_item.changed events.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/work-items/"+item.ID+"/comments/"+createdComment.ID, map[string]any{
		"expected_version": createdComment.Version,
		"body":             "Edited live comment",
		"segments":         []map[string]any{{"type": "text", "content": "Edited live comment"}},
	}, "comment-sse-edit-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("update Comment status=%d body=%s", status, body)
	}
	var updatedComment workItemCommentResponse
	decode(t, body, &updatedComment)
	awaitWorkItemChanged(item.Version)

	status, _, body = env.request(alice, http.MethodDelete, "/v0/work-items/"+item.ID+"/comments/"+updatedComment.ID, map[string]any{
		"expected_version": updatedComment.Version,
	}, "comment-sse-delete-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("delete Comment status=%d body=%s", status, body)
	}
	awaitWorkItemChanged(item.Version)

	// Agent comment creation also publishes work_item.changed.
	agentBase := "/v0/agents/" + acmeOfficialAgentManagementID
	status, _, body = agentWorkItemRequest(t, env, http.MethodPost, agentBase+"/work-items/"+item.ID+"/comments", teamHubInternalToken, "comment-sse-agent-"+suffix, map[string]any{
		"body":     "Agent live comment",
		"segments": []map[string]any{{"type": "text", "content": "Agent live comment"}},
	})
	if status != http.StatusCreated {
		t.Fatalf("create Agent Comment status=%d body=%s", status, body)
	}
	awaitWorkItemChanged(item.Version)

	// 2. Room-less Work Item emits tenant work-items invalidation hint.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind": "issue", "title": "Roomless comment SSE " + suffix,
	}, "comment-sse-roomless-create-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create roomless Work Item status=%d body=%s", status, body)
	}
	var roomlessItem workItemResponse
	decode(t, body, &roomlessItem)
	awaitInvalidation(t, globalReader, "work-items", acmeTenant)

	status, _, body = env.request(alice, http.MethodPost, "/v0/work-items/"+roomlessItem.ID+"/comments", map[string]any{
		"body":     "Roomless comment",
		"segments": []map[string]any{{"type": "text", "content": "Roomless comment"}},
	}, "comment-sse-roomless-comment-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create roomless Comment status=%d body=%s", status, body)
	}
	awaitInvalidation(t, globalReader, "work-items", acmeTenant)
}
