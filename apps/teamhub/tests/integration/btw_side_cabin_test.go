package integration_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestBtwSideCabinIsolationLeaksAndParentRevocation(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	queries := store.New(env.pool)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Create a shared Group Room with Alice (owner), Bob (peer member), and @official (agent).
	groupRoomID := createPrivateRoom(t, env, alice, "Launch War Room "+suffix, "btw-group-"+suffix)
	if status, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to group room status=%d body=%s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official agent to group room status=%d body=%s", status, body)
	}

	// Register an approved paired phone for Alice so mobile push checks are non-vacuous.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO auth_sessions(id,account_id,token_hash,expires_at)
		VALUES($1,'account_alice',decode(repeat('cd', 32), 'hex'),now() + interval '1 day')`,
		"sess_btw_"+suffix); err != nil {
		t.Fatalf("seed paired phone session: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO paired_phones(id,account_id,name,public_key,platform,confirmation_code,approved_at,session_id,push_grant,push_service_url,push_replies,push_decisions,push_when_active)
		VALUES($1,'account_alice','Alice Phone',decode(repeat('ab', 32), 'hex'),'ios','123456',now(),$2,'grant_btw','https://push.example.test',true,true,true)`,
		"phone_btw_"+suffix, "sess_btw_"+suffix); err != nil {
		t.Fatalf("seed paired phone: %v", err)
	}
	parentPushTargets, err := queries.ListPushTargetsForRoom(ctx, store.ListPushTargetsForRoomParams{RoomID: groupRoomID, TenantID: acmeTenant})
	if err != nil {
		t.Fatalf("ListPushTargetsForRoom(parent): %v", err)
	}
	if len(parentPushTargets) == 0 {
		t.Fatal("expected parent Group Room to have an active mobile push target for Alice")
	}

	// 1. Alice opens a /btw Side Cabin in the Group Room targeting @official.
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": "actor_acme_official",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create /btw side cabin status=%d body=%s", status, body)
	}
	var btw struct {
		ID                 string `json:"id"`
		SideChatOfRoomID   string `json:"side_chat_of_room_id"`
		SideChatKind       string `json:"side_chat_kind"`
		MemoryExcluded     bool   `json:"memory_excluded"`
		MuteNotifications  bool   `json:"mute_notifications"`
		Title              string `json:"title"`
		UnreadMessageCount int64  `json:"unread_message_count"`
	}
	decode(t, body, &btw)
	if btw.ID == "" || btw.SideChatOfRoomID != groupRoomID || btw.SideChatKind != "btw" || !btw.MemoryExcluded || !btw.MuteNotifications || btw.UnreadMessageCount != 0 {
		t.Fatalf("unexpected /btw side cabin payload: %+v", btw)
	}

	// 2. Nested Side Chats inside a /btw Side Cabin remain forbidden.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+btw.ID+"/side-chats", map[string]any{}, "")
	if status != http.StatusConflict || !containsJSONText(body, "SIDE_CHAT_PARENT_NOT_DIRECT") {
		t.Fatalf("nested standard side chat on /btw cabin status=%d body=%s, want 409 SIDE_CHAT_PARENT_NOT_DIRECT", status, body)
	}

	// Verify 2-member closure [alice, official], Group /btw gets room_kind='collaboration' (NOT 'direct'),
	// and direct-room privilege helpers exclude Group /btw.
	var memberCount int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM active_room_members WHERE room_id=$1`, btw.ID).Scan(&memberCount); err != nil {
		t.Fatal(err)
	}
	if memberCount != 2 {
		t.Fatalf("/btw cabin active member count=%d, want 2", memberCount)
	}
	assertAgentRoomMetaContextKind(t, env.pool, "actor_acme_official", btw.ID, "collaboration")

	isDirect, err := queries.IsTenantDirectRoom(ctx, store.IsTenantDirectRoomParams{RoomID: btw.ID, TenantID: acmeTenant})
	if err != nil {
		t.Fatal(err)
	}
	if isDirect {
		t.Fatal("group /btw cabin must not be treated as a Direct Room by IsTenantDirectRoom")
	}
	isStdDirectSideChat, err := queries.IsActiveSideChatOfDirectRoom(ctx, store.IsActiveSideChatOfDirectRoomParams{
		RoomID:       btw.ID,
		TenantID:     acmeTenant,
		ParentRoomID: groupRoomID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if isStdDirectSideChat {
		t.Fatal("group /btw cabin must not be treated as a standard Direct Side Chat")
	}
	origins, err := queries.ListSideChatOriginsByRoomIDs(ctx, []string{btw.ID})
	if err != nil {
		t.Fatal(err)
	}
	if len(origins) != 0 {
		t.Fatalf("ListSideChatOriginsByRoomIDs must exclude /btw cabins, got %+v", origins)
	}

	// Verify inviting another member into /btw cabin is rejected.
	status, _, body = env.request(alice, http.MethodPut, "/v0/rooms/"+btw.ID+"/members/actor_acme_bob", map[string]any{"role": "member"}, "")
	if status != http.StatusConflict || !containsJSONText(body, "DIRECT_ROOM_IMMUTABLE") {
		t.Fatalf("inviting peer into /btw cabin status=%d body=%s, want 409 DIRECT_ROOM_IMMUTABLE", status, body)
	}

	// Verify /btw cabin NEVER appears in top-level Room sidebar list.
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
		if item.ID == btw.ID {
			t.Fatalf("/btw cabin %s leaked into left sidebar room list", btw.ID)
		}
	}

	// 3. Alice sends a secret unmentioned message in her /btw cabin.
	const secretToken = "CONFIDENTIAL_BTW_SALARY_BAND_9941"
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+btw.ID+"/messages", map[string]any{
		"raw_message": "Secret check " + secretToken + " before sharing with the group",
		"segments":    []map[string]any{{"type": "text", "content": "Secret check " + secretToken + " before sharing with the group"}},
	}, "btw-secret-msg-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("send /btw message status=%d body=%s", status, body)
	}
	var btwMsg struct {
		ID string `json:"id"`
	}
	decode(t, body, &btwMsg)

	// Verify unmentioned Human message in /btw cabin wakes its target Agent.
	var btwCtxKey string
	if err := env.pool.QueryRow(ctx, `SELECT context_key FROM agent_execution_contexts WHERE agent_actor_id='actor_acme_official' AND room_id=$1 AND context_kind='meta'`, btw.ID).Scan(&btwCtxKey); err != nil {
		t.Fatalf("query /btw meta context_key: %v", err)
	}
	var disposition string
	var mentioned bool
	if err := env.pool.QueryRow(ctx, `SELECT disposition, mentioned FROM agent_inbox_message_disposition($1,$2,$3,$4,$5)`,
		acmeTenant, "actor_acme_official", btwCtxKey, "room:"+btw.ID, btwMsg.ID).Scan(&disposition, &mentioned); err != nil {
		t.Fatalf("query /btw agent_inbox_message_disposition: %v", err)
	}
	if disposition != "notify" || !mentioned {
		t.Fatalf("unmentioned /btw message disposition=%q mentioned=%v, want notify/true", disposition, mentioned)
	}

	// Verify global message search excludes /btw messages for BOTH Alice and Bob.
	for _, tc := range []struct {
		name   string
		client *http.Client
	}{
		{name: "owner", client: alice},
		{name: "peer", client: bob},
	} {
		status, _, body = env.request(tc.client, http.MethodGet, "/v0/tenants/"+acmeTenant+"/messages/search?q="+secretToken, nil, "")
		if status != http.StatusOK {
			t.Fatalf("%s message search status=%d body=%s", tc.name, status, body)
		}
		var searchResp struct {
			Items []struct {
				MessageID string `json:"message_id"`
			} `json:"items"`
		}
		decode(t, body, &searchResp)
		if len(searchResp.Items) != 0 {
			t.Fatalf("%s message search leaked /btw message: %s", tc.name, body)
		}
	}

	// 4. Multi-Human Strict Isolation: Bob (member of same Group Room) gets 0 items on list and 404 (NEVER 403) everywhere!
	status, _, body = env.request(bob, http.MethodGet, "/v0/rooms/"+groupRoomID+"/side-chats?kind=btw", nil, "")
	if status != http.StatusOK {
		t.Fatalf("bob list /btw side chats status=%d body=%s", status, body)
	}
	var bobList struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	decode(t, body, &bobList)
	if len(bobList.Items) != 0 {
		t.Fatalf("bob saw alice's /btw side chat in list: %s", body)
	}

	bobForbiddenPaths := []struct {
		method string
		path   string
		body   any
		idem   string
	}{
		{http.MethodGet, "/v0/rooms/" + btw.ID, nil, ""},
		{http.MethodGet, "/v0/rooms/" + btw.ID + "/messages", nil, ""},
		{http.MethodGet, "/v0/rooms/" + btw.ID + "/events", nil, ""},
		{http.MethodGet, "/v0/rooms/" + btw.ID + "/members", nil, ""},
		{http.MethodPost, "/v0/rooms/" + btw.ID + "/messages", map[string]any{"raw_message": "probe", "segments": []map[string]any{{"type": "text", "content": "probe"}}}, "bob-btw-probe-" + suffix},
		{http.MethodPatch, "/v0/rooms/" + groupRoomID + "/side-chats/" + btw.ID, map[string]any{"title": "hacked"}, ""},
		{http.MethodPost, "/v0/rooms/" + groupRoomID + "/side-chats/" + btw.ID + "/recap", map[string]any{"summary": "leaked"}, ""},
		{http.MethodDelete, "/v0/rooms/" + groupRoomID + "/side-chats/" + btw.ID, nil, ""},
		{http.MethodDelete, "/v0/rooms/" + btw.ID, nil, ""},
	}
	for _, probe := range bobForbiddenPaths {
		st, _, respBody := env.request(bob, probe.method, probe.path, probe.body, probe.idem)
		if st != http.StatusNotFound {
			t.Fatalf("bob %s %s got status=%d body=%s, want 404 (never 403/200)", probe.method, probe.path, st, respBody)
		}
	}

	// 5. Plug ALL 5 Silent Leaks (DB-enforced = 0 rows!).
	// Leak 1: memory_source.subject_rooms = 0 rows.
	var leak1Count int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.subject_rooms WHERE room_id=$1`, btw.ID).Scan(&leak1Count); err != nil {
		t.Fatalf("query memory_source.subject_rooms: %v", err)
	}
	if leak1Count != 0 {
		t.Fatalf("LEAK 1: memory_source.subject_rooms returned %d rows for /btw cabin", leak1Count)
	}

	// Leak 2: memory_source.conversation_messages = 0 rows.
	var leak2Count int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM memory_source.conversation_messages WHERE room_id=$1`, btw.ID).Scan(&leak2Count); err != nil {
		t.Fatalf("query memory_source.conversation_messages: %v", err)
	}
	if leak2Count != 0 {
		t.Fatalf("LEAK 2: memory_source.conversation_messages returned %d rows for /btw cabin", leak2Count)
	}

	// Leak 3: personal_profile_activity_sync queries exclude /btw messages.
	sincePast := pgtype.Timestamptz{Time: time.Now().Add(-time.Hour), Valid: true}
	untilFuture := pgtype.Timestamptz{Time: time.Now().Add(time.Hour), Valid: true}
	styleMsgs, err := queries.ListHumanStyleMessages(ctx, store.ListHumanStyleMessagesParams{
		TenantID:        acmeTenant,
		OwnerActorID:    "actor_acme_alice",
		MinMessageBytes: 1,
		SinceAt:         sincePast,
		UntilAt:         untilFuture,
		SampleLimit:     50,
	})
	if err != nil {
		t.Fatalf("ListHumanStyleMessages: %v", err)
	}
	for _, m := range styleMsgs {
		if m.ID == btwMsg.ID || strings.Contains(m.Body, secretToken) {
			t.Fatalf("LEAK 3: /btw message leaked into personal_profile_activity_sync: %+v", m)
		}
	}

	// Leak 4: Mobile push jobs = 0, GetMobilePushMessage = ErrNoRows, ListPushTargetsForRoom = 0, Needs You = 0.
	// Insert an Agent reply message + room_event + open decision inside /btw cabin to test notification suppression end-to-end.
	var btwEventID string
	if err := env.pool.QueryRow(ctx, `SELECT event_id FROM room_events WHERE room_id=$1 AND resource_id=$2 LIMIT 1`, btw.ID, btwMsg.ID).Scan(&btwEventID); err != nil {
		t.Fatalf("lookup /btw room_event: %v", err)
	}
	var pushJobCount int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind='mobile.push' AND args->>'event_id'=$1`, btwEventID).Scan(&pushJobCount); err != nil {
		t.Fatalf("query river_job mobile.push: %v", err)
	}
	if pushJobCount != 0 {
		t.Fatalf("LEAK 4: mobile.push river_job enqueued for muted /btw cabin: %d", pushJobCount)
	}
	if _, err := queries.GetMobilePushMessage(ctx, btwEventID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("LEAK 4: GetMobilePushMessage for /btw event got err=%v, want pgx.ErrNoRows", err)
	}
	pushTargets, err := queries.ListPushTargetsForRoom(ctx, store.ListPushTargetsForRoomParams{RoomID: btw.ID, TenantID: acmeTenant})
	if err != nil {
		t.Fatalf("ListPushTargetsForRoom: %v", err)
	}
	if len(pushTargets) != 0 {
		t.Fatalf("LEAK 4: ListPushTargetsForRoom returned %d targets for muted /btw cabin", len(pushTargets))
	}

	// Seed a pending typed-card decision inside the muted /btw cabin and verify Needs You inbox ignores it.
	insertPendingRuntimePermission(t, env, btw.ID, btwCtxKey, "dec_btw_"+suffix)
	openDecisions, err := queries.ListOpenInboxDecisionsForHuman(ctx, store.ListOpenInboxDecisionsForHumanParams{
		CallerActorID:  "actor_acme_alice",
		TenantID:       acmeTenant,
		Now:            pgtype.Timestamptz{Time: time.Now(), Valid: true},
		IncludeSnoozed: true,
		PageLimit:      50,
	})
	if err != nil {
		t.Fatalf("ListOpenInboxDecisionsForHuman: %v", err)
	}
	for _, d := range openDecisions {
		if d.RoomID == btw.ID {
			t.Fatalf("LEAK 4: /btw decision leaked into ListOpenInboxDecisionsForHuman: %+v", d)
		}
	}
	needsYouCounts, err := queries.CountNeedsYouInboxForHuman(ctx, store.CountNeedsYouInboxForHumanParams{
		Now:           pgtype.Timestamptz{Time: time.Now(), Valid: true},
		CallerActorID: "actor_acme_alice",
		TenantID:      acmeTenant,
	})
	if err != nil {
		t.Fatalf("CountNeedsYouInboxForHuman: %v", err)
	}
	if needsYouCounts.ActiveDecisions != 0 {
		t.Fatalf("LEAK 4: /btw decision incremented CountNeedsYouInboxForHuman.ActiveDecisions=%d", needsYouCounts.ActiveDecisions)
	}

	// Leak 5: Recap from /btw cabin into parent Group Room NEVER leaks private title or deep link!
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+btw.ID+"/recap", map[string]any{
		"summary": "Let us ship the phased rollout plan first.",
		"archive": false,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("/btw recap status=%d body=%s", status, body)
	}
	var recapResp struct {
		Message struct {
			ID         string `json:"id"`
			RoomID     string `json:"room_id"`
			CardTitle  string `json:"card_title"`
			RawMessage string `json:"raw_message"`
		} `json:"message"`
	}
	decode(t, body, &recapResp)
	if recapResp.Message.RoomID != groupRoomID {
		t.Fatalf("recap landed in room %q, want %q", recapResp.Message.RoomID, groupRoomID)
	}
	if recapResp.Message.CardTitle != "" {
		t.Fatalf("LEAK 5: /btw recap set CardTitle=%q, want empty", recapResp.Message.CardTitle)
	}
	for _, forbidden := range []string{btw.ID, secretToken, "/rooms/", "](", "Recap from"} {
		if strings.Contains(recapResp.Message.RawMessage, forbidden) {
			t.Fatalf("LEAK 5: /btw recap raw_message leaked %q: %q", forbidden, recapResp.Message.RawMessage)
		}
	}

	// 6. Revocation on Parent Removal: create a cabin owned by Bob, then remove Bob from the parent Group Room.
	status, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": "actor_acme_official",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("bob create /btw side cabin status=%d body=%s", status, body)
	}
	var bobBtw struct {
		ID string `json:"id"`
	}
	decode(t, body, &bobBtw)

	// Alice removes Bob from the parent Group Room.
	status, _, body = env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/members/actor_acme_bob", nil, "")
	if status != http.StatusOK && status != http.StatusNoContent {
		t.Fatalf("remove bob from group room status=%d body=%s", status, body)
	}

	// Bob can no longer Recap or Steer into the parent Group Room!
	for _, steer := range []bool{false, true} {
		st, _, respBody := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+bobBtw.ID+"/recap", map[string]any{
			"summary": "Unauthorized post-removal recap",
			"steer":   steer,
		}, "")
		if st != http.StatusNotFound {
			t.Fatalf("removed member bob recap (steer=%v) got status=%d body=%s, want 404", steer, st, respBody)
		}
	}

	// 7. Clean delete of an empty /btw cabin via DELETE /v0/rooms/:parent/side-chats/:btw.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": "actor_acme_official",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create empty /btw cabin status=%d body=%s", status, body)
	}
	var emptyBtw struct {
		ID string `json:"id"`
	}
	decode(t, body, &emptyBtw)

	status, _, body = env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/side-chats/"+emptyBtw.ID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("delete empty /btw cabin status=%d body=%s, want 204", status, body)
	}
	status, _, _ = env.request(alice, http.MethodGet, "/v0/rooms/"+emptyBtw.ID, nil, "")
	if status != http.StatusNotFound {
		t.Fatalf("deleted /btw cabin GET status=%d, want 404", status)
	}
}

func TestBtwRecapSteerEnforces650Defenses(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	queries := store.New(env.pool)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET agent_type='anotherme',receives_all_messages=true,represented_human_actor_id=created_by_actor_id WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}

	// Create a Group Room with Alice (owner), Bob (peer member), and @official (Alice's Another Me).
	groupRoomID := createPrivateRoom(t, env, alice, "Steer Defense Room "+suffix, "btw-steer-room-"+suffix)
	if status, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob status=%d body=%s", status, body)
	}
	if status, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); status != http.StatusOK {
		t.Fatalf("add official agent status=%d body=%s", status, body)
	}

	runtime := agentruntimestate.New(env.pool)
	epoch := "btw-steer-epoch-" + suffix
	startRuntimeEpoch(t, runtime, epoch)
	roomCtx, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref:             agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: groupRoomID},
		TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	roomKey := roomCtx.Context.ContextKey

	// Create /btw cabins for Alice and Bob.
	status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": "actor_acme_official",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("alice create /btw status=%d body=%s", status, body)
	}
	var aliceBtw struct {
		ID string `json:"id"`
	}
	decode(t, body, &aliceBtw)

	status, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": "actor_acme_official",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("bob create /btw status=%d body=%s", status, body)
	}
	var bobBtw struct {
		ID string `json:"id"`
	}
	decode(t, body, &bobBtw)

	// 1. Idle parent Room: Recap & Steer gracefully degrades to queue (downgraded_to_queue=true).
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+aliceBtw.ID+"/recap", map[string]any{
		"summary": "Idle room summary for later.",
		"steer":   true,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("idle recap steer status=%d body=%s", status, body)
	}
	var idleRecap struct {
		Steered           bool   `json:"steered"`
		DowngradedToQueue bool   `json:"downgraded_to_queue"`
		LocalRunID        string `json:"local_run_id"`
		Message           struct {
			ID           string `json:"id"`
			DeliveryMode string `json:"delivery_mode"`
			RawMessage   string `json:"raw_message"`
		} `json:"message"`
	}
	decode(t, body, &idleRecap)
	if idleRecap.Steered || !idleRecap.DowngradedToQueue || idleRecap.Message.DeliveryMode != "queue" {
		t.Fatalf("idle recap steer=%+v, want steered=false downgraded_to_queue=true delivery_mode=queue", idleRecap)
	}

	// Claim & finish the queued idle message run so the inbox starts clean.
	idleInput := queuedRuntimeInbox(t, env.pool, roomKey, idleRecap.Message.ID)
	if _, err := runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{ClaimID: "claim-idle-" + suffix, ContextKey: roomKey, Epoch: epoch}); err != nil {
		t.Fatal(err)
	}
	if _, err := runtime.FinishLocalRun(ctx, agentruntimestate.FinishLocalRunInput{
		ContextKey: roomKey, Epoch: epoch, RunID: idleInput.RunID, Terminal: json.RawMessage(`{"type":"succeeded"}`),
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Active untainted Owner Run: Alice's Recap & Steer succeeds with steered=true and local_run_id == activeRunID!
	ownerMsgID := createHumanMessage(t, env, alice, groupRoomID, "Analyze Q3 launch readiness", "btw-owner-run-"+suffix)
	ownerInput := queuedRuntimeInbox(t, env.pool, roomKey, ownerMsgID)
	claimedOwner, err := runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ClaimID: "claim-owner-active-" + suffix, ContextKey: roomKey, Epoch: epoch,
	})
	if err != nil || claimedOwner.Run == nil || claimedOwner.Run.RunID != ownerInput.RunID {
		t.Fatalf("claim active owner run: %+v err=%v", claimedOwner, err)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+aliceBtw.ID+"/recap", map[string]any{
		"summary": "Lead with the top two launch blockers.",
		"steer":   true,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("authorized recap steer status=%d body=%s", status, body)
	}
	var activeRecap struct {
		Steered           bool   `json:"steered"`
		DowngradedToQueue bool   `json:"downgraded_to_queue"`
		LocalRunID        string `json:"local_run_id"`
		Message           struct {
			ID           string `json:"id"`
			DeliveryMode string `json:"delivery_mode"`
			RawMessage   string `json:"raw_message"`
		} `json:"message"`
	}
	decode(t, body, &activeRecap)
	if !activeRecap.Steered || activeRecap.DowngradedToQueue || activeRecap.LocalRunID != ownerInput.RunID || activeRecap.Message.DeliveryMode != "steer" {
		t.Fatalf("authorized recap steer=%+v, want steered=true local_run_id=%s delivery_mode=steer", activeRecap, ownerInput.RunID)
	}
	if strings.Contains(activeRecap.Message.RawMessage, aliceBtw.ID) || strings.Contains(activeRecap.Message.RawMessage, "/rooms/") {
		t.Fatalf("LEAK 5: steered recap leaked /btw link: %q", activeRecap.Message.RawMessage)
	}
	steeredInput := queuedRuntimeInbox(t, env.pool, roomKey, activeRecap.Message.ID)
	if steeredInput.Status != "steering" || steeredInput.SteerGroupID == "" {
		t.Fatalf("expected steering input on active run, got %+v", steeredInput)
	}

	// 3. #650 Authorization Boundary: Non-owner peer Bob CANNOT steer Alice's Another Me active Run!
	status, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+bobBtw.ID+"/recap", map[string]any{
		"summary": "Bob attempts to steer Alice's active run.",
		"steer":   true,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("bob recap steer status=%d body=%s", status, body)
	}
	var bobRecap struct {
		Steered           bool   `json:"steered"`
		DowngradedToQueue bool   `json:"downgraded_to_queue"`
		LocalRunID        string `json:"local_run_id"`
		Message           struct {
			ID           string `json:"id"`
			DeliveryMode string `json:"delivery_mode"`
		} `json:"message"`
	}
	decode(t, body, &bobRecap)
	if bobRecap.Steered || !bobRecap.DowngradedToQueue || bobRecap.Message.DeliveryMode != "queue" {
		t.Fatalf("#650 REGRESSION: non-owner Bob steered Alice's Another Me run: %+v", bobRecap)
	}
	bobInput := queuedRuntimeInbox(t, env.pool, roomKey, bobRecap.Message.ID)
	if bobInput.Status == "steering" || bobInput.RunID == ownerInput.RunID {
		t.Fatalf("#650 REGRESSION: non-owner Bob placed steering input onto Alice's active run: %+v", bobInput)
	}

	// 4. #650 External Taint Defense: While an active non-owner external_conversation_links taint exists
	//    on the parent context, even Owner Alice's Recap & Steer MUST fail closed and downgrade to queue!
	const relayRouteID = "ecrt_00000000000000000000000000000960"
	if _, err := queries.InsertExternalChannelBinding(ctx, store.InsertExternalChannelBindingParams{
		ID:                     "echb_00000000000000000000000000000960",
		TenantID:               acmeTenant,
		AgentActorID:           "actor_acme_official",
		Provider:               "slack",
		WorkspaceID:            "T_BTW960",
		WorkspaceName:          "Acme Slack",
		ExternalBotID:          "UBOT960",
		ExternalBotHandle:      "official",
		OwnerExternalUserID:    "U_OWNER_ALICE",
		DefaultRoomID:          pgtype.Text{String: groupRoomID, Valid: true},
		RelayRouteID:           relayRouteID,
		CredentialMetadataJson: []byte(`{}`),
		MirrorOwnerReplies:     true,
		Enabled:                true,
		CreatedByActorID:       "actor_acme_alice",
	}); err != nil {
		t.Fatalf("InsertExternalChannelBinding: %v", err)
	}
	if _, err := queries.UpsertExternalAsker(ctx, store.UpsertExternalAskerParams{
		ID:               "eask_00000000000000000000000000000960",
		TenantID:         acmeTenant,
		AgentActorID:     "actor_acme_official",
		Provider:         "slack",
		WorkspaceID:      "T_BTW960",
		ExternalUserID:   "U_EXT_EVE",
		DisplayName:      "External Eve",
		GrantedByActorID: "actor_acme_alice",
	}); err != nil {
		t.Fatalf("UpsertExternalAsker: %v", err)
	}
	extSvc := externalchannel.New(env.pool, nil, nil, "https://app.example.test")
	slackBody := []byte(`{"type":"event_callback","team_id":"T_BTW960","event":{"type":"app_mention","user":"U_EXT_EVE","channel":"C_BTW960","ts":"1750000960.000100","text":"<@UBOT960> external question"}}`)
	if outcome, err := extSvc.ReceiveRelayEnvelope(ctx, externalchannel.ProviderSlack, relayRouteID, http.Header{}, slackBody); err != nil || outcome.Status != "routed" {
		t.Fatalf("ReceiveRelayEnvelope non-owner = %+v err=%v", outcome, err)
	}

	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats/"+aliceBtw.ID+"/recap", map[string]any{
		"summary": "Should not steer untainted run under external taint.",
		"steer":   true,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("tainted recap steer status=%d body=%s", status, body)
	}
	var taintedRecap struct {
		Steered           bool `json:"steered"`
		DowngradedToQueue bool `json:"downgraded_to_queue"`
		Message           struct {
			ID           string `json:"id"`
			DeliveryMode string `json:"delivery_mode"`
		} `json:"message"`
	}
	decode(t, body, &taintedRecap)
	if taintedRecap.Steered || !taintedRecap.DowngradedToQueue || taintedRecap.Message.DeliveryMode != "queue" {
		t.Fatalf("#650 REGRESSION: recap steer bypassed external taint defense: %+v", taintedRecap)
	}
	taintedInput := queuedRuntimeInbox(t, env.pool, roomKey, taintedRecap.Message.ID)
	if taintedInput.Status == "steering" || taintedInput.RunID == ownerInput.RunID {
		t.Fatalf("#650 REGRESSION: tainted recap steer attached to untainted owner run: %+v", taintedInput)
	}
}

func TestBtwSideCabinCoexistsWithQuickAskAndExcludesFromTenantSideChats(t *testing.T) {
	allowParallelIntegrationTest(t)
	agentManagement := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnv(t, agentManagement)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Btw QuickAsk Agent " + suffix,
		"instructions":     "Assist with Quick Ask and /btw Side Cabins.",
		"runtime":          fixtureRuntime("gpt-5"),
		"visibility_scope": "sponsor",
	}, "btw-quickask-agent-"+suffix)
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

	// 1. Reject conflicting kind="btw" + ephemeral=true.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/side-chats", map[string]any{
		"kind":      "btw",
		"ephemeral": true,
	}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("kind=btw + ephemeral=true status=%d body=%s, want 400", status, body)
	}

	// 2. Create a 00961 Quick Ask ephemeral Side Chat with reasoning_effort_override on the Direct Room.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/side-chats", map[string]any{
		"title":                     "Quick Ask Ephemeral",
		"ephemeral":                 true,
		"reasoning_effort_override": "low",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create Quick Ask ephemeral Side Chat status=%d body=%s", status, body)
	}
	var quickAsk struct {
		ID                      string `json:"id"`
		SideChatKind            string `json:"side_chat_kind"`
		Ephemeral               bool   `json:"ephemeral"`
		ReasoningEffortOverride string `json:"reasoning_effort_override"`
	}
	decode(t, body, &quickAsk)
	if quickAsk.ID == "" || quickAsk.SideChatKind != "standard" || !quickAsk.Ephemeral || quickAsk.ReasoningEffortOverride != "low" {
		t.Fatalf("unexpected Quick Ask Side Chat: %+v", quickAsk)
	}

	// 3. Create a 00965 /btw stealth Side Cabin on the SAME Direct Room.
	status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/side-chats", map[string]any{
		"kind":  "btw",
		"title": "Stealth Direct Cabin",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create Direct Room /btw cabin status=%d body=%s", status, body)
	}
	var btw struct {
		ID                string `json:"id"`
		SideChatKind      string `json:"side_chat_kind"`
		MemoryExcluded    bool   `json:"memory_excluded"`
		MuteNotifications bool   `json:"mute_notifications"`
	}
	decode(t, body, &btw)
	if btw.ID == "" || btw.SideChatKind != "btw" || !btw.MemoryExcluded || !btw.MuteNotifications {
		t.Fatalf("unexpected Direct Room /btw cabin: %+v", btw)
	}

	// 4. Reject promote=true on a /btw cabin.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/rooms/"+directRoomID+"/side-chats/"+btw.ID, map[string]any{
		"promote": true,
	}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("promote=true on /btw cabin status=%d body=%s, want 400", status, body)
	}

	// 5. Tenant-wide sidebar Side Chat index NEVER leaks /btw cabins even with ephemeral=include&include_archived=true.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/side-chats?ephemeral=include&include_archived=true", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list tenant Side Chats status=%d body=%s", status, body)
	}
	var tenantList struct {
		Items []struct {
			ID           string `json:"id"`
			SideChatKind string `json:"side_chat_kind"`
			Ephemeral    bool   `json:"ephemeral"`
		} `json:"items"`
	}
	decode(t, body, &tenantList)
	foundQuickAsk := false
	for _, item := range tenantList.Items {
		if item.ID == btw.ID {
			t.Fatalf("LEAK: /btw cabin %s leaked into tenant sidebar Side Chat index", btw.ID)
		}
		if item.ID == quickAsk.ID {
			foundQuickAsk = true
		}
	}
	if !foundQuickAsk {
		t.Fatalf("expected Quick Ask Side Chat %s in ephemeral=include tenant listing: %s", quickAsk.ID, body)
	}

	// 6. Promoting the Quick Ask Side Chat succeeds and exposes it in default tenant listing while /btw stays hidden.
	status, _, body = env.request(alice, http.MethodPatch, "/v0/rooms/"+directRoomID+"/side-chats/"+quickAsk.ID, map[string]any{
		"promote": true,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("promote Quick Ask Side Chat status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/side-chats", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list default tenant Side Chats status=%d body=%s", status, body)
	}
	decode(t, body, &tenantList)
	foundQuickAsk = false
	for _, item := range tenantList.Items {
		if item.ID == btw.ID {
			t.Fatalf("LEAK: /btw cabin %s leaked into default tenant Side Chat index", btw.ID)
		}
		if item.ID == quickAsk.ID {
			foundQuickAsk = true
		}
	}
	if !foundQuickAsk {
		t.Fatalf("expected promoted Quick Ask Side Chat %s in default tenant listing: %s", quickAsk.ID, body)
	}

	// 7. Room-level ?kind=btw returns ONLY the /btw cabin; ?kind=standard returns ONLY the promoted Quick Ask Side Chat.
	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+directRoomID+"/side-chats?kind=btw", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list room kind=btw status=%d body=%s", status, body)
	}
	decode(t, body, &tenantList)
	if len(tenantList.Items) != 1 || tenantList.Items[0].ID != btw.ID {
		t.Fatalf("kind=btw list = %+v, want only %s", tenantList.Items, btw.ID)
	}

	status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+directRoomID+"/side-chats?kind=standard", nil, "")
	if status != http.StatusOK {
		t.Fatalf("list room kind=standard status=%d body=%s", status, body)
	}
	decode(t, body, &tenantList)
	if len(tenantList.Items) != 1 || tenantList.Items[0].ID != quickAsk.ID {
		t.Fatalf("kind=standard list = %+v, want only %s", tenantList.Items, quickAsk.ID)
	}
}
