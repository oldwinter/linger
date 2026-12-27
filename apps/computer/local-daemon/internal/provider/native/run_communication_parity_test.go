package native

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

type stubInnerRuntime struct {
	seenSpec RunSpec
	outcome  chan Outcome
}

func (s *stubInnerRuntime) Start(_ context.Context, _ string, spec RunSpec) (*Run, error) {
	s.seenSpec = spec
	events := make(chan Event)
	close(events)
	return &Run{
		Events:  events,
		Outcome: s.outcome,
	}, nil
}

func newParityRunClient(t *testing.T, hubURL string, standard bool) *runcommunication.Client {
	t.Helper()
	client := runcommunication.New(
		clicredential.RunTokenRequest{
			TenantID: "tenant_parity", AgentID: "agent_parity",
			RunID: "run_parity", ContextKind: "room", ContextID: "room_parity", PolicyMode: "default",
		},
		clicredential.IssuedRunToken{
			AccessToken:           "th_run_synthetic.parityfixture",
			CommunicationGrant:    "grant_synthetic_parity",
			CommunicationStandard: standard,
			RunID:                 "run_parity", ContextKind: "room", ContextID: "room_parity", PolicyMode: "default",
			ExpiresAt: time.Now().Add(5 * time.Minute),
			Profile:   clicredential.Profile{TenantID: "tenant_parity", AgentID: "agent_parity", URL: hubURL},
		},
	)
	if client == nil {
		t.Fatalf("failed to create parity runcommunication.Client")
	}
	return client
}

func TestRunCommunicationFiveRuntimeParityMatrix(t *testing.T) {
	t.Parallel()
	for _, kind := range []string{"codex", "claude", "antigravity", "pi", "dsh"} {
		if !RuntimeSupportsRunCommunication(kind) {
			t.Fatalf("runtime %q must support unified run communication", kind)
		}
	}

	// Verify Codex retains its native tool surface contract.
	t.Run("codex_native_contract_preserved", func(t *testing.T) {
		t.Parallel()
		spec := RunSpec{
			CodexVersion:        "codex-cli 0.179.0",
			Communication:       newParityRunClient(t, "http://127.0.0.1:1", true),
			CodexPermissionHook: &permission.CodexHook{StopHook: true},
		}
		if !codexRunToolsEnabled(spec) {
			t.Fatalf("expected Codex native run tools enabled")
		}
		// ReadOnlySweep must disable Codex run tools fail-closed.
		sweep := spec
		sweep.CodexPermissionHook = &permission.CodexHook{StopHook: true, ReadOnlySweep: true}
		if codexRunToolsEnabled(sweep) {
			t.Fatalf("Codex ReadOnlySweep must disable run tools")
		}
	})

	// Parameterized parity matrix across all 4 newly unified runtimes.
	for _, kind := range []string{"claude", "antigravity", "pi", "dsh"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			var upstreamHits atomic.Int32
			var statusCode atomic.Int32
			statusCode.Store(http.StatusOK)

			hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				upstreamHits.Add(1)
				if r.Header.Get("X-TeamHub-Run-Grant") != "grant_synthetic_parity" {
					http.Error(w, "bad grant", http.StatusForbidden)
					return
				}
				code := int(statusCode.Load())
				if code != http.StatusOK {
					w.WriteHeader(code)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"state":"confirmed"}`))
			}))
			defer hub.Close()

			profile := Profile{ManagedMCPExtension: "/abs/pi-managed-mcp-ext.mjs"}
			review := &runCommunicationReviewer{verdict: permission.Allow}
			audits := make(chan runcommunication.BridgeAuditEvent, 16)
			reviewer := &permission.Reviewer{
				Requester:   review,
				Environment: permission.Environment{RuntimeVersion: "1.0.0"},
			}
			spec := RunSpec{
				Communication:        newParityRunClient(t, hub.URL, true),
				ObserveCommunication: func(a runcommunication.BridgeAuditEvent) { audits <- a },
				PermissionReviewer:   reviewer,
				SystemPrompt:         "Base system prompt.",
				MCPServers:           json.RawMessage(`{"mcpServers":{"existing":{"type":"http","url":"http://127.0.0.1:9999/mcp"}}}`),
			}
			if kind == "claude" {
				spec.ClaudePolicy = &ClaudeToolPolicy{Workspace: t.TempDir()}
			}

			// 1. ReadOnlySweep must NEVER start a bridge or expose MCP run tools.
			sweepSpec := spec
			if kind == "claude" {
				sweepSpec.ClaudePolicy = &ClaudeToolPolicy{Workspace: t.TempDir(), ReadOnlySweep: true}
			} else {
				sweepSpec.PermissionReviewer = &permission.Reviewer{
					Requester:   review,
					Environment: permission.Environment{RuntimeVersion: "1.0.0", PolicyMode: permission.PolicyModeReadOnlySweep},
				}
			}
			if b, _, enabled, err := StartRunCommunicationBridgeForSpec(kind, profile, sweepSpec); err != nil || enabled || b != nil {
				t.Fatalf("%s ReadOnlySweep unexpectedly mounted bridge: enabled=%v err=%v", kind, enabled, err)
			}

			// 2. PrepareOnly must NEVER start a bridge.
			prepSpec := spec
			prepSpec.PrepareOnly = true
			if b, _, enabled, err := StartRunCommunicationBridgeForSpec(kind, profile, prepSpec); err != nil || enabled || b != nil {
				t.Fatalf("%s PrepareOnly unexpectedly mounted bridge: enabled=%v err=%v", kind, enabled, err)
			}

			// 3. Normal Room Run mounts bridge cleanly, preserves existing MCP servers,
			//    keeps residentMCPShape & acpMCPServers compatible, and revokes on Outcome.
			inner := &stubInnerRuntime{outcome: make(chan Outcome, 1)}
			wrapped := wrapRunCommunicationRuntime(kind, profile, inner)
			run, err := wrapped.Start(context.Background(), "hello", spec)
			if err != nil {
				t.Fatalf("%s wrapped Start: %v", kind, err)
			}

			// Confirm instructions and MCP server entry were injected cleanly.
			if !strings.Contains(inner.seenSpec.SystemPrompt, "teamhub_run_reply") {
				t.Fatalf("%s missing run tool instructions in SystemPrompt", kind)
			}
			_, servers, ok := decodeMCPDocument(inner.seenSpec.MCPServers)
			if !ok {
				t.Fatalf("%s produced invalid MCPServers JSON", kind)
			}
			if servers["existing"] == nil || servers[RunCommunicationMCPServerName] == nil {
				t.Fatalf("%s missing existing or %s server: %+v", kind, RunCommunicationMCPServerName, servers)
			}
			bridgeURL := servers[RunCommunicationMCPServerName].(map[string]any)["url"].(string)
			if kind == "pi" && servers[RunCommunicationMCPServerName].(map[string]any)["exposure"] != "direct" {
				t.Fatal("Pi would defer the run tools behind tool search")
			}

			// Verify residentMCPShape compatibility (Claude, Antigravity, Pi) and ACP compatibility (Antigravity, DSH).
			shape, targets, eligible := residentMCPShape(inner.seenSpec.MCPServers)
			if !eligible || shape == "" || targets[RunCommunicationMCPServerName] != bridgeURL {
				t.Fatalf("%s bridge broke residentMCPShape: eligible=%v targets=%+v", kind, eligible, targets)
			}
			if kind == "antigravity" || kind == "dsh" {
				acpServers, acpErr := acpMCPServersWithOptions(inner.seenSpec.MCPServers, acpMCPOptions{SkipUnsupportedHTTPTransports: true})
				if acpErr != nil || len(acpServers) != 2 {
					t.Fatalf("%s acpMCPServersWithOptions failed: len=%d err=%v", kind, len(acpServers), acpErr)
				}
			}
			if kind == "claude" {
				wantTool := "mcp__" + RunCommunicationMCPServerName + "__teamhub_run_reply"
				if !slices.Contains(inner.seenSpec.ClaudePolicy.MCPToolNames, wantTool) {
					t.Fatalf("claude policy missing authorized MCP tool %q: %+v", wantTool, inner.seenSpec.ClaudePolicy.MCPToolNames)
				}
			}

			// Execute real Streamable-HTTP MCP tool calls against the live bridge.
			callTool := func(id int, toolName string, args map[string]any) (int, map[string]any) {
				payload, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      id,
					"method":  "tools/call",
					"params":  map[string]any{"name": toolName, "arguments": args},
				})
				res, postErr := http.Post(bridgeURL, "application/json", bytes.NewReader(payload))
				if postErr != nil {
					return 0, nil
				}
				defer res.Body.Close()
				var body map[string]any
				_ = json.NewDecoder(res.Body).Decode(&body)
				return res.StatusCode, body
			}

			// Tampered room_id rejected with 0 upstream TeamHub hits.
			httpCode, tamperResp := callTool(1, "teamhub_run_reply", map[string]any{"text": "hi", "room_id": "room_hijack"})
			if httpCode != http.StatusOK || tamperResp["result"].(map[string]any)["isError"] != true || upstreamHits.Load() != 0 {
				t.Fatalf("%s tampered room_id was not blocked: code=%d resp=%+v hits=%d", kind, httpCode, tamperResp, upstreamHits.Load())
			}

			// Authorized reply succeeds through PermissionReviewer + pinned TeamHub.
			httpCode, replyResp := callTool(2, "teamhub_run_reply", map[string]any{"text": "Hello from " + kind})
			if httpCode != http.StatusOK || replyResp["result"].(map[string]any)["isError"] != false || upstreamHits.Load() != 1 {
				t.Fatalf("%s valid reply failed: code=%d resp=%+v hits=%d", kind, httpCode, replyResp, upstreamHits.Load())
			}

			// #1941 Denied write latch: 403 once -> next write returns denied with 0 upstream hits.
			statusCode.Store(http.StatusForbidden)
			_, denyResp := callTool(3, "teamhub_run_progress", map[string]any{"text": "progress 1"})
			if denyResp["result"].(map[string]any)["isError"] != true {
				t.Fatalf("%s expected denied error on 403", kind)
			}
			hitsAfterDeny := upstreamHits.Load()
			for _, want := range []runcommunication.State{runcommunication.Denied, runcommunication.Confirmed, runcommunication.Denied} {
				select {
				case a := <-audits:
					events := CommunicationEvents("call", a)
					if a.State != want || events[0].ToolName != "teamhub_run_"+a.Action ||
						events[0].Input["run_communication_action"] != a.Action || len(events[0].Input) != 1 ||
						events[1].IsError != (want != runcommunication.Confirmed) {
						t.Fatalf("missing typed communication receipt: %+v", events)
					}
				default:
					t.Fatal("bridge did not publish its receipt")
				}
			}
			statusCode.Store(http.StatusOK)
			_, latchedResp := callTool(4, "teamhub_run_progress", map[string]any{"text": "retry should latch"})
			if latchedResp["result"].(map[string]any)["isError"] != true || upstreamHits.Load() != hitsAfterDeny {
				t.Fatalf("%s denied latch failed to block retry: resp=%+v hits=%d vs %d", kind, latchedResp, upstreamHits.Load(), hitsAfterDeny)
			}

			// Complete the Operation Outcome and verify immediate bridge revocation.
			inner.outcome <- Outcome{Status: statusCompleted}
			close(inner.outcome)
			out := <-run.Outcome
			if out.Status != statusCompleted {
				t.Fatalf("%s outcome status=%q, want completed", kind, out.Status)
			}
			// Wait briefly for deferred bridge.Close() to close the listener.
			deadline := time.Now().Add(2 * time.Second)
			revoked := false
			for time.Now().Before(deadline) {
				code, _ := callTool(5, "teamhub_run_status", map[string]any{"receipt": "reply"})
				if code == 0 || code == http.StatusServiceUnavailable {
					revoked = true
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if !revoked {
				t.Fatalf("%s bridge was not revoked after Operation outcome settled", kind)
			}
		})
	}
}

func TestRunCommunicationCancelRevokesBeforeOutcome(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	inner := &stubInnerRuntime{outcome: make(chan Outcome, 1)}
	wrapped := wrapRunCommunicationRuntime("claude", Profile{}, inner)
	run, err := wrapped.Start(ctx, "hello", RunSpec{Communication: newParityRunClient(t, "http://127.0.0.1:1", true)})
	if err != nil {
		t.Fatal(err)
	}
	defer close(inner.outcome)
	_, servers, _ := decodeMCPDocument(inner.seenSpec.MCPServers)
	url := servers[RunCommunicationMCPServerName].(map[string]any)["url"].(string)
	cancel()
	deadline := time.Now().Add(2 * time.Second)
	for {
		resp, err := http.Get(url)
		if err != nil {
			break
		}
		if err := resp.Body.Close(); err != nil {
			t.Fatalf("close bridge cancellation probe response: %v", err)
		}
		if time.Now().After(deadline) {
			t.Fatal("bridge still reachable while waiting for cancellation outcome")
		}
		time.Sleep(10 * time.Millisecond)
	}
	inner.outcome <- Outcome{Status: "canceled"}
	if out := <-run.Outcome; out.Status != "canceled" {
		t.Fatal("cancellation lost the terminal outcome")
	}
}

func TestRunCommunicationResolvedInstructions(t *testing.T) {
	t.Parallel()
	base, developer := "base", "developer"
	for _, kind := range []string{"claude", "antigravity", "pi", "dsh"} {
		spec, err := augmentSpecWithRunCommunicationBridge(kind, RunSpec{
			BaseInstructions: &base, DeveloperInstructions: &developer, SystemPrompt: base + "\n" + developer,
		}, "http://127.0.0.1:1/mcp")
		if err != nil {
			t.Fatal(err)
		}
		prompt := spec.SystemPrompt
		if kind == "dsh" {
			prompt = byorComposePrompt("hello", spec, false)
		}
		if strings.Count(prompt, runToolInstructions) != 1 {
			t.Errorf("%s did not get the run instructions exactly once", kind)
		}
	}
}

func runtimeProfileForTest(rt Runtime) Profile {
	if wrapped, ok := rt.(*runCommunicationRuntime); ok {
		return wrapped.profile
	}
	switch typed := rt.(type) {
	case *piRuntime:
		return typed.profile
	case *antigravityRuntime:
		return typed.profile
	case *claudeRuntime:
		return typed.profile
	case *byorACPRuntime:
		return typed.profile
	default:
		panic("unexpected native.Runtime type in test")
	}
}

func TestRunCommunicationPrepareShapeMatchesRunWithoutStartingBridge(t *testing.T) {
	t.Parallel()
	for _, kind := range []string{"claude", "pi", "antigravity"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			profile := Profile{ManagedMCPExtension: "/abs/pi-managed-mcp-ext.mjs"}
			var upstreamHits atomic.Int32
			hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"state":"confirmed"}`))
			}))
			defer hub.Close()
			base := RunSpec{
				PrepareRunCommunicationShape: true,
				Communication:                nil,
				SystemPrompt:                 "resident instructions",
				MCPServers:                   json.RawMessage(`{"mcpServers":{"existing":{"type":"http","url":"http://127.0.0.1:9/existing"}}}`),
			}
			if kind == "claude" {
				base.ClaudePolicy = &ClaudeToolPolicy{Workspace: t.TempDir()}
			}

			preparedInner := &stubInnerRuntime{outcome: make(chan Outcome, 1)}
			prepared := base
			prepared.PrepareOnly = true
			if _, err := wrapRunCommunicationRuntime(kind, profile, preparedInner).Start(t.Context(), "", prepared); err != nil {
				t.Fatalf("prepare: %v", err)
			}
			if preparedInner.seenSpec.RunCommunicationBridgeActive {
				t.Fatal("prepare unexpectedly marked bridge active")
			}

			runInner := &stubInnerRuntime{outcome: make(chan Outcome, 1)}
			runSpec := base
			runSpec.Communication = newParityRunClient(t, hub.URL, true)
			run, err := wrapRunCommunicationRuntime(kind, profile, runInner).Start(t.Context(), "hello", runSpec)
			if err != nil {
				t.Fatalf("run: %v", err)
			}
			_, servers, ok := decodeMCPDocument(runInner.seenSpec.MCPServers)
			if !ok {
				t.Fatal("run MCP config is invalid")
			}
			bridgeURL := servers[RunCommunicationMCPServerName].(map[string]any)["url"].(string)
			payload, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "teamhub_run_reply", "arguments": map[string]any{"text": "hello"}}})
			response, postErr := http.Post(bridgeURL, "application/json", bytes.NewReader(payload))
			if postErr != nil {
				t.Fatal(postErr)
			}
			_ = response.Body.Close()
			if response.StatusCode != http.StatusOK || upstreamHits.Load() != 1 {
				t.Fatalf("bridge call status=%d upstreamHits=%d, want 200 and 1", response.StatusCode, upstreamHits.Load())
			}
			runInner.outcome <- Outcome{Status: statusCompleted}
			select {
			case <-run.Outcome:
			case <-time.After(time.Second):
				t.Fatal("run bridge did not close")
			}

			preparedShape, _, preparedOK := residentMCPShape(preparedInner.seenSpec.MCPServers)
			runShape, _, runOK := residentMCPShape(runInner.seenSpec.MCPServers)
			if !preparedOK || !runOK || preparedShape != runShape {
				t.Fatalf("resident shape mismatch: prepare=(%v,%q) run=(%v,%q)", preparedOK, preparedShape, runOK, runShape)
			}
			if preparedInner.seenSpec.SystemPrompt != runInner.seenSpec.SystemPrompt {
				t.Fatalf("system prompt mismatch: prepare=%q run=%q", preparedInner.seenSpec.SystemPrompt, runInner.seenSpec.SystemPrompt)
			}
		})
	}
}

func TestActiveRunCommunicationToolNamesAreExact(t *testing.T) {
	t.Parallel()
	spec := RunSpec{RunCommunicationBridgeActive: true}
	for _, name := range runcommunication.ToolNames {
		qualified := "mcp__" + RunCommunicationMCPServerName + "__" + name
		if !isActiveRunCommunicationTool(spec, qualified) {
			t.Fatalf("%q was not recognized", qualified)
		}
	}
	for _, name := range []string{
		"mcp__linger_run_comm__teamhub_run_reply_extra",
		"mcp__linger_run_com__teamhub_run_reply",
		"mcp__other__teamhub_run_reply",
		"teamhub_run_reply",
	} {
		if isActiveRunCommunicationTool(spec, name) {
			t.Fatalf("near-miss %q was auto-allowed", name)
		}
	}
	if isActiveRunCommunicationTool(RunSpec{}, "mcp__linger_run_comm__teamhub_run_reply") {
		t.Fatal("inactive bridge tool was auto-allowed")
	}
}
