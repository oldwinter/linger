package integration_test

import (
	"encoding/json"
	"net/http"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestPersonalWikiDisplayStatesAndAnnotationsAPI(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newPersistentSessionEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)

	statesPath := "/v0/tenants/" + acmeTenant + "/personal-wiki/display-states"
	annotationsPath := "/v0/tenants/" + acmeTenant + "/personal-wiki/annotations"

	// Unauthenticated requests are rejected with 401.
	if status, _, _ := env.request(http.DefaultClient, http.MethodGet, statesPath, nil, ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET display-states status=%d, want 401", status)
	}
	if status, _, _ := env.request(http.DefaultClient, http.MethodGet, annotationsPath, nil, ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET annotations status=%d, want 401", status)
	}

	// Empty initial state.
	status, headers, body := env.request(alice, http.MethodGet, statesPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("initial GET display-states status=%d body=%s", status, body)
	}
	if got := headers.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("Cache-Control=%q, want private, no-store", got)
	}
	var initialStates httpapi.WikiPageDisplayStatesResponse
	if err := json.Unmarshal(body, &initialStates); err != nil {
		t.Fatalf("decode initial states: %v", err)
	}
	if len(initialStates.States) != 0 {
		t.Fatalf("initial states=%v, want empty", initialStates.States)
	}

	// Upsert hidden and archived states with path normalization.
	status, _, body = env.request(alice, http.MethodPut, statesPath, map[string]any{
		"updates": []map[string]any{
			{"page_key": "/projects/alpha.md", "state": "hidden"},
			{"page_key": "topics/legacy/index.md", "state": "archived"},
		},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PUT display-states status=%d body=%s", status, body)
	}
	var updatedStates httpapi.WikiPageDisplayStatesResponse
	if err := json.Unmarshal(body, &updatedStates); err != nil {
		t.Fatalf("decode updated states: %v", err)
	}
	if len(updatedStates.States) != 2 ||
		updatedStates.States[0].PageKey != "projects/alpha" ||
		updatedStates.States[0].State != httpapi.Hidden ||
		updatedStates.States[1].PageKey != "topics/legacy" ||
		updatedStates.States[1].State != httpapi.Archived {
		t.Fatalf("unexpected updated states: %+v", updatedStates.States)
	}

	// Bob does not see Alice's display states.
	status, _, body = env.request(bob, http.MethodGet, statesPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("bob GET display-states status=%d body=%s", status, body)
	}
	var bobStates httpapi.WikiPageDisplayStatesResponse
	if err := json.Unmarshal(body, &bobStates); err != nil {
		t.Fatalf("decode bob states: %v", err)
	}
	if len(bobStates.States) != 0 {
		t.Fatalf("bob states=%+v, want empty isolation", bobStates.States)
	}

	// Clearing state restores default visibility.
	status, _, body = env.request(alice, http.MethodPut, statesPath, map[string]any{
		"updates": []map[string]any{{"page_key": "projects/alpha"}},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("clear display-state status=%d body=%s", status, body)
	}
	if err := json.Unmarshal(body, &updatedStates); err != nil {
		t.Fatalf("decode cleared states: %v", err)
	}
	if len(updatedStates.States) != 1 || updatedStates.States[0].PageKey != "topics/legacy" {
		t.Fatalf("after clear states=%+v, want only topics/legacy", updatedStates.States)
	}

	// Create, list, filter, update, and delete annotations.
	status, _, body = env.request(alice, http.MethodPost, annotationsPath, map[string]any{
		"page_key":       "/projects/alpha.md",
		"kind":           "pinned_fact",
		"target_section": "Overview",
		"content":        "Primary runtime target is macOS Apple Silicon 24GB.",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("POST annotation status=%d body=%s", status, body)
	}
	var created httpapi.WikiPageAnnotation
	if err := json.Unmarshal(body, &created); err != nil {
		t.Fatalf("decode created annotation: %v", err)
	}
	if created.PageKey != "projects/alpha" || created.Kind != httpapi.WikiPageAnnotationKindPinnedFact {
		t.Fatalf("created annotation=%+v", created)
	}

	// Bob cannot update or delete Alice's annotation.
	if status, _, _ := env.request(bob, http.MethodPatch, annotationsPath+"/"+created.Id, map[string]any{
		"content": "Tampered",
	}, ""); status != http.StatusNotFound {
		t.Fatalf("bob PATCH alice annotation status=%d, want 404", status)
	}
	if status, _, _ := env.request(bob, http.MethodDelete, annotationsPath+"/"+created.Id, nil, ""); status != http.StatusNotFound {
		t.Fatalf("bob DELETE alice annotation status=%d, want 404", status)
	}

	// Alice filters by page_key.
	status, _, body = env.request(alice, http.MethodGet, annotationsPath+"?page_key=projects/alpha.md", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET filtered annotations status=%d body=%s", status, body)
	}
	var listed httpapi.WikiPageAnnotationListResponse
	if err := json.Unmarshal(body, &listed); err != nil {
		t.Fatalf("decode listed annotations: %v", err)
	}
	if len(listed.Items) != 1 || listed.Items[0].Id != created.Id {
		t.Fatalf("filtered items=%+v, want [%s]", listed.Items, created.Id)
	}

	// Alice updates annotation.
	status, _, body = env.request(alice, http.MethodPatch, annotationsPath+"/"+created.Id, map[string]any{
		"kind":    "correction",
		"content": "Primary runtime target is Apple Silicon 24GB with 15.5 GiB safe cap.",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("PATCH annotation status=%d body=%s", status, body)
	}
	var patched httpapi.WikiPageAnnotation
	if err := json.Unmarshal(body, &patched); err != nil {
		t.Fatalf("decode patched annotation: %v", err)
	}
	if patched.Kind != httpapi.WikiPageAnnotationKindCorrection ||
		patched.Content != "Primary runtime target is Apple Silicon 24GB with 15.5 GiB safe cap." {
		t.Fatalf("patched annotation=%+v", patched)
	}

	// Alice deletes annotation.
	if status, _, body := env.request(alice, http.MethodDelete, annotationsPath+"/"+created.Id, nil, ""); status != http.StatusNoContent {
		t.Fatalf("DELETE annotation status=%d body=%s", status, body)
	}
	status, _, body = env.request(alice, http.MethodGet, annotationsPath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET annotations after delete status=%d body=%s", status, body)
	}
	if err := json.Unmarshal(body, &listed); err != nil {
		t.Fatalf("decode empty annotations: %v", err)
	}
	if len(listed.Items) != 0 {
		t.Fatalf("annotations after delete=%+v, want empty", listed.Items)
	}
}
