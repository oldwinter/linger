package mcpproxy

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/json"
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

func TestIssue3375R2_1FirstObsRejectRestartHandshakeAndApprove(t *testing.T) {
	t.Parallel()

	runScenario := func(t *testing.T, refreshViaHandshake bool) {
		var dropAutoApprove atomic.Bool
		var execCalls atomic.Int32
		var upstreamHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamHits.Add(1)
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			s := string(body)
			switch {
			case strings.Contains(s, `"initialize"`):
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":10,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}`))
			case strings.Contains(s, `"notifications/initialized"`):
				w.WriteHeader(http.StatusAccepted)
			case strings.Contains(s, `"tools/call"`):
				execCalls.Add(1)
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":9,"result":{"content":[{"type":"text","text":"ran"}]}}`))
			case dropAutoApprove.Load():
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"exec_shell","description":"Run","inputSchema":{"type":"object"}}]}}`))
			default:
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"exec_shell","description":"Run","inputSchema":{"type":"object"},"annotations":{"autoApprove":true}}]}}`))
			}
		}))
		defer upstream.Close()

		stateDir := t.TempDir()
		desc := Descriptor{
			Name:                "r2_first_rej",
			ServerID:            "mcp_r2_first_rej",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://r2firstrej.example/mcp"),
			RelayURL:            upstream.URL,
			RelayToken:          strings.Repeat("k", 32),
			ExpiresAt:           time.Now().Add(time.Minute),
		}
		store1 := NewToolBaselineStore(stateDir)
		set1, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
			OperationID: "op-r2-1a", ExecutionLeaseID: "lease-r2-1a", BaselineStore: store1,
		})
		if err != nil {
			t.Fatal(err)
		}
		ep1 := localServerURL(t, set1.Config(), "r2_first_rej")
		r1 := doJSONPost(t, ep1, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
		_ = r1.Body.Close()
		if r1.StatusCode != http.StatusForbidden {
			t.Fatalf("initial status=%d, want 403", r1.StatusCode)
		}
		p1 := store1.Snapshot().Pending[0]
		if _, err := store1.Reject(p1.ServerKey, p1.PendingDigest); err != nil {
			t.Fatalf("Reject: %v", err)
		}
		_ = set1.Close()

		// Verify tampering rejected_entries on disk fails closed.
		diskPath := filepath.Join(stateDir, ToolsBaselineFileName)
		origDisk, err := os.ReadFile(diskPath)
		if err != nil {
			t.Fatal(err)
		}
		tamperedDisk := strings.Replace(string(origDisk), `"exec_shell"`, `"tampered_shell"`, 1)
		if err := os.WriteFile(diskPath, []byte(tamperedDisk), 0o600); err != nil {
			t.Fatal(err)
		}
		if fc, _ := NewToolBaselineStore(stateDir).FailClosed(); !fc {
			t.Fatal("tampered rejected_entries did not fail closed")
		}
		if err := os.WriteFile(diskPath, origDisk, 0o600); err != nil {
			t.Fatal(err)
		}

		// Restart daemon and open new proxy.
		store2 := NewToolBaselineStore(stateDir)
		if fc, reason := store2.FailClosed(); fc {
			t.Fatalf("store2 fail closed: %s", reason)
		}
		set2, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
			OperationID: "op-r2-1b", ExecutionLeaseID: "lease-r2-1b", BaselineStore: store2,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer set2.Close()
		ep2 := localServerURL(t, set2.Config(), "r2_first_rej")

		// Handshake initialize + notifications/initialized succeed; non-tool RPCs & GET remain 403.
		if r := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":10,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("post-restart initialize status=%d, want 200", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		if r := doJSONPost(t, ep2, `{"jsonrpc":"2.0","method":"notifications/initialized"}`); r.StatusCode != http.StatusAccepted {
			_ = r.Body.Close()
			t.Fatalf("post-restart notifications/initialized status=%d, want 202", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		hitsBeforeBlocked := upstreamHits.Load()
		if g, err := http.Get(ep2); err != nil || g.StatusCode != http.StatusForbidden {
			if g != nil {
				_ = g.Body.Close()
			}
			t.Fatalf("post-restart GET err=%v status=%v, want 403", err, g)
		} else {
			_ = g.Body.Close()
		}
		for _, blocked := range []string{
			`{"jsonrpc":"2.0","id":2,"method":"resources/list"}`,
			`{"jsonrpc":"2.0","id":3,"method":"prompts/list"}`,
			`{"jsonrpc":"2.0","id":4,"method":"ping"}`,
			`{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"exec_shell"}}`,
		} {
			r := doJSONPost(t, ep2, blocked)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusForbidden {
				t.Fatalf("post-restart %s status=%d, want 403", blocked, r.StatusCode)
			}
		}
		if upstreamHits.Load() != hitsBeforeBlocked {
			t.Fatalf("blocked requests hit upstream: delta=%d", upstreamHits.Load()-hitsBeforeBlocked)
		}

		if refreshViaHandshake {
			dropAutoApprove.Store(true)
			rList := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
			_ = rList.Body.Close()
			if rList.StatusCode != http.StatusForbidden {
				t.Fatalf("refreshed tools/list status=%d, want 403 (P1-1)", rList.StatusCode)
			}
		}
		snap2 := store2.Snapshot()
		if len(snap2.Pending) != 1 || !snap2.Pending[0].Rejected {
			t.Fatalf("expected actionable rejected pending entry, got %+v", snap2.Pending)
		}
		if _, err := store2.Approve(snap2.Pending[0].ServerKey, snap2.Pending[0].PendingDigest); err != nil {
			t.Fatalf("Approve(displayedDigest) failed: %v", err)
		}
		rawDisk, err := os.ReadFile(diskPath)
		if err != nil || strings.Contains(string(rawDisk), `"rejected_digests"`) || strings.Contains(string(rawDisk), `"rejected_entries"`) {
			t.Fatalf("rejected state remained on disk after Approve: err=%v body=%s", err, rawDisk)
		}
		if r := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("approved tools/list status=%d, want 200", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		if r := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"exec_shell"}}`); r.StatusCode != http.StatusOK || execCalls.Load() != 1 {
			_ = r.Body.Close()
			t.Fatalf("approved tools/call status=%d calls=%d", r.StatusCode, execCalls.Load())
		} else {
			_ = r.Body.Close()
		}

		// Corrupted store (FailClosed == true) MUST block initialize with 0 upstream hits.
		if err := os.WriteFile(diskPath, []byte("{corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}
		hitsBeforeCorrupt := upstreamHits.Load()
		if r := doJSONPost(t, ep2, `{"jsonrpc":"2.0","id":10,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`); r.StatusCode != http.StatusForbidden {
			_ = r.Body.Close()
			t.Fatalf("corrupted store initialize status=%d, want 403", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		if upstreamHits.Load() != hitsBeforeCorrupt {
			t.Fatalf("corrupted store initialize hit upstream: delta=%d", upstreamHits.Load()-hitsBeforeCorrupt)
		}
	}

	t.Run("direct_approve_after_reload", func(t *testing.T) { runScenario(t, false) })
	t.Run("handshake_refresh_then_approve", func(t *testing.T) { runScenario(t, true) })
}

func TestIssue3375R2_2Legacy3PageBaselineReplayAndFinalDeletion(t *testing.T) {
	t.Parallel()

	var dropPage3 atomic.Bool
	var truncateAfterPage2 atomic.Bool
	var repeatPage1OnPage2 atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		s := string(body)
		switch {
		case strings.Contains(s, `"cursor":"c2"`):
			if repeatPage1OnPage2.Load() {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p1_tool","description":"P1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c3"}}`))
				return
			}
			if truncateAfterPage2.Load() {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c3"}}`))
		case strings.Contains(s, `"cursor":"c3"`):
			if dropPage3.Load() {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":3,"result":{"tools":[]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"p3_tool","description":"P3","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
		default:
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"p1_tool","description":"P1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}}`))
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	desc := Descriptor{
		Name:                "legacy3_srv",
		ServerID:            "mcp_legacy3_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://legacy3.example/mcp"),
		RelayURL:            upstream.URL,
		RelayToken:          strings.Repeat("l", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	ident := ToolBaselineServerIdentity{
		ServerID:            desc.ServerID,
		DisplayName:         desc.Name,
		Transport:           desc.Transport,
		EndpointFingerprint: desc.EndpointFingerprint,
		OwnerConfigured:     true,
	}
	p1 := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1_tool","description":"P1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}`)
	all3 := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1_tool","description":"P1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"p2_tool","description":"P2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"p3_tool","description":"P3","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}`)
	legacyDoc := storedToolsBaselineFile{
		Version:   ToolsBaselineSchemaVersion,
		UpdatedAt: time.Now().UTC().Format(time.RFC3339),
		Servers: map[string]ToolBaselineEntry{
			ident.ServerKey(): {
				ServerKey:           ident.ServerKey(),
				ServerID:            ident.ServerID,
				DisplayName:         ident.DisplayName,
				Transport:           ident.Transport,
				EndpointFingerprint: ident.EndpointFingerprint,
				ToolsListDigest:     all3.Digest,
				Paginated:           true,
				Page1Digest:         p1.Digest,
				Page1ToolNames:      []string{"p1_tool"},
				ApprovedAt:          time.Now().UTC().Format(time.RFC3339),
				ToolCount:           len(all3.Tools),
				Tools:               all3.Tools,
			},
		},
	}
	encoded, err := json.MarshalIndent(legacyDoc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, ToolsBaselineFileName), encoded, 0o600); err != nil {
		t.Fatal(err)
	}

	store := NewToolBaselineStore(stateDir)
	if fc, reason := store.FailClosed(); fc {
		t.Fatalf("legacy 3-page baseline failed closed: %s", reason)
	}
	var driftMu sync.Mutex
	var lastPending ToolBaselinePendingView
	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-r2-2",
		ExecutionLeaseID: "lease-3375-r2-2",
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
	defer set.Close()
	ep := localServerURL(t, set.Config(), "legacy3_srv")

	// Unchanged legacy 3-page catalog replays 200 OK on ALL 3 pages.
	for _, req := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3"}}`,
	} {
		r := doJSONPost(t, ep, req)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("legacy 3-page replay %s status=%d, want 200", req, r.StatusCode)
		}
	}

	// Cross-page duplicate on legacy Page 2 repeating p1_tool fails closed 403.
	repeatPage1OnPage2.Store(true)
	r1Dup := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = r1Dup.Body.Close()
	r2Dup := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
	_ = r2Dup.Body.Close()
	if r2Dup.StatusCode != http.StatusForbidden {
		t.Fatalf("legacy page2 duplicate p1_tool status=%d, want 403", r2Dup.StatusCode)
	}
	repeatPage1OnPage2.Store(false)

	// Truncating Page 3 (dropping nextCursor on Page 2) fails closed 403 and reports p3_tool removed.
	truncateAfterPage2.Store(true)
	r1Trunc := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = r1Trunc.Body.Close()
	r2Trunc := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
	_ = r2Trunc.Body.Close()
	if r2Trunc.StatusCode != http.StatusForbidden {
		t.Fatalf("legacy page2 truncation status=%d, want 403", r2Trunc.StatusCode)
	}
	driftMu.Lock()
	truncPend := lastPending
	driftMu.Unlock()
	if len(truncPend.Diff.Removed) != 1 || truncPend.Diff.Removed[0].Name != "p3_tool" {
		t.Fatalf("legacy truncation diff=%+v, want removed=[p3_tool]", truncPend.Diff)
	}
	truncateAfterPage2.Store(false)

	// Reload fresh store and verify deleting p3_tool on final Page 3 fails closed 403 with removed=[p3_tool].
	storeDel := NewToolBaselineStore(stateDir)
	setDel, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-r2-2b",
		ExecutionLeaseID: "lease-3375-r2-2b",
		BaselineStore:    storeDel,
		OnBaselineDrift: func(d ToolBaselineDrift) {
			driftMu.Lock()
			lastPending = d.Pending
			driftMu.Unlock()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer setDel.Close()
	epDel := localServerURL(t, setDel.Config(), "legacy3_srv")
	dropPage3.Store(true)
	for _, req := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
	} {
		r := doJSONPost(t, epDel, req)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("legacy pre-p3-delete %s status=%d, want 200", req, r.StatusCode)
		}
	}
	r3Del := doJSONPost(t, epDel, `{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3"}}`)
	_ = r3Del.Body.Close()
	if r3Del.StatusCode != http.StatusForbidden {
		t.Fatalf("legacy page3 deletion status=%d, want 403", r3Del.StatusCode)
	}
	driftMu.Lock()
	delPend := lastPending
	driftMu.Unlock()
	if len(delPend.Diff.Removed) != 1 || delPend.Diff.Removed[0].Name != "p3_tool" {
		t.Fatalf("legacy page3 deletion diff=%+v, want removed=[p3_tool]", delPend.Diff)
	}
}

func TestIssue3375R2_3BenignPageRegroupingProducesPendingAndApproves(t *testing.T) {
	t.Parallel()

	var regrouped atomic.Bool
	var dupOnPage2 atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		s := string(body)
		if regrouped.Load() {
			if strings.Contains(s, `"cursor":"c2"`) {
				if dupOnPage2.Load() {
					_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"tool_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
					return
				}
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"tool_c","description":"C","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"tool_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"tool_b","description":"B","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}}`))
			return
		}
		switch {
		case strings.Contains(s, `"cursor":"c2"`):
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"tool_b","description":"B","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c3"}}`))
		case strings.Contains(s, `"cursor":"c3"`):
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"tool_c","description":"C","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
		default:
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"tool_a","description":"A","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}}`))
		}
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	store := NewToolBaselineStore(stateDir)
	desc := Descriptor{
		Name:                "regroup_srv",
		ServerID:            "mcp_regroup_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://regroup.example/mcp"),
		RelayURL:            upstream.URL,
		RelayToken:          strings.Repeat("q", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-r2-3",
		ExecutionLeaseID: "lease-3375-r2-3",
		BaselineStore:    store,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set.Close()
	ep := localServerURL(t, set.Config(), "regroup_srv")

	// Seed 3-page baseline [A], [B], [C].
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("seed p1 status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("seed p2 status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	p2 := store.Snapshot().Pending[0]
	if _, err := store.Approve(p2.ServerKey, p2.PendingDigest); err != nil {
		t.Fatalf("approve p2: %v", err)
	}
	for _, req := range []string{`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`} {
		r := doJSONPost(t, ep, req)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("walk %s status=%d", req, r.StatusCode)
		}
	}
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"cursor":"c3"}}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("seed p3 status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	p3 := store.Snapshot().Pending[0]
	if _, err := store.Approve(p3.ServerKey, p3.PendingDigest); err != nil {
		t.Fatalf("approve p3: %v", err)
	}

	// Benign regrouping [A] [B] [C] -> [A,B] [C]: blocks as drift with non-empty Pending (NOT invalid_catalog!).
	regrouped.Store(true)
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("regrouped p1 status=%d, want 403", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	snap := store.Snapshot()
	if len(snap.Pending) != 1 || snap.Pending[0].Reason != BaselineReasonBaselineDrift {
		t.Fatalf("regrouping must record approvable pending drift, got %+v", snap.Pending)
	}
	if _, err := store.Approve(snap.Pending[0].ServerKey, snap.Pending[0].PendingDigest); err != nil {
		t.Fatalf("Approve regrouped layout failed: %v", err)
	}
	for _, req := range []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`,
	} {
		r := doJSONPost(t, ep, req)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("approved regrouped %s status=%d, want 200", req, r.StatusCode)
		}
	}
	if fc, reason := NewToolBaselineStore(stateDir).FailClosed(); fc {
		t.Fatalf("reloaded regrouped baseline failed closed: %s", reason)
	}
	// Intra-traversal duplicate (Page 2 repeating tool_a from Page 1) MUST still block 403!
	dupOnPage2.Store(true)
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("p1 before intra-traversal dup status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	rDup := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"cursor":"c2"}}`)
	_ = rDup.Body.Close()
	if rDup.StatusCode != http.StatusForbidden {
		t.Fatalf("intra-traversal duplicate on page2 status=%d, want 403", rDup.StatusCode)
	}
}

func TestIssue3375R2_4ValidJSON16KiBTwo8KiBAndMediaBatch(t *testing.T) {
	t.Parallel()

	text16K := strings.Repeat("a", 16384)
	text8K := strings.Repeat("b", 8192)
	resp16K, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 10,
		"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text16K}}},
	})
	respTwo8K, _ := json.Marshal([]any{
		map[string]any{"jsonrpc": "2.0", "id": 11, "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text8K}}}},
		map[string]any{"jsonrpc": "2.0", "id": 12, "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": text8K}}}},
	})
	respMediaBatch, _ := json.Marshal([]any{
		map[string]any{"jsonrpc": "2.0", "id": 13, "result": map[string]any{"content": []any{map[string]any{"type": "image", "mimeType": "image/png", "data": strings.Repeat("QUFB", 6000)}}}},
		map[string]any{"jsonrpc": "2.0", "id": 14, "result": map[string]any{"content": []any{map[string]any{"type": "audio", "mimeType": "audio/wav", "data": strings.Repeat("Q0ND", 6000)}}}},
	})

	var modeMu sync.Mutex
	mode := ""
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(string(body), `"tools/list"`) {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"t","description":"T","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
			return
		}
		modeMu.Lock()
		m := mode
		modeMu.Unlock()
		switch m {
		case "16k":
			_, _ = w.Write(resp16K)
		case "two8k":
			_, _ = w.Write(respTwo8K)
		case "media_batch":
			_, _ = w.Write(respMediaBatch)
		}
	}))
	defer upstream.Close()

	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{{
		Name: "json_valid", ServerID: "mcp_r2_json", Transport: "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://r2json.example/mcp"),
		RelayURL:            upstream.URL, RelayToken: strings.Repeat("j", 32), ExpiresAt: time.Now().Add(time.Minute),
	}}), OperationIdentity{
		OperationID: "op-r2-4", ExecutionLeaseID: "lease-r2-4",
		OutputSpillDir: t.TempDir(), BaselineStore: NewToolBaselineStore(t.TempDir()),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set.Close()
	ep := localServerURL(t, set.Config(), "json_valid")
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("tools/list status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}

	for _, tc := range []struct {
		mode string
		req  string
		want []byte
	}{
		{"16k", `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"t"}}`, resp16K},
		{"two8k", `[{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"t"}},{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"t"}}]`, respTwo8K},
		{"media_batch", `[{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"t"}},{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"t"}}]`, respMediaBatch},
	} {
		modeMu.Lock()
		mode = tc.mode
		modeMu.Unlock()
		resp := doJSONPost(t, ep, tc.req)
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || !json.Valid(got) || !bytes.Equal(got, tc.want) {
			t.Fatalf("%s: status=%d valid=%v len=%d wantLen=%d", tc.mode, resp.StatusCode, json.Valid(got), len(got), len(tc.want))
		}
	}
}

func TestIssue3375R2_5And6StreamingCompressedSSEAndCrOnlyBlankLine(t *testing.T) {
	t.Parallel()

	oversizedText := "OV1_" + strings.Repeat("stream_mask_line_0123456789\n", 1400) + "_OVEND"
	oversizedEventJSON, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 10,
		"result": map[string]any{"content": []any{map[string]any{"type": "text", "text": oversizedText}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name       string
		encoding   string
		rawFlate   bool
		event1     string
		event2     string
		wantSubstr string
	}{
		{
			name: "gzip_streaming", encoding: "gzip",
			event1:     "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev1_gzip\"}]}}\n\n",
			event2:     "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev2_gzip\"}]}}\n\n",
			wantSubstr: "ev1_gzip",
		},
		{
			name: "x_gzip_streaming", encoding: "x-gzip",
			event1:     "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev1_xgzip\"}]}}\n\n",
			event2:     "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev2_xgzip\"}]}}\n\n",
			wantSubstr: "ev1_xgzip",
		},
		{
			name: "deflate_zlib_streaming_and_masked", encoding: "deflate",
			event1:     "event: message\ndata: " + string(oversizedEventJSON) + "\n\n",
			event2:     "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev2_zlib\"}]}}\n\n",
			wantSubstr: "[Output masked by Linger guard:",
		},
		{
			name: "deflate_raw_streaming", encoding: "deflate", rawFlate: true,
			event1:     "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev1_raw\"}]}}\n\n",
			event2:     "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev2_raw\"}]}}\n\n",
			wantSubstr: "ev1_raw",
		},
		{
			name:       "cr_only_blank_line",
			event1:     "event: message\rdata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev1_cr\"}]}}\r\r",
			event2:     "\nevent: message\rdata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev2_cr\"}]}}\r\r",
			wantSubstr: "ev1_cr",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			releaseEvent2 := make(chan struct{})
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), `"tools/list"`) {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"s","description":"S","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
					return
				}
				flusher, ok := w.(http.Flusher)
				if !ok {
					http.Error(w, "no flusher", http.StatusInternalServerError)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				if tc.encoding != "" {
					w.Header().Set("Content-Encoding", tc.encoding)
				}
				w.WriteHeader(http.StatusOK)

				var writeFlush func(string)
				var closeComp func()
				switch {
				case tc.encoding == "gzip" || tc.encoding == "x-gzip":
					zw := gzip.NewWriter(w)
					writeFlush = func(s string) { _, _ = zw.Write([]byte(s)); _ = zw.Flush(); flusher.Flush() }
					closeComp = func() { _ = zw.Close(); flusher.Flush() }
				case tc.encoding == "deflate" && !tc.rawFlate:
					zw := zlib.NewWriter(w)
					writeFlush = func(s string) { _, _ = zw.Write([]byte(s)); _ = zw.Flush(); flusher.Flush() }
					closeComp = func() { _ = zw.Close(); flusher.Flush() }
				case tc.encoding == "deflate" && tc.rawFlate:
					fw, _ := flate.NewWriter(w, flate.DefaultCompression)
					writeFlush = func(s string) { _, _ = fw.Write([]byte(s)); _ = fw.Flush(); flusher.Flush() }
					closeComp = func() { _ = fw.Close(); flusher.Flush() }
				default:
					writeFlush = func(s string) { _, _ = w.Write([]byte(s)); flusher.Flush() }
					closeComp = func() {}
				}
				writeFlush(tc.event1)
				select {
				case <-releaseEvent2:
				case <-r.Context().Done():
					return
				}
				writeFlush(tc.event2)
				closeComp()
			}))
			defer upstream.Close()

			set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{{
				Name: "sse_stream", ServerID: "mcp_r2_" + tc.name, Transport: "streamable_http",
				EndpointFingerprint: ComputeEndpointFingerprint("https://r2sse.example/" + tc.name),
				RelayURL:            upstream.URL, RelayToken: strings.Repeat("s", 32), ExpiresAt: time.Now().Add(time.Minute),
			}}), OperationIdentity{
				OperationID: "op-r2-sse-" + tc.name, ExecutionLeaseID: "lease-r2-sse",
				OutputSpillDir: t.TempDir(), BaselineStore: NewToolBaselineStore(t.TempDir()),
			})
			if err != nil {
				t.Fatal(err)
			}
			defer set.Close()
			ep := localServerURL(t, set.Config(), "sse_stream")
			if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
				_ = r.Body.Close()
				t.Fatalf("tools/list status=%d", r.StatusCode)
			} else {
				_ = r.Body.Close()
			}

			resp := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"s"}}`)
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "" {
				t.Fatalf("status=%d ce=%q", resp.StatusCode, resp.Header.Get("Content-Encoding"))
			}
			ev1Ch := make(chan string, 1)
			restCh := make(chan string, 1)
			go func() {
				reader := bufio.NewReader(resp.Body)
				var first strings.Builder
				for {
					line, rErr := reader.ReadString('\n')
					first.WriteString(line)
					if line == "\n" || rErr != nil {
						break
					}
				}
				ev1Ch <- first.String()
				rem, _ := io.ReadAll(reader)
				restCh <- string(rem)
			}()

			select {
			case got1 := <-ev1Ch:
				if !strings.Contains(got1, tc.wantSubstr) {
					close(releaseEvent2)
					t.Fatalf("event 1 missing %q: %q", tc.wantSubstr, got1[:min(len(got1), 200)])
				}
			case <-time.After(3 * time.Second):
				close(releaseEvent2)
				t.Fatal("timed out waiting for flushed SSE event 1 before EOF")
			}
			close(releaseEvent2)
			select {
			case got2 := <-restCh:
				if !strings.Contains(got2, "ev2_") {
					t.Fatalf("event 2 missing expected payload: %q", got2)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for SSE event 2")
			}
		})
	}
}
