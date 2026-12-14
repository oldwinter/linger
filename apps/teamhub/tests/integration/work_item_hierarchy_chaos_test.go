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

// TestWorkItemPrivateParentIDORAndCloseDoSBlocked verifies #1318:
// A restricted General Agent cannot attach a child Work Item (on create or
// update) to a private Work Item it cannot see, cannot read the private
// parent's title via parent_work_item summary (including after access is
// revoked), and cannot block the owner from closing the private parent.
func TestWorkItemPrivateParentIDORAndCloseDoSBlocked(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	secretTitle := "TOP SECRET M&A Deal " + suffix

	// Alice creates a private Work Item without assigning, mentioning, or granting the Agent.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":  "issue",
		"title": secretTitle,
	}, "wi-1318-private-parent-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create private parent status=%d body=%s", status, body)
	}
	var privateParent struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}
	decode(t, body, &privateParent)

	// 1. Agent create with unauthorized parent_work_item_id must fail with 404 and never leak title.
	createStatus, createBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items", map[string]any{
		"invocation_id":       mcpFileInvocationID("wi-1318-agent-create-unauth-" + suffix),
		"title":               "Injected child attempt",
		"parent_work_item_id": privateParent.ID,
	})
	if createStatus != http.StatusNotFound {
		t.Fatalf("expected 404 on unauthorized parent create, got status=%d body=%s", createStatus, createBody)
	}
	if strings.Contains(string(createBody), secretTitle) {
		t.Fatalf("private parent title leaked on create error: %s", createBody)
	}

	// 2. Agent creates its own root Work Item, then attempts to reparent it onto Alice's private parent.
	ownStatus, ownBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items", map[string]any{
		"invocation_id": mcpFileInvocationID("wi-1318-agent-own-" + suffix),
		"title":         "Agent own root item",
	})
	if ownStatus != http.StatusOK {
		t.Fatalf("create agent own work item status=%d body=%s", ownStatus, ownBody)
	}
	var ownItem struct {
		WorkItem struct {
			ID      string `json:"id"`
			Version int64  `json:"version"`
		} `json:"work_item"`
	}
	decode(t, ownBody, &ownItem)

	reparentStatus, reparentBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items/update", map[string]any{
		"invocation_id":       mcpFileInvocationID("wi-1318-agent-reparent-unauth-" + suffix),
		"work_item_id":        ownItem.WorkItem.ID,
		"expected_version":    ownItem.WorkItem.Version,
		"parent_work_item_id": privateParent.ID,
	})
	if reparentStatus != http.StatusNotFound {
		t.Fatalf("expected 404 on unauthorized parent update, got status=%d body=%s", reparentStatus, reparentBody)
	}
	if strings.Contains(string(reparentBody), secretTitle) {
		t.Fatalf("private parent title leaked on update error: %s", reparentBody)
	}

	// 3. Alice can close the private parent cleanly (no 409 WORK_ITEM_HAS_OPEN_WORK DoS).
	closeStatus, _, closeBody := env.request(alice, http.MethodPost, "/v0/work-items/"+privateParent.ID+"/transitions", map[string]any{
		"expected_version": privateParent.Version,
		"state":            "resolved",
		"resolution":       "completed",
	}, "wi-1318-owner-close-"+suffix)
	if closeStatus != http.StatusOK {
		t.Fatalf("owner close private parent status=%d body=%s", closeStatus, closeBody)
	}

	// 4. Even if a parent was previously shared and later revoked, reading the child
	// as the Agent must redact the inaccessible parent's title and ID.
	status, _, body = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":  "issue",
		"title": secretTitle + " Revoked",
	}, "wi-1318-revoked-parent-"+suffix)
	if status != http.StatusCreated {
		t.Fatalf("create second parent status=%d body=%s", status, body)
	}
	var revokedParent struct {
		ID string `json:"id"`
	}
	decode(t, body, &revokedParent)
	if gs, _, gb := env.request(alice, http.MethodPut, "/v0/work-items/"+revokedParent.ID+"/access-grants/actor_acme_official", nil, "wi-1318-grant-"+suffix); gs != http.StatusOK && gs != http.StatusCreated && gs != http.StatusNoContent {
		t.Fatalf("grant access status=%d body=%s", gs, gb)
	}
	linkedStatus, linkedBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items", map[string]any{
		"invocation_id":       mcpFileInvocationID("wi-1318-agent-linked-" + suffix),
		"title":               "Authorized child before revoke",
		"parent_work_item_id": revokedParent.ID,
	})
	if linkedStatus != http.StatusOK {
		t.Fatalf("authorized child create status=%d body=%s", linkedStatus, linkedBody)
	}
	var linkedChild struct {
		WorkItem struct {
			ID string `json:"id"`
		} `json:"work_item"`
	}
	decode(t, linkedBody, &linkedChild)
	if rs, _, rb := env.request(alice, http.MethodDelete, "/v0/work-items/"+revokedParent.ID+"/access-grants/actor_acme_official", nil, "wi-1318-revoke-"+suffix); rs != http.StatusOK && rs != http.StatusNoContent {
		t.Fatalf("revoke access status=%d body=%s", rs, rb)
	}
	getStatus, getBody := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/work-items/get", map[string]any{
		"work_item_id": linkedChild.WorkItem.ID,
	})
	if getStatus != http.StatusOK {
		t.Fatalf("get child after parent revoke status=%d body=%s", getStatus, getBody)
	}
	if strings.Contains(string(getBody), secretTitle) {
		t.Fatalf("revoked parent title leaked on child get: %s", getBody)
	}
}

// TestWorkItemConcurrentReparentPrevents3NodeCycleAnd2NodeDeadlock verifies #1319:
// Concurrent reparent mutations across 3 nodes cannot form a cycle in Postgres,
// and concurrent 2-node parent swaps cannot deadlock with SQLSTATE 40P01 (500).
func TestWorkItemConcurrentReparentPrevents3NodeCycleAnd2NodeDeadlock(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemAgentEnv(t)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)

	createItem := func(title, parentID, key string) (string, int64) {
		t.Helper()
		payload := map[string]any{"kind": "issue", "title": title}
		if parentID != "" {
			payload["parent_work_item_id"] = parentID
		}
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", payload, key)
		if status != http.StatusCreated {
			t.Fatalf("create %s status=%d body=%s", title, status, body)
		}
		var out struct {
			ID      string `json:"id"`
			Version int64  `json:"version"`
		}
		decode(t, body, &out)
		return out.ID, out.Version
	}

	assertNoCycle := func(ids ...string) {
		t.Helper()
		parents := make(map[string]string, len(ids))
		for _, id := range ids {
			var p *string
			if err := env.pool.QueryRow(t.Context(), `SELECT parent_work_item_id FROM work_items WHERE id=$1`, id).Scan(&p); err != nil {
				t.Fatalf("query parent for %s: %v", id, err)
			}
			if p != nil {
				parents[id] = *p
			}
		}
		for _, startID := range ids {
			seen := map[string]bool{startID: true}
			cur := parents[startID]
			for cur != "" {
				if seen[cur] {
					t.Fatalf("cycle persisted in work_items: %v", parents)
				}
				seen[cur] = true
				cur = parents[cur]
			}
		}
	}

	// Part A: 3-node concurrent cycle race (B.parent = A; concurrently set C.parent = B and A.parent = C).
	for round := range 6 {
		aID, aVer := createItem(fmt.Sprintf("Cycle3-A-%d-%s", round, suffix), "", fmt.Sprintf("wi-1319-c3-a-%d-%s", round, suffix))
		bID, _ := createItem(fmt.Sprintf("Cycle3-B-%d-%s", round, suffix), aID, fmt.Sprintf("wi-1319-c3-b-%d-%s", round, suffix))
		cID, cVer := createItem(fmt.Sprintf("Cycle3-C-%d-%s", round, suffix), "", fmt.Sprintf("wi-1319-c3-c-%d-%s", round, suffix))

		type result struct {
			status int
			body   string
		}
		results := make([]result, 2)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			s, _, b := env.request(alice, http.MethodPatch, "/v0/work-items/"+cID, map[string]any{
				"expected_version":    cVer,
				"parent_work_item_id": bID,
			}, fmt.Sprintf("wi-1319-c3-edge1-%d-%s", round, suffix))
			results[0] = result{status: s, body: string(b)}
		}()
		go func() {
			defer wg.Done()
			<-start
			s, _, b := env.request(alice, http.MethodPatch, "/v0/work-items/"+aID, map[string]any{
				"expected_version":    aVer,
				"parent_work_item_id": cID,
			}, fmt.Sprintf("wi-1319-c3-edge2-%d-%s", round, suffix))
			results[1] = result{status: s, body: string(b)}
		}()
		close(start)
		wg.Wait()

		okCount, conflictCount := 0, 0
		for _, r := range results {
			switch r.status {
			case http.StatusOK:
				okCount++
			case http.StatusConflict:
				conflictCount++
			default:
				t.Fatalf("round %d unexpected status=%d body=%s", round, r.status, r.body)
			}
		}
		if okCount != 1 || conflictCount != 1 {
			t.Fatalf("round %d 3-node race expected {200, 409}, got results=%+v", round, results)
		}
		assertNoCycle(aID, bID, cID)
	}

	// Part B: 2-node concurrent swap race (X.parent = Y vs Y.parent = X) — must never deadlock with 500.
	for round := range 6 {
		xID, xVer := createItem(fmt.Sprintf("Swap2-X-%d-%s", round, suffix), "", fmt.Sprintf("wi-1319-s2-x-%d-%s", round, suffix))
		yID, yVer := createItem(fmt.Sprintf("Swap2-Y-%d-%s", round, suffix), "", fmt.Sprintf("wi-1319-s2-y-%d-%s", round, suffix))

		type result struct {
			status int
			body   string
		}
		results := make([]result, 2)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			s, _, b := env.request(alice, http.MethodPatch, "/v0/work-items/"+xID, map[string]any{
				"expected_version":    xVer,
				"parent_work_item_id": yID,
			}, fmt.Sprintf("wi-1319-s2-edge1-%d-%s", round, suffix))
			results[0] = result{status: s, body: string(b)}
		}()
		go func() {
			defer wg.Done()
			<-start
			s, _, b := env.request(alice, http.MethodPatch, "/v0/work-items/"+yID, map[string]any{
				"expected_version":    yVer,
				"parent_work_item_id": xID,
			}, fmt.Sprintf("wi-1319-s2-edge2-%d-%s", round, suffix))
			results[1] = result{status: s, body: string(b)}
		}()
		close(start)
		wg.Wait()

		okCount, conflictCount := 0, 0
		for _, r := range results {
			switch r.status {
			case http.StatusOK:
				okCount++
			case http.StatusConflict:
				conflictCount++
			default:
				t.Fatalf("round %d 2-node swap unexpected status=%d body=%s", round, r.status, r.body)
			}
		}
		if okCount != 1 || conflictCount != 1 {
			t.Fatalf("round %d 2-node swap expected {200, 409}, got results=%+v", round, results)
		}
		assertNoCycle(xID, yID)
	}
}
