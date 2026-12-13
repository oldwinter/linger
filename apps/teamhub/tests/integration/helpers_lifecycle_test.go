package integration_test

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestHelperPurposesLegacyCompatibilityAndPurposeSwitch(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Legacy Agent without helper_purpose or helper_rule remains lossless.
	status, _, legacyBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         "Legacy Assistant " + suffix,
		"instructions": "Help with ordinary tasks.",
		"runtime":      fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create legacy Agent status=%d body=%s", status, legacyBody)
	}
	var legacy map[string]any
	decode(t, legacyBody, &legacy)
	if _, hasPurpose := legacy["helper_purpose"]; hasPurpose {
		t.Fatalf("legacy Agent unexpectedly populated helper_purpose: %v", legacy)
	}
	if legacy["status"] != "active" {
		t.Fatalf("legacy Agent status=%v want=active", legacy["status"])
	}

	// New Helper created with helper_purpose, helper_rule, and open_direct_room.
	status, _, helperBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Weekly Release Helper " + suffix,
		"description":      "Tracks weekly release checklists.",
		"instructions":     "Coordinate release readiness.",
		"helper_purpose":   "ongoing_help",
		"helper_rule":      "Remind me every Monday morning once enabled.",
		"open_direct_room": true,
		"runtime":          fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create Helper status=%d body=%s", status, helperBody)
	}
	var created struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
		ConfigurationRevision int64  `json:"configuration_revision"`
		Status                string `json:"status"`
		HelperPurpose         string `json:"helper_purpose"`
		HelperRule            string `json:"helper_rule"`
		DirectRoomID          string `json:"direct_room_id"`
	}
	decode(t, helperBody, &created)
	if created.HelperPurpose != "ongoing_help" || created.DirectRoomID == "" || created.Status != "active" {
		t.Fatalf("unexpected created Helper: %+v body=%s", created, helperBody)
	}

	// No Routine is auto-enabled at creation.
	if enabledRoutines := countRows(t, env, `SELECT count(*) FROM room_reminders WHERE room_id=$1 AND enabled=true`, created.DirectRoomID); enabledRoutines != 0 {
		t.Fatalf("expected 0 auto-enabled Routines, got %d", enabledRoutines)
	}

	// User explicitly enables a Direct Room Routine, then switches purpose away from ongoing_help.
	status, _, routineBody := env.request(alice, http.MethodPost, "/v0/rooms/"+created.DirectRoomID+"/routines", map[string]any{
		"name":        "Monday release check",
		"instruction": "Review release blockers.",
		"cadence": map[string]any{
			"kind": "weekly", "timezone": "UTC", "hour": 9, "minute": 0, "weekdays": []string{"monday"},
		},
	}, "helper-routine-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create Routine status=%d body=%s", status, routineBody)
	}
	var routineResp struct {
		ID      string `json:"id"`
		Enabled bool   `json:"enabled"`
	}
	decode(t, routineBody, &routineResp)
	if !routineResp.Enabled {
		t.Fatalf("expected newly created Routine to be enabled")
	}

	// Purpose-only PATCH works without Runtime block and pauses Direct Room Routines by default when leaving ongoing_help.
	status, _, updatedBody := env.request(alice, http.MethodPatch, "/v0/tenants/"+acmeTenant+"/agents/"+created.Actor.ID, map[string]any{
		"expected_configuration_revision": created.ConfigurationRevision,
		"helper_purpose":                  "one_time_goal",
		"helper_rule":                     "Done when v2.4 ships cleanly.",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("update Helper purpose status=%d body=%s", status, updatedBody)
	}
	var updated struct {
		HelperPurpose         string `json:"helper_purpose"`
		HelperRule            string `json:"helper_rule"`
		ConfigurationRevision int64  `json:"configuration_revision"`
	}
	decode(t, updatedBody, &updated)
	if updated.HelperPurpose != "one_time_goal" || updated.ConfigurationRevision != created.ConfigurationRevision+1 {
		t.Fatalf("unexpected updated Helper: %+v", updated)
	}
	if enabledRoutines := countRows(t, env, `SELECT count(*) FROM room_reminders WHERE id=$1 AND enabled=true`, routineResp.ID); enabledRoutines != 0 {
		t.Fatalf("expected Direct Room Routine to pause when leaving ongoing_help, still enabled")
	}

	// Directory filters by purpose and search query.
	status, _, filtered := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents?purpose=one_time_goal&q=Release", nil, "")
	if status != http.StatusOK || !containsJSONText(filtered, created.Actor.ID) || containsJSONText(filtered, "Legacy Assistant") {
		t.Fatalf("filtered agents status=%d body=%s", status, filtered)
	}
}

func TestHelperKnowledgeSourcesIsolationAndIdentityProjection(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":           "Handbook QA " + suffix,
		"instructions":   "Answer questions from attached references.",
		"helper_purpose": "on_demand_qa",
		"helper_rule":    "Cite attached notes and docs only.",
		"runtime":        fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create QA Helper status=%d body=%s", status, body)
	}
	var qa struct {
		AgentManagementID string `json:"agent_management_id"`
		Actor             struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, body, &qa)

	// Attach curated note with idempotent replay.
	noteKey := "helper-ks-note-" + suffix
	noteReq := map[string]any{
		"source_kind":      "note",
		"title":            "Onboarding steps",
		"content":          "Grant repository read access before day one.",
		"provenance_label": "Manual note",
	}
	status, _, noteBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", noteReq, noteKey)
	if status != http.StatusCreated {
		t.Fatalf("create note knowledge source status=%d body=%s", status, noteBody)
	}
	var noteResp struct {
		ID string `json:"id"`
	}
	decode(t, noteBody, &noteResp)

	status, _, replayBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", noteReq, noteKey)
	if status != http.StatusCreated || string(replayBody) != string(noteBody) {
		t.Fatalf("note replay status=%d body=%s", status, replayBody)
	}

	// Attach authorized Document and verify duplicate rejection.
	docID := "doc_helper_ks_" + suffix
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
		VALUES($1,$2,'Architecture Guide','markdown','actor_acme_alice','human','actor_acme_alice','human','active')
	`, docID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	status, _, docBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "document",
		"document_id": docID,
	}, "helper-ks-doc-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("attach document status=%d body=%s", status, docBody)
	}
	status, _, dupBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "document",
		"document_id": docID,
	}, "helper-ks-doc-dup-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("duplicate document attachment status=%d want=409 body=%s", status, dupBody)
	}

	// Seed Alice's and Bob's Personal Wikis with one explicit page each.
	aliceWikiID := "wiki_alice_" + suffix
	bobWikiID := "wiki_bob_" + suffix
	aliceWikiDoc := "doc_wiki_alice_" + suffix
	bobWikiDoc := "doc_wiki_bob_" + suffix
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,'actor_acme_alice')`, []any{aliceWikiID, acmeTenant}},
		{`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,'actor_acme_bob')`, []any{bobWikiID, acmeTenant}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES($1,$2,'Alice Runbook','markdown','actor_acme_alice','human','actor_acme_alice','human','active')`, []any{aliceWikiDoc, acmeTenant}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES($1,$2,'Bob Private Diary','markdown','actor_acme_bob','human','actor_acme_bob','human','active')`, []any{bobWikiDoc, acmeTenant}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status) VALUES($1,$2,$3,'wiki_page',$4,'active')`, []any{"dcb_alice_wiki_" + suffix, acmeTenant, aliceWikiDoc, aliceWikiID}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status) VALUES($1,$2,$3,'wiki_page',$4,'active')`, []any{"dcb_bob_wiki_" + suffix, acmeTenant, bobWikiDoc, bobWikiID}},
		{`INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id) VALUES($1,$2,'runbooks/deploy.md',$3)`, []any{aliceWikiID, acmeTenant, aliceWikiDoc}},
		{`INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id) VALUES($1,$2,'private/bob.md',$3)`, []any{bobWikiID, acmeTenant, bobWikiDoc}},
	} {
		if _, err := env.pool.Exec(t.Context(), stmt.sql, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}

	// Wildcard or traversal wiki_page_key rejected.
	status, _, badWiki := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind":   "wiki_page",
		"wiki_page_key": "runbooks/*.md",
	}, "helper-ks-wild-"+suffix)
	if status != http.StatusBadRequest {
		t.Fatalf("wildcard wiki_page_key status=%d want=400 body=%s", status, badWiki)
	}
	// Bob's private Personal Wiki page cannot be attached by Alice either as wiki_page or as document.
	status, _, bobWikiDeny := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind":   "wiki_page",
		"wiki_page_key": "private/bob.md",
	}, "helper-ks-bobwiki-"+suffix)
	if status != http.StatusNotFound {
		t.Fatalf("other user's wiki_page status=%d want=404 body=%s", status, bobWikiDeny)
	}
	status, _, bobDocDeny := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "document",
		"document_id": bobWikiDoc,
	}, "helper-ks-bobdoc-"+suffix)
	if status != http.StatusNotFound {
		t.Fatalf("other user's wiki doc status=%d want=404 body=%s", status, bobDocDeny)
	}
	// Alice's own single wiki page attaches cleanly.
	status, _, aliceWikiRes := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind":   "wiki_page",
		"wiki_page_key": "runbooks/deploy.md",
	}, "helper-ks-alicewiki-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("attach own wiki_page status=%d body=%s", status, aliceWikiRes)
	}

	// Non-sponsor Bob cannot mutate Alice's Helper knowledge sources.
	status, _, bobWrite := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "note",
		"title":       "Unauthorized",
		"content":     "Should fail",
	}, "helper-ks-bobwrite-"+suffix)
	if status != http.StatusForbidden {
		t.Fatalf("non-sponsor write status=%d want=403 body=%s", status, bobWrite)
	}

	// Internal AgentIdentity exposes helper_purpose, helper_rule, and knowledge_sources.
	status, _, identBody := agentWorkItemRequest(t, env, http.MethodGet, "/v0/agents/"+qa.AgentManagementID+"/identity", teamHubInternalToken, "", nil)
	if status != http.StatusOK {
		t.Fatalf("get AgentIdentity status=%d body=%s", status, identBody)
	}
	var identity struct {
		HelperPurpose    string `json:"helper_purpose"`
		HelperRule       string `json:"helper_rule"`
		KnowledgeSources []struct {
			ID         string `json:"id"`
			SourceKind string `json:"source_kind"`
			Title      string `json:"title"`
		} `json:"knowledge_sources"`
	}
	decode(t, identBody, &identity)
	if identity.HelperPurpose != "on_demand_qa" || identity.HelperRule != "Cite attached notes and docs only." || len(identity.KnowledgeSources) != 3 {
		t.Fatalf("unexpected AgentIdentity helper projection: %+v body=%s", identity, identBody)
	}

	// Delete note source cleanly.
	status, _, delBody := env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/agents/"+qa.Actor.ID+"/knowledge-sources/"+noteResp.ID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("delete knowledge source status=%d body=%s", status, delBody)
	}
}

func TestHelperGoalCompletionSeparatesFromArchiveAndEnforcesCloseGuard(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Create a one_time_goal Helper and a target on_demand_qa Helper.
	status, _, goalHelperBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Launch Coordinator " + suffix,
		"instructions":     "Track launch readiness.",
		"helper_purpose":   "one_time_goal",
		"open_direct_room": true,
		"runtime":          fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create goal Helper status=%d body=%s", status, goalHelperBody)
	}
	var goalHelper struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, goalHelperBody, &goalHelper)

	status, _, qaHelperBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":           "Product Knowledge QA " + suffix,
		"instructions":   "Answer product questions.",
		"helper_purpose": "on_demand_qa",
		"runtime":        fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create QA Helper status=%d body=%s", status, qaHelperBody)
	}
	var qaHelper struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, qaHelperBody, &qaHelper)

	// Create a parent Work Item assigned to goalHelper and an open child Work Item.
	status, _, parentBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Ship beta release",
		"description":        "Complete beta checklist.",
		"priority":           "high",
		"assignee_actor_ids": []string{goalHelper.Actor.ID},
	}, "wi-parent-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create parent Work Item status=%d body=%s", status, parentBody)
	}
	var parentWI struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}
	decode(t, parentBody, &parentWI)

	status, _, childBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":                "issue",
		"title":               "Verify migration script",
		"description":         "Ensure up/down succeeds.",
		"priority":            "medium",
		"parent_work_item_id": parentWI.ID,
	}, "wi-child-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create child Work Item status=%d body=%s", status, childBody)
	}
	var childWI struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}
	decode(t, childBody, &childWI)

	// Completing the parent goal while child is open is blocked by Close Guard.
	status, _, blockedBody := env.request(alice, http.MethodPost,
		"/v0/tenants/"+acmeTenant+"/agents/"+goalHelper.Actor.ID+"/goals/"+parentWI.ID+"/complete",
		map[string]any{"expected_version": parentWI.Version},
		"complete-blocked-"+suffix,
	)
	if status != http.StatusConflict || !containsJSONText(blockedBody, "WORK_ITEM_HAS_OPEN_WORK") {
		t.Fatalf("expected Close Guard 409, got status=%d body=%s", status, blockedBody)
	}

	// Resolve the child item first.
	status, _, resolveChildBody := env.request(alice, http.MethodPost, "/v0/work-items/"+childWI.ID+"/transitions", map[string]any{
		"expected_version": childWI.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "resolve-child-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("resolve child Work Item status=%d body=%s", status, resolveChildBody)
	}

	// Complete the parent goal cleanly; Helper stays active and suggested_handoff_targets includes QA Helper.
	status, _, completeBody := env.request(alice, http.MethodPost,
		"/v0/tenants/"+acmeTenant+"/agents/"+goalHelper.Actor.ID+"/goals/"+parentWI.ID+"/complete",
		map[string]any{
			"expected_version": parentWI.Version,
			"summary":          "All checklist items verified and shipped.",
		},
		"complete-ok-"+suffix,
	)
	if status != http.StatusOK {
		t.Fatalf("complete goal status=%d body=%s", status, completeBody)
	}
	var completed struct {
		Agent struct {
			Status string `json:"status"`
			Actor  struct {
				ID string `json:"id"`
			} `json:"actor"`
		} `json:"agent"`
		WorkItem struct {
			State      string `json:"state"`
			Resolution string `json:"resolution"`
		} `json:"work_item"`
		SuggestedHandoffTargets []struct {
			ActorID string `json:"actor_id"`
		} `json:"suggested_handoff_targets"`
	}
	decode(t, completeBody, &completed)
	if completed.WorkItem.State != "resolved" || completed.WorkItem.Resolution != "completed" {
		t.Fatalf("unexpected resolved WorkItem: %+v", completed.WorkItem)
	}
	if completed.Agent.Status != "active" {
		t.Fatalf("completing goal must never archive or delete Helper; got status=%s", completed.Agent.Status)
	}
	foundQA := false
	for _, target := range completed.SuggestedHandoffTargets {
		if target.ActorID == qaHelper.Actor.ID {
			foundQA = true
		}
	}
	if !foundQA {
		t.Fatalf("expected QA Helper %s in suggested_handoff_targets, got %+v", qaHelper.Actor.ID, completed.SuggestedHandoffTargets)
	}
}

func TestHelperArchiveRestoreAllExecutionGatesAndConcurrency(t *testing.T) {
	allowParallelIntegrationTest(t)
	agentManagement := &recordingAgentManagement{}
	env, alice := newAgentRegistrationEnv(t, agentManagement)
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Ensure Another Me cannot be archived.
	anotherMeActorID := "actor_anotherme_guard_" + suffix
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,handle)
		VALUES($1,$2,'agent','Alice AnotherMe','@'||$1);
	`, anotherMeActorID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,visibility_scope,agent_type,represented_human_actor_id,
			user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id
		) VALUES($1,$2,$3,'active','AnotherMe','gpt-5','actor_acme_alice','sponsor','anotherme','actor_acme_alice','actor_acme_alice','computer_fixture','codex','grant_files')
	`, anotherMeActorID, acmeTenant, "mgmt_am_"+suffix); err != nil {
		t.Fatal(err)
	}
	status, _, amArchive := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/"+anotherMeActorID+"/archive-preview", nil, "")
	if status != http.StatusConflict || !containsJSONText(amArchive, "HELPER_ARCHIVE_UNAVAILABLE") {
		t.Fatalf("AnotherMe archive-preview status=%d want=409 body=%s", status, amArchive)
	}

	// Create a General Helper with Direct Room, shared Room, Routine, Work Item, active Run, pending Decision, proactive wake, and memory.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Archive Target " + suffix,
		"description":      "Reversible archive test Helper",
		"instructions":     "Assist with archive verification.",
		"helper_purpose":   "ongoing_help",
		"open_direct_room": true,
		"runtime":          fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create Helper status=%d body=%s", status, body)
	}
	var helper struct {
		AgentManagementID     string `json:"agent_management_id"`
		ConfigurationRevision int64  `json:"configuration_revision"`
		DirectRoomID          string `json:"direct_room_id"`
		Actor                 struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, body, &helper)
	directRoomID := helper.DirectRoomID

	// Post a searchable message in the Direct Room before archiving.
	searchToken := "archiveretainedtoken" + suffix
	seedAgentMessage(t, env, directRoomID, helper.Actor.ID, "Keep searchable history: "+searchToken)

	// Create a shared Room with Alice, Bob, and Helper.
	sharedRoomID := createPrivateRoom(t, env, alice, "Shared Collab "+suffix, "shared-collab-"+suffix)
	if s, b := putRoomMember(t, env, alice, sharedRoomID, "actor_acme_bob", "member"); s != http.StatusOK {
		t.Fatalf("add bob status=%d body=%s", s, b)
	}
	if s, b := putRoomMember(t, env, alice, sharedRoomID, helper.Actor.ID, "member"); s != http.StatusOK {
		t.Fatalf("add helper status=%d body=%s", s, b)
	}

	// Create an enabled Routine in Direct Room AND a past-due enabled Routine mentioning Helper in Shared Room.
	status, _, directRoutineRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/routines", map[string]any{
		"name":        "Direct check-in",
		"instruction": "Post status update.",
		"cadence":     map[string]any{"kind": "daily", "timezone": "UTC", "hour": 10, "minute": 0},
	}, "direct-routine-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create direct Routine status=%d body=%s", status, directRoutineRaw)
	}
	var directRoutine struct {
		ID       string `json:"id"`
		Revision int64  `json:"revision"`
	}
	decode(t, directRoutineRaw, &directRoutine)

	status, _, sharedRoutineRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+sharedRoomID+"/routines", map[string]any{
		"name":             "Shared sync",
		"instruction":      "Coordinate team sync.",
		"mention_actor_id": helper.Actor.ID,
		"cadence":          map[string]any{"kind": "daily", "timezone": "UTC", "hour": 11, "minute": 0},
	}, "shared-routine-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create shared Routine status=%d body=%s", status, sharedRoutineRaw)
	}
	var sharedRoutine struct {
		ID string `json:"id"`
	}
	decode(t, sharedRoutineRaw, &sharedRoutine)

	// Create a sibling active Helper with its own Direct Room Routine to verify
	// Global Routines isolation (#958) when archiving the first Helper.
	status, _, otherBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":             "Sibling Helper " + suffix,
		"description":      "Unaffected sibling Helper.",
		"instructions":     "Keep running normally.",
		"helper_purpose":   "ongoing_help",
		"open_direct_room": true,
		"runtime":          fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create sibling Helper status=%d body=%s", status, otherBody)
	}
	var otherHelper struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
		DirectRoomID string `json:"direct_room_id"`
	}
	decode(t, otherBody, &otherHelper)
	status, _, otherRoutineRaw := env.request(alice, http.MethodPost, "/v0/rooms/"+otherHelper.DirectRoomID+"/routines", map[string]any{
		"name":        "Sibling check-in",
		"instruction": "Continue normally.",
		"cadence":     map[string]any{"kind": "daily", "timezone": "UTC", "hour": 12, "minute": 0},
	}, "other-routine-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create sibling Routine status=%d body=%s", status, otherRoutineRaw)
	}
	var otherRoutine struct {
		ID string `json:"id"`
	}
	decode(t, otherRoutineRaw, &otherRoutine)

	// Global Routines endpoint (#958) lists all three before archive.
	status, _, globalBefore := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/routines?limit=100", nil, "")
	if status != http.StatusOK || !containsJSONText(globalBefore, directRoutine.ID) || !containsJSONText(globalBefore, sharedRoutine.ID) || !containsJSONText(globalBefore, otherRoutine.ID) {
		t.Fatalf("global Routines before archive missing expected items: status=%d body=%s", status, globalBefore)
	}

	// Create an open Work Item assigned to Helper.
	status, _, wiBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":               "issue",
		"title":              "Open archive goal " + suffix,
		"description":        "Must not be lost on archive.",
		"priority":           "medium",
		"assignee_actor_ids": []string{helper.Actor.ID},
	}, "archive-wi-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create open Work Item status=%d body=%s", status, wiBody)
	}
	var openWI struct {
		ID string `json:"id"`
	}
	decode(t, wiBody, &openWI)

	// Seed an open Meta Execution Context, an active local Run, a pending Decision, an undelivered proactive wake, and working memory.
	var membershipEpochID string
	if err := env.pool.QueryRow(t.Context(), `
		SELECT membership_epoch_id FROM room_members WHERE room_id=$1 AND actor_id=$2
	`, directRoomID, helper.Actor.ID).Scan(&membershipEpochID); err != nil {
		t.Fatal(err)
	}
	var ctxKey string
	if err := env.pool.QueryRow(t.Context(), `
		INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,room_id,room_kind,membership_epoch_id,target_residency)
		VALUES($1,$2,$3,$4,'meta',$5,'direct',$6,'active')
		ON CONFLICT (agent_actor_id, room_id) WHERE context_kind = 'meta' AND room_id IS NOT NULL
		DO UPDATE SET target_residency = 'active'
		RETURNING context_key
	`, fmt.Sprintf("meta|%s|%s", helper.AgentManagementID, directRoomID), acmeTenant, helper.Actor.ID, helper.AgentManagementID, directRoomID, membershipEpochID).Scan(&ctxKey); err != nil {
		t.Fatal(err)
	}
	runID := "run_archive_" + suffix
	decisionMsgID := seedAgentMessage(t, env, directRoomID, helper.Actor.ID, "Please approve this step.")
	decisionID := "dec_archive_" + suffix
	wakeID := "wake_archive_" + suffix
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO agent_local_runs(run_id,context_key,status,started_at) VALUES($1,$2,'running',now())`, []any{runID, ctxKey}},
		{`INSERT INTO message_cards(message_id,tenant_id,room_id,decision_owner_actor_id,card_type,intent)
		  VALUES($1,$2,$3,'actor_acme_alice','personal_notice','decision_requested')`, []any{decisionMsgID, acmeTenant, directRoomID}},
		{`INSERT INTO decisions(id,tenant_id,room_id,message_id,kind,requested_by_actor_id,decider_actor_id,status,request,view)
		  VALUES($1,$2,$3,$4,'question',$5,'actor_acme_alice','pending','{}'::jsonb,'{"title":"Approve release plan"}'::jsonb)`, []any{decisionID, acmeTenant, directRoomID, decisionMsgID, helper.Actor.ID}},
		{`INSERT INTO proactive_pending_wakes(id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source,connection_grant,urgent,external_trigger)
		  VALUES($1,$2,$3,'actor_acme_alice',$4,'Quiet wake','routine','null'::jsonb,false,false)`, []any{wakeID, acmeTenant, directRoomID, helper.Actor.ID}},
		{`INSERT INTO agent_memories(agent_id,revision,document) VALUES($1,1,'{"summary":"Learned release order","memory":"Always tag after tests."}'::jsonb)`, []any{helper.AgentManagementID}},
	} {
		if _, err := env.pool.Exec(t.Context(), stmt.sql, stmt.args...); err != nil {
			t.Fatal(err)
		}
	}

	// Non-sponsor Bob cannot preview or archive Alice's Helper.
	if s, _, b := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive-preview", nil, ""); s != http.StatusForbidden {
		t.Fatalf("non-sponsor preview status=%d want=403 body=%s", s, b)
	}
	if s, _, b := env.request(bob, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": helper.ConfigurationRevision,
	}, "bob-archive-"+suffix); s != http.StatusForbidden {
		t.Fatalf("non-sponsor archive status=%d want=403 body=%s", s, b)
	}

	// Preview shows active run, pending decision, open work item, Direct Room routine, and shared room.
	status, _, previewBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive-preview", nil, "")
	if status != http.StatusOK {
		t.Fatalf("archive preview status=%d body=%s", status, previewBody)
	}
	var preview struct {
		CanArchiveImmediately bool `json:"can_archive_immediately"`
		ActiveRuns            []struct {
			RunID string `json:"run_id"`
		} `json:"active_runs"`
		PendingDecisions []struct {
			DecisionID string `json:"decision_id"`
		} `json:"pending_decisions"`
		OpenWorkItems []struct {
			ID string `json:"id"`
		} `json:"open_work_items"`
		RoutinesToPause []struct {
			ID string `json:"id"`
		} `json:"routines_to_pause"`
		SharedRooms []struct {
			RoomID                     string `json:"room_id"`
			EnabledMentionRoutineCount int    `json:"enabled_mention_routine_count"`
		} `json:"shared_rooms"`
	}
	decode(t, previewBody, &preview)
	if preview.CanArchiveImmediately || len(preview.ActiveRuns) != 1 || len(preview.PendingDecisions) != 1 ||
		len(preview.OpenWorkItems) != 1 || len(preview.RoutinesToPause) != 1 || len(preview.SharedRooms) != 1 ||
		preview.SharedRooms[0].EnabledMentionRoutineCount != 1 {
		t.Fatalf("unexpected archive preview: %+v body=%s", preview, previewBody)
	}

	// Stale revision fails with 409 AGENT_CONFIGURATION_CONFLICT.
	status, _, staleBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": helper.ConfigurationRevision + 99,
		"active_run_policy":               "cancel_and_archive",
		"pending_decision_policy":         "keep_open",
	}, "stale-archive-"+suffix)
	if status != http.StatusConflict || !containsJSONText(staleBody, "AGENT_CONFIGURATION_CONFLICT") {
		t.Fatalf("stale archive status=%d body=%s", status, staleBody)
	}

	// Default policy blocks because of active run + pending decision.
	status, _, blockedArchive := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": helper.ConfigurationRevision,
	}, "blocked-archive-"+suffix)
	if status != http.StatusConflict || !containsJSONText(blockedArchive, "HELPER_ARCHIVE_BLOCKED") {
		t.Fatalf("default archive should block status=%d body=%s", status, blockedArchive)
	}

	// Archive with explicit cancel_and_archive + keep_open + keep_open succeeds and replays idempotently.
	archiveKey := "archive-commit-" + suffix
	archivePayload := map[string]any{
		"expected_configuration_revision": helper.ConfigurationRevision,
		"active_run_policy":               "cancel_and_archive",
		"pending_decision_policy":         "keep_open",
		"open_work_policy":                "keep_open",
	}
	status, _, archiveBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive", archivePayload, archiveKey)
	if status != http.StatusOK {
		t.Fatalf("archive commit status=%d body=%s", status, archiveBody)
	}
	var archivedResp struct {
		Agent struct {
			Status                string `json:"status"`
			ArchivedAt            string `json:"archived_at"`
			ConfigurationRevision int64  `json:"configuration_revision"`
		} `json:"agent"`
		CanceledRunIDs         []string `json:"canceled_run_ids"`
		PausedRoutineIDs       []string `json:"paused_routine_ids"`
		KeptOpenWorkItemIDs    []string `json:"kept_open_work_item_ids"`
		KeptPendingDecisionIDs []string `json:"kept_pending_decision_ids"`
	}
	decode(t, archiveBody, &archivedResp)
	if archivedResp.Agent.Status != "archived" || archivedResp.Agent.ArchivedAt == "" ||
		len(archivedResp.CanceledRunIDs) != 1 || len(archivedResp.PausedRoutineIDs) != 1 ||
		len(archivedResp.KeptOpenWorkItemIDs) != 1 || len(archivedResp.KeptPendingDecisionIDs) != 1 {
		t.Fatalf("unexpected archive response: %+v body=%s", archivedResp, archiveBody)
	}

	// Idempotent replay succeeds; reusing key with different policy returns 409.
	status, _, archiveReplay := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive", archivePayload, archiveKey)
	if status != http.StatusOK || string(archiveReplay) != string(archiveBody) {
		t.Fatalf("archive replay status=%d body=%s", status, archiveReplay)
	}
	status, _, keyConflict := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": helper.ConfigurationRevision,
		"active_run_policy":               "cancel_and_archive",
		"pending_decision_policy":         "keep_open",
		"open_work_policy":                "unassign",
	}, archiveKey)
	if status != http.StatusConflict || !containsJSONText(keyConflict, "IDEMPOTENCY_KEY_REUSED") {
		t.Fatalf("key reuse conflict status=%d body=%s", status, keyConflict)
	}

	// === VERIFY EVERY EXECUTION GATE WHILE ARCHIVED ===
	// 1) Context is suspended (NOT deleted with terminal_reason='context_deleted'), and inbox function returns false!
	var residency string
	var terminalReason *string
	if err := env.pool.QueryRow(t.Context(), `SELECT target_residency, terminal_reason FROM agent_execution_contexts WHERE context_key=$1`, ctxKey).Scan(&residency, &terminalReason); err != nil {
		t.Fatal(err)
	}
	if residency != "suspended" || terminalReason != nil {
		t.Fatalf("archived context must stay suspended without terminal_reason, got residency=%s terminal_reason=%v", residency, terminalReason)
	}
	var canReceive bool
	if err := env.pool.QueryRow(t.Context(), `SELECT agent_context_can_receive_inbox($1, 'room:'||$2)`, ctxKey, directRoomID).Scan(&canReceive); err != nil {
		t.Fatal(err)
	}
	if canReceive {
		t.Fatalf("archived Agent context must not receive inbox deliveries")
	}

	// 2) Undelivered proactive wakes were cleared.
	if remainingWakes := countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE id=$1`, wakeID); remainingWakes != 0 {
		t.Fatalf("expected undelivered wake to be cleared on archive, got %d", remainingWakes)
	}

	// 3) Excluded from default list & availability; visible in status=archived to Sponsor Alice ONLY (not Bob).
	status, _, activeList := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents?limit=200", nil, "")
	if status != http.StatusOK || containsJSONText(activeList, helper.Actor.ID) {
		t.Fatalf("archived Helper appeared in default active list: status=%d", status)
	}
	status, _, archivedListAlice := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents?status=archived&limit=200", nil, "")
	if status != http.StatusOK || !containsJSONText(archivedListAlice, helper.Actor.ID) {
		t.Fatalf("archived Helper missing from Sponsor archived list: status=%d body=%s", status, archivedListAlice)
	}
	status, _, archivedListBob := env.request(bob, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents?status=archived&limit=200", nil, "")
	if status != http.StatusOK || containsJSONText(archivedListBob, helper.Actor.ID) {
		t.Fatalf("archived Helper leaked into non-sponsor archived list: status=%d body=%s", status, archivedListBob)
	}

	// 4) Direct Room rejects new messages (read-only), reports direct_peer_archived=true, preserves history & search, AND stays immutable against room delete / room archive!
	status, _, dmSend := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/messages", map[string]any{
		"raw_message": "Hello archived helper",
		"segments":    []map[string]any{{"type": "text", "content": "Hello archived helper"}},
	}, "dm-send-archived-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("sending to archived Direct Room status=%d want=409 body=%s", status, dmSend)
	}
	status, _, dmRoom := env.request(alice, http.MethodGet, "/v0/rooms/"+directRoomID, nil, "")
	if status != http.StatusOK || !containsJSONText(dmRoom, `"direct_peer_active":false`) || !containsJSONText(dmRoom, `"direct_peer_archived":true`) {
		t.Fatalf("archived Direct Room metadata mismatch: status=%d body=%s", status, dmRoom)
	}
	status, _, dmHistory := env.request(alice, http.MethodGet, "/v0/rooms/"+directRoomID+"/messages?limit=50", nil, "")
	if status != http.StatusOK || !containsJSONText(dmHistory, searchToken) {
		t.Fatalf("archived Direct Room history missing: status=%d body=%s", status, dmHistory)
	}
	status, _, searchBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/messages/search?q="+searchToken, nil, "")
	if status != http.StatusOK || !containsJSONText(searchBody, searchToken) {
		t.Fatalf("archived Direct Room history missing from search: status=%d body=%s", status, searchBody)
	}
	status, _, dmDel := env.request(alice, http.MethodDelete, "/v0/rooms/"+directRoomID, nil, "")
	if status != http.StatusConflict {
		t.Fatalf("deleting archived Helper Direct Room must be rejected, got status=%d body=%s", status, dmDel)
	}
	status, _, dmRoomArchive := env.request(alice, http.MethodPut, "/v0/rooms/"+directRoomID+"/archive", map[string]any{"archived": true}, "")
	if status != http.StatusConflict {
		t.Fatalf("room-archiving archived Helper Direct Room must be rejected, got status=%d body=%s", status, dmRoomArchive)
	}

	// 5) Shared Room stays usable for Alice & Bob, while @mention of archived Helper is rejected!
	status, _, normalSharedMsg := env.request(bob, http.MethodPost, "/v0/rooms/"+sharedRoomID+"/messages", map[string]any{
		"raw_message": "Bob keeps collaborating normally.",
		"segments":    []map[string]any{{"type": "text", "content": "Bob keeps collaborating normally."}},
	}, "shared-normal-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("normal shared Room message failed while Helper archived: status=%d body=%s", status, normalSharedMsg)
	}
	status, _, mentionArchived := env.request(alice, http.MethodPost, "/v0/rooms/"+sharedRoomID+"/messages", map[string]any{
		"raw_message": "@Archive Target wake up",
		"segments": []map[string]any{
			{"type": "reference", "content": "@Archive Target", "target": helper.Actor.ID, "target_type": "agent"},
			{"type": "text", "content": " wake up"},
		},
	}, "shared-mention-archived-"+suffix)
	if status != http.StatusBadRequest {
		t.Fatalf("@mentioning archived Helper in shared Room must fail with 400, got status=%d body=%s", status, mentionArchived)
	}

	// 6) Direct Room Routine is paused, excluded from Global Routines (#958),
	// cannot be created, manually run, or re-enabled, and already-queued/due
	// triggers never wake the archived Helper while sibling Helpers still fire.
	status, _, globalWhileArchived := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/routines?limit=100", nil, "")
	if status != http.StatusOK || containsJSONText(globalWhileArchived, directRoutine.ID) || containsJSONText(globalWhileArchived, sharedRoutine.ID) || !containsJSONText(globalWhileArchived, otherRoutine.ID) {
		t.Fatalf("global Routines while archived mismatch: status=%d body=%s", status, globalWhileArchived)
	}
	status, _, createInArchivedDM := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/routines", map[string]any{
		"name":        "Sneaky new routine",
		"instruction": "Should be blocked.",
		"cadence":     map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "create-archived-dm-routine-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("creating Routine in archived Helper Direct Room must fail 409, got status=%d body=%s", status, createInArchivedDM)
	}
	status, _, createMentionArchived := env.request(alice, http.MethodPost, "/v0/rooms/"+sharedRoomID+"/routines", map[string]any{
		"name":             "Sneaky mention routine",
		"instruction":      "Should be blocked.",
		"mention_actor_id": helper.Actor.ID,
		"cadence":          map[string]any{"kind": "daily", "timezone": "UTC", "hour": 9, "minute": 0},
	}, "create-archived-mention-routine-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("creating Routine mentioning archived Helper must fail 409, got status=%d body=%s", status, createMentionArchived)
	}
	status, _, runPaused := env.request(alice, http.MethodPost, "/v0/routines/"+directRoutine.ID+"/run", nil, "run-archived-routine-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("manual run of archived Helper Routine must fail 409, got status=%d body=%s", status, runPaused)
	}
	status, _, enablePaused := env.request(alice, http.MethodPatch, "/v0/routines/"+directRoutine.ID, map[string]any{
		"expected_revision": directRoutine.Revision + 1,
		"enabled":           true,
	}, "enable-archived-routine-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("re-enabling archived Helper Routine must fail 409, got status=%d body=%s", status, enablePaused)
	}
	// Make both sharedRoutine (mentioning archived helper) and otherRoutine
	// (active sibling helper) due and drain queued River fire jobs.
	if _, err := env.pool.Exec(t.Context(), `UPDATE room_reminders SET next_run_at=now()-interval '1 hour' WHERE id IN ($1, $2)`, sharedRoutine.ID, otherRoutine.ID); err != nil {
		t.Fatal(err)
	}
	duplicateReminderOccurrenceJob(t, env, sharedRoutine.ID)
	duplicateReminderOccurrenceJob(t, env, otherRoutine.ID)
	var otherFired bool
	for _, res := range runReminderWorker(t, env) {
		if res.ReminderID == directRoutine.ID || res.ReminderID == sharedRoutine.ID {
			t.Fatalf("queued Routine fire must NOT wake archived Helper: %+v", res)
		}
		if res.ReminderID == otherRoutine.ID {
			otherFired = true
		}
	}
	if !otherFired {
		t.Fatalf("expected active sibling Helper Routine %s to fire unaffected", otherRoutine.ID)
	}

	// 7) Working memory is readable read-only by Sponsor while archived, and writes fail!
	status, _, memRead := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/memory", nil, "")
	if status != http.StatusOK || !containsJSONText(memRead, "Learned release order") {
		t.Fatalf("Sponsor read-only memory on archived Helper failed: status=%d body=%s", status, memRead)
	}
	status, _, memWrite := env.request(alice, http.MethodPut, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/memory", map[string]any{
		"expected_revision": 1,
		"memory":            "Attempt edit while archived",
	}, "")
	if status != http.StatusNotFound {
		t.Fatalf("memory write while archived status=%d want=404 body=%s", status, memWrite)
	}

	// 8) Internal AgentIdentity returns 404 AND DeletionSnapshot returns 404 (archived != revoked!).
	status, _, _ = agentWorkItemRequest(t, env, http.MethodGet, "/v0/agents/"+helper.AgentManagementID+"/identity", teamHubInternalToken, "", nil)
	if status != http.StatusNotFound {
		t.Fatalf("archived AgentIdentity status=%d want=404", status)
	}
	status, _, _ = agentWorkItemRequest(t, env, http.MethodGet, "/v0/agent-runtime/agents/"+helper.AgentManagementID+"/deletion", teamHubInternalToken, "", nil)
	if status != http.StatusNotFound {
		t.Fatalf("archived Agent DeletionSnapshot status=%d want=404 (must distinguish archive from revoke)", status)
	}

	// Push shared room Routine next_run_at into the past so we verify restore advances it without backfilling.
	pastDue := time.Now().UTC().Add(-2 * time.Hour)
	if _, err := env.pool.Exec(t.Context(), `UPDATE room_reminders SET next_run_at=$1 WHERE id=$2`, pastDue, sharedRoutine.ID); err != nil {
		t.Fatal(err)
	}

	// === RESTORE ===
	restoreKey := "restore-commit-" + suffix
	restorePayload := map[string]any{"expected_configuration_revision": archivedResp.Agent.ConfigurationRevision}
	status, _, restoreBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/restore", restorePayload, restoreKey)
	if status != http.StatusOK {
		t.Fatalf("restore Helper status=%d body=%s", status, restoreBody)
	}
	var restoredResp struct {
		Agent struct {
			Status                string `json:"status"`
			ConfigurationRevision int64  `json:"configuration_revision"`
		} `json:"agent"`
		OpenWorkItemCount    int `json:"open_work_item_count"`
		PendingDecisionCount int `json:"pending_decision_count"`
		PausedRoutineCount   int `json:"paused_routine_count"`
	}
	decode(t, restoreBody, &restoredResp)
	if restoredResp.Agent.Status != "active" || restoredResp.OpenWorkItemCount != 1 || restoredResp.PendingDecisionCount != 1 || restoredResp.PausedRoutineCount != 1 {
		t.Fatalf("unexpected restore response: %+v body=%s", restoredResp, restoreBody)
	}

	// Restore replay returns identical response.
	status, _, restoreReplay := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/restore", restorePayload, restoreKey)
	if status != http.StatusOK || string(restoreReplay) != string(restoreBody) {
		t.Fatalf("restore replay status=%d body=%s", status, restoreReplay)
	}

	// Paused Direct Room Routine MUST remain disabled after restore (never auto-re-enabled)
	// and reappears as disabled in Global Routines (#958).
	if enabled := countRows(t, env, `SELECT count(*) FROM room_reminders WHERE id=$1 AND enabled=true`, directRoutine.ID); enabled != 0 {
		t.Fatalf("paused Routine must NOT auto-re-enable on restore")
	}
	status, _, globalAfterRestore := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/routines?limit=100", nil, "")
	if status != http.StatusOK || !containsJSONText(globalAfterRestore, directRoutine.ID) || !containsJSONText(globalAfterRestore, otherRoutine.ID) {
		t.Fatalf("global Routines after restore missing restored or sibling routine: status=%d body=%s", status, globalAfterRestore)
	}
	status, _, globalEnabledOnly := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/routines?enabled=true&limit=100", nil, "")
	if status != http.StatusOK || containsJSONText(globalEnabledOnly, directRoutine.ID) || !containsJSONText(globalEnabledOnly, otherRoutine.ID) {
		t.Fatalf("restored paused Routine must not appear under enabled=true: status=%d body=%s", status, globalEnabledOnly)
	}

	// Past-due enabled shared Routine advanced into the future (no backfill).
	var nextSharedRun time.Time
	if err := env.pool.QueryRow(t.Context(), `SELECT next_run_at FROM room_reminders WHERE id=$1`, sharedRoutine.ID).Scan(&nextSharedRun); err != nil {
		t.Fatal(err)
	}
	if !nextSharedRun.After(time.Now().UTC().Add(-1 * time.Minute)) {
		t.Fatalf("expected past-due shared Routine to advance without backfill, got %v", nextSharedRun)
	}

	// Direct Room accepts messages again and inbox receive predicate returns true again!
	if err := env.pool.QueryRow(t.Context(), `SELECT agent_context_can_receive_inbox($1, 'room:'||$2)`, ctxKey, directRoomID).Scan(&canReceive); err != nil {
		t.Fatal(err)
	}
	if !canReceive {
		t.Fatalf("restored Agent context should receive inbox deliveries again")
	}
	status, _, dmAfterRestore := env.request(alice, http.MethodPost, "/v0/rooms/"+directRoomID+"/messages", map[string]any{
		"raw_message": "Welcome back!",
		"segments":    []map[string]any{{"type": "text", "content": "Welcome back!"}},
	}, "dm-send-restored-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("sending to restored Direct Room failed: status=%d body=%s", status, dmAfterRestore)
	}

	// === CONCURRENT ARCHIVE RACE ===
	// Two concurrent archive requests at the same revision with distinct keys:
	// exactly one wins (200) and one gets 409 AGENT_CONFIGURATION_CONFLICT.
	var wg sync.WaitGroup
	results := make([]int, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			s, _, _ := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID+"/archive", map[string]any{
				"expected_configuration_revision": restoredResp.Agent.ConfigurationRevision,
				"active_run_policy":               "cancel_and_archive",
				"pending_decision_policy":         "keep_open",
				"open_work_policy":                "keep_open",
			}, fmt.Sprintf("race-archive-%d-%s", idx, suffix))
			results[idx] = s
		}(i)
	}
	wg.Wait()
	if !((results[0] == http.StatusOK && results[1] == http.StatusConflict) || (results[0] == http.StatusConflict && results[1] == http.StatusOK)) {
		t.Fatalf("concurrent archive race unexpected statuses: %v", results)
	}

	// Permanent DELETE succeeds on an already-archived Helper (archive and delete remain separate).
	status, _, delResp := env.request(alice, http.MethodDelete, "/v0/tenants/"+acmeTenant+"/agents/"+helper.Actor.ID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("permanent delete of archived Helper failed: status=%d body=%s", status, delResp)
	}
	if revoked := countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND status='revoked' AND archived_at IS NULL`, helper.Actor.ID); revoked != 1 {
		t.Fatalf("expected archived Helper to transition cleanly to revoked with archived_at=NULL")
	}
}

func TestHelperSelectiveHandoffFromActiveAndArchivedHelper(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Create source Helper, attach a curated note, and archive it to prove archived Helpers still support selective handoff.
	status, _, srcBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":           "Migration Specialist " + suffix,
		"instructions":   "Run database migrations.",
		"helper_purpose": "one_time_goal",
		"helper_rule":    "Always verify rollback DDL before apply.",
		"runtime":        fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create source Helper status=%d body=%s", status, srcBody)
	}
	var source struct {
		ConfigurationRevision int64 `json:"configuration_revision"`
		Actor                 struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, srcBody, &source)

	status, _, _ = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/knowledge-sources", map[string]any{
		"source_kind": "note",
		"title":       "Zero-downtime checklist",
		"content":     "Expand schema first, backfill in batches, contract last.",
	}, "handoff-src-note-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("attach source note status=%d", status)
	}

	// Archive the source Helper first.
	status, _, archBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/archive", map[string]any{
		"expected_configuration_revision": source.ConfigurationRevision,
	}, "handoff-src-archive-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("archive source Helper status=%d body=%s", status, archBody)
	}

	// Create an existing target Helper.
	status, _, dstBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":           "Ops QA " + suffix,
		"instructions":   "Answer operational questions.",
		"helper_purpose": "on_demand_qa",
		"runtime":        fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create target Helper status=%d body=%s", status, dstBody)
	}
	var target struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, dstBody, &target)

	// Preview handoff to existing Helper from archived source.
	status, _, prevBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/handoffs/preview", map[string]any{
		"mode":                  "to_existing_helper",
		"target_agent_actor_id": target.Actor.ID,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("preview handoff status=%d body=%s", status, prevBody)
	}
	var preview struct {
		PayloadSha256   string           `json:"payload_sha256"`
		ConfirmedItems  []map[string]any `json:"confirmed_items"`
		IsolationNotice struct {
			AltersSourceHelper bool `json:"alters_source_helper"`
			CopiesChatHistory  bool `json:"copies_chat_history"`
			CopiesCredentials  bool `json:"copies_credentials"`
			CopiesRoutines     bool `json:"copies_routines"`
		} `json:"isolation_notice"`
	}
	decode(t, prevBody, &preview)
	if len(preview.PayloadSha256) != 64 || len(preview.ConfirmedItems) < 2 ||
		preview.IsolationNotice.AltersSourceHelper || preview.IsolationNotice.CopiesChatHistory ||
		preview.IsolationNotice.CopiesCredentials || preview.IsolationNotice.CopiesRoutines {
		t.Fatalf("unexpected handoff preview: %+v", preview)
	}

	// Wrong digest rejected with 409 HANDOFF_DIGEST_MISMATCH.
	status, _, badDigest := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/handoffs", map[string]any{
		"mode":                     "to_existing_helper",
		"target_agent_actor_id":    target.Actor.ID,
		"confirmed_payload_sha256": strings.Repeat("0", 64),
		"confirmed_items":          preview.ConfirmedItems,
	}, "handoff-bad-digest-"+suffix)
	if status != http.StatusConflict || !containsJSONText(badDigest, "HANDOFF_DIGEST_MISMATCH") {
		t.Fatalf("wrong digest status=%d want=409 body=%s", status, badDigest)
	}

	// Commit with valid digest succeeds, is traceable, idempotent, and leaves archived source untouched.
	commitKey := "handoff-existing-" + suffix
	commitPayload := map[string]any{
		"mode":                     "to_existing_helper",
		"target_agent_actor_id":    target.Actor.ID,
		"confirmed_payload_sha256": preview.PayloadSha256,
		"confirmed_items":          preview.ConfirmedItems,
	}
	status, _, commitBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/handoffs", commitPayload, commitKey)
	if status != http.StatusCreated {
		t.Fatalf("commit handoff status=%d body=%s", status, commitBody)
	}
	var committed struct {
		Handoff struct {
			ID                        string   `json:"id"`
			CreatedKnowledgeSourceIDs []string `json:"created_knowledge_source_ids"`
		} `json:"handoff"`
		CreatedKnowledgeSources []struct {
			SourceHandoffID    string `json:"source_handoff_id"`
			SourceAgentActorID string `json:"source_agent_actor_id"`
		} `json:"created_knowledge_sources"`
	}
	decode(t, commitBody, &committed)
	if committed.Handoff.ID == "" || len(committed.CreatedKnowledgeSources) != len(preview.ConfirmedItems) {
		t.Fatalf("unexpected handoff commit: %+v", committed)
	}
	for _, ks := range committed.CreatedKnowledgeSources {
		if ks.SourceHandoffID != committed.Handoff.ID || ks.SourceAgentActorID != source.Actor.ID {
			t.Fatalf("knowledge source missing provenance: %+v", ks)
		}
	}

	// Idempotent replay returns identical body.
	status, _, commitReplay := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/handoffs", commitPayload, commitKey)
	if status != http.StatusCreated || string(commitReplay) != string(commitBody) {
		t.Fatalf("handoff replay status=%d body=%s", status, commitReplay)
	}

	// Source Helper remains archived and unmodified.
	if stillArchived := countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND status='archived'`, source.Actor.ID); stillArchived != 1 {
		t.Fatalf("handoff altered source Helper archive status")
	}

	// Also test mode=to_new_helper creating a fresh Helper inheriting runtime + opening Direct Room + creating initial goal.
	status, _, newPrevBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/handoffs/preview", map[string]any{
		"mode": "to_new_helper",
		"selected_items": []map[string]any{
			{"title": "Distilled checklist", "content": "Always take a backup snapshot before altering schema.", "source_kind": "custom"},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("preview to_new_helper status=%d body=%s", status, newPrevBody)
	}
	var newPreview struct {
		PayloadSha256  string           `json:"payload_sha256"`
		ConfirmedItems []map[string]any `json:"confirmed_items"`
	}
	decode(t, newPrevBody, &newPreview)

	status, _, newCommitBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents/"+source.Actor.ID+"/handoffs", map[string]any{
		"mode":                     "to_new_helper",
		"confirmed_payload_sha256": newPreview.PayloadSha256,
		"confirmed_items":          newPreview.ConfirmedItems,
		"new_helper": map[string]any{
			"name":               "Next Migration Helper " + suffix,
			"helper_purpose":     "one_time_goal",
			"initial_goal_title": "Run Q3 schema rollout",
		},
	}, "handoff-new-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("commit to_new_helper status=%d body=%s", status, newCommitBody)
	}
	var newCommitted struct {
		DirectRoomID    string `json:"direct_room_id"`
		CreatedWorkItem *struct {
			Title string `json:"title"`
		} `json:"created_work_item"`
		TargetAgent struct {
			Status string `json:"status"`
			Actor  struct {
				ID string `json:"id"`
			} `json:"actor"`
		} `json:"target_agent"`
	}
	decode(t, newCommitBody, &newCommitted)
	if newCommitted.TargetAgent.Status != "active" || newCommitted.DirectRoomID == "" ||
		newCommitted.CreatedWorkItem == nil || newCommitted.CreatedWorkItem.Title != "Run Q3 schema rollout" {
		t.Fatalf("unexpected to_new_helper commit: %+v body=%s", newCommitted, newCommitBody)
	}
}

func TestHelperConversationIntakeAndConsentGatedReuse(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRegistrationEnv(t, &recordingAgentManagement{})
	bob := seedPeerHuman(t, env)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	// Seed Alice's Another Me so default runtime placement is available.
	anotherMeID := "actor_am_intake_" + suffix
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id,tenant_id,kind,display_name,handle)
		VALUES($1,$2,'agent','Alice AnotherMe','@'||$1)
	`, anotherMeID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,visibility_scope,agent_type,represented_human_actor_id,
			user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id
		) VALUES($1,$2,$3,'active','AnotherMe','gpt-5','actor_acme_alice','sponsor','anotherme','actor_acme_alice','actor_acme_alice','computer_fixture','codex','grant_files')
	`, anotherMeID, acmeTenant, "mgmt_am_intake_"+suffix); err != nil {
		t.Fatal(err)
	}

	// Create an existing Helper for similarity matching and reuse.
	status, _, existingBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":           "Budget Tracker " + suffix,
		"description":    "Tracks quarterly budget and travel expenses.",
		"instructions":   "Help manage expenses.",
		"helper_purpose": "ongoing_help",
		"runtime":        fixtureRuntime("gpt-5"),
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create existing Helper status=%d body=%s", status, existingBody)
	}
	var existing struct {
		Actor struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, existingBody, &existing)

	// Create Alice's Room with one message, and Bob's private Room (unauthorized for Alice).
	aliceRoomID := createPrivateRoom(t, env, alice, "Alice Planning "+suffix, "alice-plan-"+suffix)
	status, _, aliceMsgBody := env.request(alice, http.MethodPost, "/v0/rooms/"+aliceRoomID+"/messages", map[string]any{
		"raw_message": "Need to track quarterly budget receipts carefully.",
		"segments":    []map[string]any{{"type": "text", "content": "Need to track quarterly budget receipts carefully."}},
	}, "alice-plan-msg-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("post alice message status=%d body=%s", status, aliceMsgBody)
	}
	var aliceMsg struct {
		ID string `json:"id"`
	}
	decode(t, aliceMsgBody, &aliceMsg)

	bobPrivateRoomID := createPrivateRoom(t, env, bob, "Bob Secret "+suffix, "bob-secret-"+suffix)
	status, _, bobMsgBody := env.request(bob, http.MethodPost, "/v0/rooms/"+bobPrivateRoomID+"/messages", map[string]any{
		"raw_message": "Private secret message.",
		"segments":    []map[string]any{{"type": "text", "content": "Private secret message."}},
	}, "bob-secret-msg-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("post bob message status=%d body=%s", status, bobMsgBody)
	}
	var bobMsg struct {
		ID string `json:"id"`
	}
	decode(t, bobMsgBody, &bobMsg)

	// Intake plan matches Budget Tracker and extracts authorized message.
	status, _, planBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/intake-plan", map[string]any{
		"intent":             "Track quarterly budget expenses",
		"source_room_id":     aliceRoomID,
		"source_message_ids": []string{aliceMsg.ID},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("intake plan status=%d body=%s", status, planBody)
	}
	var plan struct {
		ConsentRequired         bool `json:"consent_required"`
		DefaultRuntimeAvailable bool `json:"default_runtime_available"`
		PurposeOptions          []struct {
			Purpose                        string `json:"purpose"`
			CreatesEnabledRoutineByDefault bool   `json:"creates_enabled_routine_by_default"`
		} `json:"purpose_options"`
		SimilarHelpers []struct {
			Helper struct {
				ActorID string `json:"actor_id"`
			} `json:"helper"`
		} `json:"similar_helpers"`
		ConversationExtracts []struct {
			MessageID string `json:"message_id"`
		} `json:"conversation_extracts"`
	}
	decode(t, planBody, &plan)
	if !plan.ConsentRequired || !plan.DefaultRuntimeAvailable || len(plan.PurposeOptions) != 3 ||
		len(plan.SimilarHelpers) == 0 || plan.SimilarHelpers[0].Helper.ActorID != existing.Actor.ID ||
		len(plan.ConversationExtracts) != 1 || plan.ConversationExtracts[0].MessageID != aliceMsg.ID {
		t.Fatalf("unexpected intake plan: %+v body=%s", plan, planBody)
	}
	for _, opt := range plan.PurposeOptions {
		if opt.CreatesEnabledRoutineByDefault {
			t.Fatalf("purpose option must never enable Routines by default: %+v", opt)
		}
	}

	// Cross-room / unauthorized message ID fails closed with 404.
	status, _, unauthPlan := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/intake-plan", map[string]any{
		"intent":             "Read Bob's secret",
		"source_room_id":     bobPrivateRoomID,
		"source_message_ids": []string{bobMsg.ID},
	}, "")
	if status != http.StatusNotFound {
		t.Fatalf("unauthorized source_message_ids status=%d want=404 body=%s", status, unauthPlan)
	}

	// From-conversation without confirmed=true is rejected (400 HELPER_CONSENT_REQUIRED).
	status, _, unconfirmed := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/from-conversation", map[string]any{
		"confirmed":         false,
		"action":            "create_helper",
		"name":              "Should Not Create",
		"helper_purpose":    "one_time_goal",
		"confirmed_summary": "Summary text",
	}, "from-conv-unconfirmed-"+suffix)
	if status != http.StatusBadRequest || !containsJSONText(unconfirmed, "HELPER_CONSENT_REQUIRED") {
		t.Fatalf("unconfirmed from-conversation status=%d body=%s", status, unconfirmed)
	}

	// Confirmed create_helper succeeds using default Another Me placement + initial goal + replay.
	createConvKey := "from-conv-create-" + suffix
	createConvPayload := map[string]any{
		"confirmed":           true,
		"action":              "create_helper",
		"name":                "Expense Organizer " + suffix,
		"helper_purpose":      "one_time_goal",
		"confirmed_summary":   "Collect Q2 receipts and categorize expenses.",
		"source_room_id":      aliceRoomID,
		"source_message_ids":  []string{aliceMsg.ID},
		"create_initial_goal": true,
		"initial_goal_title":  "Organize Q2 receipts",
	}
	status, _, createdConvBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/from-conversation", createConvPayload, createConvKey)
	if status != http.StatusCreated {
		t.Fatalf("confirmed create_helper status=%d body=%s", status, createdConvBody)
	}
	var createdConv struct {
		DirectRoomID           string `json:"direct_room_id"`
		CreatedKnowledgeSource *struct {
			ID string `json:"id"`
		} `json:"created_knowledge_source"`
		CreatedWorkItem *struct {
			Title string `json:"title"`
		} `json:"created_work_item"`
	}
	decode(t, createdConvBody, &createdConv)
	if createdConv.DirectRoomID == "" || createdConv.CreatedKnowledgeSource == nil ||
		createdConv.CreatedWorkItem == nil || createdConv.CreatedWorkItem.Title != "Organize Q2 receipts" {
		t.Fatalf("unexpected create_helper response: %+v body=%s", createdConv, createdConvBody)
	}
	status, _, createConvReplay := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/from-conversation", createConvPayload, createConvKey)
	if status != http.StatusCreated || string(createConvReplay) != string(createdConvBody) {
		t.Fatalf("create_helper replay status=%d body=%s", status, createConvReplay)
	}

	// Confirmed reuse_helper with send_brief_message posts a real message to the existing Helper's Direct Room.
	status, _, reuseBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/helpers/from-conversation", map[string]any{
		"confirmed":             true,
		"action":                "reuse_helper",
		"target_agent_actor_id": existing.Actor.ID,
		"reuse_mode":            "send_brief_message",
		"confirmed_summary":     "Please include flight receipts in Q2 budget.",
	}, "from-conv-reuse-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("reuse_helper send_brief_message status=%d body=%s", status, reuseBody)
	}
	var reused struct {
		DirectRoomID    string `json:"direct_room_id"`
		PostedMessageID string `json:"posted_message_id"`
	}
	decode(t, reuseBody, &reused)
	if reused.DirectRoomID == "" || reused.PostedMessageID == "" {
		t.Fatalf("unexpected reuse_helper response: %+v body=%s", reused, reuseBody)
	}
}
