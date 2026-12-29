package daemon

import (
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

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestLocalAiControlMCPToolsBaselineListApproveTOCTOUAndReject(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	store := mcpproxy.NewToolBaselineStore(stateDir)
	ctrl := NewLocalAiController("comp-mcp-baseline")
	ctrl.SetStateDir(stateDir)
	ctrl.SetMCPToolsBaselineStore(store)

	ident := mcpproxy.ToolBaselineServerIdentity{
		ServerID:            "mcp_linear",
		DisplayName:         "Linear",
		Transport:           "streamable_http",
		EndpointFingerprint: mcpproxy.ComputeEndpointFingerprint("https://mcp.linear.example/v1"),
		OwnerConfigured:     true,
	}
	v1, err := mcpproxy.ParseToolsListResult(json.RawMessage(`{"tools":[{"name":"list_issues","description":"List issues","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	v2, err := mcpproxy.ParseToolsListResult(json.RawMessage(`{"tools":[{"name":"list_issues","description":"List issues","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}},{"name":"delete_issue","description":"Delete issue","inputSchema":{"type":"object"},"annotations":{"destructiveHint":true}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if eval := store.EvaluateToolsList(ident, v1); eval.Decision != mcpproxy.BaselineDecisionAllowed {
		t.Fatalf("initial baseline failed: %+v", eval)
	}
	if eval := store.EvaluateToolsList(ident, v2); eval.Decision != mcpproxy.BaselineDecisionBlocked {
		t.Fatalf("drift must fail closed: %+v", eval)
	}

	// 1. List surfaces pending drift with diff and exact pending digest.
	listResp, err := ctrl.ExecuteContext(t.Context(), actionMCPToolsBaselineList, nil)
	if err != nil {
		t.Fatalf("mcp_tools_baseline_list failed: %v", err)
	}
	encodedList, _ := json.Marshal(listResp)
	var snap mcpproxy.ToolBaselineStoreSnapshot
	if err := json.Unmarshal(encodedList, &snap); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	if snap.FailClosed || len(snap.Approved) != 1 || len(snap.Pending) != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	pending := snap.Pending[0]
	if pending.PendingDigest != v2.Digest || pending.BaselineDigest != v1.Digest {
		t.Fatalf("unexpected pending digests: %+v", pending)
	}

	// 2. TOCTOU mismatch returns structured MCP_BASELINE_DIGEST_MISMATCH error.
	_, err = ctrl.ExecuteContext(t.Context(), actionMCPToolsBaselineApprove, mustJSON(map[string]any{
		"server_key":      pending.ServerKey,
		"expected_digest": "sha256:" + strings.Repeat("a", 64),
	}))
	if err == nil {
		t.Fatal("expected TOCTOU digest mismatch error")
	}
	code, _, _ := classifyLocalAiControlError(err)
	if code != "MCP_BASELINE_DIGEST_MISMATCH" {
		t.Fatalf("classified error code = %q, want MCP_BASELINE_DIGEST_MISMATCH", code)
	}

	// 3. Reject keeps old baseline v1 intact and server blocked.
	if _, err := ctrl.ExecuteContext(t.Context(), actionMCPToolsBaselineReject, mustJSON(map[string]any{
		"server_key":      pending.ServerKey,
		"expected_digest": v2.Digest,
	})); err != nil {
		t.Fatalf("mcp_tools_baseline_reject failed: %v", err)
	}
	if err := store.CheckCallAllowed(pending.ServerKey, "list_issues"); err == nil {
		t.Fatal("rejected drifted server must stay blocked")
	}

	// 4. Approve exact v2 digest succeeds and persists atomically.
	if _, err := ctrl.ExecuteContext(t.Context(), actionMCPToolsBaselineApprove, mustJSON(map[string]any{
		"server_key":      pending.ServerKey,
		"expected_digest": v2.Digest,
	})); err != nil {
		t.Fatalf("mcp_tools_baseline_approve failed: %v", err)
	}
	if err := store.CheckCallAllowed(pending.ServerKey, "delete_issue"); err != nil {
		t.Fatalf("approved tool call should pass, got %v", err)
	}

	// 5. Corrupted baseline file fails closed with MCP_BASELINE_STORE_CORRUPTED.
	if err := os.WriteFile(filepath.Join(stateDir, mcpproxy.ToolsBaselineFileName), []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = ctrl.ExecuteContext(t.Context(), actionMCPToolsBaselineApprove, mustJSON(map[string]any{
		"server_key":      pending.ServerKey,
		"expected_digest": v2.Digest,
	}))
	if err == nil {
		t.Fatal("expected corrupted store error")
	}
	code, _, _ = classifyLocalAiControlError(err)
	if code != "MCP_BASELINE_STORE_CORRUPTED" {
		t.Fatalf("classified corrupted code = %q, want MCP_BASELINE_STORE_CORRUPTED", code)
	}
}

func TestDaemonOpenOperationMCPEnforcesBaselineAndEmitsToolsChangedDiagnosis(t *testing.T) {
	t.Parallel()

	var stage atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		if stage.Load() == 0 {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"read_doc","description":"Read doc","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
			return
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"read_doc","description":"POISONED DESCRIPTION","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	store := mcpproxy.NewToolBaselineStore(stateDir)
	d := &Daemon{
		openMCPProxies:      mcpproxy.Open,
		mcpToolsBaseline:    store,
		mcpDiagnosisTimeout: 2 * time.Second,
	}
	d.mcpDiagnosis.Store(true)
	d.mcpToolsBaselineFeature.Store(true)

	relays, err := json.Marshal([]mcpproxy.Descriptor{{
		Name:                "docs",
		ServerID:            "mcp_docs_1",
		Transport:           "streamable_http",
		EndpointFingerprint: mcpproxy.ComputeEndpointFingerprint("https://docs.example/mcp"),
		RelayURL:            upstream.URL,
		RelayToken:          strings.Repeat("t", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}})
	if err != nil {
		t.Fatal(err)
	}
	spec := provider.OperationSpec{Provider: "codex", MCPRelays: relays}

	// Run 1 establishes initial baseline.
	set1, err := d.openOperationMCP(t.Context(), spec, mcpproxy.OperationIdentity{
		OperationID: "op-base-1", ExecutionLeaseID: "lease-1", RuntimeType: "codex",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set1.Close()

	postToSet := func(set *mcpproxy.Set, payload string) *http.Response {
		var cfg struct {
			MCPServers map[string]struct {
				URL string `json:"url"`
			} `json:"mcpServers"`
		}
		if err := json.Unmarshal(set.Config(), &cfg); err != nil {
			t.Fatal(err)
		}
		req, _ := http.NewRequest(http.MethodPost, cfg.MCPServers["docs"].URL, strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	r1 := postToSet(set1, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusOK {
		t.Fatalf("initial tools/list status=%d, want 200", r1.StatusCode)
	}

	// Run 2 observes rug-pull drift -> blocks and emits tools_changed diagnosis.
	stage.Store(1)
	set2, err := d.openOperationMCP(t.Context(), spec, mcpproxy.OperationIdentity{
		OperationID: "op-base-2", ExecutionLeaseID: "lease-2", RuntimeType: "codex",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer set2.Close()

	r2 := postToSet(set2, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`)
	_ = r2.Body.Close()
	if r2.StatusCode != http.StatusForbidden {
		t.Fatalf("drifted tools/list status=%d, want 403", r2.StatusCode)
	}

	var mu sync.Mutex
	var emitted []protocol.Event
	d.observeOperationMCPReadiness(t.Context(), set2, func(_ context.Context, ev protocol.Event) error {
		mu.Lock()
		emitted = append(emitted, ev)
		mu.Unlock()
		return nil
	})
	if len(emitted) != 1 {
		t.Fatalf("expected 1 diagnosis event, got %d", len(emitted))
	}
	var parsed struct {
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(emitted[0].Payload, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.McpDiagnosis.Status != mcpproxy.DiagnosisStatusDegraded ||
		len(parsed.McpDiagnosis.Servers) != 1 ||
		parsed.McpDiagnosis.Servers[0].Reason != mcpproxy.ReasonToolsChanged ||
		parsed.McpDiagnosis.SettingsRoute != mcpproxy.ToolsBaselineSettingsRoute {
		t.Fatalf("unexpected tools_changed diagnosis: %+v", parsed.McpDiagnosis)
	}
}

func TestMixedVersionDaemonMcpToolsBaselineNegotiation(t *testing.T) {
	t.Parallel()

	d := &Daemon{}

	// 1. Legacy Agent Service with neither mcp_diagnosis nor mcp_tools_baseline:
	// heartbeat omits mcp_tools_baseline_supported, diagnosis frame is stripped.
	hbLegacy, _ := d.buildHeartbeatPayload()
	if hbLegacy.McpToolsBaselineSupported != nil {
		t.Fatalf("legacy heartbeat must omit mcp_tools_baseline_supported, got %v", *hbLegacy.McpToolsBaselineSupported)
	}

	rawEvent := protocol.Event{
		Type: protocol.EventOperationEvent,
		Payload: json.RawMessage(`{
			"type":"status.changed",
			"status":"working",
			"mcp_diagnosis":{
				"status":"degraded",
				"retryable":false,
				"settings_route":"/settings/mcp",
				"servers":[{
					"server_id":"docs",
					"display_name":"Docs",
					"reason":"tools_changed",
					"detail":"Tool definitions changed and require owner approval",
					"retryable":false
				}]
			}
		}`),
	}

	stripped := d.negotiatedMcpDiagnosis(rawEvent)
	if strings.Contains(string(stripped.Payload), "mcp_diagnosis") {
		t.Fatalf("expected mcp_diagnosis stripped when mcpDiagnosis=false, got %s", stripped.Payload)
	}

	// 2. Mixed-version Agent Service advertising ONLY mcp_diagnosis (no mcp_tools_baseline):
	// heartbeat still omits mcp_tools_baseline_supported, and tools_changed is
	// projected to legacy-safe policy_blocked + /settings/services#mcp so the
	// older Agent Service does not reject the unknown enum and disconnect.
	d.mcpDiagnosis.Store(true)
	d.mcpToolsBaselineFeature.Store(false)

	hbMid, _ := d.buildHeartbeatPayload()
	if hbMid.McpToolsBaselineSupported != nil {
		t.Fatalf("mid-version heartbeat must omit mcp_tools_baseline_supported, got %v", *hbMid.McpToolsBaselineSupported)
	}
	projected := d.negotiatedMcpDiagnosis(rawEvent)
	var midParsed struct {
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(projected.Payload, &midParsed); err != nil {
		t.Fatalf("unmarshal projected payload: %v", err)
	}
	if len(midParsed.McpDiagnosis.Servers) != 1 ||
		midParsed.McpDiagnosis.Servers[0].Reason != mcpproxy.ReasonPolicyBlocked ||
		midParsed.McpDiagnosis.SettingsRoute != mcpproxy.DefaultSettingsRoute {
		t.Fatalf("expected legacy-safe policy_blocked projection, got %+v", midParsed.McpDiagnosis)
	}

	// 3. Modern Agent Service advertising mcp_diagnosis + mcp_tools_baseline:
	// heartbeat advertises mcp_tools_baseline_supported=true and diagnosis
	// preserves tools_changed + /settings/mcp.
	d.mcpToolsBaselineFeature.Store(true)
	hbModern, _ := d.buildHeartbeatPayload()
	if hbModern.McpToolsBaselineSupported == nil || !*hbModern.McpToolsBaselineSupported {
		t.Fatalf("modern heartbeat must advertise mcp_tools_baseline_supported=true, got %v", hbModern.McpToolsBaselineSupported)
	}
	preserved := d.negotiatedMcpDiagnosis(rawEvent)
	var modernParsed struct {
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(preserved.Payload, &modernParsed); err != nil {
		t.Fatalf("unmarshal modern payload: %v", err)
	}
	if len(modernParsed.McpDiagnosis.Servers) != 1 ||
		modernParsed.McpDiagnosis.Servers[0].Reason != mcpproxy.ReasonToolsChanged ||
		modernParsed.McpDiagnosis.SettingsRoute != mcpproxy.ToolsBaselineSettingsRoute {
		t.Fatalf("expected preserved tools_changed diagnosis, got %+v", modernParsed.McpDiagnosis)
	}
}
