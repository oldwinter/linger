package integration_test

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestAgentMemoryReviewIsolationAndRetrieval(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, business, room := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)
	other := runtimeShutdownCreateAgent(t, env, alice, "Memory neighbor", "memory-review-neighbor")
	service := agentruntimestate.New(env.pool)
	ctx := t.Context()
	path := "/v0/tenants/" + acmeTenant + "/agents/actor_acme_official/memory"
	otherPath := "/v0/tenants/" + acmeTenant + "/agents/" + other.actorID + "/memory"
	runtimePath := "/v0/agent-runtime/agents/" + business.AgentID + "/memory"
	const markdown = "## Deliveries\n- Address: Pine Lane\n- Address: Lake Road\n- Tone: brief"
	seed := func(endpoint string) httpapi.AgentMemoryState {
		status, _, body := env.request(alice, http.MethodPut, endpoint, map[string]any{"expected_revision": 0, "memory": markdown, "summary": "Pine Lane\nLake Road\nOther fact"}, "")
		if status != http.StatusOK {
			t.Fatalf("seed %d %s", status, body)
		}
		var result httpapi.AgentMemoryUpdateResponse
		decode(t, body, &result)
		if result.State.ReviewFacts == nil || len(*result.State.ReviewFacts) != 3 {
			t.Fatalf("facts %s", body)
		}
		return result.State
	}
	state := seed(path)
	neighbor := seed(otherPath)
	facts := *state.ReviewFacts
	if facts[0].Id == (*neighbor.ReviewFacts)[0].Id {
		t.Fatal("shared fact identity")
	}
	ids := []string{facts[0].Id, facts[1].Id}
	review := func(client *http.Client, endpoint string, revision int, action map[string]any, want int) httpapi.AgentMemoryUpdateResponse {
		t.Helper()
		status, _, body := env.request(client, http.MethodPut, endpoint, map[string]any{"expected_revision": revision, "memory": markdown, "review": action}, "")
		if status != want {
			t.Fatalf("review %d want %d %s", status, want, body)
		}
		var result httpapi.AgentMemoryUpdateResponse
		if status == http.StatusOK {
			decode(t, body, &result)
		}
		return result
	}
	scope := map[string]any{"action": "scope", "fact_ids": ids, "room_id": room}
	review(bob, path, 1, scope, http.StatusForbidden)
	review(alice, otherPath, 1, map[string]any{"action": "keep_one", "fact_ids": ids}, http.StatusBadRequest)
	review(alice, path, 1, map[string]any{"action": "scope", "fact_ids": ids, "room_id": "unrelated"}, http.StatusForbidden)
	saved := review(alice, path, 1, scope, http.StatusOK)
	review(alice, path, 1, scope, http.StatusConflict)
	review(alice, path, 2, scope, http.StatusConflict)
	status, _, lockedBody := env.request(alice, http.MethodPut, path, map[string]any{"expected_revision": 2, "memory": "overwrite"}, "")
	if status != http.StatusConflict || !strings.Contains(string(lockedBody), "MEMORY_SOURCE_LOCKED") {
		t.Fatalf("sponsor bypassed active lock: %d %s", status, lockedBody)
	}
	read := func(query, yes, no string) {
		t.Helper()
		status, _, body := taskWorkerJSONRequest(t, env, http.MethodGet, runtimePath+query, teamHubInternalToken, nil, nil)
		if status != http.StatusOK || strings.Contains(string(body), "_reviews") {
			t.Fatalf("runtime read %d %s", status, body)
		}
		var doc struct{ Memory, Summary string }
		decode(t, body, &doc)
		if !strings.Contains(doc.Memory, yes) || !strings.Contains(doc.Summary, yes) || !strings.Contains(doc.Memory, "Tone: brief") || (no != "" && strings.Contains(doc.Memory+doc.Summary, no)) {
			t.Fatalf("runtime %s: %+v", query, doc)
		}
	}
	read("?view=runtime&room_id="+url.QueryEscape(room), "Pine Lane", "Lake Road")
	read("", "Lake Road", "Pine Lane")
	read("?view=maintenance", "Pine Lane", "")
	if _, err := service.CommitMemory(ctx, business.AgentID, 2, []byte(`{"memory":"overwrite","summary":"","sessions":{},"cursors":{}}`)); !errors.Is(err, agentruntimestate.ErrConflict) {
		t.Fatalf("lock bypass: %v", err)
	}
	if _, err := service.CommitMemory(ctx, business.AgentID, 2, []byte(`{"memory":"## Deliveries\n- Address: Pine Lane\n- Address: Lake Road\n- Tone: brief","summary":"Pine Lane\nLake Road","sessions":{},"cursors":{}}`)); err != nil {
		t.Fatal(err)
	}
	read("", "Lake Road", "Pine Lane")
	undo := func(endpoint string, revision int, id string, want int) {
		t.Helper()
		status, _, body := env.request(alice, http.MethodPost, endpoint+"/undo", map[string]any{"expected_revision": revision, "revision_id": id}, "")
		if status != want {
			t.Fatalf("undo %d want %d %s", status, want, body)
		}
	}
	undo(otherPath, 1, saved.RevisionEntry.Id, http.StatusNotFound)
	undo(path, 3, saved.RevisionEntry.Id, http.StatusOK)
	read("", "Pine Lane", "")
	deferred := review(alice, path, 4, map[string]any{"action": "defer", "fact_ids": ids}, http.StatusOK)
	read("", "Lake Road", "")
	undo(path, 5, deferred.RevisionEntry.Id, http.StatusOK)
	kept := review(alice, path, 6, map[string]any{"action": "keep_one", "fact_ids": ids}, http.StatusOK)
	read("", "Pine Lane", "Lake Road")
	undo(path, 7, kept.RevisionEntry.Id, http.StatusOK)
	corrected := review(alice, path, 8, map[string]any{"action": "correct", "fact_ids": ids, "correction": "Address: Cedar Way"}, http.StatusOK)
	read("", "Cedar Way", "Lake Road")
	var owner string
	if err := env.pool.QueryRow(ctx, "SELECT created_by_actor_id FROM agent_registrations WHERE agent_management_id=$1", business.AgentID).Scan(&owner); err != nil {
		t.Fatal(err)
	}
	_, err := service.ForgetMemory(ctx, agentruntimestate.ForgetMemoryInput{TenantID: acmeTenant, OwnerActorID: owner, Fact: "Lake Road", Scope: httpapi.MemoryForgetScopeAgent, TargetAgentID: "actor_acme_official"})
	if err != nil {
		t.Fatal(err)
	}
	read("", "Pine Lane", "Lake Road")
	code, _, body := env.request(alice, http.MethodGet, path, nil, "")
	decode(t, body, &state)
	if code != http.StatusOK || len(*state.Reviews) != 0 || strings.Contains(string(body), "Cedar Way") {
		t.Fatalf("stale review: %s", body)
	}
	undo(path, 10, corrected.RevisionEntry.Id, http.StatusConflict)
	read("", "Pine Lane", "Lake Road")
	untouched, err := service.ReadMemory(ctx, other.managementID)
	if err != nil || !strings.Contains(string(untouched), "Lake Road") {
		t.Fatalf("other Agent changed: %s (%v)", untouched, err)
	}
}
