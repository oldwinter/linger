package mcpproxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestIssue3356P2_3CursorPaginationProvenance(t *testing.T) {
	t.Parallel()

	relayTokenA := strings.Repeat("a", 32)
	relayTokenB := strings.Repeat("b", 32)

	var versionA atomic.Int32
	var upstreamHitsA atomic.Int32
	var bearerHitsA atomic.Int32
	upstreamA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHitsA.Add(1)
		if r.Header.Get("Authorization") == "Bearer "+relayTokenA {
			bearerHitsA.Add(1)
		}
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		s := string(body)
		if versionA.Load() == 0 {
			switch {
			case strings.Contains(s, `"cursor":"c2_from_A"`):
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c3_from_A"}}`))
			case strings.Contains(s, `"cursor":"c3_from_A"`):
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"p3_tool","description":"P3","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
			default:
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"p1_tool","description":"P1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2_from_A"}}`))
			}
			return
		}
		// Version 2: new cursor token c2_v2.
		switch {
		case strings.Contains(s, `"cursor":"c2_v2"`):
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c3_v2"}}`))
		case strings.Contains(s, `"cursor":"c3_v2"`):
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"p3_tool","description":"P3","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
		default:
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"p1_tool","description":"P1 v2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2_v2"}}`))
		}
	}))
	defer upstreamA.Close()

	var upstreamHitsB atomic.Int32
	var bearerHitsB atomic.Int32
	upstreamB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHitsB.Add(1)
		if r.Header.Get("Authorization") == "Bearer "+relayTokenB {
			bearerHitsB.Add(1)
		}
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(string(body), `"cursor"`) {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":9,"result":{"tools":[{"name":"tool_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"tool_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"tool_b","description":"B","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
	}))
	defer upstreamB.Close()

	stateDir := t.TempDir()
	store := NewToolBaselineStore(stateDir)
	descA := Descriptor{
		Name:                "srv_a",
		ServerID:            "mcp_srv_a_3356",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://srva3356.example/mcp"),
		RelayURL:            upstreamA.URL,
		RelayToken:          relayTokenA,
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	descB := Descriptor{
		Name:                "srv_b",
		ServerID:            "mcp_srv_b_3356",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://srvb3356.example/mcp"),
		RelayURL:            upstreamB.URL,
		RelayToken:          relayTokenB,
		ExpiresAt:           time.Now().Add(time.Minute),
	}

	var driftMu sync.Mutex
	var lastPending ToolBaselinePendingView
	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{descA, descB}), OperationIdentity{
		OperationID:      "op-3356-cursor-1",
		ExecutionLeaseID: "lease-3356-cursor-1",
		BaselineStore:    store,
		OnBaselineDrift: func(d ToolBaselineDrift) {
			driftMu.Lock()
			lastPending = d.Pending
			driftMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	epA := localServerURL(t, set.Config(), "srv_a")
	epB := localServerURL(t, set.Config(), "srv_b")

	// Establish baseline for non-paginated Server B and paginated Server A (3 pages).
	if resp := doJSONPost(t, epB, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		t.Fatalf("server B init status=%d, want 200", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}

	// Legitimate 3-page pagination bootstrap on Server A: Page 1 -> c2 -> Page 2 (approve) -> Page 1 -> Page 2 -> c3 -> Page 3 (approve).
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		t.Fatalf("server A page1 status=%d, want 200", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2_from_A"}}`); resp.StatusCode != http.StatusForbidden {
		_ = resp.Body.Close()
		t.Fatalf("server A page2 initial drift status=%d, want 403", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	driftMu.Lock()
	p2Pending := lastPending
	driftMu.Unlock()
	if _, err := store.Approve(p2Pending.ServerKey, p2Pending.PendingDigest); err != nil {
		t.Fatalf("approve page2 failed: %v", err)
	}
	// Re-run Page 1 -> Page 2 (issues c3_from_A) -> Page 3 (drifts -> approve).
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		t.Fatalf("server A page1 after p2 approval status=%d, want 200", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2_from_A"}}`); resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		t.Fatalf("server A page2 after approval status=%d, want 200", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3_from_A"}}`); resp.StatusCode != http.StatusForbidden {
		_ = resp.Body.Close()
		t.Fatalf("server A page3 initial drift status=%d, want 403", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	driftMu.Lock()
	p3Pending := lastPending
	driftMu.Unlock()
	if _, err := store.Approve(p3Pending.ServerKey, p3Pending.PendingDigest); err != nil {
		t.Fatalf("approve page3 failed: %v", err)
	}
	// Complete verified 3-page flow succeeds 100%.
	for _, reqBody := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2_from_A"}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3_from_A"}}`,
	} {
		resp := doJSONPost(t, epA, reqBody)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("verified 3-page request %s status=%d, want 200", reqBody, resp.StatusCode)
		}
	}

	// Probe 1 & 2: forged cursor AND cross-server cursor from Server A sent to
	// non-paginated Server B MUST be blocked with 0 upstream calls & 0 RelayToken!
	beforeB := upstreamHitsB.Load()
	beforeBearerB := bearerHitsB.Load()
	for _, cursor := range []string{"forged-cursor", "c2_from_A", "c3_from_A"} {
		resp := doJSONPost(t, epB, fmt.Sprintf(`{"jsonrpc":"2.0","id":9,"method":"tools/list","params":{"cursor":%q}}`, cursor))
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || upstreamHitsB.Load() != beforeB || bearerHitsB.Load() != beforeBearerB {
			t.Fatalf("server B cursor=%q bypassed: status=%d upstreamDelta=%d bearerDelta=%d",
				cursor, resp.StatusCode, upstreamHitsB.Load()-beforeB, bearerHitsB.Load()-beforeBearerB)
		}
	}

	// Probe 3: stale cursor after baseline mutation + approval on Server A MUST
	// be blocked with 0 upstream calls & 0 RelayToken!
	versionA.Store(1)
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); resp.StatusCode != http.StatusForbidden {
		_ = resp.Body.Close()
		t.Fatalf("v2 drift status=%d, want 403", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	driftMu.Lock()
	v2Pending := lastPending
	driftMu.Unlock()
	if _, err := store.Approve(v2Pending.ServerKey, v2Pending.PendingDigest); err != nil {
		t.Fatalf("approve v2 failed: %v", err)
	}
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		t.Fatalf("v2 page1 status=%d, want 200", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	beforeA := upstreamHitsA.Load()
	beforeBearerA := bearerHitsA.Load()
	for _, stale := range []string{"c2_from_A", "c3_from_A", "forged-cursor"} {
		resp := doJSONPost(t, epA, fmt.Sprintf(`{"jsonrpc":"2.0","id":9,"method":"tools/list","params":{"cursor":%q}}`, stale))
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || upstreamHitsA.Load() != beforeA || bearerHitsA.Load() != beforeBearerA {
			t.Fatalf("server A stale cursor=%q bypassed: status=%d upstreamDelta=%d bearerDelta=%d",
				stale, resp.StatusCode, upstreamHitsA.Load()-beforeA, bearerHitsA.Load()-beforeBearerA)
		}
	}
	// Fresh v2 cursor c2_v2 still works!
	if resp := doJSONPost(t, epA, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2_v2"}}`); resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		t.Fatalf("v2 fresh cursor c2_v2 status=%d, want 200", resp.StatusCode)
	} else {
		_ = resp.Body.Close()
	}
	_ = set.Close()

	// Probe 4: after daemon restart (reloaded store before running Page 1),
	// pre-restart cursor MUST be blocked with 0 upstream calls & 0 RelayToken!
	storeReloaded := NewToolBaselineStore(stateDir)
	set2, err := Open(context.Background(), mustDescriptors(t, []Descriptor{descA, descB}), OperationIdentity{
		OperationID:      "op-3356-cursor-2",
		ExecutionLeaseID: "lease-3356-cursor-2",
		BaselineStore:    storeReloaded,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set2.Close()
	epA2 := localServerURL(t, set2.Config(), "srv_a")
	epB2 := localServerURL(t, set2.Config(), "srv_b")

	beforeAReload := upstreamHitsA.Load()
	beforeBReload := upstreamHitsB.Load()
	rRestartA := doJSONPost(t, epA2, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2_v2"}}`)
	_ = rRestartA.Body.Close()
	if rRestartA.StatusCode != http.StatusForbidden || upstreamHitsA.Load() != beforeAReload {
		t.Fatalf("post-restart pre-Page1 cursor on A bypassed: status=%d delta=%d", rRestartA.StatusCode, upstreamHitsA.Load()-beforeAReload)
	}
	rRestartB := doJSONPost(t, epB2, `{"jsonrpc":"2.0","id":9,"method":"tools/list","params":{"cursor":"forged-cursor"}}`)
	_ = rRestartB.Body.Close()
	if rRestartB.StatusCode != http.StatusForbidden || upstreamHitsB.Load() != beforeBReload {
		t.Fatalf("post-restart forged cursor on B bypassed: status=%d delta=%d", rRestartB.StatusCode, upstreamHitsB.Load()-beforeBReload)
	}

	// Verify bounded issued-cursor set evicts oldest cursors once capacity is exceeded.
	sBound := NewToolBaselineStore(t.TempDir())
	ident := ToolBaselineServerIdentity{
		ServerID:            "mcp_bound",
		DisplayName:         "Bound",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://bound.example/mcp"),
		OwnerConfigured:     true,
	}
	for i := range maxIssuedCursorsPerServer + 5 {
		snap := mustParseToolsSnapshot(t, fmt.Sprintf(`{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c%d"}`, i))
		if eval := sBound.EvaluateToolsList(ident, snap); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("eval %d failed: %+v", i, eval)
		}
	}
	if err := sBound.CheckCursorAllowed(ident.ServerKey(), "c0"); !errors.Is(err, ErrToolsBaselineBlocked) {
		t.Fatalf("evicted cursor c0 was still allowed: %v", err)
	}
	newest := fmt.Sprintf("c%d", maxIssuedCursorsPerServer+4)
	if err := sBound.CheckCursorAllowed(ident.ServerKey(), newest); err != nil {
		t.Fatalf("newest cursor %s failed: %v", newest, err)
	}
}

func TestIssue3356P2_4PaginatedPage1DriftStateMachine(t *testing.T) {
	t.Parallel()

	p1Initial := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"p1_b","description":"B","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}`)
	p2Snap := mustParseToolsSnapshot(t, `{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c3"}`)
	p3Snap := mustParseToolsSnapshot(t, `{"tools":[{"name":"p3_tool","description":"P3","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}`)
	p1AddRemove := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"p1_c","description":"C","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}`)
	p1PureRemove := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}`)

	seed3PageBaseline := func(t *testing.T, dir string, ident ToolBaselineServerIdentity) *ToolBaselineStore {
		t.Helper()
		s := NewToolBaselineStore(dir)
		key := ident.ServerKey()
		if eval := s.EvaluateToolsList(ident, p1Initial); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("p1 seed failed: %+v", eval)
		}
		d2 := s.EvaluateCursorPage(ident, p2Snap)
		if _, err := s.Approve(key, d2.Pending.PendingDigest); err != nil {
			t.Fatalf("approve p2 failed: %v", err)
		}
		if eval := s.EvaluateToolsList(ident, p1Initial); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("re-verify p1 failed: %+v", eval)
		}
		d3 := s.EvaluateCursorPage(ident, p3Snap)
		if _, err := s.Approve(key, d3.Pending.PendingDigest); err != nil {
			t.Fatalf("approve p3 failed: %v", err)
		}
		if eval := s.EvaluateToolsList(ident, p1Initial); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("re-verify p1 after p3 failed: %+v", eval)
		}
		return s
	}

	t.Run("simultaneous_add_and_remove_on_page1_reports_both_and_revokes_removed_tool", func(t *testing.T) {
		dir := t.TempDir()
		ident := ToolBaselineServerIdentity{
			ServerID:            "mcp_p1_addrem",
			DisplayName:         "P1 AddRem",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://p1addrem.example/mcp"),
			OwnerConfigured:     true,
		}
		key := ident.ServerKey()
		s := seed3PageBaseline(t, dir, ident)

		eval := s.EvaluateToolsList(ident, p1AddRemove)
		if eval.Decision != BaselineDecisionBlocked || eval.Pending == nil {
			t.Fatalf("add+remove on page1 must block, got %+v", eval)
		}
		if len(eval.Pending.Diff.Added) != 1 || eval.Pending.Diff.Added[0].Name != "p1_c" ||
			len(eval.Pending.Diff.Removed) != 1 || eval.Pending.Diff.Removed[0].Name != "p1_b" ||
			len(eval.Pending.Diff.Modified) != 0 {
			t.Fatalf("unexpected add+remove diff: %+v", eval.Pending.Diff)
		}
		approved, err := s.Approve(key, eval.Pending.PendingDigest)
		if err != nil {
			t.Fatalf("Approve add+remove failed: %v", err)
		}
		if approved.ToolCount != 4 || !slices.Equal(approved.Page1ToolNames, []string{"p1_a", "p1_c"}) {
			t.Fatalf("unexpected approved entry after add+remove: %+v", approved)
		}
		if err := s.CheckCallAllowed(key, "p1_b"); !errors.Is(err, ErrToolsBaselineBlocked) {
			t.Fatalf("removed p1_b remained callable: %v", err)
		}
		for _, allowed := range []string{"p1_a", "p1_c", "p2_tool", "p3_tool"} {
			if err := s.CheckCallAllowed(key, allowed); err != nil {
				t.Fatalf("expected %s to remain allowed, got %v", allowed, err)
			}
		}
		reloaded := NewToolBaselineStore(dir)
		if fc, reason := reloaded.FailClosed(); fc {
			t.Fatalf("reloaded store failed closed: %s", reason)
		}
		if evalR := reloaded.EvaluateToolsList(ident, p1AddRemove); evalR.Decision != BaselineDecisionAllowed {
			t.Fatalf("reloaded page1 after add+remove failed: %+v", evalR)
		}
	})

	t.Run("pure_removal_on_page1_preserves_approved_page2_and_page3_tools", func(t *testing.T) {
		dir := t.TempDir()
		ident := ToolBaselineServerIdentity{
			ServerID:            "mcp_p1_rem",
			DisplayName:         "P1 Rem",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://p1rem.example/mcp"),
			OwnerConfigured:     true,
		}
		key := ident.ServerKey()
		s := seed3PageBaseline(t, dir, ident)

		eval := s.EvaluateToolsList(ident, p1PureRemove)
		if eval.Decision != BaselineDecisionBlocked || eval.Pending == nil {
			t.Fatalf("pure removal on page1 must block, got %+v", eval)
		}
		if len(eval.Pending.Diff.Added) != 0 || len(eval.Pending.Diff.Modified) != 0 ||
			len(eval.Pending.Diff.Removed) != 1 || eval.Pending.Diff.Removed[0].Name != "p1_b" {
			t.Fatalf("pure page1 removal should ONLY report p1_b removed, got %+v", eval.Pending.Diff)
		}
		approved, err := s.Approve(key, eval.Pending.PendingDigest)
		if err != nil {
			t.Fatalf("Approve pure removal failed: %v", err)
		}
		if approved.ToolCount != 3 || !slices.Equal(approved.Page1ToolNames, []string{"p1_a"}) {
			t.Fatalf("unexpected approved entry after pure removal: %+v", approved)
		}
		if err := s.CheckCallAllowed(key, "p1_b"); !errors.Is(err, ErrToolsBaselineBlocked) {
			t.Fatalf("removed p1_b remained callable: %v", err)
		}
		for _, allowed := range []string{"p1_a", "p2_tool", "p3_tool"} {
			if err := s.CheckCallAllowed(key, allowed); err != nil {
				t.Fatalf("expected %s to remain allowed, got %v", allowed, err)
			}
		}
		reloaded := NewToolBaselineStore(dir)
		if fc, reason := reloaded.FailClosed(); fc {
			t.Fatalf("reloaded store failed closed: %s", reason)
		}
		if evalR := reloaded.EvaluateToolsList(ident, p1PureRemove); evalR.Decision != BaselineDecisionAllowed {
			t.Fatalf("reloaded page1 after pure removal failed: %+v", evalR)
		}
		if evalP2 := reloaded.EvaluateCursorPage(ident, p2Snap); evalP2.Decision != BaselineDecisionAllowed {
			t.Fatalf("reloaded page2 failed: %+v", evalP2)
		}
		if evalP3 := reloaded.EvaluateCursorPage(ident, p3Snap); evalP3.Decision != BaselineDecisionAllowed {
			t.Fatalf("reloaded page3 failed: %+v", evalP3)
		}
	})

	t.Run("legacy_persisted_baseline_without_page1_tool_names_loads_and_tamper_fails_closed", func(t *testing.T) {
		dir := t.TempDir()
		ident := ToolBaselineServerIdentity{
			ServerID:            "mcp_p1_legacy",
			DisplayName:         "P1 Legacy",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://p1legacy.example/mcp"),
			OwnerConfigured:     true,
		}
		key := ident.ServerKey()
		_ = seed3PageBaseline(t, dir, ident)

		path := filepath.Join(dir, ToolsBaselineFileName)
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		servers := doc["servers"].(map[string]any)
		entry := servers[key].(map[string]any)
		delete(entry, "page1_tool_names")
		legacyBytes, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, legacyBytes, 0o600); err != nil {
			t.Fatal(err)
		}

		legacyStore := NewToolBaselineStore(dir)
		if fc, reason := legacyStore.FailClosed(); fc {
			t.Fatalf("legacy baseline without page1_tool_names failed closed: %s", reason)
		}
		if eval := legacyStore.EvaluateToolsList(ident, p1Initial); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("legacy exact page1 blocked: %+v", eval)
		}
		if eval := legacyStore.EvaluateToolsList(ident, p1PureRemove); eval.Decision != BaselineDecisionBlocked {
			t.Fatalf("legacy reduced page1 was not blocked: %+v", eval)
		}

		// Tampering page1_tool_names on disk so digest mismatches page1_digest must fail closed.
		entry["page1_tool_names"] = []string{"p1_a"}
		tamperedBytes, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, tamperedBytes, 0o600); err != nil {
			t.Fatal(err)
		}
		if fc, _ := NewToolBaselineStore(dir).FailClosed(); !fc {
			t.Fatal("tampered page1_tool_names did not fail closed")
		}
	})
}
