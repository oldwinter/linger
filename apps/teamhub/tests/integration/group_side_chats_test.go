package integration_test

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
)

func TestGroupRoomSideChatsLifecycleAndEveryoneMentionRouting(t *testing.T) {
	allowParallelIntegrationTest(t)
	agentManagement := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnv(t, agentManagement)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	registerAgent := func(name string) (actorID, managementID string) {
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
			"name":             name + " " + suffix,
			"instructions":     "Collaborate cleanly inside Group Rooms and Group Threads.",
			"runtime":          fixtureRuntime("gpt-5"),
			"visibility_scope": "workspace",
		}, "grp-sc-agent-"+strings.ToLower(strings.ReplaceAll(name, " ", "-"))+"-"+suffix)
		if status != http.StatusCreated {
			t.Fatalf("create Agent %s status=%d body=%s", name, status, body)
		}
		var resp struct {
			Actor struct {
				ID string `json:"id"`
			} `json:"actor"`
		}
		decode(t, body, &resp)
		if err := env.pool.QueryRow(t.Context(),
			`SELECT agent_management_id FROM agent_registrations WHERE actor_id=$1`,
			resp.Actor.ID,
		).Scan(&managementID); err != nil {
			t.Fatalf("query management_id for %s: %v", name, err)
		}
		return resp.Actor.ID, managementID
	}

	agentAID, agentAMgmtID := registerAgent("Alpha Bot")
	agentBID, _ := registerAgent("Beta Bot")
	agentCID, _ := registerAgent("Gamma Bot")

	// Create a Group Room with Alice (owner), Bob, Alpha Bot, and Beta Bot.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/rooms", map[string]any{
		"name": "Release War Room " + suffix,
	}, "grp-sc-room-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create Group Room status=%d body=%s", status, body)
	}
	var groupRoom struct {
		ID string `json:"id"`
	}
	decode(t, body, &groupRoom)
	for _, memberID := range []string{"actor_acme_bob", agentAID, agentBID} {
		if mStatus, mBody := putRoomMember(t, env, alice, groupRoom.ID, memberID, "member"); mStatus != http.StatusOK {
			t.Fatalf("add %s to Group Room status=%d body=%s", memberID, mStatus, mBody)
		}
	}

	// 1. Create two standard Group Side Chats (Threads) on the Group Room.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoom.ID+"/side-chats", map[string]any{}, "")
	if status != http.StatusCreated {
		t.Fatalf("create Group Side Chat 1 status=%d body=%s", status, body)
	}
	var sc1 struct {
		ID                 string `json:"id"`
		SideChatOfRoomID   string `json:"side_chat_of_room_id"`
		SideChatKind       string `json:"side_chat_kind"`
		Title              string `json:"title"`
		RunState           string `json:"run_state"`
		UnreadMessageCount int64  `json:"unread_message_count"`
	}
	decode(t, body, &sc1)
	if sc1.ID == "" || sc1.SideChatOfRoomID != groupRoom.ID || sc1.SideChatKind != "standard" || sc1.Title != "New thread" {
		t.Fatalf("unexpected Group Side Chat 1 payload: %+v", sc1)
	}

	status, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoom.ID+"/side-chats", map[string]any{
		"title": "Latency investigation",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create Group Side Chat 2 by Bob status=%d body=%s", status, body)
	}
	var sc2 struct {
		ID    string `json:"id"`
		Title string `json:"title"`
	}
	decode(t, body, &sc2)
	if sc2.ID == "" || sc2.ID == sc1.ID || sc2.Title != "Latency investigation" {
		t.Fatalf("unexpected Group Side Chat 2 payload: %+v", sc2)
	}

	// Verify GET /v0/rooms/:sc1 returns kind="room" with side_chat_of_room_id and nil direct_peer.
	status, _, body = env.request(bob, http.MethodGet, "/v0/rooms/"+sc1.ID, nil, "")
	if status != http.StatusOK {
		t.Fatalf("Bob get Group Side Chat 1 status=%d body=%s", status, body)
	}
	var sc1Room struct {
		Kind             string `json:"kind"`
		SideChatOfRoomID string `json:"side_chat_of_room_id"`
		SideChatKind     string `json:"side_chat_kind"`
		DirectPeer       *struct {
			ID string `json:"id"`
		} `json:"direct_peer"`
	}
	decode(t, body, &sc1Room)
	if sc1Room.Kind != "room" || sc1Room.SideChatOfRoomID != groupRoom.ID || sc1Room.SideChatKind != "standard" || sc1Room.DirectPeer != nil {
		t.Fatalf("unexpected Group Side Chat room detail: %+v", sc1Room)
	}

	// Both Alice and Bob see both Group Side Chats in room-scoped and tenant-scoped lists,
	// while neither leaks into GET /v0/tenants/:tenantId/rooms.
	for _, tc := range []struct {
		name   string
		client *http.Client
		path   string
	}{
		{"alice room list", alice, "/v0/rooms/" + groupRoom.ID + "/side-chats"},
		{"bob room list", bob, "/v0/rooms/" + groupRoom.ID + "/side-chats"},
		{"bob tenant list", bob, "/v0/tenants/" + acmeTenant + "/side-chats"},
	} {
		status, _, body = env.request(tc.client, http.MethodGet, tc.path, nil, "")
		if status != http.StatusOK {
			t.Fatalf("%s status=%d body=%s", tc.name, status, body)
		}
		var listed struct {
			Items []struct {
				ID string `json:"id"`
			} `json:"items"`
		}
		decode(t, body, &listed)
		found1, found2 := false, false
		for _, item := range listed.Items {
			if item.ID == sc1.ID {
				found1 = true
			}
			if item.ID == sc2.ID {
				found2 = true
			}
		}
		if !found1 || !found2 {
			t.Fatalf("%s missing Group Side Chats: sc1=%v sc2=%v body=%s", tc.name, found1, found2, body)
		}
	}

	// Verify independent Meta Execution Contexts with room_kind='collaboration' (NOT 'direct').
	assertAgentRoomMetaContextKind(t, env.pool, agentAID, groupRoom.ID, "collaboration")
	assertAgentRoomMetaContextKind(t, env.pool, agentAID, sc1.ID, "collaboration")
	assertAgentRoomMetaContextKind(t, env.pool, agentAID, sc2.ID, "collaboration")
	assertAgentRoomMetaContextKind(t, env.pool, agentBID, groupRoom.ID, "collaboration")
	assertAgentRoomMetaContextKind(t, env.pool, agentBID, sc1.ID, "collaboration")

	queryCtxKey := func(agentID, roomID string) string {
		var key string
		if err := env.pool.QueryRow(t.Context(), `
			SELECT context_key FROM agent_execution_contexts
			WHERE agent_actor_id=$1 AND room_id=$2 AND context_kind='meta' AND terminal_reason IS NULL`,
			agentID, roomID,
		).Scan(&key); err != nil {
			t.Fatalf("query meta context (%s, %s): %v", agentID, roomID, err)
		}
		return key
	}

	mainCtxA := queryCtxKey(agentAID, groupRoom.ID)
	mainCtxB := queryCtxKey(agentBID, groupRoom.ID)
	sc1CtxA := queryCtxKey(agentAID, sc1.ID)
	sc1CtxB := queryCtxKey(agentBID, sc1.ID)
	sc2CtxA := queryCtxKey(agentAID, sc2.ID)
	if mainCtxA == sc1CtxA || sc1CtxA == sc2CtxA {
		t.Fatalf("Group Side Chats must have isolated Meta Contexts: main=%q sc1=%q sc2=%q", mainCtxA, sc1CtxA, sc2CtxA)
	}

	queryDisposition := func(agentID, ctxKey, roomID, msgID string) (string, bool) {
		var disp string
		var mentioned bool
		if err := env.pool.QueryRow(t.Context(),
			`SELECT disposition, mentioned FROM agent_inbox_message_disposition($1,$2,$3,$4,$5)`,
			acmeTenant, agentID, ctxKey, "room:"+roomID, msgID,
		).Scan(&disp, &mentioned); err != nil {
			t.Fatalf("disposition(%s, %s, %s): %v", agentID, roomID, msgID, err)
		}
		return disp, mentioned
	}

	postMessage := func(client *http.Client, roomID, key, raw string, segments []map[string]any) (string, bool) {
		status, _, body := env.request(client, http.MethodPost, "/v0/rooms/"+roomID+"/messages", map[string]any{
			"raw_message": raw,
			"segments":    segments,
		}, key)
		if status != http.StatusCreated {
			t.Fatalf("post message (%s) status=%d body=%s", key, status, body)
		}
		var msg struct {
			ID              string `json:"id"`
			MentionEveryone *bool  `json:"mention_everyone"`
		}
		decode(t, body, &msg)
		return msg.ID, msg.MentionEveryone != nil && *msg.MentionEveryone
	}

	// 2. Verify Group Side Chat immutability guards and nested rejection.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+sc1.ID+"/side-chats", map[string]any{}, "")
	if status != http.StatusConflict || !containsJSONText(body, "SIDE_CHAT_PARENT_NOT_DIRECT") {
		t.Fatalf("nested Group Side Chat status=%d body=%s, want 409 SIDE_CHAT_PARENT_NOT_DIRECT", status, body)
	}
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+sc1.ID+"/members/"+agentCID, map[string]any{"role": "member"}, "")
	if status != http.StatusConflict || !containsJSONText(body, "DIRECT_ROOM_IMMUTABLE") {
		t.Fatalf("direct member mutation on Group Side Chat status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodDelete, "/v0/rooms/"+sc1.ID, nil, "")
	if status != http.StatusConflict || !containsJSONText(body, "DIRECT_ROOM_IMMUTABLE") {
		t.Fatalf("direct delete on Group Side Chat status=%d body=%s", status, body)
	}

	// 3. Test @Agent selective routing, unmentioned skip, @everyone, Chinese alias, and code/email guards
	// inside Group Side Chat 1 (and auto-title from first message).
	plainMsgID, plainEveryone := postMessage(alice, sc1.ID, "grp-sc-plain-"+suffix,
		"Investigate memory spikes in the worker pool",
		[]map[string]any{{"type": "text", "content": "Investigate memory spikes in the worker pool"}},
	)
	if plainEveryone {
		t.Fatal("plain message must not set mention_everyone")
	}
	if d, m := queryDisposition(agentAID, sc1CtxA, sc1.ID, plainMsgID); d != "skip" || m {
		t.Fatalf("unmentioned AgentA got (%q, %v), want (skip, false)", d, m)
	}
	if d, m := queryDisposition(agentBID, sc1CtxB, sc1.ID, plainMsgID); d != "skip" || m {
		t.Fatalf("unmentioned AgentB got (%q, %v), want (skip, false)", d, m)
	}

	// Auto-title must have updated sc1 from "New thread".
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+groupRoom.ID+"/side-chats", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list after auto-title status=%d body=%s", status, body)
	}
	if !containsJSONText(body, "Investigate memory spikes") {
		t.Fatalf("expected auto-title in Group Side Chat list, got %s", body)
	}

	// Single @Alpha Bot mention: wakes only AgentA, skips AgentB.
	singleMsgID, singleEveryone := postMessage(alice, sc1.ID, "grp-sc-single-"+suffix,
		"@Alpha_Bot check heap profiles",
		[]map[string]any{
			{"type": "reference", "target": agentAID, "target_type": "agent", "content": "@Alpha_Bot"},
			{"type": "text", "content": " check heap profiles"},
		},
	)
	if singleEveryone {
		t.Fatal("single @Agent mention must not set mention_everyone")
	}
	if d, m := queryDisposition(agentAID, sc1CtxA, sc1.ID, singleMsgID); d != "notify" || !m {
		t.Fatalf("mentioned AgentA got (%q, %v), want (notify, true)", d, m)
	}
	if d, m := queryDisposition(agentBID, sc1CtxB, sc1.ID, singleMsgID); d != "skip" || m {
		t.Fatalf("unmentioned AgentB got (%q, %v), want (skip, false)", d, m)
	}

	// Multi-target @Alpha_Bot @Beta_Bot: wakes both without mention_everyone.
	multiMsgID, multiEveryone := postMessage(alice, sc1.ID, "grp-sc-multi-"+suffix,
		"@Alpha_Bot @Beta_Bot compare findings",
		[]map[string]any{
			{"type": "reference", "target": agentAID, "target_type": "agent", "content": "@Alpha_Bot"},
			{"type": "text", "content": " "},
			{"type": "reference", "target": agentBID, "target_type": "agent", "content": "@Beta_Bot"},
			{"type": "text", "content": " compare findings"},
		},
	)
	if multiEveryone {
		t.Fatal("multi @Agent mention must not set mention_everyone")
	}
	if d, m := queryDisposition(agentAID, sc1CtxA, sc1.ID, multiMsgID); d != "notify" || !m {
		t.Fatalf("multi mentioned AgentA got (%q, %v), want (notify, true)", d, m)
	}
	if d, m := queryDisposition(agentBID, sc1CtxB, sc1.ID, multiMsgID); d != "notify" || !m {
		t.Fatalf("multi mentioned AgentB got (%q, %v), want (notify, true)", d, m)
	}

	// @EveryOne combined with explicit @Alpha_Bot in Group Side Chat: persists mention_everyone=true
	// and wakes both AgentA (deduped) and AgentB.
	everyoneScID, everyoneScFlag := postMessage(alice, sc1.ID, "grp-sc-everyone-"+suffix,
		"@Alpha_Bot and @EveryOne please share status",
		[]map[string]any{
			{"type": "reference", "target": agentAID, "target_type": "agent", "content": "@Alpha_Bot"},
			{"type": "text", "content": " and @EveryOne please share status"},
		},
	)
	if !everyoneScFlag {
		t.Fatal("expected mention_everyone=true for @EveryOne in Group Side Chat")
	}
	if d, m := queryDisposition(agentAID, sc1CtxA, sc1.ID, everyoneScID); d != "notify" || !m {
		t.Fatalf("@EveryOne AgentA got (%q, %v), want (notify, true)", d, m)
	}
	if d, m := queryDisposition(agentBID, sc1CtxB, sc1.ID, everyoneScID); d != "notify" || !m {
		t.Fatalf("@EveryOne AgentB got (%q, %v), want (notify, true)", d, m)
	}

	// Verify GET /v0/rooms/:sc1/messages hydrates mention_everyone=true and isolates sc1 from main Group Room & sc2.
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+sc1.ID+"/messages/"+everyoneScID, nil, "")
	if status != http.StatusOK || !containsJSONText(body, `"mention_everyone":true`) {
		t.Fatalf("GET message missing mention_everyone=true: status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+groupRoom.ID+"/messages", nil, "")
	if status != http.StatusOK || containsJSONText(body, everyoneScID) {
		t.Fatalf("Group Side Chat message leaked into main Group Room timeline: %s", body)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+sc2.ID+"/messages", nil, "")
	if status != http.StatusOK || containsJSONText(body, everyoneScID) {
		t.Fatalf("Group Side Chat 1 message leaked into Group Side Chat 2 timeline: %s", body)
	}

	// Chinese alias "@\u6240\u6709\u4eba" in main Group Room wakes all active group Agents.
	zhAll := "@\u6240\u6709\u4eba"
	zhMainID, zhMainFlag := postMessage(bob, groupRoom.ID, "grp-main-zh-all-"+suffix,
		"\u9ebb\u70e6"+zhAll+"\u786e\u8ba4\u53d1\u5e03\u6e05\u5355",
		[]map[string]any{{"type": "text", "content": "\u9ebb\u70e6" + zhAll + "\u786e\u8ba4\u53d1\u5e03\u6e05\u5355"}},
	)
	if !zhMainFlag {
		t.Fatal("expected mention_everyone=true for Chinese all-members mention in main Group Room")
	}
	if d, m := queryDisposition(agentAID, mainCtxA, groupRoom.ID, zhMainID); d != "notify" || !m {
		t.Fatalf("zh alias main AgentA got (%q, %v), want (notify, true)", d, m)
	}
	if d, m := queryDisposition(agentBID, mainCtxB, groupRoom.ID, zhMainID); d != "notify" || !m {
		t.Fatalf("zh alias main AgentB got (%q, %v), want (notify, true)", d, m)
	}

	// Code block, inline code, and email address containing @everyone must NOT trigger broadcast.
	safeText := "Check foo@everyone.com, inline `@everyone`, and:\n```\n@everyone\n" + zhAll + "\n```"
	safeMsgID, safeFlag := postMessage(alice, groupRoom.ID, "grp-main-safe-"+suffix, safeText,
		[]map[string]any{{"type": "text", "content": safeText}},
	)
	if safeFlag {
		t.Fatal("code block / email @everyone must NOT set mention_everyone")
	}
	if d, m := queryDisposition(agentAID, mainCtxA, groupRoom.ID, safeMsgID); d != "skip" || m {
		t.Fatalf("code/email safe msg AgentA got (%q, %v), want (skip, false)", d, m)
	}
	if d, m := queryDisposition(agentBID, mainCtxB, groupRoom.ID, safeMsgID); d != "skip" || m {
		t.Fatalf("code/email safe msg AgentB got (%q, %v), want (skip, false)", d, m)
	}

	// 4. Anti-loop protection: an Agent message containing "@everyone" NEVER triggers cascade wake.
	agentACred, err := agentcredential.New(env.pool).IssueManaged(t.Context(), agentAMgmtID, "grp-everyone-antiloop")
	if err != nil {
		t.Fatalf("issue credential for AgentA: %v", err)
	}
	sendService := newAgentSendService(t, env.pool, agentauth.New(env.pool))
	agentReply, err := sendService.Send(
		agentauth.WithTarget(t.Context(), "room", sc1.ID),
		agentACred.AccessToken,
		agentSendInput("room:"+sc1.ID, "agent-invocation-sha256:"+strings.Repeat("a", 64),
			agentsendmessage.PreparedSegment{Type: "text", Content: "@everyone " + zhAll + " I finished my part."}),
	)
	if err != nil || !agentReply.Accepted {
		t.Fatalf("AgentA send @everyone message failed: %+v err=%v", agentReply, err)
	}
	var agentMsgEveryone bool
	if err := env.pool.QueryRow(t.Context(), `SELECT mention_everyone FROM messages WHERE id=$1`, agentReply.MessageID).Scan(&agentMsgEveryone); err != nil {
		t.Fatalf("read AgentA message mention_everyone: %v", err)
	}
	if agentMsgEveryone {
		t.Fatal("Agent-authored message must NEVER set mention_everyone=true")
	}
	if d, m := queryDisposition(agentBID, sc1CtxB, sc1.ID, agentReply.MessageID); d != "skip" || m {
		t.Fatalf("Agent-authored @everyone must NOT wake AgentB: got (%q, %v), want (skip, false)", d, m)
	}

	// 5. Parent membership sync: adding AgentC to Group Room adds AgentC + Meta Context to sc1,
	// and removing AgentB from Group Room revokes AgentB from sc1.
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+groupRoom.ID+"/members/"+agentCID, map[string]any{"role": "member"}, "")
	if status != http.StatusOK {
		t.Fatalf("add AgentC to Group Room status=%d body=%s", status, body)
	}
	sc1CtxC := queryCtxKey(agentCID, sc1.ID)
	assertAgentRoomMetaContextKind(t, env.pool, agentCID, sc1.ID, "collaboration")

	status, _, body = env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoom.ID+"/members/"+agentBID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("remove AgentB from Group Room status=%d body=%s", status, body)
	}
	var agentBStillInSc1 bool
	if err := env.pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM active_room_members WHERE room_id=$1 AND actor_id=$2)`, sc1.ID, agentBID).Scan(&agentBStillInSc1); err != nil {
		t.Fatal(err)
	}
	if agentBStillInSc1 {
		t.Fatal("removing AgentB from parent Group Room must remove AgentB from Group Side Chat")
	}

	// @everyone in sc1 now wakes newly added AgentC too.
	afterSyncID, afterSyncFlag := postMessage(alice, sc1.ID, "grp-sc-after-sync-"+suffix,
		"@everyone welcome Gamma",
		[]map[string]any{{"type": "text", "content": "@everyone welcome Gamma"}},
	)
	if !afterSyncFlag {
		t.Fatal("expected mention_everyone=true after membership sync")
	}
	if d, m := queryDisposition(agentCID, sc1CtxC, sc1.ID, afterSyncID); d != "notify" || !m {
		t.Fatalf("newly synced AgentC got (%q, %v), want (notify, true)", d, m)
	}

	// 6. Rename, archive, restore, and recap on Group Side Chat 1.
	status, _, body = env.request(bob, http.MethodPatch, "/v0/rooms/"+groupRoom.ID+"/side-chats/"+sc1.ID, map[string]any{
		"title":    "Worker pool spike",
		"archived": true,
	}, "")
	if status != http.StatusOK || !containsJSONText(body, "Worker pool spike") {
		t.Fatalf("patch Group Side Chat status=%d body=%s", status, body)
	}
	status, _, body = env.request(bob, http.MethodPatch, "/v0/rooms/"+groupRoom.ID+"/side-chats/"+sc1.ID, map[string]any{
		"archived": false,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("restore Group Side Chat status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoom.ID+"/side-chats/"+sc1.ID+"/recap", map[string]any{
		"summary": "Heap spike isolated to idle buffer pool.",
		"archive": true,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("recap Group Side Chat status=%d body=%s", status, body)
	}
	var recapResp struct {
		SideChat struct {
			ArchivedAt *string `json:"archived_at"`
		} `json:"side_chat"`
		Message struct {
			ID        string `json:"id"`
			RoomID    string `json:"room_id"`
			CardTitle string `json:"card_title"`
		} `json:"message"`
	}
	decode(t, body, &recapResp)
	if recapResp.SideChat.ArchivedAt == nil || recapResp.Message.RoomID != groupRoom.ID || !strings.Contains(recapResp.Message.CardTitle, "Worker pool spike") {
		t.Fatalf("unexpected Group Side Chat recap response: %+v", recapResp)
	}
	if d, m := queryDisposition(agentAID, mainCtxA, groupRoom.ID, recapResp.Message.ID); d != "skip" || m {
		t.Fatalf("Group Side Chat recap card must not wake AgentA: got (%q, %v)", d, m)
	}

	// 7. Parent Group Room archive blocks posting in active child Group Side Chat and blocks restoring archived child.
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+groupRoom.ID+"/archive", map[string]any{"archived": true}, "")
	if status != http.StatusOK {
		t.Fatalf("archive parent Group Room status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+sc2.ID+"/messages", map[string]any{
		"raw_message": "blocked while parent archived",
		"segments":    []map[string]any{{"type": "text", "content": "blocked while parent archived"}},
	}, "grp-sc-parent-archived-"+suffix)
	if status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("send to child Side Chat while parent archived status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPatch, "/v0/rooms/"+groupRoom.ID+"/side-chats/"+sc1.ID, map[string]any{"archived": false}, "")
	if status != http.StatusConflict || !containsJSONText(body, "ROOM_ARCHIVED") {
		t.Fatalf("restore child Side Chat while parent archived status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+groupRoom.ID+"/archive", map[string]any{"archived": false}, "")
	if status != http.StatusOK {
		t.Fatalf("restore parent Group Room status=%d body=%s", status, body)
	}

	// 8. Deleting parent Group Room cascades cleanly to all child Group Side Chats (zero orphans).
	status, _, body = env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoom.ID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("delete parent Group Room status=%d body=%s", status, body)
	}
	var liveChildren int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM rooms WHERE side_chat_of_room_id=$1 AND deleted_at IS NULL`, groupRoom.ID).Scan(&liveChildren); err != nil {
		t.Fatal(err)
	}
	if liveChildren != 0 {
		t.Fatalf("expected 0 live child Side Chats after parent deletion, got %d", liveChildren)
	}
	var liveChildMembers, activeChildContexts int
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM active_room_members WHERE room_id IN ($1,$2)`, sc1.ID, sc2.ID).Scan(&liveChildMembers); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM agent_execution_contexts WHERE room_id IN ($1,$2) AND (target_residency <> 'suspended' OR (agent_actor_id IN ($3,$4) AND terminal_reason IS NULL))`, sc1.ID, sc2.ID, agentAID, agentCID).Scan(&activeChildContexts); err != nil {
		t.Fatal(err)
	}
	if liveChildMembers != 0 || activeChildContexts != 0 {
		t.Fatalf("orphan child Side Chat state after parent deletion: members=%d active_contexts=%d", liveChildMembers, activeChildContexts)
	}
}
