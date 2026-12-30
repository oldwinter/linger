package integration_test

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestNeedsYouInboxAndRoomWorkItemsDepartedDeletingIsolation3300(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, activeRoomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	if status, body := putRoomMember(t, env, alice, activeRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to active room status=%d body=%s", status, body)
	}

	// 1. Departed room: Bob joins, then departs via room_member_states.left_at.
	departedRoomID := createPrivateRoom(t, env, alice, "Departed Room 3300 "+suffix, "wi3300-dep-"+suffix)
	if status, body := putRoomMember(t, env, alice, departedRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to departed room status=%d body=%s", status, body)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_member_states (room_id, actor_id, participation_epoch_id, left_at, left_room_seq)
		SELECT m.room_id, m.actor_id, m.membership_epoch_id, now(), 1
		FROM active_room_members m
		WHERE m.room_id = $1 AND m.actor_id = 'actor_acme_bob'
		ON CONFLICT (room_id, actor_id) DO UPDATE
		SET participation_epoch_id = EXCLUDED.participation_epoch_id,
		    left_at = now(), left_room_seq = 1
	`, departedRoomID); err != nil {
		t.Fatalf("mark bob departed: %v", err)
	}

	// 2. Deleting room: deletion_started_at IS NOT NULL, deleted_at IS NULL.
	deletingRoomID := createPrivateRoom(t, env, alice, "Deleting Room 3300 "+suffix, "wi3300-del-"+suffix)
	if status, body := putRoomMember(t, env, alice, deletingRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to deleting room status=%d body=%s", status, body)
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE rooms SET deletion_started_at = now(), deletion_started_by_actor_id = 'actor_acme_alice' WHERE id = $1
	`, deletingRoomID); err != nil {
		t.Fatalf("mark deleting room: %v", err)
	}

	// 3. Thread under deleted parent room (with stale direct membership on thread
	//    to prove queries never fall back to origin_room.id when parent is deleted).
	deletedParentRoomID := createPrivateRoom(t, env, alice, "Deleted Parent 3300 "+suffix, "wi3300-delp-"+suffix)
	if status, body := putRoomMember(t, env, alice, deletedParentRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to deleted parent room status=%d body=%s", status, body)
	}
	orphanThreadRoomID := "rm_3300_orphan_thread_" + suffix
	rootMsgID := "msg_3300_root_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO messages (id, tenant_id, room_id, author_actor_id, body, segments)
		VALUES ($1, $2, $3, 'actor_acme_alice', 'root', '[{"type":"text","text":"root"}]'::jsonb)
	`, rootMsgID, acmeTenant, deletedParentRoomID); err != nil {
		t.Fatalf("seed thread root msg: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
		VALUES ($1, $2, 'Orphan Thread 3300', 'actor_acme_alice', $3, $4)
	`, orphanThreadRoomID, acmeTenant, deletedParentRoomID, rootMsgID); err != nil {
		t.Fatalf("seed orphan thread: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'actor_acme_bob', 'member', 'actor_acme_alice')
	`, orphanThreadRoomID, acmeTenant); err != nil {
		t.Fatalf("seed stale thread membership: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE rooms
		SET deletion_started_at = now(), deletion_started_by_actor_id = 'actor_acme_alice',
		    deleted_at = now(), deleted_by_actor_id = 'actor_acme_alice'
		WHERE id = $1
	`, deletedParentRoomID); err != nil {
		t.Fatalf("mark parent room deleted: %v", err)
	}

	// 4. Alice's private room (Bob is NOT a member) for Finding 5 room-name leak test.
	alicePrivateRoomName := "ALICE_PRIVATE_WAR_ROOM_" + suffix
	alicePrivateRoomID := createPrivateRoom(t, env, alice, alicePrivateRoomName, "wi3300-priv-"+suffix)

	seedWaitingTaskInRoom := func(id string, num int64, title, roomID, creator string) {
		t.Helper()
		seedPrivateTaskRow3135(t, env, id, num, title, creator, nil, "waiting")
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
			VALUES ($1, $2, 'origin', $3, $4)
		`, id, acmeTenant, roomID, creator); err != nil {
			t.Fatalf("link %s to %s: %v", id, roomID, err)
		}
	}

	activeTaskID := "wi_3300_active_" + suffix
	activeTaskTitle := "BENIGN_ACTIVE_TASK_" + suffix
	seedWaitingTaskInRoom(activeTaskID, 933001, activeTaskTitle, activeRoomID, "actor_acme_alice")

	departedTaskID := "wi_3300_departed_" + suffix
	departedTaskTitle := "DEPARTED_SECRET_TASK_" + suffix
	seedWaitingTaskInRoom(departedTaskID, 933002, departedTaskTitle, departedRoomID, "actor_acme_alice")

	deletingTaskID := "wi_3300_deleting_" + suffix
	deletingTaskTitle := "DELETING_SECRET_TASK_" + suffix
	seedWaitingTaskInRoom(deletingTaskID, 933003, deletingTaskTitle, deletingRoomID, "actor_acme_alice")

	orphanThreadTaskID := "wi_3300_orphan_thread_" + suffix
	orphanThreadTaskTitle := "ORPHAN_THREAD_SECRET_TASK_" + suffix
	seedWaitingTaskInRoom(orphanThreadTaskID, 933004, orphanThreadTaskTitle, orphanThreadRoomID, "actor_acme_alice")

	// Finding 5: Waiting issue in Alice's private room, assigned to Bob.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Assigned From Private Room " + suffix,
		"origin_room_id":     alicePrivateRoomID,
		"assignee_actor_ids": []string{"actor_acme_bob"},
	}, "wi3300-priv-issue-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create assigned issue status=%d body=%s", status, body)
	}
	var privAssignedIssue workItemResponse
	decode(t, body, &privAssignedIssue)
	privAssignedIssue = transitionWorkItem(t, env, alice, privAssignedIssue.ID, privAssignedIssue.Version, "waiting", "", "wi3300-priv-wait-"+suffix)

	// Confirm baseline GET /v0/work-items/:id returns 404 for Bob on all 3 unauthorized tasks.
	for _, id := range []string{departedTaskID, deletingTaskID, orphanThreadTaskID} {
		if st, _, b := env.request(bob, http.MethodGet, "/v0/work-items/"+id, nil, ""); st != http.StatusNotFound {
			t.Fatalf("baseline Bob GET /v0/work-items/%s status=%d want 404 body=%s", id, st, b)
		}
	}

	// === Finding 1 + Finding 5: Bob's Needs You Inbox ===
	status, _, body = env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Bob GET inbox status=%d body=%s", status, body)
	}
	rawBobInbox := string(body)
	for _, leak := range []string{
		departedTaskID, departedTaskTitle,
		deletingTaskID, deletingTaskTitle,
		orphanThreadTaskID, orphanThreadTaskTitle,
		alicePrivateRoomName, "Orphan Thread 3300",
	} {
		if strings.Contains(rawBobInbox, leak) {
			t.Fatalf("Finding 1/5 leak: Bob inbox leaked %q: %s", leak, rawBobInbox)
		}
	}
	var bobInbox needsYouInboxTestResponse
	decode(t, body, &bobInbox)
	if bobInbox.Counts.Waiting != 2 || len(bobInbox.WaitingWorkItems) != 2 {
		t.Fatalf("Bob inbox waiting counts=%d len=%d want 2 body=%s",
			bobInbox.Counts.Waiting, len(bobInbox.WaitingWorkItems), rawBobInbox)
	}
	var sawActive, sawAssigned bool
	for _, entry := range bobInbox.WaitingWorkItems {
		switch entry.WorkItem.ID {
		case activeTaskID:
			sawActive = true
			if entry.OriginRoomName == nil || strings.TrimSpace(*entry.OriginRoomName) == "" {
				t.Fatalf("expected active room task to include origin_room_name, got %+v", entry)
			}
		case privAssignedIssue.ID:
			sawAssigned = true
			if entry.OriginRoomName != nil {
				t.Fatalf("Finding 5 leak: non-member private room name leaked as %q", *entry.OriginRoomName)
			}
		}
	}
	if !sawActive || !sawAssigned {
		t.Fatalf("Bob inbox missing expected items: sawActive=%v sawAssigned=%v", sawActive, sawAssigned)
	}

	// Finding 1 (Snooze): Bob MUST get 404 on departed, deleting, and orphan-thread tasks.
	snoozeUntil := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
	for _, forbiddenID := range []string{departedTaskID, deletingTaskID, orphanThreadTaskID} {
		st, _, b := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
			"item_kind":     "work_item",
			"item_id":       forbiddenID,
			"snoozed_until": snoozeUntil,
		}, "")
		if st != http.StatusNotFound {
			t.Fatalf("Finding 1 bypass: Bob snooze %s status=%d want 404 body=%s", forbiddenID, st, b)
		}
	}
	if snoozedCount := countRows(t, env, `
		SELECT count(*) FROM needs_you_inbox_snoozes
		WHERE tenant_id=$1 AND actor_id='actor_acme_bob' AND item_id = ANY($2::text[])
	`, acmeTenant, []string{departedTaskID, deletingTaskID, orphanThreadTaskID}); snoozedCount != 0 {
		t.Fatalf("unauthorized snooze persisted %d rows", snoozedCount)
	}
	// Benign active-room task snooze succeeds (200 OK).
	if st, _, b := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/inbox/needs-you/snooze", map[string]any{
		"item_kind":     "work_item",
		"item_id":       activeTaskID,
		"snoozed_until": snoozeUntil,
	}, ""); st != http.StatusOK {
		t.Fatalf("Bob snooze benign active task status=%d body=%s", st, b)
	}

	// Creator control: Alice created orphanThreadTaskID so she still sees her own
	// created task, while deleted-parent thread's room name is omitted.
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/inbox/needs-you", nil, "")
	if status != http.StatusOK {
		t.Fatalf("Alice GET inbox status=%d body=%s", status, body)
	}
	var aliceInbox needsYouInboxTestResponse
	decode(t, body, &aliceInbox)
	var aliceSawOrphan bool
	for _, entry := range aliceInbox.WaitingWorkItems {
		if entry.WorkItem.ID == orphanThreadTaskID {
			aliceSawOrphan = true
			if entry.OriginRoomName != nil {
				t.Fatalf("deleted-parent thread room name leaked to creator: %q", *entry.OriginRoomName)
			}
		}
	}
	if !aliceSawOrphan {
		t.Fatalf("expected creator Alice to still see her own created task %s", orphanThreadTaskID)
	}

	// === Finding 2: GET /v0/rooms/{roomID}/work-items ===
	for _, tc := range []struct {
		name   string
		roomID string
		leak   string
	}{
		{"departed room", departedRoomID, departedTaskTitle},
		{"deleting room", deletingRoomID, deletingTaskTitle},
		{"orphan thread", orphanThreadRoomID, orphanThreadTaskTitle},
		{"alice private room", alicePrivateRoomID, privAssignedIssue.ID},
	} {
		st, _, b := env.request(bob, http.MethodGet, "/v0/rooms/"+tc.roomID+"/work-items", nil, "")
		if st != http.StatusNotFound {
			t.Fatalf("Finding 2 bypass (%s): Bob GET /v0/rooms/%s/work-items status=%d want 404 body=%s",
				tc.name, tc.roomID, st, b)
		}
		if strings.Contains(string(b), tc.leak) || strings.Contains(string(b), "Private task body") {
			t.Fatalf("Finding 2 leak (%s): response body leaked %q: %s", tc.name, tc.leak, b)
		}
	}
	// Benign active room control returns 200 OK with activeTaskID.
	st, _, b := env.request(bob, http.MethodGet, "/v0/rooms/"+activeRoomID+"/work-items", nil, "")
	if st != http.StatusOK || !strings.Contains(string(b), activeTaskID) {
		t.Fatalf("Bob benign active room work-items status=%d body=%s", st, b)
	}
}

func TestWorkItemDocumentBindingsUploadsAndSubscriptionsIsolation3300(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, _ := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	var computerID, grantID string
	if err := env.pool.QueryRow(ctx, `
		SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE actor_id = 'actor_acme_official'
	`).Scan(&computerID, &grantID); err != nil {
		t.Fatalf("load official agent metadata: %v", err)
	}

	// Admin Alice provisions Bob's AnotherMe (created_by=Alice, represented_human=Bob, user_artifact_owner=Bob).
	bobAMActorID := "actor_bob_am_3300_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe 3300', $3)
	`, bobAMActorID, acmeTenant, "bob-am-3300-"+suffix); err != nil {
		t.Fatalf("insert bob anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, represented_human_actor_id, user_artifact_owner_actor_id,
			agent_management_id, runtime_model, computer_id, local_runtime_type,
			workspace_grant_id, visibility_scope, assignment_revision
		) VALUES (
			$1, $2, 'anotherme', 'active', 'Bob personal assistant',
			'actor_acme_alice', 'actor_acme_bob', 'actor_acme_bob',
			$3, 'codex-default', $4, 'codex', $5, 'sponsor', 1
		)
	`, bobAMActorID, acmeTenant, "agent_mgmt_bob_am_3300_"+suffix, computerID, grantID); err != nil {
		t.Fatalf("insert bob anotherme registration: %v", err)
	}

	// Seed open, resolved, and archived private tasks owned by Bob's AnotherMe.
	bobOpenTaskID := "wi_3300_bob_open_" + suffix
	bobResolvedTaskID := "wi_3300_bob_resolved_" + suffix
	bobArchivedTaskID := "wi_3300_bob_archived_" + suffix
	nonexistentTaskID := "wi_3300_nonexistent_" + suffix
	seedPrivateTaskRow3135(t, env, bobOpenTaskID, 933011, "BOB_AM_OPEN_"+suffix, bobAMActorID, nil, "open")
	seedPrivateTaskRow3135(t, env, bobResolvedTaskID, 933012, "BOB_AM_RESOLVED_"+suffix, bobAMActorID, nil, "resolved")
	seedPrivateTaskRow3135(t, env, bobArchivedTaskID, 933013, "BOB_AM_ARCHIVED_"+suffix, bobAMActorID, nil, "open")
	if _, err := env.pool.Exec(ctx, `UPDATE work_items SET archived_at = now() WHERE id = $1`, bobArchivedTaskID); err != nil {
		t.Fatalf("archive bob task: %v", err)
	}

	// Upload one personal document each for Alice and Bob.
	uploadPersonalDoc := func(client *http.Client, key, filename string) string {
		t.Helper()
		st, _, body := requestUnifiedDocumentMultipart(
			t, env, client, "/v0/tenants/"+acmeTenant+"/documents/uploads", key,
			map[string]string{
				"filename": filename, "representation_format": "plain_text", "media_type": "text/plain",
			}, filename, []byte("doc payload "+filename),
		)
		if st != http.StatusCreated {
			t.Fatalf("upload personal doc %s status=%d body=%s", filename, st, body)
		}
		var doc struct {
			ID string `json:"id"`
		}
		decode(t, body, &doc)
		return doc.ID
	}
	aliceDocID := uploadPersonalDoc(alice, "doc3300-alice-"+suffix, "alice-doc.txt")
	bobDocID := uploadPersonalDoc(bob, "doc3300-bob-"+suffix, "bob-doc.txt")

	// === Finding 3: Bind & Upload uniform 404 oracle parity for Admin Alice ===
	probeTargets := []struct {
		name string
		id   string
	}{
		{"open", bobOpenTaskID},
		{"resolved", bobResolvedTaskID},
		{"archived", bobArchivedTaskID},
		{"nonexistent", nonexistentTaskID},
	}
	var baselineBindBody, baselineUploadBody, baselineSubBody string
	for i, target := range probeTargets {
		// 1. PUT /v0/work-items/:id/documents/:docId
		bindSt, _, bindBody := env.request(alice, http.MethodPut,
			"/v0/work-items/"+target.id+"/documents/"+aliceDocID, nil,
			"bind3300-"+target.name+"-"+suffix)
		if bindSt != http.StatusNotFound {
			t.Fatalf("Finding 3 bypass (bind %s): Admin Alice status=%d want 404 body=%s",
				target.name, bindSt, bindBody)
		}
		// 2. POST /v0/work-items/:id/documents/uploads
		upSt, _, upBody := requestUnifiedDocumentMultipart(
			t, env, alice, "/v0/work-items/"+target.id+"/documents/uploads",
			"up3300-"+target.name+"-"+suffix,
			map[string]string{
				"filename": "probe.txt", "representation_format": "plain_text", "media_type": "text/plain",
			}, "probe.txt", []byte("unauthorized upload"),
		)
		if upSt != http.StatusNotFound {
			t.Fatalf("Finding 3 bypass (upload %s): Admin Alice status=%d want 404 body=%s",
				target.name, upSt, upBody)
		}
		// 3. Finding 6: GET /v0/work-items/:id/subscriptions
		subSt, _, subBody := env.request(alice, http.MethodGet,
			"/v0/work-items/"+target.id+"/subscriptions", nil, "")
		if subSt != http.StatusNotFound {
			t.Fatalf("Finding 6 oracle (%s): Admin Alice subscriptions status=%d want 404 body=%s",
				target.name, subSt, subBody)
		}
		var bindErr, upErr, subErr struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		decode(t, bindBody, &bindErr)
		decode(t, upBody, &upErr)
		decode(t, subBody, &subErr)
		if bindErr.Error.Code != "NOT_FOUND" || upErr.Error.Code != "NOT_FOUND" || subErr.Error.Code != "NOT_FOUND" {
			t.Fatalf("expected uniform NOT_FOUND code for %s, got bind=%q up=%q sub=%q",
				target.name, bindErr.Error.Code, upErr.Error.Code, subErr.Error.Code)
		}
		if i == 0 {
			baselineBindBody, baselineUploadBody, baselineSubBody = bindErr.Error.Code, upErr.Error.Code, subErr.Error.Code
		} else if bindErr.Error.Code != baselineBindBody || upErr.Error.Code != baselineUploadBody || subErr.Error.Code != baselineSubBody {
			t.Fatalf("oracle mismatch on %s", target.name)
		}
	}
	if bindings := countRows(t, env, `
		SELECT count(*) FROM document_context_bindings WHERE work_item_id = ANY($1::text[])
	`, []string{bobOpenTaskID, bobResolvedTaskID, bobArchivedTaskID}); bindings != 0 {
		t.Fatalf("Admin Alice created %d unauthorized task bindings", bindings)
	}

	// === Authorized Owner Control: Bob can bind, upload, and list subscriptions ===
	if st, _, b := env.request(bob, http.MethodPut,
		"/v0/work-items/"+bobOpenTaskID+"/documents/"+bobDocID, nil,
		"bind3300-bob-ok-"+suffix); st != http.StatusOK {
		t.Fatalf("Bob bind own AnotherMe task status=%d want 200 body=%s", st, b)
	}
	if st, _, b := requestUnifiedDocumentMultipart(
		t, env, bob, "/v0/work-items/"+bobOpenTaskID+"/documents/uploads",
		"up3300-bob-ok-"+suffix,
		map[string]string{
			"filename": "bob-spec.txt", "representation_format": "plain_text", "media_type": "text/plain",
		}, "bob-spec.txt", []byte("authorized upload"),
	); st != http.StatusCreated {
		t.Fatalf("Bob upload to own AnotherMe task status=%d want 201 body=%s", st, b)
	}
	if st, _, b := env.request(bob, http.MethodGet,
		"/v0/work-items/"+bobOpenTaskID+"/subscriptions", nil, ""); st != http.StatusOK {
		t.Fatalf("Bob GET own AnotherMe task subscriptions status=%d want 200 body=%s", st, b)
	}

	// Departed room and deleting room tasks must also return 404 on bind/upload/subscriptions.
	depRoomID := createPrivateRoom(t, env, alice, "Doc3300 Departed "+suffix, "doc3300-dep-"+suffix)
	if st, b := putRoomMember(t, env, alice, depRoomID, "actor_acme_bob", "member"); st != http.StatusOK {
		t.Fatalf("add bob to depRoom status=%d body=%s", st, b)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_member_states (room_id, actor_id, participation_epoch_id, left_at, left_room_seq)
		SELECT m.room_id, m.actor_id, m.membership_epoch_id, now(), 1
		FROM active_room_members m WHERE m.room_id = $1 AND m.actor_id = 'actor_acme_bob'
		ON CONFLICT (room_id, actor_id) DO UPDATE SET left_at = now(), participation_epoch_id = EXCLUDED.participation_epoch_id
	`, depRoomID); err != nil {
		t.Fatalf("mark bob departed from depRoom: %v", err)
	}
	depTaskID := "wi_3300_doc_dep_" + suffix
	seedPrivateTaskRow3135(t, env, depTaskID, 933014, "DEP_DOC_TASK_"+suffix, "actor_acme_alice", nil, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, depTaskID, acmeTenant, depRoomID); err != nil {
		t.Fatalf("link depTaskID: %v", err)
	}
	if st, _, b := env.request(bob, http.MethodPut,
		"/v0/work-items/"+depTaskID+"/documents/"+bobDocID, nil, "bind3300-dep-"+suffix); st != http.StatusNotFound {
		t.Fatalf("Bob bind departed-room task status=%d want 404 body=%s", st, b)
	}
	if st, _, b := requestUnifiedDocumentMultipart(
		t, env, bob, "/v0/work-items/"+depTaskID+"/documents/uploads", "up3300-dep-"+suffix,
		map[string]string{"filename": "dep.txt", "representation_format": "plain_text", "media_type": "text/plain"},
		"dep.txt", []byte("dep upload"),
	); st != http.StatusNotFound {
		t.Fatalf("Bob upload departed-room task status=%d want 404 body=%s", st, b)
	}
	if st, _, b := env.request(bob, http.MethodGet,
		"/v0/work-items/"+depTaskID+"/subscriptions", nil, ""); st != http.StatusNotFound {
		t.Fatalf("Bob subscriptions departed-room task status=%d want 404 body=%s", st, b)
	}
}

func TestAgentWorkItemQueryParentVisibilitySideChannel3300(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, sharedRoomID := newAgentCLIIdentity(t)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// 1. Seed Alice's private parent task (Agent has NO visibility to it).
	privateParentID := "wi_3300_agent_priv_parent_" + suffix
	seedPrivateTaskRow3135(t, env, privateParentID, 933021, "CONFIDENTIAL_PARENT_"+suffix, "actor_acme_alice", nil, "open")

	// 2. Create an authorized parent issue assigned to the official Agent.
	st, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Authorized Parent " + suffix,
		"origin_room_id":     sharedRoomID,
		"assignee_actor_ids": []string{"actor_acme_official"},
	}, "wi3300-auth-parent-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create authorized parent status=%d body=%s", st, body)
	}
	var authParent workItemResponse
	decode(t, body, &authParent)

	// 3. Create children under BOTH parents, both assigned to the Agent so the
	//    Agent is authorized to see both children.
	createChild := func(title, parentID, key string) workItemResponse {
		t.Helper()
		status, _, respBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
			"kind":                "issue",
			"title":               title,
			"origin_room_id":      sharedRoomID,
			"parent_work_item_id": parentID,
			"assignee_actor_ids":  []string{"actor_acme_official"},
		}, key)
		if status != http.StatusCreated {
			t.Fatalf("create child %s status=%d body=%s", title, status, respBody)
		}
		var item workItemResponse
		decode(t, respBody, &item)
		return item
	}
	childUnderPrivate := createChild("Child Under Private "+suffix, privateParentID, "wi3300-ch-priv-"+suffix)
	childUnderAuth := createChild("Child Under Authorized "+suffix, authParent.ID, "wi3300-ch-auth-"+suffix)

	// Confirm Agent CANNOT read privateParentID directly.
	headers := taskDelegationRoomContext(sharedRoomID)
	if code, _, b := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/work-items/get",
		issued.AccessToken, map[string]any{"work_item_id": privateParentID}, headers); code != http.StatusNotFound {
		t.Fatalf("Agent get private parent status=%d want 404 body=%s", code, b)
	}

	type agentQueryResponse struct {
		Items []struct {
			ID               string  `json:"id"`
			ParentWorkItemID *string `json:"parent_work_item_id"`
		} `json:"items"`
	}
	queryByParent := func(parentID string) agentQueryResponse {
		t.Helper()
		payload := map[string]any{"limit": 50}
		if parentID != "" {
			payload["parent_work_item_id"] = parentID
		}
		code, _, respBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/work-items/query",
			issued.AccessToken, payload, headers)
		if code != http.StatusOK {
			t.Fatalf("Agent work-items/query parent=%q status=%d body=%s", parentID, code, respBody)
		}
		var out agentQueryResponse
		decode(t, respBody, &out)
		return out
	}

	// Finding 4: Unauthorized parent filter returns [] identically to nonexistent ID.
	privResult := queryByParent(privateParentID)
	nonexistentResult := queryByParent("wi_3300_no_such_parent_" + suffix)
	if len(privResult.Items) != 0 || len(nonexistentResult.Items) != 0 {
		t.Fatalf("Finding 4 side-channel: privParent returned %d items, nonexistent returned %d items (want 0, 0)",
			len(privResult.Items), len(nonexistentResult.Items))
	}

	// Authorized parent filter returns childUnderAuth cleanly.
	authResult := queryByParent(authParent.ID)
	if len(authResult.Items) != 1 || authResult.Items[0].ID != childUnderAuth.ID {
		t.Fatalf("Agent query authorized parent = %+v, want [%s]", authResult.Items, childUnderAuth.ID)
	}

	// Unfiltered query still returns both visible children while redacting privateParentID.
	allResult := queryByParent("")
	var sawPrivChild, sawAuthChild bool
	for _, it := range allResult.Items {
		switch it.ID {
		case childUnderPrivate.ID:
			sawPrivChild = true
			if it.ParentWorkItemID != nil {
				t.Fatalf("unfiltered query leaked private parent_work_item_id=%q", *it.ParentWorkItemID)
			}
		case childUnderAuth.ID:
			sawAuthChild = true
			if it.ParentWorkItemID == nil || *it.ParentWorkItemID != authParent.ID {
				t.Fatalf("unfiltered query missing authorized parent_work_item_id: %+v", it)
			}
		}
	}
	if !sawPrivChild || !sawAuthChild {
		t.Fatalf("unfiltered agent query missing children: priv=%v auth=%v", sawPrivChild, sawAuthChild)
	}
}
