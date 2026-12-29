package integration_test

import (
	"bytes"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
)

func TestWithdrawnQueuedMessageClosedAcrossHTTPAndAgentViews(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	runtime := agentruntimestate.New(env.pool)
	startRuntimeEpoch(t, runtime, "withdraw-3253-epoch")

	// Room 1: normal M1 followed by queued M2 (@Bob + secret + @official), then withdraw M2.
	roomID := createPrivateRoom(t, env, alice, "Withdraw Audit Room", "w3253-room-main")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent: %d %s", code, body)
	}
	if _, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomID}, TargetResidency: "active",
	}); err != nil {
		t.Fatalf("EnsureContext main: %v", err)
	}

	// Room 2: sole queued message withdrawn -> empty preview and 0 unreads.
	soleRoomID := createPrivateRoom(t, env, alice, "Withdraw Sole Room", "w3253-room-sole")
	if code, body := putRoomMember(t, env, alice, soleRoomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob sole: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, soleRoomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent sole: %d %s", code, body)
	}
	if _, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: soleRoomID}, TargetResidency: "active",
	}); err != nil {
		t.Fatalf("EnsureContext sole: %v", err)
	}

	const (
		m1Body     = "Visible baseline alpha_http_3253"
		secretText = "classified_omega_3253_payload"
		soleSecret = "sole_room_omega_3253_payload"
	)

	m1ID := createHumanMessage(t, env, alice, roomID, m1Body, "w3253-m1")

	postMentioned := func(targetRoom, key, body string) string {
		t.Helper()
		payload := map[string]any{
			"raw_message": "@Bob @official " + body,
			"segments": []map[string]any{
				{"type": "reference", "content": "@Bob", "target": "actor_acme_bob", "target_type": "user"},
				{"type": "text", "content": " "},
				{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
				{"type": "text", "content": " " + body},
			},
		}
		code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+targetRoom+"/messages", payload, key)
		if code != http.StatusCreated {
			t.Fatalf("post %s: %d %s", key, code, raw)
		}
		var created struct {
			ID string `json:"id"`
		}
		decode(t, raw, &created)
		return created.ID
	}

	m2ID := postMentioned(roomID, "w3253-m2", secretText)
	soleMsgID := postMentioned(soleRoomID, "w3253-sole", soleSecret)

	// Place a reaction on m2 before withdrawal to confirm cleanup + event masking.
	if code, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/messages/"+m2ID+"/reactions/tada", nil, ""); code != http.StatusNoContent {
		t.Fatalf("pre-withdrawal react: %d %s", code, body)
	}

	// Withdraw both queued messages via HTTP.
	for _, pair := range [][2]string{{roomID, m2ID}, {soleRoomID, soleMsgID}} {
		code, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+pair[0]+"/queued-messages/"+pair[1]+"/cancel", nil, "")
		if code != http.StatusOK || !bytes.Contains(body, []byte(`"canceled"`)) {
			t.Fatalf("withdraw %s: %d %s", pair[1], code, body)
		}
	}

	// Idempotent repeat withdrawal remains 200 OK ("not_queued").
	if code, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m2ID+"/cancel", nil, ""); code != http.StatusOK || !bytes.Contains(body, []byte(`"not_queued"`)) {
		t.Fatalf("repeat withdraw: %d %s", code, body)
	}

	// 1. Timeline hides m2 and keeps m1.
	code, _, timeline := env.request(bob, http.MethodGet, "/v0/rooms/"+roomID+"/messages", nil, "")
	if code != http.StatusOK || bytes.Contains(timeline, []byte(secretText)) || bytes.Contains(timeline, []byte(m2ID)) || !bytes.Contains(timeline, []byte(m1ID)) {
		t.Fatalf("timeline leak/loss: %d %s", code, timeline)
	}

	// 2. Single-room & tenant-wide search return 0 hits for withdrawn secret, while M1 still hits.
	for _, qv := range []url.Values{
		{"room_id": {roomID}, "q": {secretText}},
		{"q": {secretText}},
		{"room_id": {soleRoomID}, "q": {soleSecret}},
		{"q": {soleSecret}},
	} {
		status, page := searchMessages(t, env, bob, acmeTenant, qv)
		if status != http.StatusOK || len(page.Items) != 0 {
			t.Fatalf("search(%v) leaked withdrawn message: status=%d items=%+v", qv, status, page.Items)
		}
	}
	status, m1Page := searchMessages(t, env, bob, acmeTenant, url.Values{"room_id": {roomID}, "q": {"alpha_http_3253"}})
	if status != http.StatusOK || len(m1Page.Items) != 1 || m1Page.Items[0].Message.ID != m1ID {
		t.Fatalf("search M1 failed: status=%d items=%+v", status, m1Page.Items)
	}

	// 3. Room list preview and unreads fall back to M1 (and empty/0 for soleRoomID).
	mainItem := roomListItemByID(t, env, bob, roomID)
	if mainItem.LatestMessage == nil || mainItem.LatestMessage.ID != m1ID || mainItem.LatestMessage.RawMessage != m1Body ||
		mainItem.UnreadMessageCount != 1 || mainItem.UnreadMentionCount != 0 {
		t.Fatalf("main room list item mismatch: %+v latest=%+v", mainItem, mainItem.LatestMessage)
	}
	soleItem := roomListItemByID(t, env, bob, soleRoomID)
	if soleItem.LatestMessage != nil || soleItem.UnreadMessageCount != 0 || soleItem.UnreadMentionCount != 0 {
		t.Fatalf("sole room list item leaked withdrawn msg: %+v latest=%+v", soleItem, soleItem.LatestMessage)
	}

	// 4. Human reaction (PUT and DELETE) on withdrawn message -> 404 NOT_FOUND.
	for _, method := range []string{http.MethodPut, http.MethodDelete} {
		if code, _, body := env.request(bob, method, "/v0/rooms/"+roomID+"/messages/"+m2ID+"/reactions/tada", nil, ""); code != http.StatusNotFound {
			t.Fatalf("human %s reaction on withdrawn msg: %d %s, want 404", method, code, body)
		}
	}
	// Normal M1 still accepts reactions.
	if code, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/messages/"+m1ID+"/reactions/tada", nil, ""); code != http.StatusNoContent {
		t.Fatalf("human react on M1: %d %s", code, body)
	}

	// 5. Agent emoji reaction on withdrawn message -> 403 forbidden.
	issued, err := agentcredential.New(env.pool).IssueManaged(ctx, acmeOfficialAgentManagementID, "emoji-3253")
	if err != nil {
		t.Fatalf("IssueManaged: %v", err)
	}
	if code, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/emoji-reactions", map[string]any{
		"invocation_id": mcpFileInvocationID("emoji-3253-withdrawn"),
		"message_id":    m2ID,
		"emoji":         "tada",
	}); code != http.StatusForbidden {
		t.Fatalf("agent react on withdrawn msg: %d %s, want 403", code, body)
	}
	if code, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/emoji-reactions", map[string]any{
		"invocation_id": mcpFileInvocationID("emoji-3253-m1"),
		"message_id":    m1ID,
		"emoji":         "tada",
	}); code != http.StatusOK {
		t.Fatalf("agent react on M1: %d %s, want 200", code, body)
	}

	// 6. Thread creation on withdrawn message -> 404 NOT_FOUND; M1 thread creation still succeeds.
	if code, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/messages/"+m2ID+"/thread", nil, "w3253-thread-withdrawn"); code != http.StatusNotFound {
		t.Fatalf("thread on withdrawn msg: %d %s, want 404", code, body)
	}
	m1Thread := requestMessageThread(t, env, bob, roomID, m1ID, "w3253-thread-m1")
	if m1Thread.status != http.StatusCreated {
		t.Fatalf("thread on M1: %d %s", m1Thread.status, m1Thread.body)
	}

	// 7. Agent catch-up highlights exclude withdrawn messages.
	collab := collaboration.New(env.pool, nil, nil, nil, nil, nil)
	highlights, err := collab.ListAgentRoomCatchupMessages(ctx, acmeTenant, "actor_acme_official", roomID, time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour), 20)
	if err != nil {
		t.Fatalf("AgentCatchupHighlights: %v", err)
	}
	if len(highlights.Items) != 1 || highlights.Items[0].MessageID != m1ID {
		t.Fatalf("AgentCatchupHighlights = %+v, want only %s", highlights.Items, m1ID)
	}
	for _, h := range highlights.Items {
		if strings.Contains(h.Excerpt, secretText) || h.MessageID == m2ID {
			t.Fatalf("AgentCatchupHighlights leaked withdrawn message: %+v", h)
		}
	}

	// 8. Room event replay hides both withdrawn message.created and pre-withdrawal reaction event.
	_, replayed := humanRoomEventsAfter(t, env, bob, roomID, 0)
	if bytes.Contains(replayed, []byte(secretText)) || bytes.Contains(replayed, []byte(m2ID)) {
		t.Fatalf("event replay leaked withdrawn message or reaction: %s", replayed)
	}
}
