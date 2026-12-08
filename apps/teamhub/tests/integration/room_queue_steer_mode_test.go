package integration_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

// TestUniversalQueueSteerAcrossSessions verifies default queue delivery,
// explicit steer delivery, idle steer fallback, queued-message inspection,
// promote-to-steer, cancel, authorization, and unaffected internal wakes across
// Direct, Room, and Thread sessions.
func TestUniversalQueueSteerAcrossSessions(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET agent_type='anotherme',receives_all_messages=true,represented_human_actor_id=created_by_actor_id WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	runtime := agentruntimestate.New(env.pool)
	const epoch = "queue-steer-mode-test"
	startRuntimeEpoch(t, runtime, epoch)
	bob := seedPeerHuman(t, env)

	type createdMsg struct {
		ID           string `json:"id"`
		DeliveryMode string `json:"delivery_mode"`
	}
	type queuedList struct {
		Items []struct {
			MessageID    string   `json:"message_id"`
			RoomID       string   `json:"room_id"`
			RawMessage   string   `json:"raw_message"`
			CanSteer     bool     `json:"can_steer"`
			RunIDs       []string `json:"run_ids"`
			TargetAgents []struct {
				ID string `json:"id"`
			} `json:"target_agents"`
		} `json:"items"`
	}
	type steerResp struct {
		MessageID    string `json:"message_id"`
		Status       string `json:"status"`
		SteeredCount int    `json:"steered_count"`
	}
	type cancelResp struct {
		MessageID     string `json:"message_id"`
		Status        string `json:"status"`
		CanceledCount int    `json:"canceled_count"`
	}
	postMsg := func(client *http.Client, roomID, bodyText, deliveryMode string, mentionOfficial bool, key string) createdMsg {
		t.Helper()
		payload := map[string]any{}
		if mentionOfficial {
			payload["raw_message"] = "@official " + bodyText
			payload["segments"] = []map[string]any{
				{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
				{"type": "text", "content": " " + bodyText},
			}
		} else {
			payload["raw_message"] = bodyText
			payload["segments"] = []map[string]any{
				{"type": "text", "content": bodyText},
			}
		}
		if deliveryMode != "" {
			payload["delivery_mode"] = deliveryMode
		}
		status, _, resp := env.request(client, http.MethodPost, "/v0/rooms/"+roomID+"/messages", payload, key)
		if status != http.StatusCreated {
			t.Fatalf("post message %s status=%d body=%s", key, status, resp)
		}
		var out createdMsg
		decode(t, resp, &out)
		return out
	}
	listQueued := func(client *http.Client, roomID string) queuedList {
		t.Helper()
		status, _, resp := env.request(client, http.MethodGet, "/v0/rooms/"+roomID+"/queued-messages", nil, "")
		if status != http.StatusOK {
			t.Fatalf("list queued status=%d body=%s", status, resp)
		}
		var out queuedList
		decode(t, resp, &out)
		return out
	}

	// 1. Direct Room: idle explicit steer falls back to queue; active run queues
	//    default messages sequentially and steers only on explicit delivery_mode='steer'.
	directStatus, _, directBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/direct-rooms", map[string]any{
		"peer_actor_id": "actor_acme_official",
	}, "qs-open-direct")
	if directStatus != http.StatusOK && directStatus != http.StatusCreated {
		t.Fatalf("open direct room status=%d body=%s", directStatus, directBody)
	}
	var directRoom struct {
		ID string `json:"id"`
	}
	decode(t, directBody, &directRoom)
	directCtx, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: directRoom.ID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	directKey := directCtx.Context.ContextKey

	// Invalid delivery_mode is rejected.
	badStatus, _, _ := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoom.ID+"/messages", map[string]any{
		"delivery_mode": "invalid",
		"raw_message":   "bad",
		"segments":      []map[string]any{{"type": "text", "content": "bad"}},
	}, "qs-bad-mode")
	if badStatus != http.StatusBadRequest {
		t.Fatalf("invalid delivery_mode status=%d want 400", badStatus)
	}

	// Idle explicit steer degrades smoothly into a queued Run.
	idleSteer := postMsg(alice, directRoom.ID, "first idle steer", "steer", false, "qs-direct-1")
	if idleSteer.DeliveryMode != "steer" {
		t.Fatalf("idleSteer delivery_mode=%q want steer", idleSteer.DeliveryMode)
	}
	directFirst := queuedRuntimeInbox(t, env.pool, directKey, idleSteer.ID)
	if directFirst.Status != "handled" || directFirst.RunID == "" {
		t.Fatalf("idle steer should enqueue a Run: %+v", directFirst)
	}
	if claimed, err := runtime.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "qs-claim-direct-1", ContextKey: directKey, Epoch: epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != directFirst.RunID {
		t.Fatalf("claim direct first run: %+v err=%v", claimed, err)
	}

	// Default message beside running Run queues instead of steering.
	directQueued := postMsg(alice, directRoom.ID, "queued follow-up", "", false, "qs-direct-2")
	if directQueued.DeliveryMode != "queue" {
		t.Fatalf("default delivery_mode=%q want queue", directQueued.DeliveryMode)
	}
	directQueuedInput := queuedRuntimeInbox(t, env.pool, directKey, directQueued.ID)
	if directQueuedInput.Status != "handled" || directQueuedInput.RunID == "" || directQueuedInput.RunID == directFirst.RunID || directQueuedInput.SteerGroupID != "" {
		t.Fatalf("default direct message did not queue behind running Run: %+v", directQueuedInput)
	}
	// Explicit steer beside running Run enters steering immediately.
	directSteer := postMsg(alice, directRoom.ID, "urgent steer", "steer", false, "qs-direct-3")
	directSteerInput := queuedRuntimeInbox(t, env.pool, directKey, directSteer.ID)
	if directSteerInput.Status != "steering" || directSteerInput.SteerGroupID == "" {
		t.Fatalf("explicit steer in direct room did not steer: %+v", directSteerInput)
	}
	// Finish running Run and confirm queued follow-up is claimed sequentially.
	if _, err := runtime.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: directKey, Epoch: epoch, RunID: directFirst.RunID, Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatal(err)
	}
	claimedNext, err := runtime.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "qs-claim-direct-2", ContextKey: directKey, Epoch: epoch,
	})
	if err != nil || claimedNext.Run == nil || claimedNext.Run.RunID != directQueuedInput.RunID {
		t.Fatalf("expected queued direct run %s next, got %+v err=%v", directQueuedInput.RunID, claimedNext, err)
	}
	if _, err := runtime.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: directKey, Epoch: epoch, RunID: directQueuedInput.RunID, Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Group Room + Thread: queued-messages list, promote-to-steer, partial
	//    cancel, authorization, silent empty-run cleanup, and internal wakes.
	roomID := createPrivateRoom(t, env, alice, "Queue Steer Room", "qs-room")
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official agent %d %s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob %d %s", status, body)
	}
	roomCtx, err := runtime.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	roomKey := roomCtx.Context.ContextKey

	rootMsg := postMsg(alice, roomID, "start work", "", true, "qs-room-root")
	rootInput := queuedRuntimeInbox(t, env.pool, roomKey, rootMsg.ID)
	if claimed, err := runtime.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "qs-claim-room-root", ContextKey: roomKey, Epoch: epoch,
	}); err != nil || claimed.Run == nil || claimed.Run.RunID != rootInput.RunID {
		t.Fatalf("claim room root run: %+v err=%v", claimed, err)
	}

	// Internal agent_runtime human_waiting (approval card) still steers immediately.
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,human_waiting)
		VALUES('qs-card-approval',$1,$2,'actor_acme_alice','approved','[{"type":"text","content":"approved"}]'::jsonb,'agent_runtime',true)`,
		acmeTenant, roomID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `SELECT queue_agent_inbox_notification($1,$2,$3,'qs-card-approval',99,true)`,
		roomKey, "room:"+roomID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	cardInput := queuedRuntimeInbox(t, env.pool, roomKey, "qs-card-approval")
	if cardInput.Status != "steering" || cardInput.SteerGroupID == "" {
		t.Fatalf("human_waiting agent_runtime was blocked by default queue: %+v", cardInput)
	}

	// Queue two messages M1 and M2 sharing one queued Run.
	m1 := postMsg(alice, roomID, "queued one", "", true, "qs-room-m1")
	m2 := postMsg(alice, roomID, "queued two", "", true, "qs-room-m2")
	m1In := queuedRuntimeInbox(t, env.pool, roomKey, m1.ID)
	m2In := queuedRuntimeInbox(t, env.pool, roomKey, m2.ID)
	if m1In.Status != "handled" || m2In.Status != "handled" || m1In.RunID == "" || m1In.RunID != m2In.RunID {
		t.Fatalf("expected M1 and M2 to share one queued Run: m1=%+v m2=%+v", m1In, m2In)
	}
	sharedQueuedRunID := m1In.RunID

	listed := listQueued(alice, roomID)
	if len(listed.Items) != 2 || listed.Items[0].MessageID != m1.ID || listed.Items[1].MessageID != m2.ID || !listed.Items[0].CanSteer {
		t.Fatalf("unexpected queued list: %+v", listed)
	}

	// Non-author non-owner (Bob) is forbidden from steering/canceling Alice's queued message.
	forbidStatus, _, _ := env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m1.ID+"/steer", nil, "")
	if forbidStatus != http.StatusForbidden {
		t.Fatalf("bob steer alice queued msg status=%d want 403", forbidStatus)
	}
	forbidCancel, _, _ := env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m1.ID+"/cancel", nil, "")
	if forbidCancel != http.StatusForbidden {
		t.Fatalf("bob cancel alice queued msg status=%d want 403", forbidCancel)
	}

	// Promote M1 to steer; M2 stays queued in the shared Run.
	stStatus, _, stBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m1.ID+"/steer", nil, "")
	if stStatus != http.StatusOK {
		t.Fatalf("steer M1 status=%d body=%s", stStatus, stBody)
	}
	var stResult steerResp
	decode(t, stBody, &stResult)
	if stResult.Status != "steered" || stResult.SteeredCount != 1 {
		t.Fatalf("steer M1 result=%+v", stResult)
	}
	m1After := queuedRuntimeInbox(t, env.pool, roomKey, m1.ID)
	if m1After.Status != "steering" || m1After.SteerGroupID == "" || m1After.RunID != "" {
		t.Fatalf("M1 not promoted to steering: %+v", m1After)
	}
	var m1PayloadMode, m1RowMode string
	if err := env.pool.QueryRow(t.Context(), `SELECT payload->'acceptedNotification'->'messages'->0->>'deliveryMode' FROM agent_runtime_inputs WHERE input_id=$1`, m1After.InputID).Scan(&m1PayloadMode); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT delivery_mode FROM messages WHERE id=$1`, m1.ID).Scan(&m1RowMode); err != nil {
		t.Fatal(err)
	}
	if m1PayloadMode != "steer" || m1RowMode != "steer" {
		t.Fatalf("promoted M1 deliveryMode payload=%q row=%q want steer", m1PayloadMode, m1RowMode)
	}
	// Cancel M2; shared queued Run becomes empty and is silently canceled with status_room_id NULL.
	cnStatus, _, cnBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m2.ID+"/cancel", nil, "")
	if cnStatus != http.StatusOK {
		t.Fatalf("cancel M2 status=%d body=%s", cnStatus, cnBody)
	}
	var cnResult cancelResp
	decode(t, cnBody, &cnResult)
	if cnResult.Status != "canceled" || cnResult.CanceledCount != 1 {
		t.Fatalf("cancel M2 result=%+v", cnResult)
	}
	var emptyRunStatus string
	var emptyRunRoomID *string
	if err := env.pool.QueryRow(t.Context(), `SELECT status, status_room_id FROM agent_local_runs WHERE run_id=$1`, sharedQueuedRunID).Scan(&emptyRunStatus, &emptyRunRoomID); err != nil {
		t.Fatal(err)
	}
	if emptyRunStatus != "canceled" || emptyRunRoomID != nil {
		t.Fatalf("empty queued run not silently canceled: status=%q status_room_id=%v", emptyRunStatus, emptyRunRoomID)
	}
	if got := listQueued(alice, roomID); len(got.Items) != 0 {
		t.Fatalf("expected empty queued list after steer+cancel, got %+v", got)
	}
	// Queue M3 and M4 together, cancel ONLY M3, and verify M4 remains claimable after root Run finishes.
	m3 := postMsg(alice, roomID, "queued three cancel me", "", true, "qs-room-m3")
	m4 := postMsg(alice, roomID, "queued four keep me", "", true, "qs-room-m4")
	m4In := queuedRuntimeInbox(t, env.pool, roomKey, m4.ID)
	cn3Status, _, _ := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m3.ID+"/cancel", nil, "")
	if cn3Status != http.StatusOK {
		t.Fatalf("cancel M3 status=%d", cn3Status)
	}
	// Verify Thread Room enforces same-Inbox isolation while parent Room Run is
	// active (queued in Thread with can_steer=false, no cross-Thread steer), then
	// supports explicit steer once the Thread's own Run is running.
	thStatus, _, thBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages/"+rootMsg.ID+"/thread", nil, "qs-open-thread")
	if thStatus != http.StatusOK && thStatus != http.StatusCreated {
		t.Fatalf("open thread status=%d body=%s", thStatus, thBody)
	}
	var threadResp struct {
		Room struct {
			ID string `json:"id"`
		} `json:"room"`
	}
	decode(t, thBody, &threadResp)
	threadRoomID := threadResp.Room.ID
	thQueued := postMsg(alice, threadRoomID, "thread queued reply", "", true, "qs-thread-1")
	thQueuedIn := queuedRuntimeInbox(t, env.pool, roomKey, thQueued.ID)
	if thQueuedIn.Status != "handled" || thQueuedIn.RunID == "" {
		t.Fatalf("thread default reply did not queue: %+v", thQueuedIn)
	}
	if got := listQueued(alice, threadRoomID); len(got.Items) != 1 || got.Items[0].MessageID != thQueued.ID || got.Items[0].CanSteer {
		t.Fatalf("thread queued list while parent Room Run is active should have can_steer=false: %+v", got)
	}
	thCrossSteer := postMsg(alice, threadRoomID, "thread cross-inbox steer attempt", "steer", true, "qs-thread-2")
	thCrossSteerIn := queuedRuntimeInbox(t, env.pool, roomKey, thCrossSteer.ID)
	if thCrossSteerIn.Status != "handled" || thCrossSteerIn.SteerGroupID != "" || thCrossSteerIn.RunID == "" {
		t.Fatalf("thread explicit steer while parent Room Run is active must not cross-steer parent Run: %+v", thCrossSteerIn)
	}

	// Finish room root Run and verify M4's shared Run is claimed with only M4 (not canceled M3).
	if _, err := runtime.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: roomKey, Epoch: epoch, RunID: rootInput.RunID, Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatal(err)
	}
	claimedM4, err := runtime.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "qs-claim-m4", ContextKey: roomKey, Epoch: epoch,
	})
	if err != nil || claimedM4.Run == nil || claimedM4.Run.RunID != m4In.RunID || len(claimedM4.Run.Inputs) != 1 || claimedM4.Run.Inputs[0].SourceMessageID != m4.ID {
		t.Fatalf("expected M4-only claim for run %s, got %+v err=%v", m4In.RunID, claimedM4, err)
	}
	if _, err := runtime.FinishLocalRun(t.Context(), agentruntimestate.FinishLocalRunInput{
		ContextKey: roomKey, Epoch: epoch, RunID: claimedM4.Run.RunID, Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatal(err)
	}
	// Claim the Thread's own Run and verify same-Thread explicit steer succeeds.
	claimedThread, err := runtime.ClaimLocalRun(t.Context(), agentruntimestate.ClaimLocalRunInput{
		ClaimID: "qs-claim-thread", ContextKey: roomKey, Epoch: epoch,
	})
	if err != nil || claimedThread.Run == nil || claimedThread.Run.RunID != thQueuedIn.RunID {
		t.Fatalf("expected thread run %s claim, got %+v err=%v", thQueuedIn.RunID, claimedThread, err)
	}
	thSteer := postMsg(alice, threadRoomID, "thread same-inbox steer reply", "steer", true, "qs-thread-3")
	thSteerIn := queuedRuntimeInbox(t, env.pool, roomKey, thSteer.ID)
	if thSteerIn.Status != "steering" || thSteerIn.SteerGroupID == "" {
		t.Fatalf("thread same-inbox explicit steer did not steer active Thread Run: %+v", thSteerIn)
	}
}
