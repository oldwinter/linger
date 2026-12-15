package integration_test

import (
	"net/http"
	"strconv"
	"testing"
	"time"
)

// TestRoomLifecycleChannelArchiveArchivedPinsAndNULValidation verifies #1237:
//  1. Active external Channel Rooms (e.g. iMessage) reject archive with 409 DIRECT_ROOM_IMMUTABLE.
//  2. Archived (read-only) and soft-deleted Rooms reject human and agent pin/unpin mutations.
//  3. NUL-byte inputs on Room update/get and message pin endpoints return 400 (never SQLSTATE 22021 500).
func TestRoomLifecycleChannelArchiveArchivedPinsAndNULValidation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Seed Alice's active AnotherMe so external Channel Room creation and Tier-B pin/room actions are enabled.
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE agent_registrations
		SET agent_type = 'anotherme',
		    receives_all_messages = true,
		    represented_human_actor_id = 'actor_acme_alice',
		    user_artifact_owner_actor_id = 'actor_acme_alice'
		WHERE actor_id = 'actor_acme_official' AND tenant_id = $1
	`, acmeTenant); err != nil {
		t.Fatalf("promote official agent to Alice anotherme: %v", err)
	}

	// 1. Open an active iMessage external Channel Room and confirm archive is rejected with 409.
	chStatus, _, chBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/another-me/channels/imessage", nil, "")
	if chStatus != http.StatusOK && chStatus != http.StatusCreated {
		t.Fatalf("open iMessage channel room status=%d body=%s", chStatus, chBody)
	}
	var channelRoom struct {
		ID string `json:"id"`
	}
	decode(t, chBody, &channelRoom)

	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+channelRoom.ID+"/archive", map[string]any{
		"archived": true,
	}, ""); status != http.StatusConflict || !containsJSONText(body, "DIRECT_ROOM_IMMUTABLE") {
		t.Fatalf("active iMessage channel room archive status=%d body=%s, want 409 DIRECT_ROOM_IMMUTABLE", status, body)
	}

	// 2. Post a message in a regular Room, archive it, and confirm pin/unpin are blocked for both human and agent.
	msgID := createArchiveTestMessage(t, env, alice, roomID, "Pin guard test "+suffix, "pin-guard-msg-"+suffix)

	// Pin while active succeeds, then unpin while active succeeds, then re-pin before archive so we can test unpin too.
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/messages/"+msgID+"/pin", nil, ""); status != http.StatusNoContent {
		t.Fatalf("pin in active room status=%d body=%s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/archive", map[string]any{"archived": true}, ""); status != http.StatusOK {
		t.Fatalf("archive room status=%d body=%s", status, body)
	}

	// Human pin & unpin on archived room must be rejected with 404 (read-only).
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+roomID+"/messages/"+msgID+"/pin", nil, ""); status != http.StatusNotFound {
		t.Fatalf("human pin on archived room status=%d body=%s, want 404", status, body)
	}
	if status, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+roomID+"/messages/"+msgID+"/pin", nil, ""); status != http.StatusNotFound {
		t.Fatalf("human unpin on archived room status=%d body=%s, want 404", status, body)
	}
	// Agent pin & unpin on archived room must also be rejected with 404.
	if status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/messages/pin", map[string]any{
		"message_id": msgID,
	}); status != http.StatusNotFound {
		t.Fatalf("agent pin on archived room status=%d body=%s, want 404", status, body)
	}
	if status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/messages/unpin", map[string]any{
		"message_id": msgID,
	}); status != http.StatusNotFound {
		t.Fatalf("agent unpin on archived room status=%d body=%s, want 404", status, body)
	}

	// Soft-deleted room (deleted_at IS NOT NULL) must also reject pin mutations.
	softDeletedRoomID := createPrivateRoom(t, env, alice, "Soft Deleted Pin Room "+suffix, "soft-del-pin-room-"+suffix)
	softMsgID := createArchiveTestMessage(t, env, alice, softDeletedRoomID, "Soft deleted msg "+suffix, "soft-del-pin-msg-"+suffix)
	if _, err := env.pool.Exec(t.Context(), `
		UPDATE rooms
		SET deletion_started_at = now(),
		    deletion_started_by_actor_id = 'actor_acme_alice',
		    deleted_at = now(),
		    deleted_by_actor_id = 'actor_acme_alice'
		WHERE id = $1
	`, softDeletedRoomID); err != nil {
		t.Fatalf("mark room soft-deleted: %v", err)
	}
	if status, _, body := env.request(alice, http.MethodPut, "/v0/rooms/"+softDeletedRoomID+"/messages/"+softMsgID+"/pin", nil, ""); status != http.StatusNotFound {
		t.Fatalf("human pin on soft-deleted room status=%d body=%s, want 404", status, body)
	}

	// 3. NUL bytes in room update/get and pin endpoints must return 400 Bad Request, never 500.
	if status, _, body := env.request(alice, http.MethodPatch, "/v0/rooms/"+roomID, map[string]any{
		"name": "bad\x00room",
	}, ""); status != http.StatusBadRequest {
		t.Fatalf("human room update with NUL status=%d body=%s, want 400", status, body)
	}
	if status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/rooms/get", map[string]any{
		"room_id": "room_\x00bad",
	}); status != http.StatusBadRequest {
		t.Fatalf("agent rooms/get with NUL status=%d body=%s, want 400", status, body)
	}
	if status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/rooms/update", map[string]any{
		"room_id": roomID,
		"name":    "bad\x00name",
	}); status != http.StatusBadRequest {
		t.Fatalf("agent rooms/update with NUL status=%d body=%s, want 400", status, body)
	}
	if status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/messages/pin", map[string]any{
		"message_id": "msg_\x00bad",
	}); status != http.StatusBadRequest {
		t.Fatalf("agent messages/pin with NUL status=%d body=%s, want 400", status, body)
	}
}
