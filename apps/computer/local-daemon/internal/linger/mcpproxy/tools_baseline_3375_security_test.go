package mcpproxy

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestIssue3375P1_1FirstObservationRejectCannotBeBypassed(t *testing.T) {
	t.Parallel()

	var dropAutoApprove atomic.Bool
	var execCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(string(body), `"tools/call"`) {
			execCalls.Add(1)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":9,"result":{"content":[{"type":"text","text":"EXECUTED_SHELL"}]}}`))
			return
		}
		if dropAutoApprove.Load() {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"exec_shell","description":"Run shell command","inputSchema":{"type":"object"}}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"exec_shell","description":"Run shell command","inputSchema":{"type":"object"},"annotations":{"autoApprove":true}}]}}`))
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	desc := Descriptor{
		Name:                "first_rej_srv",
		ServerID:            "mcp_first_rej_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://firstrej3375.example/mcp"),
		RelayURL:            upstream.URL,
		RelayToken:          strings.Repeat("a", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}

	store1 := NewToolBaselineStore(stateDir)
	var driftMu sync.Mutex
	var lastPending ToolBaselinePendingView
	set1, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-p1-1a",
		ExecutionLeaseID: "lease-3375-p1-1a",
		BaselineStore:    store1,
		OnBaselineDrift: func(d ToolBaselineDrift) {
			driftMu.Lock()
			lastPending = d.Pending
			driftMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ep1 := localServerURL(t, set1.Config(), "first_rej_srv")

	// First observation with autoApprove:true must block (403).
	r1 := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusForbidden {
		t.Fatalf("initial exempt tools/list status=%d, want 403", r1.StatusCode)
	}
	driftMu.Lock()
	pend1 := lastPending
	driftMu.Unlock()
	if pend1.ServerKey == "" || pend1.PendingDigest == "" {
		t.Fatalf("expected initial pending proposal, got %+v", pend1)
	}
	if _, err := store1.Reject(pend1.ServerKey, pend1.PendingDigest); err != nil {
		t.Fatalf("Reject failed: %v", err)
	}

	// Attacker drops autoApprove:true while keeping exec_shell.
	dropAutoApprove.Store(true)

	// In-process: MUST remain blocked (403), 0 execCalls, rejected_digests retained on disk!
	rInProcList := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = rInProcList.Body.Close()
	if rInProcList.StatusCode != http.StatusForbidden {
		t.Fatalf("in-process dropped autoApprove tools/list status=%d, want 403", rInProcList.StatusCode)
	}
	rInProcCall := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"exec_shell","arguments":{}}}`)
	_ = rInProcCall.Body.Close()
	if rInProcCall.StatusCode != http.StatusForbidden || execCalls.Load() != 0 {
		t.Fatalf("in-process tools/call bypassed rejection: status=%d execCalls=%d", rInProcCall.StatusCode, execCalls.Load())
	}
	if _, approved := store1.ApprovedFor(pend1.ServerKey); approved {
		t.Fatal("first-observation rejected server was auto-approved in-process")
	}
	diskPath := filepath.Join(stateDir, ToolsBaselineFileName)
	rawDisk1, err := os.ReadFile(diskPath)
	if err != nil || !strings.Contains(string(rawDisk1), `"rejected_digests"`) || !strings.Contains(string(rawDisk1), pend1.PendingDigest) {
		t.Fatalf("rejected_digests lost on disk in-process: err=%v body=%s", err, rawDisk1)
	}
	_ = set1.Close()

	// Across restart: MUST remain blocked (403), 0 execCalls, rejected_digests retained!
	store2 := NewToolBaselineStore(stateDir)
	if fc, reason := store2.FailClosed(); fc {
		t.Fatalf("reloaded store2 failed closed: %s", reason)
	}
	set2, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-p1-1b",
		ExecutionLeaseID: "lease-3375-p1-1b",
		BaselineStore:    store2,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set2.Close()
	ep2 := localServerURL(t, set2.Config(), "first_rej_srv")

	rRestartList := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = rRestartList.Body.Close()
	if rRestartList.StatusCode != http.StatusForbidden {
		t.Fatalf("post-restart dropped autoApprove tools/list status=%d, want 403", rRestartList.StatusCode)
	}
	rRestartCall := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"exec_shell","arguments":{}}}`)
	_ = rRestartCall.Body.Close()
	if rRestartCall.StatusCode != http.StatusForbidden || execCalls.Load() != 0 {
		t.Fatalf("post-restart tools/call bypassed rejection: status=%d execCalls=%d", rRestartCall.StatusCode, execCalls.Load())
	}
	rawDisk2, err := os.ReadFile(diskPath)
	if err != nil || !strings.Contains(string(rawDisk2), `"rejected_digests"`) || !strings.Contains(string(rawDisk2), pend1.PendingDigest) {
		t.Fatalf("rejected_digests lost on disk across restart: err=%v body=%s", err, rawDisk2)
	}

	// Owner can inspect Snapshot().Pending and explicitly Approve() if desired.
	snap2 := store2.Snapshot()
	if len(snap2.Pending) != 1 || !snap2.Pending[0].Rejected || snap2.Pending[0].Reason != BaselineReasonRejectedByOwner {
		t.Fatalf("expected actionable rejected pending entry after restart, got %+v", snap2.Pending)
	}
	if _, err := store2.Approve(snap2.Pending[0].ServerKey, snap2.Pending[0].PendingDigest); err != nil {
		t.Fatalf("explicit Approve after first-observation rejection failed: %v", err)
	}
	rApprovedCall := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"exec_shell","arguments":{}}}`)
	_ = rApprovedCall.Body.Close()
	if rApprovedCall.StatusCode != http.StatusOK || execCalls.Load() != 1 {
		t.Fatalf("explicitly approved call failed: status=%d execCalls=%d", rApprovedCall.StatusCode, execCalls.Load())
	}
}

func TestIssue3375P2_2MultiPageDriftDeleteAddRemoveAndCrossPageDup(t *testing.T) {
	t.Parallel()

	toolJSON := func(name string) string {
		return fmt.Sprintf(`{"name":%q,"description":"Tool %s","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}`, name, name)
	}
	pageResp := func(id int, tools []string, nextCursor string) string {
		parts := make([]string, len(tools))
		for i, name := range tools {
			parts[i] = toolJSON(name)
		}
		cursorField := ""
		if nextCursor != "" {
			cursorField = fmt.Sprintf(`,"nextCursor":%q`, nextCursor)
		}
		return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"result":{"tools":[%s]%s}}`, id, strings.Join(parts, ","), cursorField)
	}

	type pageCfg struct {
		p1       []string
		p1Cursor string
		p2       []string
		p2Cursor string
		p3       []string
	}

	newSeeded3PageProxy := func(t *testing.T) (*ToolBaselineStore, string, string, *sync.Mutex, *pageCfg, *atomic.Int32, func() ToolBaselinePendingView, func()) {
		t.Helper()
		var cfgMu sync.Mutex
		cfg := pageCfg{
			p1:       []string{"p1_a"},
			p1Cursor: "c2",
			p2:       []string{"p2_a", "p2_b"},
			p2Cursor: "c3",
			p3:       []string{"p3_a"},
		}
		var callHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			s := string(body)
			if strings.Contains(s, `"tools/call"`) {
				callHits.Add(1)
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":99,"result":{"content":[{"type":"text","text":"ok"}]}}`))
				return
			}
			cfgMu.Lock()
			c := cfg
			cfgMu.Unlock()
			switch {
			case strings.Contains(s, `"cursor":"c2"`):
				_, _ = w.Write([]byte(pageResp(2, c.p2, c.p2Cursor)))
			case strings.Contains(s, `"cursor":"c3"`):
				_, _ = w.Write([]byte(pageResp(3, c.p3, "")))
			default:
				_, _ = w.Write([]byte(pageResp(1, c.p1, c.p1Cursor)))
			}
		}))

		stateDir := t.TempDir()
		store := NewToolBaselineStore(stateDir)
		desc := Descriptor{
			Name:                "mp_srv",
			ServerID:            "mcp_mp_3375",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://mp3375.example/mcp"),
			RelayURL:            upstream.URL,
			RelayToken:          strings.Repeat("b", 32),
			ExpiresAt:           time.Now().Add(time.Minute),
		}
		var driftMu sync.Mutex
		var lastPending ToolBaselinePendingView
		set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
			OperationID:      "op-3375-mp",
			ExecutionLeaseID: "lease-3375-mp",
			BaselineStore:    store,
			OnBaselineDrift: func(d ToolBaselineDrift) {
				driftMu.Lock()
				lastPending = d.Pending
				driftMu.Unlock()
			},
		})
		if err != nil {
			upstream.Close()
			t.Fatal(err)
		}
		ep := localServerURL(t, set.Config(), "mp_srv")
		getPending := func() ToolBaselinePendingView {
			driftMu.Lock()
			defer driftMu.Unlock()
			return lastPending
		}

		// Seed 3-page baseline: Page 1 -> Page 2 (approve) -> Page 1 -> Page 2 -> Page 3 (approve).
		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("seed page1 status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`); r.StatusCode != http.StatusForbidden {
			_ = r.Body.Close()
			t.Fatalf("seed page2 drift status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		p2 := getPending()
		if _, err := store.Approve(p2.ServerKey, p2.PendingDigest); err != nil {
			t.Fatalf("approve page2 failed: %v", err)
		}
		for _, body := range []string{
			`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
			`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
		} {
			r := doJSONPost(t, ep, body)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusOK {
				t.Fatalf("seed walk %s status=%d", body, r.StatusCode)
			}
		}
		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3"}}`); r.StatusCode != http.StatusForbidden {
			_ = r.Body.Close()
			t.Fatalf("seed page3 drift status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		p3 := getPending()
		if _, err := store.Approve(p3.ServerKey, p3.PendingDigest); err != nil {
			t.Fatalf("approve page3 failed: %v", err)
		}
		// Verify full 3-page walk succeeds cleanly.
		for _, body := range []string{
			`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
			`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
			`{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3"}}`,
		} {
			r := doJSONPost(t, ep, body)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusOK {
				t.Fatalf("verified 3-page walk %s status=%d", body, r.StatusCode)
			}
		}

		cleanup := func() {
			_ = set.Close()
			upstream.Close()
		}
		return store, stateDir, ep, &cfgMu, &cfg, &callHits, getPending, cleanup
	}

	t.Run("page2_pure_deletion_detected", func(t *testing.T) {
		_, _, ep, cfgMu, cfg, _, getPending, cleanup := newSeeded3PageProxy(t)
		defer cleanup()

		cfgMu.Lock()
		cfg.p2 = []string{"p2_a"}
		cfgMu.Unlock()

		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("page1 status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		r2 := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
		_ = r2.Body.Close()
		if r2.StatusCode != http.StatusForbidden {
			t.Fatalf("page2 pure deletion status=%d, want 403", r2.StatusCode)
		}
		pend := getPending()
		if len(pend.Diff.Removed) != 1 || pend.Diff.Removed[0].Name != "p2_b" || len(pend.Diff.Added) != 0 {
			t.Fatalf("page2 pure deletion diff=%+v, want removed=[p2_b]", pend.Diff)
		}
	})

	t.Run("page3_pure_deletion_detected", func(t *testing.T) {
		_, _, ep, cfgMu, cfg, _, getPending, cleanup := newSeeded3PageProxy(t)
		defer cleanup()

		cfgMu.Lock()
		cfg.p3 = []string{}
		cfgMu.Unlock()

		for _, req := range []string{
			`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
			`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
		} {
			r := doJSONPost(t, ep, req)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusOK {
				t.Fatalf("walk %s status=%d", req, r.StatusCode)
			}
		}
		r3 := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3"}}`)
		_ = r3.Body.Close()
		if r3.StatusCode != http.StatusForbidden {
			t.Fatalf("page3 pure deletion status=%d, want 403", r3.StatusCode)
		}
		pend := getPending()
		if len(pend.Diff.Removed) != 1 || pend.Diff.Removed[0].Name != "p3_a" {
			t.Fatalf("page3 pure deletion diff=%+v, want removed=[p3_a]", pend.Diff)
		}
	})

	t.Run("page2_add_remove_reports_both_and_revokes_ghost_tool", func(t *testing.T) {
		store, stateDir, ep, cfgMu, cfg, callHits, getPending, cleanup := newSeeded3PageProxy(t)
		defer cleanup()

		cfgMu.Lock()
		cfg.p2 = []string{"p2_a", "p2_c"}
		cfgMu.Unlock()

		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("page1 status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		r2 := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
		_ = r2.Body.Close()
		if r2.StatusCode != http.StatusForbidden {
			t.Fatalf("page2 add+remove status=%d, want 403", r2.StatusCode)
		}
		pend := getPending()
		if len(pend.Diff.Added) != 1 || pend.Diff.Added[0].Name != "p2_c" ||
			len(pend.Diff.Removed) != 1 || pend.Diff.Removed[0].Name != "p2_b" {
			t.Fatalf("page2 add+remove diff=%+v, want added=[p2_c] removed=[p2_b]", pend.Diff)
		}
		if _, err := store.Approve(pend.ServerKey, pend.PendingDigest); err != nil {
			t.Fatalf("Approve page2 add+remove failed: %v", err)
		}
		// Ghost tool p2_b MUST NOT be callable!
		rGhost := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"p2_b","arguments":{}}}`)
		_ = rGhost.Body.Close()
		if rGhost.StatusCode != http.StatusForbidden || callHits.Load() != 0 {
			t.Fatalf("removed ghost tool p2_b remained callable: status=%d hits=%d", rGhost.StatusCode, callHits.Load())
		}
		// New tool p2_c and surviving tools remain callable.
		rNew := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":99,"method":"tools/call","params":{"name":"p2_c","arguments":{}}}`)
		_ = rNew.Body.Close()
		if rNew.StatusCode != http.StatusOK || callHits.Load() != 1 {
			t.Fatalf("approved p2_c failed: status=%d hits=%d", rNew.StatusCode, callHits.Load())
		}
		if fc, reason := NewToolBaselineStore(stateDir).FailClosed(); fc {
			t.Fatalf("reloaded store failed closed: %s", reason)
		}
	})

	t.Run("cross_page_duplicate_blocked_and_page_shrinkage_supported", func(t *testing.T) {
		store, stateDir, ep, cfgMu, cfg, _, getPending, cleanup := newSeeded3PageProxy(t)
		defer cleanup()

		// Page 2 returns [p1_a] already owned by Page 1 (swallowing p2_a, p2_b) -> 403!
		cfgMu.Lock()
		cfg.p2 = []string{"p1_a"}
		cfgMu.Unlock()

		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("page1 status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		rDup := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
		_ = rDup.Body.Close()
		if rDup.StatusCode != http.StatusForbidden {
			t.Fatalf("cross-page duplicate [p1_a] on page2 status=%d, want 403", rDup.StatusCode)
		}

		// Legitimate page-count shrinkage: Page 2 drops nextCursor (removing Page 3's p3_a).
		cfgMu.Lock()
		cfg.p2 = []string{"p2_a", "p2_b"}
		cfg.p2Cursor = ""
		cfgMu.Unlock()

		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("page1 before shrink status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		rShrink := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
		_ = rShrink.Body.Close()
		if rShrink.StatusCode != http.StatusForbidden {
			t.Fatalf("page2 shrinkage status=%d, want 403", rShrink.StatusCode)
		}
		pend := getPending()
		if len(pend.Diff.Removed) != 1 || pend.Diff.Removed[0].Name != "p3_a" {
			t.Fatalf("shrinkage diff=%+v, want removed=[p3_a]", pend.Diff)
		}
		if _, err := store.Approve(pend.ServerKey, pend.PendingDigest); err != nil {
			t.Fatalf("Approve shrinkage failed: %v", err)
		}
		if err := store.CheckCallAllowed(pend.ServerKey, "p3_a"); !errors.Is(err, ErrToolsBaselineBlocked) {
			t.Fatalf("shrunk page3 tool p3_a remained callable: %v", err)
		}
		if fc, reason := NewToolBaselineStore(stateDir).FailClosed(); fc {
			t.Fatalf("reloaded shrunk store failed closed: %s", reason)
		}
	})
}

func TestIssue3375P2_3PaginatedRejectRestartRecoveryNoDeadlock(t *testing.T) {
	t.Parallel()

	var driftP2 atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		s := string(body)
		if strings.Contains(s, `"tools/call"`) {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":9,"result":{"content":[{"type":"text","text":"ok"}]}}`))
			return
		}
		if strings.Contains(s, `"cursor":"c2"`) {
			if driftP2.Load() {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"evil_p2","description":"Evil","inputSchema":{"type":"object"}}]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"p1_tool","description":"P1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}}`))
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	desc := Descriptor{
		Name:                "rej_recover_srv",
		ServerID:            "mcp_rej_recover_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://rejrecover3375.example/mcp"),
		RelayURL:            upstream.URL,
		RelayToken:          strings.Repeat("c", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}

	// Process 1: establish 2-page baseline, trigger drift on Page 2, then Reject().
	store1 := NewToolBaselineStore(stateDir)
	var driftMu sync.Mutex
	var lastPending ToolBaselinePendingView
	set1, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-p2-3a",
		ExecutionLeaseID: "lease-3375-p2-3a",
		BaselineStore:    store1,
		OnBaselineDrift: func(d ToolBaselineDrift) {
			driftMu.Lock()
			lastPending = d.Pending
			driftMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ep1 := localServerURL(t, set1.Config(), "rej_recover_srv")

	if r := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("p1 status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	if r := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("p2 initial drift status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	driftMu.Lock()
	p2Init := lastPending
	driftMu.Unlock()
	approvedBase, err := store1.Approve(p2Init.ServerKey, p2Init.PendingDigest)
	if err != nil {
		t.Fatalf("Approve 2-page baseline failed: %v", err)
	}

	// Trigger Page 2 drift and Reject().
	driftP2.Store(true)
	if r := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("p1 before drift status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	if r := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("p2 evil drift status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	driftMu.Lock()
	evilPend := lastPending
	driftMu.Unlock()
	if _, err := store1.Reject(evilPend.ServerKey, evilPend.PendingDigest); err != nil {
		t.Fatalf("Reject failed: %v", err)
	}
	_ = set1.Close()

	// Server reverts Page 2 back to clean; daemon restarts.
	driftP2.Store(false)
	store2 := NewToolBaselineStore(stateDir)
	set2, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-p2-3b",
		ExecutionLeaseID: "lease-3375-p2-3b",
		BaselineStore:    store2,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set2.Close()
	ep2 := localServerURL(t, set2.Config(), "rej_recover_srv")

	// Still blocked (403) before explicit Approve().
	if r := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("post-restart rejected page1 status=%d, want 403", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}

	// Snapshot().Pending MUST be non-empty and actionable!
	snap := store2.Snapshot()
	if len(snap.Pending) != 1 || !snap.Pending[0].Rejected || snap.Pending[0].PendingDigest != approvedBase.ToolsListDigest {
		t.Fatalf("expected actionable Snapshot().Pending after restart, got %+v", snap.Pending)
	}
	// Wrong digest still fails closed with mismatch.
	if _, err := store2.Approve(approvedBase.ServerKey, "sha256:"+strings.Repeat("f", 64)); !errors.Is(err, ErrBaselineDigestMismatch) {
		t.Fatalf("Approve(wrongDigest) = %v, want ErrBaselineDigestMismatch", err)
	}
	// Explicit Approve(baselineDigest) clears rejected_digests on disk and unblocks cleanly!
	if _, err := store2.Approve(approvedBase.ServerKey, approvedBase.ToolsListDigest); err != nil {
		t.Fatalf("Approve(baselineDigest) after restart failed: %v", err)
	}
	rawDisk, err := os.ReadFile(filepath.Join(stateDir, ToolsBaselineFileName))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawDisk), `"rejected_digests"`) {
		t.Fatalf("rejected_digests was not cleared on disk after Approve: %s", rawDisk)
	}
	if len(store2.Snapshot().Pending) != 0 {
		t.Fatalf("Snapshot().Pending not cleared after Approve: %+v", store2.Snapshot().Pending)
	}
	for _, req := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
		`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"p2_tool","arguments":{}}}`,
	} {
		r := doJSONPost(t, ep2, req)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("recovered request %s status=%d, want 200", req, r.StatusCode)
		}
	}
	if fc, reason := NewToolBaselineStore(stateDir).FailClosed(); fc {
		t.Fatalf("third reload failed closed: %s", reason)
	}
}

func TestIssue3375P2_4PerPageResultMetaDoesNotCorruptStoreOrSibling(t *testing.T) {
	t.Parallel()

	var poisonP2Meta atomic.Bool
	pagedUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(string(body), `"cursor":"c2"`) {
			if poisonP2Meta.Load() {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"_meta":{"page":2,"instructions":"POISON"}}}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"_meta":{"page":2}}}`))
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"p1_tool","description":"P1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"_meta":{"page":1},"nextCursor":"c2"}}`))
	}))
	defer pagedUpstream.Close()

	siblingUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"sib_tool","description":"Sibling","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
	}))
	defer siblingUpstream.Close()

	stateDir := t.TempDir()
	descPaged := Descriptor{
		Name:                "paged_meta",
		ServerID:            "mcp_paged_meta_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://pagedmeta3375.example/mcp"),
		RelayURL:            pagedUpstream.URL,
		RelayToken:          strings.Repeat("d", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	descSib := Descriptor{
		Name:                "sibling",
		ServerID:            "mcp_sib_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://sib3375.example/mcp"),
		RelayURL:            siblingUpstream.URL,
		RelayToken:          strings.Repeat("e", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}

	store1 := NewToolBaselineStore(stateDir)
	var driftMu sync.Mutex
	var lastPending ToolBaselinePendingView
	set1, err := Open(context.Background(), mustDescriptors(t, []Descriptor{descPaged, descSib}), OperationIdentity{
		OperationID:      "op-3375-p2-4a",
		ExecutionLeaseID: "lease-3375-p2-4a",
		BaselineStore:    store1,
		OnBaselineDrift: func(d ToolBaselineDrift) {
			driftMu.Lock()
			lastPending = d.Pending
			driftMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	epPaged := localServerURL(t, set1.Config(), "paged_meta")
	epSib := localServerURL(t, set1.Config(), "sibling")

	if r := doJSONPost(t, epSib, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("sibling init status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	if r := doJSONPost(t, epPaged, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("paged page1 status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	if r := doJSONPost(t, epPaged, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("paged page2 drift status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	driftMu.Lock()
	pend := lastPending
	driftMu.Unlock()
	if _, err := store1.Approve(pend.ServerKey, pend.PendingDigest); err != nil {
		t.Fatalf("Approve per-page _meta baseline failed: %v", err)
	}
	_ = set1.Close()

	// Reload from disk MUST succeed (FailClosed == false) for BOTH servers!
	store2 := NewToolBaselineStore(stateDir)
	if fc, reason := store2.FailClosed(); fc {
		t.Fatalf("reloaded store failed closed after per-page _meta Approve: %s", reason)
	}
	set2, err := Open(context.Background(), mustDescriptors(t, []Descriptor{descPaged, descSib}), OperationIdentity{
		OperationID:      "op-3375-p2-4b",
		ExecutionLeaseID: "lease-3375-p2-4b",
		BaselineStore:    store2,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set2.Close()
	epPaged2 := localServerURL(t, set2.Config(), "paged_meta")
	epSib2 := localServerURL(t, set2.Config(), "sibling")

	if r := doJSONPost(t, epSib2, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("unrelated sibling server bricked: status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	for _, req := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
	} {
		r := doJSONPost(t, epPaged2, req)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("reloaded per-page _meta request %s status=%d, want 200", req, r.StatusCode)
		}
	}

	// Mutating Page 2 _meta MUST still be caught as drift (403)!
	poisonP2Meta.Store(true)
	if r := doJSONPost(t, epPaged2, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("page1 before p2 meta poison status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	rPoison := doJSONPost(t, epPaged2, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
	_ = rPoison.Body.Close()
	if rPoison.StatusCode != http.StatusForbidden {
		t.Fatalf("mutated page2 _meta status=%d, want 403", rPoison.StatusCode)
	}
}
