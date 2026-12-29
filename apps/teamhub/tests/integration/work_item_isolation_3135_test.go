package integration_test

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func seedPrivateTaskRow3135(
	t *testing.T,
	env *testEnv,
	id string,
	number int64,
	title string,
	creatorActorID string,
	parentID *string,
	state string,
) {
	t.Helper()
	if state == "" {
		state = "open"
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO work_items (
			id, tenant_id, number, kind, title, description, priority, state,
			version, created_by_actor_id, updated_by_actor_id, parent_work_item_id
		) VALUES (
			$1, $2, $3, 'task', $4, 'Private task body', 'high', $5,
			1, $6, $6, $7
		)
	`, id, acmeTenant, number, title, state, creatorActorID, parentID); err != nil {
		t.Fatalf("seed private task %s: %v", id, err)
	}
}

func TestWorkItemHumanHierarchyVisibilityIsolation3135(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, sharedRoomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Add Bob to sharedRoomID so both Alice and Bob participate there.
	if status, body := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to shared room status=%d body=%s", status, body)
	}

	// Create Alice's private room, a room Bob departs, and a deleted room.
	alicePrivateRoomID := createPrivateRoom(t, env, alice, "Alice Private "+suffix, "wi3135-priv-"+suffix)
	departedRoomID := createPrivateRoom(t, env, alice, "Departed Room "+suffix, "wi3135-dep-"+suffix)
	if status, body := putRoomMember(t, env, alice, departedRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to departed room status=%d body=%s", status, body)
	}
	// Mark Bob as departed in departedRoomID via room_member_states.left_at.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO room_member_states (room_id, actor_id, participation_epoch_id, left_at)
		SELECT m.room_id, m.actor_id, m.membership_epoch_id, now()
		FROM active_room_members m
		WHERE m.room_id = $1 AND m.actor_id = 'actor_acme_bob'
		ON CONFLICT (room_id, actor_id) DO UPDATE
		SET participation_epoch_id = EXCLUDED.participation_epoch_id,
		    left_at = now()
	`, departedRoomID); err != nil {
		t.Fatalf("mark bob departed from room: %v", err)
	}
	deletedRoomID := createPrivateRoom(t, env, alice, "Deleted Room "+suffix, "wi3135-del-"+suffix)
	if status, body := putRoomMember(t, env, alice, deletedRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to deleted room status=%d body=%s", status, body)
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE rooms SET deletion_started_at = now(), deletion_started_by_actor_id = 'actor_acme_alice' WHERE id = $1
	`, deletedRoomID); err != nil {
		t.Fatalf("mark room deleting: %v", err)
	}

	// Seed Alice's private parent task (not in any shared room, not assigned to Bob).
	privateParentID := "wi_3135_priv_parent_" + suffix
	privateParentTitle := "CONFIDENTIAL_PARENT_MA_DEAL_" + suffix
	seedPrivateTaskRow3135(t, env, privateParentID, 931351, privateParentTitle, "actor_acme_alice", nil, "open")

	// Alice creates a shared middle issue linked to sharedRoomID with parent = privateParentID.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":                "issue",
		"title":               "Shared Middle Issue " + suffix,
		"origin_room_id":      sharedRoomID,
		"parent_work_item_id": privateParentID,
	}, "wi3135-shared-mid-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create shared middle issue status=%d body=%s", status, body)
	}
	var sharedMiddle workItemResponse
	decode(t, body, &sharedMiddle)

	// Transition sharedMiddle to waiting so it also appears in Needs You inbox.
	sharedMiddle = transitionWorkItem(t, env, alice, sharedMiddle.ID, sharedMiddle.Version, "waiting", "", "wi3135-mid-wait-"+suffix)

	// Seed children under sharedMiddle:
	// 1. Alice private child (linked only to alicePrivateRoomID)
	privateChildID := "wi_3135_priv_child_" + suffix
	privateChildTitle := "CONFIDENTIAL_CHILD_LAYOFF_LIST_" + suffix
	seedPrivateTaskRow3135(t, env, privateChildID, 931352, privateChildTitle, "actor_acme_alice", &sharedMiddle.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, privateChildID, acmeTenant, alicePrivateRoomID); err != nil {
		t.Fatalf("link private child to alice private room: %v", err)
	}

	// 2. Child linked to departedRoomID (Bob departed -> must NOT see)
	departedChildID := "wi_3135_dep_child_" + suffix
	departedChildTitle := "DEPARTED_ROOM_SECRET_TASK_" + suffix
	seedPrivateTaskRow3135(t, env, departedChildID, 931353, departedChildTitle, "actor_acme_alice", &sharedMiddle.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, departedChildID, acmeTenant, departedRoomID); err != nil {
		t.Fatalf("link departed child: %v", err)
	}

	// 3. Child linked to deletedRoomID (room deleting -> must NOT see)
	deletedChildID := "wi_3135_del_child_" + suffix
	deletedChildTitle := "DELETED_ROOM_SECRET_TASK_" + suffix
	seedPrivateTaskRow3135(t, env, deletedChildID, 931354, deletedChildTitle, "actor_acme_alice", &sharedMiddle.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, deletedChildID, acmeTenant, deletedRoomID); err != nil {
		t.Fatalf("link deleted child: %v", err)
	}

	// 4. Authorized shared-room child task (both Alice and Bob are active members)
	sharedChildID := "wi_3135_shared_child_" + suffix
	sharedChildTitle := "SHARED_VISIBLE_CHILD_TASK_" + suffix
	seedPrivateTaskRow3135(t, env, sharedChildID, 931355, sharedChildTitle, "actor_acme_alice", &sharedMiddle.ID, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_room_links (work_item_id, tenant_id, link_type, room_id, linked_by_actor_id)
		VALUES ($1, $2, 'origin', $3, 'actor_acme_alice')
	`, sharedChildID, acmeTenant, sharedRoomID); err != nil {
		t.Fatalf("link shared child: %v", err)
	}

	// 5. Bob's own private child task (Bob must see, Alice must NOT see)
	bobChildID := "wi_3135_bob_child_" + suffix
	bobChildTitle := "BOB_OWN_PRIVATE_CHILD_" + suffix
	seedPrivateTaskRow3135(t, env, bobChildID, 931356, bobChildTitle, "actor_acme_bob", &sharedMiddle.ID, "open")

	forbiddenForBob := []string{
		privateParentID, privateParentTitle,
		privateChildID, privateChildTitle,
		departedChildID, departedChildTitle,
		deletedChildID, deletedChildTitle,
	}

	// Check ALL Human read endpoints for Bob: Detail, Tenant List, Room List, Needs You Inbox.
	for _, tc := range []struct {
		name string
		path string
	}{
		{"detail", "/v0/work-items/" + sharedMiddle.ID},
		{"tenant_list", "/v0/tenants/" + acmeTenant + "/work-items?limit=50"},
		{"room_list", "/v0/rooms/" + sharedRoomID + "/work-items?limit=50"},
		{"needs_you_inbox", "/v0/tenants/" + acmeTenant + "/inbox/needs-you"},
	} {
		st, _, respBody := env.request(bob, http.MethodGet, tc.path, nil, "")
		if st != http.StatusOK {
			t.Fatalf("Bob GET %s status=%d body=%s", tc.name, st, respBody)
		}
		raw := string(respBody)
		if !strings.Contains(raw, sharedMiddle.ID) {
			t.Fatalf("Bob GET %s missing shared item %s: %s", tc.name, sharedMiddle.ID, raw)
		}
		for _, secret := range forbiddenForBob {
			if strings.Contains(raw, secret) {
				t.Fatalf("Vector A leak: Bob GET %s exposed unauthorized hierarchy secret %q in body: %s", tc.name, secret, raw)
			}
		}
		for _, want := range []string{sharedChildID, sharedChildTitle, bobChildID, bobChildTitle} {
			if !strings.Contains(raw, want) {
				t.Fatalf("Bob GET %s missing authorized child %q in body: %s", tc.name, want, raw)
			}
		}
	}

	// Check Alice sees her own private parent/children and shared child, but NOT Bob's private child.
	st, _, aliceBody := env.request(alice, http.MethodGet, "/v0/work-items/"+sharedMiddle.ID, nil, "")
	if st != http.StatusOK {
		t.Fatalf("Alice GET detail status=%d body=%s", st, aliceBody)
	}
	aliceRaw := string(aliceBody)
	for _, want := range []string{privateParentID, privateParentTitle, privateChildID, sharedChildID} {
		if !strings.Contains(aliceRaw, want) {
			t.Fatalf("Alice GET detail missing authorized item %q: %s", want, aliceRaw)
		}
	}
	for _, secret := range []string{bobChildID, bobChildTitle} {
		if strings.Contains(aliceRaw, secret) {
			t.Fatalf("Vector A leak: Alice GET detail exposed Bob private child %q: %s", secret, aliceRaw)
		}
	}

	// Agent parity: grant official agent access to sharedMiddle only; verify zero private hierarchy leak.
	if gs, _, gb := env.request(alice, http.MethodPut, "/v0/work-items/"+sharedMiddle.ID+"/access-grants/actor_acme_official", nil, "wi3135-grant-agent-"+suffix); gs != http.StatusOK {
		t.Fatalf("grant agent access status=%d body=%s", gs, gb)
	}
	agentSt, agentBody := postAgentInRoom(t, env, issued.AccessToken, sharedRoomID, "/api/agent/v1/work-items/get", map[string]any{
		"work_item_id": sharedMiddle.ID,
	})
	if agentSt != http.StatusOK {
		t.Fatalf("Agent GET sharedMiddle status=%d body=%s", agentSt, agentBody)
	}
	agentRaw := string(agentBody)
	for _, secret := range []string{privateParentID, privateParentTitle, privateChildID, privateChildTitle, bobChildID, bobChildTitle} {
		if strings.Contains(agentRaw, secret) {
			t.Fatalf("Agent GET leaked unauthorized hierarchy secret %q: %s", secret, agentRaw)
		}
	}

	// Cross-tenant isolation: seed a Human in another Tenant and verify zero hierarchy rows or access.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO accounts (id, email, password_hash)
		VALUES ('account_carol_3135', 'carol3135@example.com', $1)
	`, lowCostIntegrationPasswordHash("carol3135@example.com", bobPassword)); err != nil {
		t.Fatalf("seed carol account: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, account_id)
		VALUES ('actor_other_carol_3135', 'tenant_other', 'human', 'carol', 'account_carol_3135')
	`); err != nil {
		t.Fatalf("seed carol actor: %v", err)
	}
	carol := env.login("carol3135@example.com", bobPassword)
	if st, _, b := env.request(carol, http.MethodGet, "/v0/work-items/"+sharedMiddle.ID, nil, ""); st != http.StatusNotFound {
		t.Fatalf("Cross-tenant GET status=%d want 404 body=%s", st, b)
	}
	q := store.New(env.pool)
	crossParents, err := q.ListVisibleWorkItemSummariesByIDsForHuman(ctx, store.ListVisibleWorkItemSummariesByIDsForHumanParams{
		TenantID:     acmeTenant,
		WorkItemIds:  []string{privateParentID, sharedMiddle.ID},
		HumanActorID: "actor_other_carol_3135",
	})
	if err != nil {
		t.Fatalf("ListVisibleWorkItemSummariesByIDsForHuman(cross-tenant): %v", err)
	}
	if len(crossParents) != 0 {
		t.Fatalf("cross-tenant Human leaked parent summaries: %+v", crossParents)
	}
	crossChildren, err := q.ListVisibleChildWorkItemSummariesByParentsForHuman(ctx, store.ListVisibleChildWorkItemSummariesByParentsForHumanParams{
		TenantID:     acmeTenant,
		ParentIds:    []string{sharedMiddle.ID},
		HumanActorID: "actor_other_carol_3135",
	})
	if err != nil {
		t.Fatalf("ListVisibleChildWorkItemSummariesByParentsForHuman(cross-tenant): %v", err)
	}
	if len(crossChildren) != 0 {
		t.Fatalf("cross-tenant Human leaked child summaries: %+v", crossChildren)
	}
}

func TestWorkItemCloseGuardRedactsUnauthorizedChildren3135(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, sharedRoomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	if status, body := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to shared room status=%d body=%s", status, body)
	}

	// Create shared parent issue assigned to official agent so both Bob and Agent can attempt close.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Shared Parent Close Guard " + suffix,
		"origin_room_id":     sharedRoomID,
		"assignee_actor_ids": []string{"actor_acme_official"},
	}, "wi3135-cg-parent-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create shared parent status=%d body=%s", status, body)
	}
	var parent workItemResponse
	decode(t, body, &parent)

	// Alice attaches an unresolved private child task that neither Bob nor Agent can view.
	secretChildID := "wi_3135_cg_secret_" + suffix
	const secretChildNumber int64 = 931361
	secretChildTitle := "SECRET_ZERO_DAY_PATCH_" + suffix
	seedPrivateTaskRow3135(t, env, secretChildID, secretChildNumber, secretChildTitle, "actor_acme_alice", &parent.ID, "in_progress")

	// 1. Bob tries to resolve shared parent -> MUST fail closed with 409 WORK_ITEM_HAS_OPEN_WORK,
	//    leaking ZERO private child ID, number, title, or state.
	st, _, bobBlockBody := env.request(bob, http.MethodPost, "/v0/work-items/"+parent.ID+"/transitions", map[string]any{
		"expected_version": parent.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "wi3135-cg-bob-block1-"+suffix)
	if st != http.StatusConflict {
		t.Fatalf("Bob close with private child status=%d want 409 body=%s", st, bobBlockBody)
	}
	bobRaw := string(bobBlockBody)
	if !strings.Contains(bobRaw, `"WORK_ITEM_HAS_OPEN_WORK"`) || !strings.Contains(bobRaw, "1 unresolved child item(s)") {
		t.Fatalf("Bob close guard missing expected error code/count: %s", bobRaw)
	}
	for _, leak := range []string{secretChildID, secretChildTitle, fmt.Sprintf("#%d", secretChildNumber), "in_progress"} {
		if strings.Contains(bobRaw, leak) {
			t.Fatalf("Vector B leak: Bob 409 close guard exposed unauthorized child detail %q: %s", leak, bobRaw)
		}
	}

	// 2. Agent tries to resolve shared parent -> MUST fail closed with 409 work_item_has_open_work,
	//    leaking ZERO private child ID or title.
	agentSt, agentBlockBody := postAgentInRoom(t, env, issued.AccessToken, sharedRoomID, "/api/agent/v1/work-items/transitions", map[string]any{
		"invocation_id":    mcpFileInvocationID("wi3135-cg-agent-block-" + suffix),
		"work_item_id":     parent.ID,
		"expected_version": parent.Version,
		"state":            "resolved",
	})
	if agentSt != http.StatusConflict {
		t.Fatalf("Agent close with private child status=%d want 409 body=%s", agentSt, agentBlockBody)
	}
	agentRaw := string(agentBlockBody)
	if !strings.Contains(agentRaw, `"work_item_has_open_work"`) {
		t.Fatalf("Agent close guard missing code: %s", agentRaw)
	}
	for _, leak := range []string{secretChildID, secretChildTitle} {
		if strings.Contains(agentRaw, leak) {
			t.Fatalf("Vector B leak: Agent 409 close guard exposed unauthorized child %q: %s", leak, agentRaw)
		}
	}

	// 3. Mixed authorized + unauthorized children: Bob creates a visible shared issue child.
	st, _, visBody := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":                "issue",
		"title":               "PUBLIC_RELEASE_CHECK_" + suffix,
		"origin_room_id":      sharedRoomID,
		"parent_work_item_id": parent.ID,
	}, "wi3135-cg-vis-child-"+suffix)
	if st != http.StatusCreated {
		t.Fatalf("create visible child status=%d body=%s", st, visBody)
	}
	var visChild workItemResponse
	decode(t, visBody, &visChild)

	st, _, bobMixedBody := env.request(bob, http.MethodPost, "/v0/work-items/"+parent.ID+"/transitions", map[string]any{
		"expected_version": parent.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "wi3135-cg-bob-mixed-"+suffix)
	if st != http.StatusConflict {
		t.Fatalf("Bob mixed close guard status=%d want 409 body=%s", st, bobMixedBody)
	}
	mixedRaw := string(bobMixedBody)
	if !strings.Contains(mixedRaw, `"WORK_ITEM_HAS_OPEN_WORK"`) ||
		!strings.Contains(mixedRaw, "2 unresolved child item(s)") ||
		!strings.Contains(mixedRaw, visChild.ID) ||
		!strings.Contains(mixedRaw, "PUBLIC_RELEASE_CHECK_"+suffix) {
		t.Fatalf("Bob mixed close guard missing visible child or total count: %s", mixedRaw)
	}
	for _, leak := range []string{secretChildID, secretChildTitle, fmt.Sprintf("#%d", secretChildNumber)} {
		if strings.Contains(mixedRaw, leak) {
			t.Fatalf("Vector B leak: Bob mixed 409 close guard leaked private child %q: %s", leak, mixedRaw)
		}
	}

	// 4. All-authorized caller (Alice) still sees BOTH unresolved children normally.
	st, _, aliceBlockBody := env.request(alice, http.MethodPost, "/v0/work-items/"+parent.ID+"/transitions", map[string]any{
		"expected_version": parent.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "wi3135-cg-alice-all-"+suffix)
	if st != http.StatusConflict {
		t.Fatalf("Alice close guard status=%d want 409 body=%s", st, aliceBlockBody)
	}
	aliceBlockRaw := string(aliceBlockBody)
	for _, want := range []string{secretChildID, secretChildTitle, visChild.ID, "PUBLIC_RELEASE_CHECK_" + suffix} {
		if !strings.Contains(aliceBlockRaw, want) {
			t.Fatalf("Alice close guard missing authorized child %q: %s", want, aliceBlockRaw)
		}
	}

	// 5. Force-close by Bob must NOT persist unauthorized child IDs into the shared parent's timeline audit!
	st, _, forceBody := env.request(bob, http.MethodPost, "/v0/work-items/"+parent.ID+"/transitions", map[string]any{
		"expected_version": parent.Version,
		"state":            "resolved",
		"resolution":       "completed",
		"force":            true,
		"force_reason":     "Shipping parent despite child work",
	}, "wi3135-cg-bob-force-"+suffix)
	if st != http.StatusOK {
		t.Fatalf("Bob force close status=%d body=%s", st, forceBody)
	}
	st, _, tlBody := env.request(bob, http.MethodGet, "/v0/work-items/"+parent.ID+"/timeline", nil, "")
	if st != http.StatusOK {
		t.Fatalf("Bob GET timeline status=%d body=%s", st, tlBody)
	}
	tlRaw := string(tlBody)
	if !strings.Contains(tlRaw, visChild.ID) {
		t.Fatalf("force-close timeline missing visible child ID %s: %s", visChild.ID, tlRaw)
	}
	for _, leak := range []string{secretChildID, secretChildTitle} {
		if strings.Contains(tlRaw, leak) {
			t.Fatalf("Vector B leak: force-close timeline leaked unauthorized child %q: %s", leak, tlRaw)
		}
	}
}

func TestWorkItemAdminProvisionedAnotherMeEffectiveOwner3135(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _, sharedRoomID := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	if status, body := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add bob to shared room status=%d body=%s", status, body)
	}

	var computerID, grantID string
	if err := env.pool.QueryRow(ctx, `
		SELECT computer_id, workspace_grant_id
		FROM agent_registrations
		WHERE agent_management_id = $1
	`, acmeOfficialAgentManagementID).Scan(&computerID, &grantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}

	// 1. Seed Admin Alice provisioning Employee Bob's AnotherMe:
	//    created_by_actor_id = actor_acme_alice (Admin provisioner),
	//    represented_human_actor_id = actor_acme_bob (Owner),
	//    user_artifact_owner_actor_id = actor_acme_bob (set by DB trigger).
	bobAnotherMeActorID := "actor_bob_am_3135_" + suffix
	bobAnotherMeMgmtID := "agent_mgmt_bob_am_3135_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob AnotherMe 3135', $3)
	`, bobAnotherMeActorID, acmeTenant, "bob-am-3135-"+suffix); err != nil {
		t.Fatalf("insert bob anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, represented_human_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope,
			receives_all_messages, assignment_revision
		) VALUES (
			$1, $2, 'anotherme', 'active', 'Represent Bob exclusively',
			'actor_acme_alice', 'actor_acme_bob', $3, 'codex-default',
			$4, 'codex', $5, 'sponsor', true, 1
		)
	`, bobAnotherMeActorID, acmeTenant, bobAnotherMeMgmtID, computerID, grantID); err != nil {
		t.Fatalf("insert bob anotherme registration: %v", err)
	}

	// Seed Bob's Direct Room with his Admin-provisioned AnotherMe.
	bobDirectRoomID := "room_dm_bob_am_3135_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
		VALUES ($1, $2, 'Bob AnotherMe DM', 'actor_acme_bob', 'actor_acme_bob', $3)
	`, bobDirectRoomID, acmeTenant, bobAnotherMeActorID); err != nil {
		t.Fatalf("insert bob direct room: %v", err)
	}
	for _, memberID := range []string{"actor_acme_bob", bobAnotherMeActorID} {
		if _, err := env.pool.Exec(ctx, `
			INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
			VALUES ($1, $2, $3, 'owner', 'actor_acme_bob')
		`, bobDirectRoomID, acmeTenant, memberID); err != nil {
			t.Fatalf("insert bob direct room member %s: %v", memberID, err)
		}
	}

	// 2. Seed Bob's normal user-owned General Agent (user_artifact_owner=NULL, represented_human=NULL, created_by=Bob)
	//    to verify fallback to created_by_actor_id still works seamlessly.
	bobGenActorID := "actor_bob_gen_3135_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Bob General 3135', $3)
	`, bobGenActorID, acmeTenant, "bob-gen-3135-"+suffix); err != nil {
		t.Fatalf("insert bob general actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
		) VALUES (
			$1, $2, 'general', 'active', 'Bob specialist',
			'actor_acme_bob', $3, 'codex-default',
			$4, 'codex', $5, 'sponsor', 1
		)
	`, bobGenActorID, acmeTenant, "agent_mgmt_bob_gen_3135_"+suffix, computerID, grantID); err != nil {
		t.Fatalf("insert bob general registration: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET user_artifact_owner_actor_id = NULL WHERE actor_id = $1`, bobGenActorID); err != nil {
		t.Fatalf("clear user_artifact_owner on bob general agent: %v", err)
	}

	// 3. Seed shared parent issue so we also verify hierarchy & close-guard isolation for Admin-provisioned AnotherMe!
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":           "issue",
		"title":          "Shared Parent AnotherMe Test " + suffix,
		"origin_room_id": sharedRoomID,
	}, "wi3135-am-parent-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create shared parent status=%d body=%s", status, body)
	}
	var sharedParent workItemResponse
	decode(t, body, &sharedParent)

	// 4. Seed private task created by AND assigned to Bob's Admin-provisioned AnotherMe (waiting state, child of sharedParent).
	bobAMTaskID := "wi_3135_bob_am_task_" + suffix
	bobAMTaskTitle := "BOB_ANOTHERME_CONFIDENTIAL_TASK_" + suffix
	seedPrivateTaskRow3135(t, env, bobAMTaskID, 931371, bobAMTaskTitle, bobAnotherMeActorID, &sharedParent.ID, "waiting")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id)
		VALUES ($1, $2, $3, $3)
	`, bobAMTaskID, acmeTenant, bobAnotherMeActorID); err != nil {
		t.Fatalf("assign bob anotherme task: %v", err)
	}

	// Seed a task created by Bob's AnotherMe with NO assignments (creator-only path).
	bobAMCreatedOnlyID := "wi_3135_bob_am_created_" + suffix
	bobAMCreatedOnlyTitle := "BOB_ANOTHERME_CREATED_ONLY_" + suffix
	seedPrivateTaskRow3135(t, env, bobAMCreatedOnlyID, 931372, bobAMCreatedOnlyTitle, bobAnotherMeActorID, nil, "open")

	// Seed a private task owned by Bob's normal General Agent (fallback created_by path).
	bobGenTaskID := "wi_3135_bob_gen_task_" + suffix
	bobGenTaskTitle := "BOB_GENERAL_AGENT_TASK_" + suffix
	seedPrivateTaskRow3135(t, env, bobGenTaskID, 931373, bobGenTaskTitle, bobGenActorID, nil, "open")
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO work_item_assignments (work_item_id, tenant_id, actor_id, assigned_by_actor_id)
		VALUES ($1, $2, $3, $3)
	`, bobGenTaskID, acmeTenant, bobGenActorID); err != nil {
		t.Fatalf("assign bob general task: %v", err)
	}

	// === Admin Alice (provisioner) MUST be completely locked out of Bob's AnotherMe tasks ===
	for _, id := range []string{bobAMTaskID, bobAMCreatedOnlyID, bobGenTaskID} {
		if st, _, b := env.request(alice, http.MethodGet, "/v0/work-items/"+id, nil, ""); st != http.StatusNotFound {
			t.Fatalf("Vector C leak: Admin Alice GET /v0/work-items/%s status=%d want 404 body=%s", id, st, b)
		}
	}
	for _, listPath := range []string{
		"/v0/tenants/" + acmeTenant + "/work-items?limit=50",
		"/v0/tenants/" + acmeTenant + "/work-items?scope=tenant&limit=50",
		"/v0/tenants/" + acmeTenant + "/work-items?scope=personal&limit=50",
		"/v0/tenants/" + acmeTenant + "/inbox/needs-you",
	} {
		st, _, lb := env.request(alice, http.MethodGet, listPath, nil, "")
		if st != http.StatusOK {
			t.Fatalf("Alice GET %s status=%d body=%s", listPath, st, lb)
		}
		raw := string(lb)
		for _, leak := range []string{bobAMTaskID, bobAMTaskTitle, bobAMCreatedOnlyID, bobAMCreatedOnlyTitle} {
			if strings.Contains(raw, leak) {
				t.Fatalf("Vector C leak: Admin Alice GET %s leaked Bob AnotherMe task %q: %s", listPath, leak, raw)
			}
		}
	}
	if st, _, b := env.request(alice, http.MethodPatch, "/v0/work-items/"+bobAMTaskID, map[string]any{
		"expected_version": 1, "title": "Hijacked by Admin Alice",
	}, "wi3135-alice-patch-"+suffix); st != http.StatusNotFound {
		t.Fatalf("Vector C leak: Admin Alice PATCH Bob AnotherMe task status=%d want 404 body=%s", st, b)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/work-items/"+bobAMTaskID+"/transitions", map[string]any{
		"expected_version": 1, "state": "in_progress",
	}, "wi3135-alice-trans-"+suffix); st != http.StatusNotFound {
		t.Fatalf("Vector C leak: Admin Alice transition Bob AnotherMe task status=%d want 404 body=%s", st, b)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/work-items/"+bobAMTaskID+"/archive", map[string]any{
		"expected_version": 1,
	}, "wi3135-alice-arch-"+suffix); st != http.StatusNotFound {
		t.Fatalf("Vector C leak: Admin Alice archive Bob AnotherMe task status=%d want 404 body=%s", st, b)
	}
	if st, _, b := env.request(alice, http.MethodGet, "/v0/work-items/"+bobAMTaskID+"/acceptance", nil, ""); st != http.StatusNotFound {
		t.Fatalf("Vector C leak: Admin Alice GET acceptance on Bob AnotherMe task status=%d want 404 body=%s", st, b)
	}
	// Hierarchy & CloseGuard on sharedParent must NOT leak bobAMTask to Admin Alice.
	if st, _, b := env.request(alice, http.MethodGet, "/v0/work-items/"+sharedParent.ID, nil, ""); st != http.StatusOK {
		t.Fatalf("Alice GET sharedParent status=%d body=%s", st, b)
	} else if strings.Contains(string(b), bobAMTaskID) || strings.Contains(string(b), bobAMTaskTitle) {
		t.Fatalf("Vector C+A leak: Admin Alice saw Bob AnotherMe task in sharedParent hierarchy: %s", b)
	}
	if st, _, b := env.request(alice, http.MethodPost, "/v0/work-items/"+sharedParent.ID+"/transitions", map[string]any{
		"expected_version": sharedParent.Version, "state": "resolved",
	}, "wi3135-alice-cg-"+suffix); st != http.StatusConflict {
		t.Fatalf("Alice close sharedParent status=%d want 409 body=%s", st, b)
	} else if strings.Contains(string(b), bobAMTaskID) || strings.Contains(string(b), bobAMTaskTitle) {
		t.Fatalf("Vector C+B leak: Admin Alice close guard leaked Bob AnotherMe task: %s", b)
	}
	// Routing check for Alice must be false.
	q := store.New(env.pool)
	aliceRouteOK, err := q.CanAccountAccessWorkItemForRouting(ctx, store.CanAccountAccessWorkItemForRoutingParams{
		AccountID:  "account_alice",
		WorkItemID: bobAMTaskID,
		TenantID:   acmeTenant,
	})
	if err != nil {
		t.Fatalf("CanAccountAccessWorkItemForRouting(alice): %v", err)
	}
	if aliceRouteOK {
		t.Fatalf("Vector C leak: CanAccountAccessWorkItemForRouting granted Admin Alice access to Bob AnotherMe task")
	}

	// === Employee Bob (effective owner) MUST have full access ===
	for _, id := range []string{bobAMTaskID, bobAMCreatedOnlyID, bobGenTaskID} {
		if st, _, b := env.request(bob, http.MethodGet, "/v0/work-items/"+id, nil, ""); st != http.StatusOK {
			t.Fatalf("Vector C lockout: Bob GET /v0/work-items/%s status=%d want 200 body=%s", id, st, b)
		}
	}
	for _, listPath := range []string{
		"/v0/tenants/" + acmeTenant + "/work-items?limit=50",
		"/v0/tenants/" + acmeTenant + "/work-items?scope=personal&limit=50",
	} {
		st, _, lb := env.request(bob, http.MethodGet, listPath, nil, "")
		if st != http.StatusOK {
			t.Fatalf("Bob GET %s status=%d body=%s", listPath, st, lb)
		}
		raw := string(lb)
		for _, want := range []string{bobAMTaskID, bobAMCreatedOnlyID, bobGenTaskID} {
			if !strings.Contains(raw, want) {
				t.Fatalf("Vector C lockout: Bob GET %s missing owned task %s: %s", listPath, want, raw)
			}
		}
	}
	// Bob's Direct Room list must aggregate work items assigned to his Admin-provisioned AnotherMe.
	if st, _, b := env.request(bob, http.MethodGet, "/v0/rooms/"+bobDirectRoomID+"/work-items?limit=50", nil, ""); st != http.StatusOK || !strings.Contains(string(b), bobAMTaskID) {
		t.Fatalf("Vector C lockout: Bob Direct Room work-items missing AnotherMe task status=%d body=%s", st, b)
	}
	// Bob's acceptance checklist must authorize him as sponsor and recognize bobAnotherMe as the agent.
	if st, _, b := env.request(bob, http.MethodGet, "/v0/work-items/"+bobAMTaskID+"/acceptance", nil, ""); st != http.StatusOK || !strings.Contains(string(b), bobAnotherMeActorID) {
		t.Fatalf("Vector C lockout: Bob GET acceptance status=%d body=%s", st, b)
	}
	// Bob sees bobAMTask in sharedParent hierarchy.
	if st, _, b := env.request(bob, http.MethodGet, "/v0/work-items/"+sharedParent.ID, nil, ""); st != http.StatusOK || !strings.Contains(string(b), bobAMTaskID) {
		t.Fatalf("Vector C lockout: Bob GET sharedParent missing AnotherMe child status=%d body=%s", st, b)
	}
	// Routing check for Bob must be true.
	bobRouteOK, err := q.CanAccountAccessWorkItemForRouting(ctx, store.CanAccountAccessWorkItemForRoutingParams{
		AccountID:  "account_bob",
		WorkItemID: bobAMTaskID,
		TenantID:   acmeTenant,
	})
	if err != nil {
		t.Fatalf("CanAccountAccessWorkItemForRouting(bob): %v", err)
	}
	if !bobRouteOK {
		t.Fatalf("Vector C lockout: CanAccountAccessWorkItemForRouting denied Bob access to his AnotherMe task")
	}
	// Watchdog target for bobAMTaskID must resolve effective owner Bob (not provisioner Alice) and Bob's direct room.
	wdTarget, err := q.GetWorkItemWatchdogAgentTarget(ctx, store.GetWorkItemWatchdogAgentTargetParams{
		WorkItemID: bobAMTaskID,
		TenantID:   acmeTenant,
	})
	if err != nil {
		t.Fatalf("GetWorkItemWatchdogAgentTarget: %v", err)
	}
	if wdTarget.SponsorActorID != "actor_acme_bob" || wdTarget.DirectRoomID != bobDirectRoomID {
		t.Fatalf("Vector C watchdog target mismatch: sponsor=%q directRoom=%q want actor_acme_bob / %s",
			wdTarget.SponsorActorID, wdTarget.DirectRoomID, bobDirectRoomID)
	}

	// Verify COALESCE fallback when user_artifact_owner_actor_id is NULL (represented_human_actor_id still governs).
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations SET user_artifact_owner_actor_id = NULL WHERE actor_id = $1
	`, bobAnotherMeActorID); err != nil {
		t.Fatalf("clear user_artifact_owner on bob anotherme: %v", err)
	}
	if st, _, b := env.request(alice, http.MethodGet, "/v0/work-items/"+bobAMCreatedOnlyID, nil, ""); st != http.StatusNotFound {
		t.Fatalf("Vector C fallback leak: Admin Alice read Bob AnotherMe task with NULL user_artifact_owner status=%d body=%s", st, b)
	}
	if st, _, b := env.request(bob, http.MethodGet, "/v0/work-items/"+bobAMCreatedOnlyID, nil, ""); st != http.StatusOK {
		t.Fatalf("Vector C fallback lockout: Bob could not read AnotherMe task with NULL user_artifact_owner status=%d body=%s", st, b)
	}

	// Verify self-created AnotherMe (created_by == represented == owner == Alice) continues working seamlessly.
	aliceSelfAMActorID := "actor_alice_self_am_3135_" + suffix
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Alice Self AnotherMe', $3)
	`, aliceSelfAMActorID, acmeTenant, "alice-am-3135-"+suffix); err != nil {
		t.Fatalf("insert alice self anotherme actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, represented_human_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope,
			receives_all_messages, assignment_revision
		) VALUES (
			$1, $2, 'anotherme', 'active', 'Represent Alice',
			'actor_acme_alice', 'actor_acme_alice', $3, 'codex-default',
			$4, 'codex', $5, 'sponsor', true, 1
		)
	`, aliceSelfAMActorID, acmeTenant, "agent_mgmt_alice_am_3135_"+suffix, computerID, grantID); err != nil {
		t.Fatalf("insert alice self anotherme registration: %v", err)
	}
	aliceSelfTaskID := "wi_3135_alice_self_am_" + suffix
	seedPrivateTaskRow3135(t, env, aliceSelfTaskID, 931374, "ALICE_SELF_ANOTHERME_TASK_"+suffix, aliceSelfAMActorID, nil, "open")
	if st, _, b := env.request(alice, http.MethodGet, "/v0/work-items/"+aliceSelfTaskID, nil, ""); st != http.StatusOK {
		t.Fatalf("Self-created AnotherMe owner Alice GET status=%d want 200 body=%s", st, b)
	}
	if st, _, b := env.request(bob, http.MethodGet, "/v0/work-items/"+aliceSelfTaskID, nil, ""); st != http.StatusNotFound {
		t.Fatalf("Peer Bob GET Alice self-created AnotherMe task status=%d want 404 body=%s", st, b)
	}

	// Bob can update, transition, and archive his AnotherMe task.
	st, _, ub := env.request(bob, http.MethodPatch, "/v0/work-items/"+bobAMTaskID, map[string]any{
		"expected_version": 1, "title": bobAMTaskTitle + " Updated",
	}, "wi3135-bob-patch-"+suffix)
	if st != http.StatusOK {
		t.Fatalf("Vector C lockout: Bob PATCH AnotherMe task status=%d body=%s", st, ub)
	}
	var updatedBobTask workItemResponse
	decode(t, ub, &updatedBobTask)
	updatedBobTask = transitionWorkItem(t, env, bob, bobAMTaskID, updatedBobTask.Version, "in_progress", "", "wi3135-bob-trans-"+suffix)
	if st, _, ab := env.request(bob, http.MethodPost, "/v0/work-items/"+bobAMTaskID+"/archive", map[string]any{
		"expected_version": updatedBobTask.Version,
	}, "wi3135-bob-arch-"+suffix); st != http.StatusOK {
		t.Fatalf("Vector C lockout: Bob archive AnotherMe task status=%d body=%s", st, ab)
	}
}
