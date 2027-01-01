package integration_test

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
)

// TestSecurity3460P3DeleteRoomMemberRevokesBtwSideChats verifies that removing
// a member from a parent group Room atomically terminates their active /btw
// Side Chats (revoking both the removed member and the paired Workspace Agent,
// terminating execution contexts, and failing closed on GET/POST /v0/rooms/:btw)
// while leaving other members' /btw Side Chats untouched.
func TestSecurity3460P3DeleteRoomMemberRevokesBtwSideChats(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	groupRoomID := createPrivateRoom(t, env, alice, "P3 Btw Group "+suffix, "p3-btw-group-"+suffix)
	if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_official", "member"); st != http.StatusOK {
		t.Fatalf("add Workspace Agent=%d %s", st, body)
	}
	if st, body := putRoomMember(t, env, alice, groupRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add Bob=%d %s", st, body)
	}

	// Bob creates a /btw side-chat with Alice's Workspace Agent under Alice's group room.
	st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": "actor_acme_official",
	}, "")
	if st != http.StatusCreated {
		t.Fatalf("Bob create /btw status=%d body=%s", st, body)
	}
	var bobBtw struct {
		ID string `json:"id"`
	}
	decode(t, body, &bobBtw)

	// Alice also creates her own /btw side-chat in the same group room.
	st, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+groupRoomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": "actor_acme_official",
	}, "")
	if st != http.StatusCreated {
		t.Fatalf("Alice create /btw status=%d body=%s", st, body)
	}
	var aliceBtw struct {
		ID string `json:"id"`
	}
	decode(t, body, &aliceBtw)

	// Before removal: Bob can read and message his /btw cabin.
	if st, _, body := env.request(bob, http.MethodGet, "/v0/rooms/"+bobBtw.ID, nil, ""); st != http.StatusOK {
		t.Fatalf("before removal Bob GET /btw=%d %s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+bobBtw.ID+"/messages", humanTextMessage("hello before removal"), "bob-btw-before-"+suffix); st != http.StatusCreated {
		t.Fatalf("before removal Bob POST /btw message=%d %s", st, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND actor_id='actor_acme_bob'`, bobBtw.ID); got != 1 {
		t.Fatalf("before removal btw_bob_member=%d want 1", got)
	}

	// Alice removes Bob from the parent group room.
	if st, _, body := env.request(alice, http.MethodDelete, "/v0/rooms/"+groupRoomID+"/members/actor_acme_bob", nil, ""); st != http.StatusNoContent {
		t.Fatalf("remove Bob status=%d body=%s", st, body)
	}

	// Bob's /btw cabin MUST fail closed on both GET and POST messages, with 0 remaining members and terminated contexts.
	if st, _, body := env.request(bob, http.MethodGet, "/v0/rooms/"+bobBtw.ID, nil, ""); st != http.StatusNotFound && st != http.StatusForbidden {
		t.Errorf("after removal Bob GET /btw=%d want 404/403 body=%s", st, body)
	}
	if st, _, body := env.request(bob, http.MethodPost, "/v0/rooms/"+bobBtw.ID+"/messages", humanTextMessage("must fail closed"), "bob-btw-after-"+suffix); st != http.StatusNotFound && st != http.StatusForbidden {
		t.Errorf("after removal Bob POST /btw message=%d want 404/403 body=%s", st, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND actor_id='actor_acme_bob'`, bobBtw.ID); got != 0 {
		t.Errorf("after removal btw_bob_member=%d want 0", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND actor_id='actor_acme_official'`, bobBtw.ID); got != 0 {
		t.Errorf("after removal btw_agent_member=%d want 0", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM rooms WHERE id=$1 AND deleted_at IS NOT NULL`, bobBtw.ID); got != 1 {
		t.Errorf("after removal bobBtw deleted_at count=%d want 1", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE room_id=$1 AND target_residency='active'`, bobBtw.ID); got != 0 {
		t.Errorf("after removal bobBtw active execution contexts=%d want 0", got)
	}
	collabSvc := collaboration.New(env.pool, nil, nil, nil, nil, nil)
	if allowed, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, "actor_acme_official", bobBtw.ID); err != nil || allowed {
		t.Errorf("after removal IsAgentAuthorizedEventRoom(agent, bobBtw)=(%v, %v) want (false, nil)", allowed, err)
	}

	// Alice's own /btw cabin in the same parent room MUST remain completely untouched.
	if st, _, body := env.request(alice, http.MethodGet, "/v0/rooms/"+aliceBtw.ID, nil, ""); st != http.StatusOK {
		t.Errorf("Alice GET own /btw=%d want 200 body=%s", st, body)
	}
	if st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+aliceBtw.ID+"/messages", humanTextMessage("alice private btw still works"), "alice-btw-after-"+suffix); st != http.StatusCreated {
		t.Errorf("Alice POST own /btw=%d want 201 body=%s", st, body)
	}
	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1`, aliceBtw.ID); got != 2 {
		t.Errorf("Alice /btw member count=%d want 2", got)
	}
}

// TestSecurity3460P4SetRoomParticipationIsolatesAnotherMe verifies write-time
// and read-time isolation of a Human's AnotherMe across SetRoomParticipation
// leave and rejoin cycles: leaving suspends AnotherMe across the Room, child
// Threads, and Side Chats; post-departure secrets never reach AnotherMe; and
// rejoining advances membership event floors so AnotherMe sees ONLY post-rejoin
// events and never backfills departure-gap secrets.
func TestSecurity3460P4SetRoomParticipationIsolatesAnotherMe(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newRoomMembershipEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	bobAgentID := "actor_bob_am_3460_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe', $3)`,
		bobAgentID, acmeTenant, "@"+bobAgentID); err != nil {
		t.Fatalf("insert bob anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
			created_by_actor_id, visibility_scope, agent_type, represented_human_actor_id,
			computer_id, local_runtime_type, workspace_grant_id
		) VALUES ($1, $2, $3, 'active', 'Delegate safely', 'openai/gpt-5.4',
			'actor_acme_bob', 'sponsor', 'anotherme', 'actor_acme_bob',
			'computer_fixture', 'codex', 'grant_files')`,
		bobAgentID, acmeTenant, "mgmt-"+bobAgentID); err != nil {
		t.Fatalf("insert bob anotherme registration: %v", err)
	}

	roomID := createPrivateRoom(t, env, alice, "P4 Participation "+suffix, "p4-part-"+suffix)
	// Seed a standard Side Chat before admitting Bob so Bob + Bob's AnotherMe mirror into both.
	sideChatID := "rm_3460_p4_sc_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_of_room_id, side_chat_kind)
		VALUES ($1, $2, 'Standard Side Chat', 'actor_acme_alice', $3, 'standard')`,
		sideChatID, acmeTenant, roomID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'actor_acme_alice', 'owner', 'actor_acme_alice')`,
		sideChatID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if st, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add Bob=%d %s", st, body)
	}

	// Create a child Thread under roomID and a /btw cabin for Bob with Bob's AnotherMe.
	env.createMessage(alice, roomID, "PRE_LEAVE_VISIBLE_3460", "p4-pre-"+suffix)
	var rootMsgID string
	if err := env.pool.QueryRow(ctx, `SELECT id FROM messages WHERE room_id=$1 AND body='PRE_LEAVE_VISIBLE_3460'`, roomID).Scan(&rootMsgID); err != nil {
		t.Fatal(err)
	}
	st, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages/"+rootMsgID+"/thread", map[string]any{}, "p4-thread-"+suffix)
	if st != http.StatusOK && st != http.StatusCreated {
		t.Fatalf("create thread=%d %s", st, body)
	}
	var threadResp struct {
		Room struct {
			ID string `json:"id"`
		} `json:"room"`
	}
	decode(t, body, &threadResp)
	threadID := threadResp.Room.ID

	st, _, body = env.request(bob, http.MethodPost, "/v0/rooms/"+roomID+"/side-chats", map[string]any{
		"kind":                  "btw",
		"target_agent_actor_id": bobAgentID,
	}, "")
	if st != http.StatusCreated {
		t.Fatalf("Bob create /btw with AnotherMe=%d %s", st, body)
	}
	var bobBtw struct {
		ID string `json:"id"`
	}
	decode(t, body, &bobBtw)

	collabSvc := collaboration.New(env.pool, nil, nil, nil, nil, nil)
	scope := collaboration.AgentRoomEventScope{
		TenantID:       acmeTenant,
		AgentActorID:   bobAgentID,
		SponsorActorID: "actor_acme_bob",
	}

	// 1. Benign active control: Bob's AnotherMe is authorized and receives PRE_LEAVE_VISIBLE_3460.
	for _, rID := range []string{roomID, threadID, sideChatID, bobBtw.ID} {
		if ok, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAgentID, rID); err != nil || !ok {
			t.Fatalf("before leave IsAgentAuthorizedEventRoom(%s)=(%v, %v) want (true, nil)", rID, ok, err)
		}
	}
	wmsBefore, err := collabSvc.AgentAuthorizedRoomEventWatermarks(ctx, acmeTenant, bobAgentID)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := wmsBefore[roomID]; !ok {
		t.Fatalf("before leave watermarks missing roomID %s", roomID)
	}
	preEvents, err := collabSvc.ReadAgentRoomEventsThrough(ctx, scope, roomID, 0, wmsBefore[roomID].Watermark+100, 100)
	if err != nil || len(preEvents) == 0 {
		t.Fatalf("before leave ReadAgentRoomEventsThrough len=%d err=%v want >0", len(preEvents), err)
	}

	// 2. Bob leaves roomID via PUT /v0/rooms/:id/participation {"status":"left"}.
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "left"}, ""); st != http.StatusOK {
		t.Fatalf("Bob leave=%d %s", st, body)
	}

	// Write-time verification: AnotherMe has left_at IS NOT NULL and suspended Meta Contexts.
	for _, rID := range []string{roomID, sideChatID, bobBtw.ID} {
		if got := countRows(t, env, `SELECT count(*) FROM room_member_states WHERE room_id=$1 AND actor_id=$2 AND left_at IS NOT NULL`, rID, bobAgentID); got != 1 {
			t.Errorf("after leave AnotherMe room_member_states(%s) left_at count=%d want 1", rID, got)
		}
	}
	if got := countRows(t, env, `SELECT count(*) FROM agent_execution_contexts WHERE room_id IN ($1,$2,$3) AND agent_actor_id=$4 AND target_residency='active'`,
		roomID, sideChatID, bobBtw.ID, bobAgentID); got != 0 {
		t.Errorf("after leave AnotherMe active contexts=%d want 0", got)
	}

	// Alice posts secret messages during Bob's absence in parent room and child thread.
	env.createMessage(alice, roomID, "SECRET_GAP_PARENT_3460", "p4-gap-parent-"+suffix)
	env.createMessage(alice, threadID, "SECRET_GAP_THREAD_3460", "p4-gap-thread-"+suffix)

	// Verify AnotherMe is completely blocked on all authorization, watermark, stream, and catchup reads.
	for _, rID := range []string{roomID, threadID, sideChatID, bobBtw.ID} {
		if ok, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAgentID, rID); err != nil || ok {
			t.Errorf("while left IsAgentAuthorizedEventRoom(%s)=(%v, %v) want (false, nil)", rID, ok, err)
		}
	}
	wmsLeft, err := collabSvc.AgentAuthorizedRoomEventWatermarks(ctx, acmeTenant, bobAgentID)
	if err != nil {
		t.Fatal(err)
	}
	for _, rID := range []string{roomID, threadID, sideChatID, bobBtw.ID} {
		if _, exists := wmsLeft[rID]; exists {
			t.Errorf("while left AgentAuthorizedRoomEventWatermarks still included %s", rID)
		}
	}
	if evs, err := collabSvc.ReadAgentRoomEventsThrough(ctx, scope, roomID, 0, 100000, 100); err != nil || len(evs) != 0 {
		t.Errorf("while left ReadAgentRoomEventsThrough(room) len=%d err=%v want 0", len(evs), err)
	}
	if evs, err := collabSvc.ReadAgentRoomEventsThrough(ctx, scope, threadID, 0, 100000, 100); err != nil || len(evs) != 0 {
		t.Errorf("while left ReadAgentRoomEventsThrough(thread) len=%d err=%v want 0", len(evs), err)
	}
	if _, err := collabSvc.GetAgentCatchupRoom(ctx, acmeTenant, bobAgentID, roomID); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("while left GetAgentCatchupRoom err=%v want ErrNoRows", err)
	}
	if page, err := collabSvc.ListAgentRoomCatchupMessages(ctx, acmeTenant, bobAgentID, roomID, time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour), 50); err != nil || len(page.Items) != 0 {
		t.Errorf("while left ListAgentRoomCatchupMessages len=%d err=%v want 0", len(page.Items), err)
	}

	// Read-time defense-in-depth: even if AnotherMe's own left_at is cleared in DB while Bob is still left,
	// owning-human left_at STILL blocks AnotherMe!
	if _, err := env.pool.Exec(ctx, `UPDATE room_member_states SET left_at = NULL WHERE room_id = $1 AND actor_id = $2`, roomID, bobAgentID); err != nil {
		t.Fatal(err)
	}
	if ok, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAgentID, roomID); err != nil || ok {
		t.Errorf("read-time defense-in-depth failed: IsAgentAuthorizedEventRoom=(%v, %v) want (false, nil)", ok, err)
	}
	if evs, err := collabSvc.ReadAgentRoomEventsThrough(ctx, scope, roomID, 0, 100000, 100); err != nil || len(evs) != 0 {
		t.Errorf("read-time defense-in-depth failed: ReadAgentRoomEventsThrough len=%d err=%v want 0", len(evs), err)
	}

	// 3. Bob rejoins via PUT /v0/rooms/:id/participation {"status":"joined"}, and Alice posts post-rejoin messages.
	if st, _, body := env.request(bob, http.MethodPut, "/v0/rooms/"+roomID+"/participation", map[string]any{"status": "joined"}, ""); st != http.StatusOK {
		t.Fatalf("Bob rejoin=%d %s", st, body)
	}
	env.createMessage(alice, roomID, "VISIBLE_POST_REJOIN_PARENT_3460", "p4-post-parent-"+suffix)
	env.createMessage(alice, threadID, "VISIBLE_POST_REJOIN_THREAD_3460", "p4-post-thread-"+suffix)

	if ok, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAgentID, roomID); err != nil || !ok {
		t.Fatalf("after rejoin IsAgentAuthorizedEventRoom(room)=(%v, %v) want (true, nil)", ok, err)
	}
	wmsRejoin, err := collabSvc.AgentAuthorizedRoomEventWatermarks(ctx, acmeTenant, bobAgentID)
	if err != nil {
		t.Fatal(err)
	}
	roomWM, ok := wmsRejoin[roomID]
	if !ok || roomWM.MembershipFloorSeq <= 0 {
		t.Fatalf("after rejoin watermarks missing room or floor: %+v", wmsRejoin[roomID])
	}
	// Read from afterSeq=0 -> MUST return ONLY post-rejoin event(s), NEVER gap secret!
	postEvents, err := collabSvc.ReadAgentRoomEventsThrough(ctx, scope, roomID, 0, roomWM.Watermark+10, 100)
	if err != nil {
		t.Fatal(err)
	}
	sawPostParent := false
	for _, ev := range postEvents {
		raw := string(ev.Payload)
		if strings.Contains(raw, "SECRET_GAP_PARENT_3460") {
			t.Errorf("after rejoin ReadAgentRoomEventsThrough(room) leaked gap secret: %s", raw)
		}
		if strings.Contains(raw, "VISIBLE_POST_REJOIN_PARENT_3460") {
			sawPostParent = true
		}
	}
	if !sawPostParent {
		t.Errorf("after rejoin ReadAgentRoomEventsThrough(room) missing post-rejoin message (got %d events)", len(postEvents))
	}

	threadWM, ok := wmsRejoin[threadID]
	if !ok {
		t.Fatalf("after rejoin watermarks missing threadID %s", threadID)
	}
	postThreadEvents, err := collabSvc.ReadAgentRoomEventsThrough(ctx, scope, threadID, 0, threadWM.Watermark+10, 100)
	if err != nil {
		t.Fatal(err)
	}
	sawPostThread := false
	for _, ev := range postThreadEvents {
		raw := string(ev.Payload)
		if strings.Contains(raw, "SECRET_GAP_THREAD_3460") {
			t.Errorf("after rejoin ReadAgentRoomEventsThrough(thread) leaked gap secret: %s", raw)
		}
		if strings.Contains(raw, "VISIBLE_POST_REJOIN_THREAD_3460") {
			sawPostThread = true
		}
	}
	if !sawPostThread {
		t.Errorf("after rejoin ReadAgentRoomEventsThrough(thread) missing post-rejoin message (got %d events)", len(postThreadEvents))
	}

	catchupPage, err := collabSvc.ListAgentRoomCatchupMessages(ctx, acmeTenant, bobAgentID, roomID, time.Now().UTC().Add(-time.Hour), time.Now().UTC().Add(time.Hour), 50)
	if err != nil {
		t.Fatal(err)
	}
	sawCatchupPost := false
	for _, item := range catchupPage.Items {
		if strings.Contains(item.Excerpt, "SECRET_GAP_PARENT_3460") {
			t.Errorf("after rejoin ListAgentRoomCatchupMessages leaked gap secret")
		}
		if strings.Contains(item.Excerpt, "VISIBLE_POST_REJOIN_PARENT_3460") {
			sawCatchupPost = true
		}
	}
	if !sawCatchupPost {
		t.Errorf("after rejoin ListAgentRoomCatchupMessages missing post-rejoin message")
	}

	// 4. Enterprise suspension of owning human (actor_id IS NULL) immediately blocks AnotherMe!
	orgID := "org_3460_p4_" + suffix
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status)
		VALUES ($1, $2, $3, 'Org P4', 'active')`, orgID, acmeTenant, "org-p4-"+suffix); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied)
		VALUES ($1, $2, $3, 'account_bob', NULL, 'member', 'suspended', true)`, "em_3460_p4_bob_"+suffix, orgID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if ok, err := collabSvc.IsAgentAuthorizedEventRoom(ctx, acmeTenant, bobAgentID, roomID); err != nil || ok {
		t.Errorf("enterprise suspended owning human: IsAgentAuthorizedEventRoom=(%v, %v) want (false, nil)", ok, err)
	}
	if wmsSusp, err := collabSvc.AgentAuthorizedRoomEventWatermarks(ctx, acmeTenant, bobAgentID); err != nil {
		t.Fatal(err)
	} else if _, exists := wmsSusp[roomID]; exists {
		t.Errorf("enterprise suspended owning human: watermarks still included %s", roomID)
	}
	if evs, err := collabSvc.ReadAgentRoomEventsThrough(ctx, scope, roomID, 0, roomWM.Watermark+10, 100); err != nil || len(evs) != 0 {
		t.Errorf("enterprise suspended owning human: ReadAgentRoomEventsThrough len=%d err=%v want 0", len(evs), err)
	}
}
