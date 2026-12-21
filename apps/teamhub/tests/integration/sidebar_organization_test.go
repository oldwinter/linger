package integration_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSidebarOrganizationAPIAuthorizationNormalizationAndConcurrency(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newPersistentSessionEnv(t)
	alice := env.login("alice", alicePassword)
	bob := seedPeerHuman(t, env)

	// Seed a Human in another Tenant to verify strict cross-Tenant isolation.
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO accounts(id,email,password_hash) VALUES('account_carol_sidebar','carol-sidebar@example.com',$1)`,
		lowCostIntegrationPasswordHash("carol-sidebar@example.com", bobPassword)); err != nil {
		t.Fatalf("seed carol account: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES('actor_other_carol_sidebar','tenant_other_sidebar','human','carol','account_carol_sidebar')`); err != nil {
		t.Fatalf("seed carol actor: %v", err)
	}
	carol := env.login("carol-sidebar@example.com", bobPassword)

	acmePath := "/v0/tenants/" + acmeTenant + "/sidebar-organization"
	otherPath := "/v0/tenants/tenant_other_sidebar/sidebar-organization"

	// 1. Unauthenticated callers receive 401; cross-tenant callers receive 404.
	if status, _, _ := env.request(http.DefaultClient, http.MethodGet, acmePath, nil, ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET status = %d, want 401", status)
	}
	if status, _, _ := env.request(http.DefaultClient, http.MethodPut, acmePath, map[string]any{
		"organization": collaboration.DefaultSidebarOrganization(),
	}, ""); status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated PUT status = %d, want 401", status)
	}
	if status, _, _ := env.request(alice, http.MethodGet, otherPath, nil, ""); status != http.StatusNotFound {
		t.Fatalf("cross-tenant GET status = %d, want 404", status)
	}
	if status, _, _ := env.request(carol, http.MethodPut, acmePath, map[string]any{
		"organization": collaboration.DefaultSidebarOrganization(),
	}, ""); status != http.StatusNotFound {
		t.Fatalf("cross-tenant PUT status = %d, want 404", status)
	}

	// 2. Uninitialized GET returns canonical empty default with updated_at omitted/null.
	status, headers, body := env.request(alice, http.MethodGet, acmePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("initial GET status = %d %s", status, body)
	}
	if got := headers.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	var initialState httpapi.RoomSidebarOrganizationState
	if err := json.Unmarshal(body, &initialState); err != nil {
		t.Fatalf("unmarshal initial GET: %v (%s)", err, body)
	}
	if initialState.UpdatedAt != nil {
		t.Fatalf("expected uninitialized updated_at to be nil, got %v", *initialState.UpdatedAt)
	}
	if initialState.Organization.SortMode != httpapi.RoomSidebarSortModeDefault ||
		len(initialState.Organization.PinnedOrder) != 0 ||
		len(initialState.Organization.ManualOrder) != 0 ||
		len(initialState.Organization.CustomSections) != 0 ||
		len(initialState.Organization.CollapsedSections) != 0 {
		t.Fatalf("unexpected initial organization: %+v", initialState.Organization)
	}

	// 3. PUT normalizes deduplication, cross-section exclusivity, collapsed true-only, and caps.
	manyManual := make([]string, 0, collaboration.MaxSidebarOrderItems+10)
	for i := range collaboration.MaxSidebarOrderItems + 10 {
		manyManual = append(manyManual, fmt.Sprintf("room_m_%04d", i))
	}
	putPayload := map[string]any{
		"organization": map[string]any{
			"sort_mode":    "manual",
			"pinned_order": []string{"room_p2", "room_p1", "room_p2", "   "},
			"manual_order": manyManual,
			"custom_sections": []map[string]any{
				{
					"id":       " sec_core ",
					"name":     "  Core Projects  ",
					"room_ids": []string{"room_a", "room_b", "room_a"},
				},
				{
					"id":       "sec_ops",
					"name":     "Daily Ops",
					"room_ids": []string{"room_b", "room_c"},
				},
			},
			"collapsed_sections": map[string]any{
				"custom:sec_core": true,
				"agents":          false,
				"groups":          true,
			},
		},
	}
	status, headers, body = env.request(alice, http.MethodPut, acmePath, putPayload, "")
	if status != http.StatusOK {
		t.Fatalf("PUT status = %d %s", status, body)
	}
	if got := headers.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("PUT Cache-Control = %q, want no-store", got)
	}
	var saved httpapi.RoomSidebarOrganizationState
	if err := json.Unmarshal(body, &saved); err != nil {
		t.Fatalf("unmarshal PUT response: %v (%s)", err, body)
	}
	if saved.UpdatedAt == nil {
		t.Fatal("expected updated_at after PUT")
	}
	if saved.Organization.SortMode != httpapi.RoomSidebarSortModeManual {
		t.Fatalf("sort_mode = %q, want manual", saved.Organization.SortMode)
	}
	if !slices.Equal(saved.Organization.PinnedOrder, []string{"room_p2", "room_p1"}) {
		t.Fatalf("pinned_order = %v", saved.Organization.PinnedOrder)
	}
	if len(saved.Organization.ManualOrder) != collaboration.MaxSidebarOrderItems {
		t.Fatalf("manual_order len = %d, want %d", len(saved.Organization.ManualOrder), collaboration.MaxSidebarOrderItems)
	}
	if len(saved.Organization.CustomSections) != 2 ||
		saved.Organization.CustomSections[0].Id != "sec_core" ||
		saved.Organization.CustomSections[0].Name != "Core Projects" ||
		!slices.Equal(saved.Organization.CustomSections[0].RoomIds, []string{"room_a", "room_b"}) ||
		!slices.Equal(saved.Organization.CustomSections[1].RoomIds, []string{"room_c"}) {
		t.Fatalf("unexpected normalized custom_sections: %+v", saved.Organization.CustomSections)
	}
	if len(saved.Organization.CollapsedSections) != 2 ||
		!saved.Organization.CollapsedSections["custom:sec_core"] ||
		!saved.Organization.CollapsedSections["groups"] {
		t.Fatalf("unexpected normalized collapsed_sections: %+v", saved.Organization.CollapsedSections)
	}

	// 4. Subsequent GET returns exact persisted snapshot, while peer account Bob remains isolated.
	status, _, body = env.request(alice, http.MethodGet, acmePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET after PUT status = %d %s", status, body)
	}
	var fetched httpapi.RoomSidebarOrganizationState
	if err := json.Unmarshal(body, &fetched); err != nil {
		t.Fatalf("unmarshal GET after PUT: %v", err)
	}
	if fetched.UpdatedAt == nil || !fetched.UpdatedAt.Equal(*saved.UpdatedAt) {
		t.Fatalf("fetched updated_at = %v, want %v", fetched.UpdatedAt, saved.UpdatedAt)
	}
	if !slices.Equal(fetched.Organization.PinnedOrder, saved.Organization.PinnedOrder) {
		t.Fatalf("fetched pinned_order = %v, want %v", fetched.Organization.PinnedOrder, saved.Organization.PinnedOrder)
	}

	status, _, body = env.request(bob, http.MethodGet, acmePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("bob GET status = %d %s", status, body)
	}
	var bobState httpapi.RoomSidebarOrganizationState
	if err := json.Unmarshal(body, &bobState); err != nil {
		t.Fatalf("unmarshal bob GET: %v", err)
	}
	if bobState.UpdatedAt != nil || bobState.Organization.SortMode != httpapi.RoomSidebarSortModeDefault || len(bobState.Organization.CustomSections) != 0 {
		t.Fatalf("bob should not see alice's organization: %+v", bobState)
	}

	// 5. Invalid payloads are rejected fail-closed.
	tooManySections := make([]map[string]any, 0, collaboration.MaxSidebarCustomSections+1)
	for i := range collaboration.MaxSidebarCustomSections + 1 {
		tooManySections = append(tooManySections, map[string]any{
			"id":       fmt.Sprintf("sec_%d", i),
			"name":     fmt.Sprintf("Group %d", i),
			"room_ids": []string{},
		})
	}
	invalidPayloads := map[string]any{
		"missing organization": map[string]any{},
		"unknown root field": map[string]any{
			"organization": collaboration.DefaultSidebarOrganization(),
			"extra":        true,
		},
		"invalid sort mode": map[string]any{
			"organization": map[string]any{
				"sort_mode":          "alphabetical",
				"pinned_order":       []string{},
				"manual_order":       []string{},
				"custom_sections":    []any{},
				"collapsed_sections": map[string]any{},
			},
		},
		"empty section name": map[string]any{
			"organization": map[string]any{
				"sort_mode":    "default",
				"pinned_order": []string{},
				"manual_order": []string{},
				"custom_sections": []map[string]any{
					{"id": "sec_1", "name": "   ", "room_ids": []string{}},
				},
				"collapsed_sections": map[string]any{},
			},
		},
		"overlong section name": map[string]any{
			"organization": map[string]any{
				"sort_mode":    "default",
				"pinned_order": []string{},
				"manual_order": []string{},
				"custom_sections": []map[string]any{
					{"id": "sec_1", "name": strings.Repeat("x", collaboration.MaxSidebarCustomSectionNameRunes+1), "room_ids": []string{}},
				},
				"collapsed_sections": map[string]any{},
			},
		},
		"too many sections": map[string]any{
			"organization": map[string]any{
				"sort_mode":          "default",
				"pinned_order":       []string{},
				"manual_order":       []string{},
				"custom_sections":    tooManySections,
				"collapsed_sections": map[string]any{},
			},
		},
	}
	for name, payload := range invalidPayloads {
		if code, _, respBody := env.request(alice, http.MethodPut, acmePath, payload, ""); code != http.StatusBadRequest {
			t.Fatalf("invalid case %q: status = %d, want 400 (%s)", name, code, respBody)
		}
	}

	// Body larger than 64 KiB is rejected with 413 PAYLOAD_TOO_LARGE.
	oversized := bytes.NewBufferString(`{"organization":{"sort_mode":"default","pinned_order":["`)
	oversized.WriteString(strings.Repeat("a", collaboration.MaxSidebarOrganizationBodyBytes+1024))
	oversized.WriteString(`"],"manual_order":[],"custom_sections":[],"collapsed_sections":{}}}`)
	req, err := http.NewRequest(http.MethodPut, env.server.URL+acmePath, oversized)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := alice.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized PUT status = %d, want 413", resp.StatusCode)
	}

	// 6. Concurrent PUT writes race-check cleanly and leave a valid persisted row.
	const writers = 8
	var wg sync.WaitGroup
	errCh := make(chan error, writers)
	for i := range writers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload, marshalErr := json.Marshal(map[string]any{
				"organization": map[string]any{
					"sort_mode":          "running-first",
					"pinned_order":       []string{fmt.Sprintf("room_concurrent_%d", idx)},
					"manual_order":       []string{},
					"custom_sections":    []any{},
					"collapsed_sections": map[string]bool{"pinned": true},
				},
			})
			if marshalErr != nil {
				errCh <- marshalErr
				return
			}
			r, reqErr := http.NewRequest(http.MethodPut, env.server.URL+acmePath, bytes.NewReader(payload))
			if reqErr != nil {
				errCh <- reqErr
				return
			}
			r.Header.Set("Content-Type", "application/json")
			res, doErr := alice.Do(r)
			if doErr != nil {
				errCh <- doErr
				return
			}
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK {
				errCh <- fmt.Errorf("writer %d status = %d", idx, res.StatusCode)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for writeErr := range errCh {
		t.Fatal(writeErr)
	}

	status, _, body = env.request(alice, http.MethodGet, acmePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET after concurrent PUTs status = %d %s", status, body)
	}
	var finalState httpapi.RoomSidebarOrganizationState
	if err := json.Unmarshal(body, &finalState); err != nil {
		t.Fatalf("unmarshal final state: %v", err)
	}
	if finalState.UpdatedAt == nil || finalState.Organization.SortMode != httpapi.RoomSidebarSortModeRunningFirst || len(finalState.Organization.PinnedOrder) != 1 {
		t.Fatalf("unexpected final state after concurrent writes: %+v", finalState)
	}
}
