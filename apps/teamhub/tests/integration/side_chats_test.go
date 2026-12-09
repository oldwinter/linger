package integration_test

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDirectRoomSideChatLifecycleAndConcurrency(t *testing.T) {
	allowParallelIntegrationTest(t)
	agentManagement := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnv(t, agentManagement)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Register a sponsor-owned Agent and open its main 1:1 Direct Room.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "SideChat Agent " + suffix,
		"instructions":     "Assist with parallel Side Chats.",
		"runtime":          fixtureRuntime("gpt-5"),
		"visibility_scope": "sponsor",
	}, "side-chat-agent-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create Agent status=%d body=%s", status, body)
	}
	var registered struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, body, &registered)

	directRes := requestDirectRoom(alice, env.server.URL, registered.Actor.ID)
	if directRes.err != nil || (directRes.status != http.StatusCreated && directRes.status != http.StatusOK) {
		t.Fatalf("open Direct Room status=%d err=%v body=%s", directRes.status, directRes.err, directRes.body)
	}
	directRoomID := directRes.roomID

	// Post a message in the main Direct Room so we can test forking from it.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/messages", map[string]any{
		"raw_message": "Let us evaluate migration options for PostgreSQL 17.",
		"segments":    []map[string]any{{"type": "text", "content": "Let us evaluate migration options for PostgreSQL 17."}},
	}, "side-chat-root-msg-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("post main Direct Room message status=%d body=%s", status, body)
	}
	var rootMsg struct {
		ID string `json:"id"`
	}
	decode(t, body, &rootMsg)

	// 1. Create an unnamed Side Chat with zero approval cards.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/side-chats", map[string]any{}, "")
	if status != http.StatusCreated {
		t.Fatalf("create unnamed Side Chat status=%d body=%s", status, body)
	}
	var sc1 struct {
		ID                 string `json:"id"`
		SideChatOfRoomID   string `json:"side_chat_of_room_id"`
		Title              string `json:"title"`
		RunState           string `json:"run_state"`
		UnreadMessageCount int64  `json:"unread_message_count"`
	}
	decode(t, body, &sc1)
	if sc1.ID == "" || sc1.ID == directRoomID || sc1.SideChatOfRoomID != directRoomID {
		t.Fatalf("unexpected Side Chat payload: %+v", sc1)
	}
	if sc1.Title != "Side Chat" || sc1.RunState != "idle" || sc1.UnreadMessageCount != 0 {
		t.Fatalf("unexpected initial Side Chat fields: %+v", sc1)
	}

	// 2. Create a second Side Chat forked from rootMsg (verifies no rooms_direct_pair_key conflict).
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/side-chats", map[string]any{
		"forked_from_message_id": rootMsg.ID,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create forked Side Chat status=%d body=%s", status, body)
	}
	var sc2 struct {
		ID                  string `json:"id"`
		Title               string `json:"title"`
		ForkedFromMessageID string `json:"forked_from_message_id"`
		UnreadMessageCount  int64  `json:"unread_message_count"`
	}
	decode(t, body, &sc2)
	if sc2.ID == "" || sc2.ID == sc1.ID || sc2.ForkedFromMessageID != rootMsg.ID {
		t.Fatalf("unexpected forked Side Chat: %+v", sc2)
	}
	if sc2.UnreadMessageCount != 0 {
		t.Fatalf("forked opening context card must not leave unread messages: %d", sc2.UnreadMessageCount)
	}

	// Verify independent Meta Execution Contexts with room_kind='direct'.
	assertAgentRoomMetaContextKind(t, env.pool, registered.Actor.ID, directRoomID, "direct")
	assertAgentRoomMetaContextKind(t, env.pool, registered.Actor.ID, sc1.ID, "direct")
	assertAgentRoomMetaContextKind(t, env.pool, registered.Actor.ID, sc2.ID, "direct")

	var mainCtxKey, sc1CtxKey, sc2CtxKey string
	if err := env.pool.QueryRow(t.Context(), `SELECT context_key FROM agent_execution_contexts WHERE agent_actor_id=$1 AND room_id=$2 AND context_kind='meta'`, registered.Actor.ID, directRoomID).Scan(&mainCtxKey); err != nil {
		t.Fatalf("query main context_key: %v", err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT context_key FROM agent_execution_contexts WHERE agent_actor_id=$1 AND room_id=$2 AND context_kind='meta'`, registered.Actor.ID, sc1.ID).Scan(&sc1CtxKey); err != nil {
		t.Fatalf("query sc1 context_key: %v", err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT context_key FROM agent_execution_contexts WHERE agent_actor_id=$1 AND room_id=$2 AND context_kind='meta'`, registered.Actor.ID, sc2.ID).Scan(&sc2CtxKey); err != nil {
		t.Fatalf("query sc2 context_key: %v", err)
	}
	if mainCtxKey == sc1CtxKey || mainCtxKey == sc2CtxKey || sc1CtxKey == sc2CtxKey {
		t.Fatalf("Side Chats must own distinct Meta context_keys: main=%q sc1=%q sc2=%q", mainCtxKey, sc1CtxKey, sc2CtxKey)
	}

	// Verify GET /v0/rooms/:sideChatId returns direct kind + side_chat metadata.
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+sc2.ID, nil, "")
	if status != http.StatusOK {
		t.Fatalf("get Side Chat room status=%d body=%s", status, body)
	}
	var roomDetail struct {
		Kind                string `json:"kind"`
		SideChatOfRoomID    string `json:"side_chat_of_room_id"`
		ForkedFromMessageID string `json:"forked_from_message_id"`
		DirectPeer          *struct {
			ID string `json:"id"`
		} `json:"direct_peer"`
	}
	decode(t, body, &roomDetail)
	if roomDetail.Kind != "direct" || roomDetail.SideChatOfRoomID != directRoomID || roomDetail.ForkedFromMessageID != rootMsg.ID || roomDetail.DirectPeer == nil || roomDetail.DirectPeer.ID != registered.Actor.ID {
		t.Fatalf("unexpected Side Chat room detail: %+v", roomDetail)
	}

	// Verify Side Chats do NOT pollute GET /v0/tenants/:tenantId/rooms.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/rooms?limit=100", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list tenant rooms status=%d body=%s", status, body)
	}
	var roomList struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	decode(t, body, &roomList)
	for _, item := range roomList.Items {
		if item.ID == sc1.ID || item.ID == sc2.ID {
			t.Fatalf("Side Chat %s leaked into top-level room list", item.ID)
		}
	}

	// Verify sending a plain Human message in sc1 (NO @mention):
	//  - wakes sc1's independent Meta Context (disposition='notify', mentioned=true)
	//  - routes ONLY to sc1CtxKey (never mainCtxKey)
	//  - auto-titles the unnamed Side Chat!
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+sc1.ID+"/messages", map[string]any{
		"raw_message": "Compare connection pooling options for PgBouncer",
		"segments":    []map[string]any{{"type": "text", "content": "Compare connection pooling options for PgBouncer"}},
	}, "side-chat-first-msg-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("send Side Chat message status=%d body=%s", status, body)
	}
	var firstMsg struct {
		ID string `json:"id"`
	}
	decode(t, body, &firstMsg)

	var recipientCtxKey, recipientAgentID string
	if err := env.pool.QueryRow(t.Context(), `SELECT context_key, agent_actor_id FROM agent_inbox_recipients($1)`, "room:"+sc1.ID).Scan(&recipientCtxKey, &recipientAgentID); err != nil {
		t.Fatalf("query agent_inbox_recipients for side chat: %v", err)
	}
	if recipientCtxKey != sc1CtxKey || recipientAgentID != registered.Actor.ID {
		t.Fatalf("side chat recipient=(%q,%q), want (%q,%q)", recipientCtxKey, recipientAgentID, sc1CtxKey, registered.Actor.ID)
	}
	var disposition string
	var mentioned bool
	if err := env.pool.QueryRow(t.Context(), `SELECT disposition, mentioned FROM agent_inbox_message_disposition($1,$2,$3,$4,$5)`, acmeTenant, registered.Actor.ID, sc1CtxKey, "room:"+sc1.ID, firstMsg.ID).Scan(&disposition, &mentioned); err != nil {
		t.Fatalf("query agent_inbox_message_disposition: %v", err)
	}
	if disposition != "notify" || !mentioned {
		t.Fatalf("unmentioned Human message in Side Chat got disposition=%q mentioned=%v, want notify/true", disposition, mentioned)
	}

	// Verify auto-title updated sc1's title.
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+directRoomID+"/side-chats", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list Side Chats status=%d body=%s", status, body)
	}
	var listResp struct {
		Items []struct {
			ID         string  `json:"id"`
			Title      string  `json:"title"`
			ArchivedAt *string `json:"archived_at"`
		} `json:"items"`
	}
	decode(t, body, &listResp)
	if len(listResp.Items) != 2 {
		t.Fatalf("expected 2 active Side Chats, got %d: %s", len(listResp.Items), body)
	}
	var sc1Title string
	for _, item := range listResp.Items {
		if item.ID == sc1.ID {
			sc1Title = item.Title
		}
	}
	if !strings.HasPrefix(sc1Title, "Compare connection pooling") {
		t.Fatalf("expected sc1 auto-title from first message, got %q", sc1Title)
	}

	// Verify fixed membership: inviting another member to Side Chat is rejected.
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+sc1.ID+"/members/actor_acme_official", map[string]any{"role": "member"}, "")
	if status != http.StatusConflict || !containsJSONText(body, "DIRECT_ROOM_IMMUTABLE") {
		t.Fatalf("expected Side Chat member mutation to be rejected, status=%d body=%s", status, body)
	}

	// Verify rename + archive + include_archived filter + restore.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/rooms/"+directRoomID+"/side-chats/"+sc1.ID, map[string]any{
		"title":    "PgBouncer tuning",
		"archived": true,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("patch Side Chat status=%d body=%s", status, body)
	}
	var patched struct {
		Title      string  `json:"title"`
		ArchivedAt *string `json:"archived_at"`
	}
	decode(t, body, &patched)
	if patched.Title != "PgBouncer tuning" || patched.ArchivedAt == nil {
		t.Fatalf("unexpected patched Side Chat: %+v", patched)
	}

	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+directRoomID+"/side-chats", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list active Side Chats status=%d body=%s", status, body)
	}
	decode(t, body, &listResp)
	if len(listResp.Items) != 1 || listResp.Items[0].ID != sc2.ID {
		t.Fatalf("expected only sc2 when include_archived=false, got %+v", listResp.Items)
	}

	// Verify tenant-wide Side Chat index returns active Side Chats by default
	// and includes archived items when include_archived=true.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/side-chats", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list tenant active Side Chats status=%d body=%s", status, body)
	}
	decode(t, body, &listResp)
	if len(listResp.Items) != 1 || listResp.Items[0].ID != sc2.ID {
		t.Fatalf("expected only active sc2 from tenant Side Chats index, got %+v", listResp.Items)
	}

	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/side-chats?include_archived=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list tenant all Side Chats status=%d body=%s", status, body)
	}
	decode(t, body, &listResp)
	if len(listResp.Items) != 2 {
		t.Fatalf("expected 2 Side Chats from tenant index with include_archived=true, got %d", len(listResp.Items))
	}

	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+directRoomID+"/side-chats?include_archived=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list all Side Chats status=%d body=%s", status, body)
	}
	decode(t, body, &listResp)
	if len(listResp.Items) != 2 {
		t.Fatalf("expected 2 Side Chats with include_archived=true, got %d", len(listResp.Items))
	}

	// Restore sc1 and post recap back to main Direct Room with archive=true.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/rooms/"+directRoomID+"/side-chats/"+sc1.ID, map[string]any{
		"archived": false,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("restore Side Chat status=%d body=%s", status, body)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/side-chats/"+sc1.ID+"/recap", map[string]any{
		"summary": "Use transaction pooling with max_client_conn=500.",
		"archive": true,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("recap Side Chat status=%d body=%s", status, body)
	}
	var recapResp struct {
		SideChat struct {
			ID         string  `json:"id"`
			ArchivedAt *string `json:"archived_at"`
		} `json:"side_chat"`
		Message struct {
			ID         string `json:"id"`
			RoomID     string `json:"room_id"`
			CardTitle  string `json:"card_title"`
			RawMessage string `json:"raw_message"`
		} `json:"message"`
	}
	decode(t, body, &recapResp)
	if recapResp.SideChat.ArchivedAt == nil {
		t.Fatalf("expected recap with archive=true to archive Side Chat")
	}
	if recapResp.Message.RoomID != directRoomID || !strings.Contains(recapResp.Message.CardTitle, "PgBouncer tuning") || !strings.Contains(recapResp.Message.RawMessage, sc1.ID) {
		t.Fatalf("unexpected recap message: %+v", recapResp.Message)
	}

	// Verify recap card authored by Agent does not spuriously wake the main Direct Room Agent.
	if err := env.pool.QueryRow(t.Context(), `SELECT disposition FROM agent_inbox_message_disposition($1,$2,$3,$4,$5)`, acmeTenant, registered.Actor.ID, mainCtxKey, "room:"+directRoomID, recapResp.Message.ID).Scan(&disposition); err != nil {
		t.Fatalf("query main chat recap disposition: %v", err)
	}
	if disposition != "skip" {
		t.Fatalf("recap card in main Direct Room got disposition=%q, want skip", disposition)
	}

	// Verify non-direct group Room cannot host Side Chats.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/rooms", map[string]any{
		"name": "Group Room " + suffix,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create group room status=%d body=%s", status, body)
	}
	var groupRoom struct {
		ID string `json:"id"`
	}
	decode(t, body, &groupRoom)
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoom.ID+"/side-chats", map[string]any{}, "")
	if status != http.StatusConflict || !containsJSONText(body, "SIDE_CHAT_PARENT_NOT_DIRECT") {
		t.Fatalf("expected SIDE_CHAT_PARENT_NOT_DIRECT on group room, status=%d body=%s", status, body)
	}
}
