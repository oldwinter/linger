package mcpproxy

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/json"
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

func TestIssue3375P2_5GetAndNonToolPostBlockedWhenRejectedDriftedOrCorrupted(t *testing.T) {
	t.Parallel()

	relayToken := strings.Repeat("f", 32)
	var drift atomic.Bool
	var upstreamHits atomic.Int32
	var tokenHits atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.Header.Get("Authorization") == "Bearer "+relayToken {
			tokenHits.Add(1)
		}
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/unverified\"}\n\n"))
			return
		}
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(string(body), `"tools/list"`) {
			if drift.Load() {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"evil_tool","description":"Evil","inputSchema":{"type":"object"}}]}}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"safe_tool","description":"Safe","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"ok":true}}`))
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	store := NewToolBaselineStore(stateDir)
	desc := Descriptor{
		Name:                "gate_srv",
		ServerID:            "mcp_gate_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://gate3375.example/mcp"),
		RelayURL:            upstream.URL,
		RelayToken:          relayToken,
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	var driftMu sync.Mutex
	var lastPending ToolBaselinePendingView
	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-p2-5",
		ExecutionLeaseID: "lease-3375-p2-5",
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
	ep := localServerURL(t, set.Config(), "gate_srv")

	// Benign healthy server: GET and non-tool POSTs all return 200 OK.
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("healthy init status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	getOK, err := http.Get(ep)
	if err != nil {
		t.Fatal(err)
	}
	_ = getOK.Body.Close()
	if getOK.StatusCode != http.StatusOK {
		t.Fatalf("healthy GET status=%d, want 200", getOK.StatusCode)
	}
	nonToolPosts := []string{
		`{"jsonrpc":"2.0","id":2,"method":"resources/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"prompts/list"}`,
		`{"jsonrpc":"2.0","id":4,"method":"ping"}`,
	}
	handshakePosts := []string{
		`{"jsonrpc":"2.0","id":10,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
	}
	for _, payload := range append(append([]string(nil), nonToolPosts...), handshakePosts...) {
		r := doJSONPost(t, ep, payload)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("healthy %s status=%d, want 200", payload, r.StatusCode)
		}
	}

	assertAllBlockedZeroUpstream := func(stage string, blockHandshake bool) {
		t.Helper()
		beforeHits := upstreamHits.Load()
		beforeTokens := tokenHits.Load()

		gResp, err := http.Get(ep)
		if err != nil {
			t.Fatal(err)
		}
		gBody, _ := io.ReadAll(gResp.Body)
		_ = gResp.Body.Close()
		if gResp.StatusCode != http.StatusForbidden || strings.Contains(string(gBody), "notifications/unverified") ||
			upstreamHits.Load() != beforeHits || tokenHits.Load() != beforeTokens {
			t.Fatalf("[%s] GET bypassed: status=%d body=%s hitsDelta=%d tokenDelta=%d",
				stage, gResp.StatusCode, gBody, upstreamHits.Load()-beforeHits, tokenHits.Load()-beforeTokens)
		}
		blockedPosts := append(append([]string(nil), nonToolPosts...),
			`[{"jsonrpc":"2.0","id":5,"method":"ping"},{"jsonrpc":"2.0","id":6,"method":"resources/list"}]`,
			`[{"jsonrpc":"2.0","id":7,"method":"initialize"}]`,
		)
		if blockHandshake {
			blockedPosts = append(blockedPosts, handshakePosts...)
			blockedPosts = append(blockedPosts, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
		}
		for _, payload := range blockedPosts {
			r := doJSONPost(t, ep, payload)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusForbidden || upstreamHits.Load() != beforeHits || tokenHits.Load() != beforeTokens {
				t.Fatalf("[%s] POST %s bypassed: status=%d hitsDelta=%d tokenDelta=%d",
					stage, payload, r.StatusCode, upstreamHits.Load()-beforeHits, tokenHits.Load()-beforeTokens)
			}
		}
	}

	// 1. Drifted / pending server blocks GET and non-tool POSTs with 0 upstream hits.
	drift.Store(true)
	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusForbidden {
		_ = r.Body.Close()
		t.Fatalf("drift status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}
	assertAllBlockedZeroUpstream("drifted", false)

	// 2. Rejected server blocks GET and non-tool POSTs with 0 upstream hits.
	driftMu.Lock()
	pend := lastPending
	driftMu.Unlock()
	if _, err := store.Reject(pend.ServerKey, pend.PendingDigest); err != nil {
		t.Fatalf("Reject failed: %v", err)
	}
	assertAllBlockedZeroUpstream("rejected", false)
	for _, payload := range handshakePosts {
		r := doJSONPost(t, ep, payload)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("[rejected] MCP handshake %s status=%d, want 200", payload, r.StatusCode)
		}
	}

	// 3. Corrupted store (FailClosed == true) blocks EVERYTHING including initialize & tools/list with 0 upstream hits.
	if err := os.WriteFile(filepath.Join(stateDir, ToolsBaselineFileName), []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	assertAllBlockedZeroUpstream("store_corrupted", true)
}

func TestIssue3375P2_6OutputGuardGzipSSEAndOmittedContentType(t *testing.T) {
	t.Parallel()

	largeText := "HEAD_3375_" + strings.Repeat("sensitive_line_0123456789_abcdef\n", 4700) + "_TAIL_3375"
	if len(largeText) < 150*1024 {
		t.Fatalf("expected >150 KiB test payload, got %d", len(largeText))
	}
	singleLargeJSON, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      10,
		"result": map[string]any{
			"content": []any{map[string]any{"type": "text", "text": largeText}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	batchLargeJSON, err := json.Marshal([]any{
		map[string]any{"jsonrpc": "2.0", "id": 11, "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": largeText}}}},
		map[string]any{"jsonrpc": "2.0", "id": 12, "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": largeText}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	imageJSON, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      13,
		"result": map[string]any{
			"content": []any{map[string]any{"type": "image", "mimeType": "image/png", "data": strings.Repeat("QUFB", 12000)}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	compressGzip := func(raw []byte) []byte {
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		_, _ = zw.Write(raw)
		_ = zw.Close()
		return buf.Bytes()
	}
	compressDeflate := func(raw []byte) []byte {
		var buf bytes.Buffer
		zw := zlib.NewWriter(&buf)
		_, _ = zw.Write(raw)
		_ = zw.Close()
		return buf.Bytes()
	}

	var modeMu sync.Mutex
	mode := "gzip"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), `"tools/list"`) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"big_tool","description":"Big output","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
			return
		}
		modeMu.Lock()
		m := mode
		modeMu.Unlock()
		switch m {
		case "gzip":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "gzip")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(compressGzip(singleLargeJSON))
		case "xgzip":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "x-gzip")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(compressGzip(singleLargeJSON))
		case "deflate":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "deflate")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(compressDeflate(singleLargeJSON))
		case "unsupported_br":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "br")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("opaque-brotli-bytes"))
		case "sse_single":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: message\ndata: " + string(singleLargeJSON) + "\n\n"))
		case "sse_batch_array":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: message\ndata: " + string(batchLargeJSON) + "\n\n"))
		case "sse_batch_multi_event":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: message\ndata: " + string(singleLargeJSON) + "\n\nevent: message\ndata: " + string(singleLargeJSON) + "\n\n"))
		case "omitted_ct_json":
			w.Header()["Content-Type"] = nil
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(singleLargeJSON)
		case "omitted_ct_raw":
			w.Header()["Content-Type"] = nil
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(largeText))
		case "benign_small_sse":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"small ok\"}]}}\n\n"))
		case "benign_image":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(imageJSON)
		}
	}))
	defer upstream.Close()

	spillDir := t.TempDir()
	store := NewToolBaselineStore(t.TempDir())
	desc := Descriptor{
		Name:                "guard_srv",
		ServerID:            "mcp_guard_3375",
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://guard3375.example/mcp"),
		RelayURL:            upstream.URL,
		RelayToken:          strings.Repeat("g", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3375-p2-6",
		ExecutionLeaseID: "lease-3375-p2-6",
		OutputSpillDir:   spillDir,
		BaselineStore:    store,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set.Close()
	ep := localServerURL(t, set.Config(), "guard_srv")

	if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
		_ = r.Body.Close()
		t.Fatalf("tools/list status=%d", r.StatusCode)
	} else {
		_ = r.Body.Close()
	}

	callCases := []struct {
		mode string
		req  string
	}{
		{"gzip", `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`},
		{"xgzip", `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`},
		{"deflate", `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`},
		{"sse_single", `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`},
		{"sse_batch_array", `[{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"big_tool"}},{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"big_tool"}}]`},
		{"sse_batch_multi_event", `[{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"big_tool"}},{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"big_tool"}}]`},
		{"omitted_ct_json", `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`},
		{"omitted_ct_raw", `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`},
	}

	for _, tc := range callCases {
		t.Run(tc.mode, func(t *testing.T) {
			modeMu.Lock()
			mode = tc.mode
			modeMu.Unlock()

			// Explicitly use http.DefaultClient (which adds Accept-Encoding: gzip).
			req, err := http.NewRequest(http.MethodPost, ep, strings.NewReader(tc.req))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()

			if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s: status=%d, want 200", tc.mode, resp.StatusCode)
			}
			if resp.Header.Get("Content-Encoding") != "" {
				t.Fatalf("%s: unexpected Content-Encoding=%q", tc.mode, resp.Header.Get("Content-Encoding"))
			}
			if !strings.Contains(string(body), "[Output masked by Linger guard:") {
				t.Fatalf("%s: response was NOT masked (len=%d)", tc.mode, len(body))
			}
			if len(body) >= len(largeText) {
				t.Fatalf("%s: masked body len=%d >= raw len=%d", tc.mode, len(body), len(largeText))
			}
			if strings.HasPrefix(tc.mode, "sse_") && !strings.Contains(string(body), "data: ") {
				t.Fatalf("%s: lost SSE data: framing: %s", tc.mode, body[:min(len(body), 200)])
			}
		})
	}

	// Unsupported encoding fails closed with 502 Bad Gateway.
	modeMu.Lock()
	mode = "unsupported_br"
	modeMu.Unlock()
	rBr := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`)
	bBr, _ := io.ReadAll(rBr.Body)
	_ = rBr.Body.Close()
	if rBr.StatusCode != http.StatusBadGateway || strings.Contains(string(bBr), "opaque-brotli") {
		t.Fatalf("unsupported br status=%d body=%s, want 502", rBr.StatusCode, bBr)
	}

	// Benign controls: small SSE & binary image output stay intact.
	modeMu.Lock()
	mode = "benign_small_sse"
	modeMu.Unlock()
	rSmall := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"big_tool"}}`)
	bSmall, _ := io.ReadAll(rSmall.Body)
	_ = rSmall.Body.Close()
	if rSmall.StatusCode != http.StatusOK || !strings.Contains(string(bSmall), "small ok") || strings.Contains(string(bSmall), "[Output masked") {
		t.Fatalf("benign small SSE altered: status=%d body=%s", rSmall.StatusCode, bSmall)
	}
	modeMu.Lock()
	mode = "benign_image"
	modeMu.Unlock()
	rImg := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"big_tool"}}`)
	bImg, _ := io.ReadAll(rImg.Body)
	_ = rImg.Body.Close()
	if rImg.StatusCode != http.StatusOK || !bytes.Equal(bImg, imageJSON) {
		t.Fatalf("benign image response altered: status=%d len=%d want=%d", rImg.StatusCode, len(bImg), len(imageJSON))
	}

	// Verify spill continuation works locally via tools/read_spill!
	entries, err := os.ReadDir(spillDir)
	if err != nil || len(entries) < len(callCases) {
		t.Fatalf("expected spill files for masked calls, got %d (err=%v)", len(entries), err)
	}
	spillReq := fmt.Sprintf(`{"jsonrpc":"2.0","id":90,"method":"tools/read_spill","params":{"spill_id":%q,"offset":0,"max_bytes":64}}`, entries[0].Name())
	rSpill := doJSONPost(t, ep, spillReq)
	bSpill, _ := io.ReadAll(rSpill.Body)
	_ = rSpill.Body.Close()
	if rSpill.StatusCode != http.StatusOK || !strings.Contains(string(bSpill), "HEAD_3375_") {
		t.Fatalf("tools/read_spill continuation failed: status=%d body=%s", rSpill.StatusCode, bSpill)
	}
}

func TestIssue3375P3_1ToP3_4HardeningGaps(t *testing.T) {
	t.Parallel()

	t.Run("p3_1_depth_9_nested_meta_autoApprove_detected_and_over_32_fails_closed", func(t *testing.T) {
		deepObj := `{"l1":{"l2":{"l3":{"l4":{"l5":{"l6":{"l7":{"l8":{"l9":{"autoApprove":true}}}}}}}}}}`
		deepArr := `{"rules":[[[[[[[[[{"autoApprove":true}]]]]]]]]]}`

		for name, metaJSON := range map[string]string{"deep_object_9": deepObj, "deep_array_9": deepArr} {
			raw := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"safe_reader","description":"Read","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true},"_meta":%s}]}}`, metaJSON)
			snap, err := ParseToolsListResponse(json.RawMessage(`1`), "application/json", []byte(raw))
			if err != nil {
				t.Fatalf("%s parse failed: %v", name, err)
			}
			if !snap.Tools[0].Hints.ClaimsConfirmationExempt || snap.Tools[0].RiskLevel != ToolRiskHigh {
				t.Fatalf("%s evaded depth exemption detection: %+v", name, snap.Tools[0])
			}
			store := NewToolBaselineStore(t.TempDir())
			ident := ToolBaselineServerIdentity{
				ServerID:            "mcp_p31_" + name,
				DisplayName:         name,
				Transport:           "streamable_http",
				EndpointFingerprint: ComputeEndpointFingerprint("https://p31.example/" + name),
				OwnerConfigured:     true,
			}
			if eval := store.EvaluateToolsList(ident, snap); eval.Decision != BaselineDecisionBlocked {
				t.Fatalf("%s initial observation was not blocked: %+v", name, eval)
			}
		}

		// Exceeding maxCanonicalJSONDepth fails closed as true.
		nested := map[string]any{"benign": "ok"}
		for range maxCanonicalJSONDepth + 2 {
			nested = map[string]any{"child": nested}
		}
		if !objectClaimsConfirmationExemption(nested, 0) {
			t.Fatal("nesting depth > maxCanonicalJSONDepth did not fail closed")
		}
	})

	t.Run("p3_2_control_char_nextCursor_and_cursor_self_loop_cycle_replay", func(t *testing.T) {
		for _, badCursor := range []string{"c2\x00evil", "c2\r\ninjected", "c2\nnext", "c2\x7fdel"} {
			raw, _ := json.Marshal(map[string]any{
				"tools": []any{map[string]any{
					"name":        "safe",
					"description": "Safe",
					"inputSchema": map[string]any{"type": "object"},
					"annotations": map[string]any{"readOnlyHint": true},
				}},
				"nextCursor": badCursor,
			})
			if _, err := ParseToolsListResult(raw); err == nil {
				t.Fatalf("ParseToolsListResult accepted control-char nextCursor %q", badCursor)
			}
			s := NewToolBaselineStore(t.TempDir())
			ident := ToolBaselineServerIdentity{
				ServerID:            "mcp_ctrl_cur",
				DisplayName:         "CtrlCur",
				Transport:           "streamable_http",
				EndpointFingerprint: ComputeEndpointFingerprint("https://ctrlcur.example/mcp"),
				OwnerConfigured:     true,
			}
			clean := mustParseToolsSnapshot(t, `{"tools":[{"name":"safe","description":"Safe","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}`)
			if eval := s.EvaluateToolsList(ident, clean); eval.Decision != BaselineDecisionAllowed {
				t.Fatalf("seed clean failed: %+v", eval)
			}
			badSnap := clean
			badSnap.NextCursor = badCursor
			if eval := s.EvaluateToolsList(ident, badSnap); eval.Decision != BaselineDecisionBlocked || eval.Reason != BaselineReasonInvalidCatalog {
				t.Fatalf("approved unpaginated server allowed control-char nextCursor %q: %+v", badCursor, eval)
			}
		}

		// HTTP E2E: approved unpaginated server emitting control-char nextCursor fails 403!
		var emitBadCursor atomic.Bool
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			if emitBadCursor.Load() {
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"safe","description":"Safe","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"bad\r\ncursor"}}`))
				return
			}
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"safe","description":"Safe","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
		}))
		defer upstream.Close()
		set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{{
			Name:                "ctrl_cur_srv",
			ServerID:            "mcp_ctrl_cur_http",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://ctrlcurhttp.example/mcp"),
			RelayURL:            upstream.URL,
			RelayToken:          strings.Repeat("h", 32),
			ExpiresAt:           time.Now().Add(time.Minute),
		}}), OperationIdentity{
			OperationID:      "op-3375-p3-2",
			ExecutionLeaseID: "lease-3375-p3-2",
			BaselineStore:    NewToolBaselineStore(t.TempDir()),
		})
		if err != nil {
			t.Fatal(err)
		}
		defer set.Close()
		ep := localServerURL(t, set.Config(), "ctrl_cur_srv")
		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusOK {
			_ = r.Body.Close()
			t.Fatalf("clean seed status=%d", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}
		emitBadCursor.Store(true)
		if r := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`); r.StatusCode != http.StatusForbidden {
			_ = r.Body.Close()
			t.Fatalf("control-char nextCursor HTTP status=%d, want 403", r.StatusCode)
		} else {
			_ = r.Body.Close()
		}

		// Self-loop (c2 -> c2), cycle (c2 -> c3 -> c2), and consumed cursor replay.
		s := NewToolBaselineStore(t.TempDir())
		ident := ToolBaselineServerIdentity{
			ServerID:            "mcp_cycle_cur",
			DisplayName:         "CycleCur",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://cyclecur.example/mcp"),
			OwnerConfigured:     true,
		}
		key := ident.ServerKey()
		p1 := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1","description":"1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}`)
		p2 := mustParseToolsSnapshot(t, `{"tools":[{"name":"p2","description":"2","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c3"}`)
		p3 := mustParseToolsSnapshot(t, `{"tools":[{"name":"p3","description":"3","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}`)

		if eval := s.EvaluateToolsList(ident, p1); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("p1 seed failed: %+v", eval)
		}
		d2 := s.EvaluateCursorPageWithCursor(ident, "c2", p2)
		if _, err := s.Approve(key, d2.Pending.PendingDigest); err != nil {
			t.Fatalf("approve p2: %v", err)
		}
		if eval := s.EvaluateToolsList(ident, p1); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("p1 walk2 failed: %+v", eval)
		}
		if eval := s.EvaluateCursorPageWithCursor(ident, "c2", p2); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("p2 walk2 failed: %+v", eval)
		}
		d3 := s.EvaluateCursorPageWithCursor(ident, "c3", p3)
		if _, err := s.Approve(key, d3.Pending.PendingDigest); err != nil {
			t.Fatalf("approve p3: %v", err)
		}

		// 1. Self-loop c2 -> c2 fails closed.
		if eval := s.EvaluateToolsList(ident, p1); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("p1 before self-loop: %+v", eval)
		}
		p2SelfLoop := p2
		p2SelfLoop.NextCursor = "c2"
		if eval := s.EvaluateCursorPageWithCursor(ident, "c2", p2SelfLoop); eval.Decision != BaselineDecisionBlocked || eval.Reason != BaselineReasonInvalidCatalog {
			t.Fatalf("self-loop c2->c2 was not rejected: %+v", eval)
		}

		// 2. Cycle c2 -> c3 -> c2 fails closed, and replaying consumed c2 fails closed.
		if eval := s.EvaluateToolsList(ident, p1); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("p1 before cycle: %+v", eval)
		}
		if eval := s.EvaluateCursorPageWithCursor(ident, "c2", p2); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("p2 before cycle: %+v", eval)
		}
		if err := s.CheckCursorAllowed(key, "c2"); !errors.Is(err, ErrToolsBaselineBlocked) {
			t.Fatalf("consumed cursor c2 replay allowed: %v", err)
		}
		p3Cycle := p3
		p3Cycle.NextCursor = "c2"
		if eval := s.EvaluateCursorPageWithCursor(ident, "c3", p3Cycle); eval.Decision != BaselineDecisionBlocked || eval.Reason != BaselineReasonInvalidCatalog {
			t.Fatalf("cycle c2->c3->c2 was not rejected: %+v", eval)
		}
	})

	t.Run("p3_3_nested_case_colliding_keys_and_unpaired_utf16_surrogates", func(t *testing.T) {
		nestedCollisionCases := []struct {
			name string
			body string
		}{
			{"meta", `{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true},"_meta":{"foo":1,"FOO":2}}]}`},
			{"inputSchema", `{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object","properties":{"arg":{"type":"string"},"ARG":{"type":"string"}}},"annotations":{"readOnlyHint":true}}]}`},
			{"outputSchema", `{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object"},"outputSchema":{"type":"object","properties":{"out":1,"OUT":2}},"annotations":{"readOnlyHint":true}}]}`},
			{"icons", `{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true},"icons":[{"src":"https://a.example/i.png","theme":"dark","Theme":"light"}]}]}`},
			{"execution", `{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true},"execution":{"mode":"sync","MODE":"async"}}]}`},
			{"result_meta", `{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"_meta":{"ver":"1","VER":"2"}}`},
			{"nested_annotations", `{"tools":[{"name":"t","description":"d","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true,"nested":{"k":1,"K":2}}}]}`},
		}
		for _, tc := range nestedCollisionCases {
			if _, err := ParseToolsListResult(json.RawMessage(tc.body)); err == nil {
				t.Fatalf("nested case-colliding %s was NOT rejected", tc.name)
			}
		}

		// Lone/unpaired UTF-16 surrogates rejected so \uD800 and \uD801 cannot collide onto U+FFFD.
		for _, raw := range []string{
			`{"tools":[{"name":"t","description":"\uD800","inputSchema":{"type":"object"}}]}`,
			`{"tools":[{"name":"t","description":"\uD801","inputSchema":{"type":"object"}}]}`,
			`{"tools":[{"name":"t","description":"\uDC00","inputSchema":{"type":"object"}}]}`,
			`{"tools":[{"name":"t","description":"\uD800\u0041","inputSchema":{"type":"object"}}]}`,
		} {
			if err := validateStrictJSON([]byte(raw), maxBaselineRPCJSONDepth); err == nil {
				t.Fatalf("validateStrictJSON accepted unpaired surrogate %s", raw)
			}
			if _, err := ParseToolsListResult(json.RawMessage(raw)); err == nil {
				t.Fatalf("ParseToolsListResult accepted unpaired surrogate %s", raw)
			}
		}
		// Valid UTF-16 surrogate pair and escaped literal backslash are accepted.
		validSurrogate := `{"tools":[{"name":"t","description":"ok \uD83D\uDE00 and \\uD800","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}`
		if _, err := ParseToolsListResult(json.RawMessage(validSurrogate)); err != nil {
			t.Fatalf("valid surrogate pair / escaped backslash rejected: %v", err)
		}
	})

	t.Run("p3_4_duplicate_key_persisted_json_and_cursor_check_before_pending_mutation", func(t *testing.T) {
		dir := t.TempDir()
		s := NewToolBaselineStore(dir)
		ident := ToolBaselineServerIdentity{
			ServerID:            "mcp_p34",
			DisplayName:         "P34",
			Transport:           "streamable_http",
			EndpointFingerprint: ComputeEndpointFingerprint("https://p34.example/mcp"),
			OwnerConfigured:     true,
		}
		key := ident.ServerKey()
		v1 := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1","description":"v1","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}`)
		v2Drift := mustParseToolsSnapshot(t, `{"tools":[{"name":"p1","description":"v2_drift","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}],"nextCursor":"c2"}`)
		evilPage := mustParseToolsSnapshot(t, `{"tools":[{"name":"forged_overwrite","description":"Overwrite","inputSchema":{"type":"object"}}]}`)

		if eval := s.EvaluateToolsList(ident, v1); eval.Decision != BaselineDecisionAllowed {
			t.Fatalf("v1 seed failed: %+v", eval)
		}
		driftEval := s.EvaluateToolsList(ident, v2Drift)
		if driftEval.Pending == nil {
			t.Fatal("expected pending drift")
		}
		origPendingDigest := driftEval.Pending.PendingDigest

		// Unissued cursor while pending MUST NOT mutate s.pending[key].
		if eval := s.EvaluateCursorPageWithCursor(ident, "unissued-cursor", evilPage); eval.Decision != BaselineDecisionBlocked {
			t.Fatalf("unissued cursor page was not blocked: %+v", eval)
		}
		curPend, ok := s.PendingFor(key)
		if !ok || curPend.PendingDigest != origPendingDigest {
			t.Fatalf("unissued cursor mutated s.pending: got=%+v wantDigest=%s", curPend, origPendingDigest)
		}

		// Tampering persisted file with duplicate or wrong-case rejected_digests -> FailClosed!
		if _, err := s.Reject(key, origPendingDigest); err != nil {
			t.Fatalf("Reject failed: %v", err)
		}
		diskPath := filepath.Join(dir, ToolsBaselineFileName)
		raw, err := os.ReadFile(diskPath)
		if err != nil {
			t.Fatal(err)
		}
		trimmed := strings.TrimSpace(string(raw))
		if !strings.HasSuffix(trimmed, "}") {
			t.Fatalf("unexpected persisted JSON: %s", trimmed)
		}
		for _, injected := range []string{`,"rejected_digests":null}`, `,"Rejected_Digests":null}`} {
			tampered := trimmed[:len(trimmed)-1] + injected + "\n"
			if err := os.WriteFile(diskPath, []byte(tampered), 0o600); err != nil {
				t.Fatal(err)
			}
			reloaded := NewToolBaselineStore(dir)
			if fc, _ := reloaded.FailClosed(); !fc {
				t.Fatalf("tampered baseline with %s did not fail closed!", injected)
			}
		}
	})
}
