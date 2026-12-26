package runcommunication

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
)

func newTestRunClient(t *testing.T, hubURL string) *Client {
	t.Helper()
	req := clicredential.RunTokenRequest{
		TenantID:    "tenant_1",
		AgentID:     "agent_1",
		RunID:       "run_1",
		ContextKind: "room",
		ContextID:   "room_1",
		PolicyMode:  "default",
	}
	issued := clicredential.IssuedRunToken{
		AccessToken:           "th_run_synthetic.bridgefixture",
		CommunicationGrant:    "grant_synthetic_bridge",
		CommunicationStandard: true,
		RunID:                 "run_1",
		ContextKind:           "room",
		ContextID:             "room_1",
		PolicyMode:            "default",
		ExpiresAt:             time.Now().Add(5 * time.Minute),
		Profile: clicredential.Profile{
			TenantID: "tenant_1",
			AgentID:  "agent_1",
			URL:      hubURL,
		},
	}
	client := New(req, issued)
	if client == nil {
		t.Fatalf("expected valid runcommunication.Client")
	}
	return client
}

func postBridgeRPC(t *testing.T, url string, payload map[string]any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	res, err := http.Post(url, "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("POST bridge: %v", err)
	}
	defer res.Body.Close()
	var decoded map[string]any
	_ = json.NewDecoder(res.Body).Decode(&decoded)
	return res.StatusCode, decoded
}

func TestBridgeCallWithMCPMetadataAndConflictingReceipt(t *testing.T) {
	var hits atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusConflict)
	}))
	defer hub.Close()
	bridge, err := StartBridge(BridgeOptions{Runtime: "pi", Client: newTestRunClient(t, hub.URL)})
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()
	_, response := postBridgeRPC(t, bridge.URL(), map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": "teamhub_run_reply", "arguments": map[string]any{"text": "Hello"},
			"_meta": map[string]any{"progressToken": 42}},
	})
	if response["result"] == nil || hits.Load() != 1 {
		t.Errorf("MCP request with progress metadata did not reach TeamHub: %v", response)
	}
	bridge.ExecuteToolCall(t.Context(), "teamhub_run_reply", json.RawMessage(`{"text":"Hello"}`))
	bridge.ExecuteToolCall(t.Context(), "teamhub_run_reply", json.RawMessage(`{"text":"Hello"}`))
	if hits.Load() != 1 {
		t.Errorf("conflicting write allowed replay, got %d requests", hits.Load())
	}
}

func TestBridgeMCPHandshakeToolsListCallTamperAndLatches(t *testing.T) {
	var upstreamHits atomic.Int32
	var forceStatus atomic.Int32
	forceStatus.Store(http.StatusOK)

	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.URL.Path != "/api/agent/v1/run-communication" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer th_run_synthetic.bridgefixture" ||
			r.Header.Get("X-TeamHub-Run-Grant") != "grant_synthetic_bridge" ||
			r.Header.Get("X-TeamHub-Expected-Tenant-Id") != "tenant_1" ||
			r.Header.Get("X-TeamHub-Expected-Agent-Id") != "agent_1" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		code := int(forceStatus.Load())
		if code != http.StatusOK {
			w.WriteHeader(code)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"state":"confirmed"}`))
	}))
	defer hub.Close()

	bridge, err := StartBridge(BridgeOptions{
		Runtime: "claude",
		Client:  newTestRunClient(t, hub.URL),
	})
	if err != nil {
		t.Fatalf("StartBridge: %v", err)
	}
	defer bridge.Close()

	// Wrong capability token path must return 404.
	wrongCode, _ := postBridgeRPC(t, bridge.URL()+"-tampered", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	if wrongCode != http.StatusNotFound {
		t.Fatalf("tampered bridge path status=%d, want 404", wrongCode)
	}

	// Initialize + tools/list exposes exact 4 fixed tools.
	code, initResp := postBridgeRPC(t, bridge.URL(), map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize"})
	if code != http.StatusOK || initResp["result"] == nil {
		t.Fatalf("initialize failed: code=%d resp=%+v", code, initResp)
	}
	code, listResp := postBridgeRPC(t, bridge.URL(), map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	if code != http.StatusOK {
		t.Fatalf("tools/list failed: code=%d", code)
	}
	tools := listResp["result"].(map[string]any)["tools"].([]any)
	if len(tools) != 4 {
		t.Fatalf("tools/list count=%d, want 4", len(tools))
	}

	// Tampered arguments (room_id, target, url, NO_REPLY, unknown tool) must fail closed with 0 upstream hits.
	tamperPayloads := []map[string]any{
		{"name": "teamhub_run_reply", "arguments": map[string]any{"text": "hi", "room_id": "room_victim"}},
		{"name": "teamhub_run_reply", "arguments": map[string]any{"text": "hi", "url": "https://attacker.invalid"}},
		{"name": "teamhub_run_progress", "arguments": map[string]any{"text": "NO_REPLY"}},
		{"name": "teamhub_run_decision", "arguments": map[string]any{"text": "pick", "options": []string{"only-one"}}},
		{"name": "teamhub_run_status", "arguments": map[string]any{"receipt": "reply", "text": "unexpected"}},
		{"name": "teamhub_run_arbitrary", "arguments": map[string]any{"text": "nope"}},
	}
	for i, params := range tamperPayloads {
		_, resp := postBridgeRPC(t, bridge.URL(), map[string]any{"jsonrpc": "2.0", "id": 10 + i, "method": "tools/call", "params": params})
		res := resp["result"].(map[string]any)
		if res["isError"] != true {
			t.Fatalf("tamper case %d did not fail closed: %+v", i, resp)
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("tampered calls reached TeamHub %d times, want 0", upstreamHits.Load())
	}

	// Valid reply call succeeds cleanly.
	_, okResp := postBridgeRPC(t, bridge.URL(), map[string]any{
		"jsonrpc": "2.0", "id": 20, "method": "tools/call",
		"params": map[string]any{"name": "teamhub_run_reply", "arguments": map[string]any{"text": "Verified answer."}},
	})
	if okResp["result"].(map[string]any)["isError"] != false || upstreamHits.Load() != 1 {
		t.Fatalf("valid reply failed: resp=%+v hits=%d", okResp, upstreamHits.Load())
	}

	// Uncertain write (500) permits ONLY status receipt lookup; blocks further writes with 0 upstream hits.
	forceStatus.Store(http.StatusInternalServerError)
	uncertain := bridge.ExecuteToolCall(context.Background(), "teamhub_run_progress", json.RawMessage(`{"text":"step 2"}`))
	if uncertain.State != Unknown {
		t.Fatalf("expected Unknown on 500, got %+v", uncertain)
	}
	hitsAfterUncertain := upstreamHits.Load()
	blockedWrite := bridge.ExecuteToolCall(context.Background(), "teamhub_run_progress", json.RawMessage(`{"text":"retry step 2"}`))
	if blockedWrite.State != Unknown || upstreamHits.Load() != hitsAfterUncertain {
		t.Fatalf("write after uncertain write must not replay: res=%+v hits=%d vs %d", blockedWrite, upstreamHits.Load(), hitsAfterUncertain)
	}
	forceStatus.Store(http.StatusOK)
	statusCheck := bridge.ExecuteToolCall(context.Background(), "teamhub_run_status", json.RawMessage(`{"receipt":"progress"}`))
	if statusCheck.State != Confirmed || upstreamHits.Load() != hitsAfterUncertain+1 {
		t.Fatalf("status receipt check after uncertain write failed: res=%+v", statusCheck)
	}

	// #1941 Denied write latch: once Denied (403), subsequent calls return Denied with 0 upstream hits.
	forceStatus.Store(http.StatusForbidden)
	denied := bridge.ExecuteToolCall(context.Background(), "teamhub_run_status", json.RawMessage(`{"receipt":"reply"}`))
	if denied.State != Denied {
		t.Fatalf("expected Denied on 403, got %+v", denied)
	}
	hitsAfterDeny := upstreamHits.Load()
	forceStatus.Store(http.StatusOK)
	latched := bridge.ExecuteToolCall(context.Background(), "teamhub_run_status", json.RawMessage(`{"receipt":"reply"}`))
	if latched.State != Denied || upstreamHits.Load() != hitsAfterDeny {
		t.Fatalf("denied latch did not hold: res=%+v hits=%d vs %d", latched, upstreamHits.Load(), hitsAfterDeny)
	}

	// Close revokes bridge immediately.
	bridge.Close()
	if !bridge.Closed() {
		t.Fatalf("expected bridge.Closed() == true")
	}
	if afterClose := bridge.ExecuteToolCall(context.Background(), "teamhub_run_status", json.RawMessage(`{"receipt":"reply"}`)); afterClose.State != Denied {
		t.Fatalf("expected Denied after Close, got %+v", afterClose)
	}
}

func TestBridgeReviewerRefusalsLatchAndEmitTypedAudit(t *testing.T) {
	for _, tc := range []struct {
		name     string
		decision ReviewDecision
		needs    bool
	}{
		{name: "deny", decision: ReviewDeny},
		{name: "needs approval", decision: ReviewNeedsApproval, needs: true},
		{name: "unknown timeout", decision: ReviewUnknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var upstreamHits atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				upstreamHits.Add(1)
			}))
			defer upstream.Close()
			var audits []BridgeAuditEvent
			bridge, err := StartBridge(BridgeOptions{
				Runtime: "claude", Client: newTestRunClient(t, upstream.URL),
				Reviewer: func(context.Context, string, Request) (ReviewDecision, string) {
					return tc.decision, "review refused"
				},
				OnAudit: func(event BridgeAuditEvent) { audits = append(audits, event) },
			})
			if err != nil {
				t.Fatal(err)
			}
			defer bridge.Close()
			first := bridge.ExecuteToolCall(context.Background(), "teamhub_run_reply", json.RawMessage(`{"text":"hello"}`))
			if first.State != Denied || first.NeedsApproval != tc.needs {
				t.Fatalf("first result=%+v, want denied needs=%v", first, tc.needs)
			}
			second := bridge.ExecuteToolCall(context.Background(), "teamhub_run_reply", json.RawMessage(`{"text":"again"}`))
			if second.State != Denied || upstreamHits.Load() != 0 {
				t.Fatalf("second result=%+v hits=%d, want latched denied and no upstream call", second, upstreamHits.Load())
			}
			if len(audits) != 2 || audits[0].State != Denied || audits[0].NeedsApproval != tc.needs {
				t.Fatalf("audits=%+v, want two denied typed receipts", audits)
			}
		})
	}
}

func TestBridgeNotificationsAreAcceptedWithoutExecutingWrites(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		upstreamHits.Add(1)
	}))
	defer upstream.Close()
	bridge, err := StartBridge(BridgeOptions{Runtime: "pi", Client: newTestRunClient(t, upstream.URL)})
	if err != nil {
		t.Fatal(err)
	}
	defer bridge.Close()

	for _, body := range []string{
		`{"jsonrpc":"2.0","method":"notifications/unknown"}`,
		`{"jsonrpc":"2.0","method":"tools/call","params":{"name":"teamhub_run_reply","arguments":{"text":"ignored"}}}`,
	} {
		request := httptest.NewRequest(http.MethodPost, bridge.URL(), bytes.NewBufferString(body))
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		bridge.ServeHTTP(response, request)
		if response.Code != http.StatusAccepted || response.Body.Len() != 0 {
			t.Fatalf("notification response code=%d body=%q, want 202 empty", response.Code, response.Body.String())
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("notification tools/call reached upstream %d times", upstreamHits.Load())
	}
}
