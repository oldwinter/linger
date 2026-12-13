package integration_test

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestHelperSponsorOnlyReadsIgnoreWorkspaceAndSharedRoomVisibility(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Create a workspace-visible Helper owned by Alice plus a sibling Helper for handoff history.
	status, _, helperBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Workspace Private Helper " + suffix,
		"description":      "Workspace-visible Helper whose private overview must stay Sponsor-only.",
		"instructions":     "Keep private notes scoped to the Sponsor.",
		"visibility_scope": "workspace",
		"helper_purpose":   "ongoing_help",
		"helper_rule":      "Never expose private Sponsor formulas.",
		"open_direct_room": true,
		"runtime":          fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create workspace Helper status=%d body=%s", status, helperBody)
	}
	var wsHelper struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
		DirectRoomID          string `json:"direct_room_id"`
		ConfigurationRevision int64  `json:"configuration_revision"`
	}
	decode(t, helperBody, &wsHelper)

	status, _, targetBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":           "Handoff Receiver " + suffix,
		"description":    "Receives confirmed takeaways.",
		"instructions":   "Store takeaways.",
		"helper_purpose": "on_demand_qa",
		"runtime":        fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create handoff receiver status=%d body=%s", status, targetBody)
	}
	var receiver struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, targetBody, &receiver)

	// Attach private note, linked Document, Personal Wiki page, Goal, Routine, and Handoff.
	secretNote := "Confidential salary formula " + suffix
	secretGoal := "Private quarterly comp review " + suffix
	secretRoutine := "Private Monday comp check " + suffix
	secretHandoff := "Confidential comp takeaway " + suffix
	aliceDocID := uploadSearchDocument(t, env, alice, "helper-private-doc-"+suffix, "private-doc.md")

	aliceWikiID := "wiki_sponsor_only_" + suffix
	aliceWikiDoc := "doc_wiki_sponsor_only_" + suffix
	wikiPageKey := "private/sponsor-" + suffix + ".md"
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,'actor_acme_alice')`, []any{aliceWikiID, acmeTenant}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES($1,$2,'Sponsor Private Wiki','markdown','actor_acme_alice','human','actor_acme_alice','human','active')`, []any{aliceWikiDoc, acmeTenant}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status) VALUES($1,$2,$3,'wiki_page',$4,'active')`, []any{"dcb_sponsor_wiki_" + suffix, acmeTenant, aliceWikiDoc, aliceWikiID}},
		{`INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id) VALUES($1,$2,$3,$4)`, []any{aliceWikiID, acmeTenant, wikiPageKey, aliceWikiDoc}},
	} {
		if _, err := env.pool.Exec(t.Context(), stmt.sql, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}

	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+wsHelper.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "note", "title": "Private Note", "content": secretNote,
	}, "sponsor-only-note-"+suffix); s != http.StatusCreated {
		t.Fatalf("add private note status=%d body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+wsHelper.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "document", "document_id": aliceDocID,
	}, "sponsor-only-doc-"+suffix); s != http.StatusCreated {
		t.Fatalf("add private doc status=%d body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+wsHelper.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "wiki_page", "wiki_page_key": wikiPageKey,
	}, "sponsor-only-wiki-"+suffix); s != http.StatusCreated {
		t.Fatalf("add private wiki status=%d body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              secretGoal,
		"description":        "Sponsor-only goal details.",
		"priority":           "medium",
		"assignee_actor_ids": []string{wsHelper.Actor.ID},
	}, "sponsor-only-wi-"+suffix); s != http.StatusCreated {
		t.Fatalf("create private goal status=%d body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPost, "/v0/rooms/"+wsHelper.DirectRoomID+"/routines", map[string]any{
		"name":        secretRoutine,
		"instruction": "Private check.",
		"cadence":     map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "sponsor-only-routine-"+suffix); s != http.StatusCreated {
		t.Fatalf("create private routine status=%d body=%s", s, b)
	}

	selectedHandoffItems := []map[string]any{
		{"title": "Comp Takeaway", "content": secretHandoff, "source_kind": "custom"},
	}
	status, _, previewBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+wsHelper.Actor.ID+"/handoffs/preview", map[string]any{
		"mode":                  "to_existing_helper",
		"target_agent_actor_id": receiver.Actor.ID,
		"selected_items":        selectedHandoffItems,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("preview handoff status=%d body=%s", status, previewBody)
	}
	var preview struct {
		PayloadSHA256  string           `json:"payload_sha256"`
		ConfirmedItems []map[string]any `json:"confirmed_items"`
	}
	decode(t, previewBody, &preview)
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+wsHelper.Actor.ID+"/handoffs", map[string]any{
		"mode":                     "to_existing_helper",
		"target_agent_actor_id":    receiver.Actor.ID,
		"confirmed_payload_sha256": preview.PayloadSHA256,
		"confirmed_items":          preview.ConfirmedItems,
	}, "sponsor-only-handoff-"+suffix); s != http.StatusCreated {
		t.Fatalf("commit handoff status=%d body=%s", s, b)
	}

	// Put BOTH Bob and wsHelper in a shared Room so Bob shares workspace visibility + Room membership.
	sharedRoomID := createPrivateRoom(t, env, alice, "Shared Visibility "+suffix, "shared-vis-"+suffix)
	if s, b := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); s != http.StatusOK {
		t.Fatalf("add bob status=%d body=%s", s, b)
	}
	if s, b := putRoomMember(t, env, alice, sharedRoomID, wsHelper.Actor.ID, "member"); s != http.StatusOK {
		t.Fatalf("add wsHelper status=%d body=%s", s, b)
	}

	// Normal shared-room chat and workspace Agent directory visibility keep working for Bob.
	if s, _, b := env.request(bob, http.MethodPost, "/v0/rooms/"+sharedRoomID+"/messages", map[string]any{
		"raw_message": "Normal shared chat works.",
		"segments":    []map[string]any{{"type": "text", "content": "Normal shared chat works."}},
	}, "bob-shared-chat-"+suffix); s != http.StatusCreated {
		t.Fatalf("bob normal shared chat status=%d body=%s", s, b)
	}
	if s, _, b := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents?limit=200", nil, ""); s != http.StatusOK || !containsJSONText(b, wsHelper.Actor.ID) {
		t.Fatalf("workspace Helper should remain visible in active Agent directory: status=%d body=%s", s, b)
	}

	privateEndpoints := []string{
		"/v0/tenants/" + acmeTenant + "/agents/" + wsHelper.Actor.ID + "/helper-overview",
		"/v0/tenants/" + acmeTenant + "/agents/" + wsHelper.Actor.ID + "/knowledge-sources",
		"/v0/tenants/" + acmeTenant + "/agents/" + wsHelper.Actor.ID + "/handoffs",
	}
	sensitiveTokens := []string{secretNote, secretGoal, secretRoutine, secretHandoff, aliceDocID, wikiPageKey}

	assertSponsorAllowed := func(phase string) {
		t.Helper()
		for i, endpoint := range privateEndpoints {
			s, _, b := env.request(alice, http.MethodGet, endpoint, nil, "")
			if s != http.StatusOK {
				t.Fatalf("%s: sponsor GET %s status=%d want=200 body=%s", phase, endpoint, s, b)
			}
			if i == 0 && (!containsJSONText(b, secretNote) || !containsJSONText(b, secretGoal) || !containsJSONText(b, secretHandoff)) {
				t.Fatalf("%s: sponsor overview missing expected private entries: %s", phase, b)
			}
			if i == 1 && (!containsJSONText(b, secretNote) || !containsJSONText(b, aliceDocID) || !containsJSONText(b, wikiPageKey)) {
				t.Fatalf("%s: sponsor knowledge-sources missing expected entries: %s", phase, b)
			}
			if i == 2 && !containsJSONText(b, secretHandoff) {
				t.Fatalf("%s: sponsor handoffs missing expected entry: %s", phase, b)
			}
		}
	}

	assertNonSponsorDenied := func(phase string) {
		t.Helper()
		for _, endpoint := range privateEndpoints {
			s, _, b := env.request(bob, http.MethodGet, endpoint, nil, "")
			if s != http.StatusForbidden || !containsJSONText(b, `"AGENT_SPONSOR_REQUIRED"`) {
				t.Fatalf("%s: non-sponsor GET %s status=%d want=403 AGENT_SPONSOR_REQUIRED body=%s", phase, endpoint, s, b)
			}
			for _, token := range sensitiveTokens {
				if strings.Contains(string(b), token) {
					t.Fatalf("%s: non-sponsor 403 on %s leaked sensitive token %q: %s", phase, endpoint, token, b)
				}
			}
		}
		// Cross-tenant / unknown tenant returns 404 without leaking details.
		crossPath := "/v0/tenants/tenant_other_nonexistent/agents/" + wsHelper.Actor.ID + "/helper-overview"
		if s, _, b := env.request(bob, http.MethodGet, crossPath, nil, ""); s != http.StatusNotFound {
			t.Fatalf("%s: cross-tenant GET status=%d want=404 body=%s", phase, s, b)
		}
	}

	// Active workspace + shared-room Helper: Sponsor reads OK; Bob is rejected 403 with zero leak.
	assertSponsorAllowed("active")
	assertNonSponsorDenied("active")

	// Archive the Helper: Sponsor retains read-only access; Bob stays rejected 403 with zero leak.
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+wsHelper.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": wsHelper.ConfigurationRevision,
		"open_work_policy":                "keep_open",
	}, "archive-ws-helper-"+suffix); s != http.StatusOK {
		t.Fatalf("archive wsHelper status=%d body=%s", s, b)
	}
	assertSponsorAllowed("archived")
	assertNonSponsorDenied("archived")

	// Room member removal route (DELETE /v0/rooms/:roomId/members/:actorId) enforces existing auth:
	// non-owner Bob gets 403, Direct Room gets 409, and Room owner Alice removes wsHelper (204).
	if s, _, b := env.request(bob, http.MethodDelete, "/v0/rooms/"+sharedRoomID+"/members/"+wsHelper.Actor.ID, nil, ""); s != http.StatusForbidden || !containsJSONText(b, `"ROOM_OWNER_REQUIRED"`) {
		t.Fatalf("non-owner DELETE room member status=%d want=403 ROOM_OWNER_REQUIRED body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodDelete, "/v0/rooms/"+wsHelper.DirectRoomID+"/members/"+wsHelper.Actor.ID, nil, ""); s != http.StatusConflict || !containsJSONText(b, `"DIRECT_ROOM_IMMUTABLE"`) {
		t.Fatalf("direct room DELETE member status=%d want=409 DIRECT_ROOM_IMMUTABLE body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodDelete, "/v0/rooms/"+sharedRoomID+"/members/"+wsHelper.Actor.ID, nil, ""); s != http.StatusNoContent {
		t.Fatalf("room owner DELETE room member status=%d want=204 body=%s", s, b)
	}
	// Removing from a shared Room does not delete the archived Helper.
	assertSponsorAllowed("after-shared-room-removal")
}

func TestHelperArchiveBlocksGoalCompletionAndWorkItemMutationsPreservingHistoryAndRestore(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	createHelper := func(name string) (actorID, mgmtID string, rev int64) {
		t.Helper()
		s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
			"name":           name,
			"description":    "Helper for archive work item guard test.",
			"instructions":   "Track goals cleanly.",
			"helper_purpose": "one_time_goal",
			"runtime":        fixtureRuntime("gpt-5"),
		}, "")
		if s != http.StatusCreated {
			t.Fatalf("create %s status=%d body=%s", name, s, b)
		}
		var out struct {
			Actor struct {
				ID string `json:"id"`
			} `json:"actor"`
			AgentManagementID     string `json:"agent_management_id"`
			ConfigurationRevision int64  `json:"configuration_revision"`
		}
		decode(t, b, &out)
		return out.Actor.ID, out.AgentManagementID, out.ConfigurationRevision
	}

	targetID, _, targetRev := createHelper("Archived Goal Helper " + suffix)
	siblingID, siblingMgmtID, _ := createHelper("Active Sibling Helper " + suffix)

	// Shared Room containing both target and sibling so we can test Agent-side create assignment too.
	sharedRoomID := createPrivateRoom(t, env, alice, "WorkItem Guard Room "+suffix, "wi-guard-room-"+suffix)
	for _, actorID := range []string{targetID, siblingID} {
		if s, b := putRoomMember(t, env, alice, sharedRoomID, actorID, "member"); s != http.StatusOK {
			t.Fatalf("add %s to room status=%d body=%s", actorID, s, b)
		}
	}

	createWI := func(title, key string, assignees []string) (string, int64) {
		t.Helper()
		payload := map[string]any{
			"kind":        "issue",
			"title":       title,
			"description": "Archive guard fixture.",
			"priority":    "medium",
		}
		if len(assignees) > 0 {
			payload["assignee_actor_ids"] = assignees
		}
		s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", payload, key)
		if s != http.StatusCreated {
			t.Fatalf("create work item %s status=%d body=%s", title, s, b)
		}
		var wi struct {
			ID      string `json:"id"`
			Version int64  `json:"version"`
		}
		decode(t, b, &wi)
		return wi.ID, wi.Version
	}

	openWI, openWIVer := createWI("Kept open goal "+suffix, "wi-open-"+suffix, []string{targetID})
	reassignWI, reassignWIVer := createWI("Reassignable open goal "+suffix, "wi-reassign-"+suffix, []string{targetID})
	resolvedWI, resolvedWIVer := createWI("Historical resolved goal "+suffix, "wi-resolved-"+suffix, []string{targetID})
	otherWI, _ := createWI("Unassigned item "+suffix, "wi-other-"+suffix, []string{"actor_acme_alice"})

	// Complete resolvedWI BEFORE archiving target.
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+targetID+"/goals/"+resolvedWI+"/complete", map[string]any{
		"expected_version": resolvedWIVer,
		"summary":          "Finished before archive.",
	}, "complete-before-archive-"+suffix); s != http.StatusOK {
		t.Fatalf("complete before archive status=%d body=%s", s, b)
	}
	var resolvedAfter struct {
		WorkItem struct {
			Version int64 `json:"version"`
		} `json:"work_item"`
	}
	// Refresh resolvedWI version for reopen attempt while archived.
	if s, _, b := env.request(alice, http.MethodGet, "/v0/work-items/"+resolvedWI, nil, ""); s != http.StatusOK {
		t.Fatalf("get resolvedWI status=%d body=%s", s, b)
	} else {
		decode(t, b, &resolvedAfter.WorkItem)
	}
	resolvedWIVer = resolvedAfter.WorkItem.Version

	// Archive target while keeping open Work Items assigned.
	s, _, archBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+targetID+"/archive", map[string]any{
		"expected_configuration_revision": targetRev,
		"open_work_policy":                "keep_open",
	}, "archive-wi-target-"+suffix)
	if s != http.StatusOK {
		t.Fatalf("archive target status=%d body=%s", s, archBody)
	}
	var archived struct {
		Agent struct {
			ConfigurationRevision int64 `json:"configuration_revision"`
		} `json:"agent"`
	}
	decode(t, archBody, &archived)

	// 1) CompleteHelperGoal is forbidden while Helper is archived (409 AGENT_UPDATE_UNAVAILABLE).
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+targetID+"/goals/"+openWI+"/complete", map[string]any{
		"expected_version": openWIVer,
		"summary":          "Must fail while archived.",
	}, "complete-while-archived-"+suffix); s != http.StatusConflict || !containsJSONText(b, `"AGENT_UPDATE_UNAVAILABLE"`) {
		t.Fatalf("CompleteHelperGoal while archived status=%d want=409 AGENT_UPDATE_UNAVAILABLE body=%s", s, b)
	}

	// 2) Creating a new Work Item assigned to archived Helper is rejected (409 WORK_ITEM_CONFLICT).
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Blocked create for archived " + suffix,
		"priority":           "medium",
		"assignee_actor_ids": []string{targetID},
	}, "wi-create-archived-"+suffix); s != http.StatusConflict || !containsJSONText(b, `"WORK_ITEM_CONFLICT"`) {
		t.Fatalf("create Work Item for archived Helper status=%d want=409 WORK_ITEM_CONFLICT body=%s", s, b)
	}

	// 3) Agent-side Work Item creation assigning archived Helper is also rejected (409).
	if s, _, b := agentWorkItemRequest(t, env, http.MethodPost, "/v0/agents/"+siblingMgmtID+"/work-items", teamHubInternalToken, "agent-wi-create-archived-"+suffix, map[string]any{
		"kind":               "issue",
		"title":              "Agent blocked create " + suffix,
		"origin_room_id":     sharedRoomID,
		"assignee_actor_ids": []string{targetID},
	}); s != http.StatusConflict {
		t.Fatalf("agent create Work Item assigning archived Helper status=%d want=409 body=%s", s, b)
	}

	// 4) Reassigning / adding archived Helper as assignee or access-grant on an existing Work Item is rejected (409).
	if s, _, b := env.request(alice, http.MethodPut, "/v0/work-items/"+otherWI+"/assignments/"+targetID, nil, "assign-archived-"+suffix); s != http.StatusConflict || !containsJSONText(b, `"WORK_ITEM_CONFLICT"`) {
		t.Fatalf("PUT assignment to archived Helper status=%d want=409 WORK_ITEM_CONFLICT body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPut, "/v0/work-items/"+otherWI+"/access-grants/"+targetID, nil, "grant-archived-"+suffix); s != http.StatusConflict || !containsJSONText(b, `"WORK_ITEM_CONFLICT"`) {
		t.Fatalf("PUT access-grant to archived Helper status=%d want=409 WORK_ITEM_CONFLICT body=%s", s, b)
	}

	// 5) State transitions on Work Items assigned to an archived Helper are rejected (open->in_progress, open->resolved, resolved->open).
	for idx, req := range []struct {
		id      string
		version int64
		payload map[string]any
		label   string
	}{
		{openWI, openWIVer, map[string]any{"expected_version": openWIVer, "state": "in_progress"}, "open-to-in-progress"},
		{openWI, openWIVer, map[string]any{"expected_version": openWIVer, "state": "resolved", "resolution": "completed"}, "open-to-resolved"},
		{resolvedWI, resolvedWIVer, map[string]any{"expected_version": resolvedWIVer, "state": "open"}, "resolved-to-open"},
	} {
		if s, _, b := env.request(alice, http.MethodPost, "/v0/work-items/"+req.id+"/transitions", req.payload, fmt.Sprintf("tr-archived-%d-%s", idx, suffix)); s != http.StatusConflict || !containsJSONText(b, `"WORK_ITEM_CONFLICT"`) {
			t.Fatalf("transition %s while assigned Helper archived status=%d want=409 WORK_ITEM_CONFLICT body=%s", req.label, s, b)
		}
	}

	// 6) Historical Work Items remain readable, active sibling Helper stays assignable, and unassigning archived Helper allows handoff to sibling.
	for _, wiID := range []string{openWI, resolvedWI} {
		if s, _, b := env.request(alice, http.MethodGet, "/v0/work-items/"+wiID, nil, ""); s != http.StatusOK {
			t.Fatalf("read historical Work Item %s status=%d body=%s", wiID, s, b)
		}
	}
	createWI("Active sibling goal "+suffix, "wi-sibling-ok-"+suffix, []string{siblingID})

	if s, _, b := env.request(alice, http.MethodDelete, "/v0/work-items/"+reassignWI+"/assignments/"+targetID, nil, "unassign-archived-"+suffix); s != http.StatusNoContent {
		t.Fatalf("unassign archived Helper status=%d want=204 body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPut, "/v0/work-items/"+reassignWI+"/assignments/"+siblingID, nil, "assign-sibling-"+suffix); s != http.StatusOK {
		t.Fatalf("reassign to active sibling status=%d want=200 body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPost, "/v0/work-items/"+reassignWI+"/transitions", map[string]any{
		"expected_version": reassignWIVer,
		"state":            "in_progress",
	}, "transition-after-unassign-"+suffix); s != http.StatusOK {
		t.Fatalf("transition after unassigning archived Helper status=%d want=200 body=%s", s, b)
	}

	// 7) Restore Helper: creating, assigning, transitioning, and CompleteHelperGoal all work again!
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+targetID+"/restore", map[string]any{
		"expected_configuration_revision": archived.Agent.ConfigurationRevision,
	}, "restore-wi-target-"+suffix); s != http.StatusOK {
		t.Fatalf("restore target status=%d body=%s", s, b)
	}

	createWI("Post-restore goal "+suffix, "wi-post-restore-"+suffix, []string{targetID})
	if s, _, b := env.request(alice, http.MethodPut, "/v0/work-items/"+otherWI+"/assignments/"+targetID, nil, "assign-post-restore-"+suffix); s != http.StatusOK {
		t.Fatalf("PUT assignment after restore status=%d want=200 body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPost, "/v0/work-items/"+openWI+"/transitions", map[string]any{
		"expected_version": openWIVer,
		"state":            "in_progress",
	}, "transition-post-restore-"+suffix); s != http.StatusOK {
		t.Fatalf("transition after restore status=%d want=200 body=%s", s, b)
	}
	if s, _, b := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+targetID+"/goals/"+openWI+"/complete", map[string]any{
		"expected_version": openWIVer + 1,
		"summary":          "Completed after restore.",
	}, "complete-post-restore-"+suffix); s != http.StatusOK || !containsJSONText(b, `"status":"active"`) {
		t.Fatalf("CompleteHelperGoal after restore status=%d body=%s", s, b)
	}
}
