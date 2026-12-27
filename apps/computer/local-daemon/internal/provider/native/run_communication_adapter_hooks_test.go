package native

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

func runCommunicationQualifiedNames() []string {
	names := make([]string, 0, len(runcommunication.ToolNames))
	for _, name := range runcommunication.ToolNames {
		names = append(names, "mcp__"+RunCommunicationMCPServerName+"__"+name)
	}
	return names
}

func runCommunicationTestReviewer(requester *recordingRequester, dir string) *permission.Reviewer {
	return &permission.Reviewer{
		Requester: requester,
		Timeout:   time.Second,
		Environment: permission.Environment{
			Workspace:  dir,
			PolicyMode: permission.PolicyModeDefault,
		},
	}
}

func waitForRunCommunicationRequesterCount(t *testing.T, requester *recordingRequester, want int) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for requester.count() != want && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if got := requester.count(); got != want {
		t.Fatalf("requester calls=%d, want %d", got, want)
	}
}

func assertNoRunCommunicationRequesterCallAfterAllow(t *testing.T, requester *recordingRequester) {
	t.Helper()
	deadline := time.Now().Add(25 * time.Millisecond)
	for time.Now().Before(deadline) {
		if got := requester.count(); got != 0 {
			t.Fatalf("requester calls=%d after bridge-owned allow, want 0", got)
		}
		time.Sleep(time.Millisecond)
	}
}

func claudeRunCommunicationHookCase(t *testing.T, active bool, tool string, verdict permission.Decision) int {
	t.Helper()
	dir := t.TempDir()
	requester := &recordingRequester{verdict: permission.Verdict{Decision: verdict}}
	turn, wire := claudeHarness(t, RunSpec{
		Dir:                          dir,
		ClaudePolicy:                 &ClaudeToolPolicy{MCPToolNames: []string{tool}},
		PermissionReviewer:           runCommunicationTestReviewer(requester, dir),
		RunCommunicationBridgeActive: active,
	})
	raw, err := json.Marshal(map[string]any{
		"subtype": "can_use_tool", "tool_name": tool, "input": map[string]any{}, "tool_use_id": "tool-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	turn.review(claudeFrame{RequestID: "review-1", Request: raw})
	if active && isQualifiedRunCommunicationTool(tool) {
		line := wire.await(t, 1)[0]
		if !strings.Contains(line, `"behavior":"allow"`) || !strings.Contains(line, `"toolUseID":"tool-1"`) {
			t.Fatalf("active qualified Claude review response=%s, want allow for tool-1", line)
		}
		assertNoRunCommunicationRequesterCallAfterAllow(t, requester)
		return requester.count()
	}
	waitForRunCommunicationRequesterCount(t, requester, 1)
	line := wire.await(t, 1)[0]
	if !strings.Contains(line, `"behavior":"deny"`) {
		t.Fatalf("outer Claude review response=%s, want deny", line)
	}
	return requester.count()
}

func TestClaudeTurnRunCommunicationHookReviewOwnership(t *testing.T) {
	t.Parallel()
	for _, qualified := range runCommunicationQualifiedNames() {
		if got := claudeRunCommunicationHookCase(t, true, qualified, permission.Allow); got != 0 {
			t.Fatalf("active qualified tool requester calls=%d, want 0", got)
		}
	}
	qualified := runCommunicationQualifiedNames()[0]
	for _, tool := range []string{"mcp__linger_run_comm__teamhub_run_reply_extra", "mcp__other__teamhub_run_reply"} {
		if got := claudeRunCommunicationHookCase(t, true, tool, permission.Deny); got != 1 {
			t.Fatalf("tool %q requester calls=%d, want 1", tool, got)
		}
	}
	if got := claudeRunCommunicationHookCase(t, false, qualified, permission.Deny); got != 1 {
		t.Fatalf("inactive qualified tool requester calls=%d, want 1", got)
	}
}

func TestActiveQualifiedAdapterBypassStillUsesBridgeReview(t *testing.T) {
	t.Parallel()
	requester := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny}}
	audits := make(chan runcommunication.BridgeAuditEvent, 1)
	bridge, _, enabled, err := StartRunCommunicationBridgeForSpec("claude", Profile{}, RunSpec{
		Communication:        newParityRunClient(t, "http://127.0.0.1:1", true),
		PermissionReviewer:   runCommunicationTestReviewer(requester, t.TempDir()),
		ObserveCommunication: func(event runcommunication.BridgeAuditEvent) { audits <- event },
	})
	if err != nil {
		t.Fatal(err)
	}
	if !enabled || bridge == nil {
		t.Fatal("active qualified run did not start its bridge")
	}
	defer bridge.Close()
	result := bridge.ExecuteToolCall(context.Background(), "teamhub_run_reply", json.RawMessage(`{"text":"hello"}`))
	if result.State != runcommunication.Denied || requester.count() != 1 {
		t.Fatalf("bridge enforcement result=%+v requester calls=%d, want denied and one review", result, requester.count())
	}
	select {
	case audit := <-audits:
		if audit.ToolName != "teamhub_run_reply" || audit.State != runcommunication.Denied {
			t.Fatalf("typed bridge audit=%+v, want denied reply", audit)
		}
	case <-time.After(time.Second):
		t.Fatal("missing typed bridge audit")
	}
}

func runCommunicationSampleInput(tool string) map[string]any {
	switch {
	case strings.HasSuffix(tool, "teamhub_run_status"):
		return map[string]any{"receipt": "reply"}
	case strings.HasSuffix(tool, "teamhub_run_decision"):
		return map[string]any{"text": "choose", "options": []string{"a", "b"}}
	default:
		return map[string]any{"text": "hello"}
	}
}

func runCommunicationSampleRawInput(t *testing.T, tool string) json.RawMessage {
	t.Helper()
	raw, err := json.Marshal(runCommunicationSampleInput(tool))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func antigravityRunCommunicationHookCase(t *testing.T, active bool, tool string, verdict permission.Decision) int {
	t.Helper()
	dir := t.TempDir()
	requester := &recordingRequester{verdict: permission.Verdict{Decision: verdict}}
	var response bytes.Buffer
	turn := &antigravityTurn{
		spec: RunSpec{Dir: dir, RunCommunicationBridgeActive: active, PermissionReviewer: runCommunicationTestReviewer(requester, dir)},
		proc: &acpProcess{conn: newACPConn(&response, nil)}, runCtx: context.Background(), profile: Profile{},
	}
	params, err := json.Marshal(map[string]any{
		"toolCall": map[string]any{"name": tool, "rawInput": runCommunicationSampleInput(tool)},
		"options":  []map[string]string{{"kind": "allow_once", "optionId": "allow"}, {"kind": "reject_once", "optionId": "reject"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	turn.permission(acpFrame{ID: json.RawMessage(`1`), Params: params})
	if active && isQualifiedRunCommunicationTool(tool) {
		if !strings.Contains(response.String(), `"optionId":"allow"`) {
			t.Fatalf("active qualified Antigravity response=%s, want allow_once", response.String())
		}
		waitForRunCommunicationRequesterCount(t, requester, 0)
		return requester.count()
	}
	waitForRunCommunicationRequesterCount(t, requester, 1)
	if !strings.Contains(response.String(), `"optionId":"reject"`) {
		t.Fatalf("outer Antigravity response=%s, want reject_once", response.String())
	}
	return requester.count()
}

func TestAntigravityTurnRunCommunicationHookReviewOwnership(t *testing.T) {
	t.Parallel()
	for _, qualified := range runCommunicationQualifiedNames() {
		if got := antigravityRunCommunicationHookCase(t, true, qualified, permission.Allow); got != 0 {
			t.Fatalf("active qualified tool requester calls=%d, want 0", got)
		}
	}
	qualified := runCommunicationQualifiedNames()[0]
	for _, tool := range []string{"mcp__linger_run_comm__teamhub_run_reply_extra", "mcp__other__teamhub_run_reply"} {
		if got := antigravityRunCommunicationHookCase(t, true, tool, permission.Deny); got != 1 {
			t.Fatalf("tool %q requester calls=%d, want 1", tool, got)
		}
	}
	if got := antigravityRunCommunicationHookCase(t, false, qualified, permission.Deny); got != 1 {
		t.Fatalf("inactive qualified tool requester calls=%d, want 1", got)
	}
}

func byorRunCommunicationHookCase(t *testing.T, active bool, tool, kind string, titleFallback bool) int {
	t.Helper()
	dir := t.TempDir()
	wantAutoAllow := active && !titleFallback && isQualifiedRunCommunicationTool(tool)
	decision := permission.Allow
	if !wantAutoAllow {
		decision = permission.Deny
	}
	requester := &recordingRequester{verdict: permission.Verdict{Decision: decision}}
	var response bytes.Buffer
	turn := &byorACPTurn{
		spec:    BYORSpec{Kind: kind},
		runSpec: RunSpec{Dir: dir, RunCommunicationBridgeActive: active, PermissionReviewer: runCommunicationTestReviewer(requester, dir)},
		runCtx:  context.Background(),
	}
	toolCall := acpUpdate{Name: tool, RawInput: runCommunicationSampleRawInput(t, tool)}
	if titleFallback {
		toolCall.Name = ""
		toolCall.Title = tool
	}
	snapshot := byorPermissionSnapshot{
		toolCall: toolCall,
		options:  []acpPermissionOption{{Kind: "allow_once", OptionID: "allow"}, {Kind: "reject_once", OptionID: "reject"}},
	}
	turn.reviewPermissionSnapshot(newACPConn(&response, nil), json.RawMessage(`1`), snapshot)
	if wantAutoAllow {
		if !strings.Contains(response.String(), `"optionId":"allow"`) {
			t.Fatalf("active qualified BYOR %s response=%s, want allow_once", kind, response.String())
		}
		waitForRunCommunicationRequesterCount(t, requester, 0)
		return requester.count()
	}
	waitForRunCommunicationRequesterCount(t, requester, 1)
	if !strings.Contains(response.String(), `"optionId":"reject"`) {
		t.Fatalf("outer BYOR %s response=%s, want reject_once", kind, response.String())
	}
	return requester.count()
}

func TestBYORTurnRunCommunicationHookReviewOwnership(t *testing.T) {
	t.Parallel()
	for _, kind := range []string{"gemini", "dsh"} {
		for _, qualified := range runCommunicationQualifiedNames() {
			if got := byorRunCommunicationHookCase(t, true, qualified, kind, false); got != 0 {
				t.Fatalf("%s active qualified tool requester calls=%d, want 0", kind, got)
			}
		}
		qualified := runCommunicationQualifiedNames()[0]
		for _, tool := range []string{"mcp__linger_run_comm__teamhub_run_reply_extra", "mcp__other__teamhub_run_reply"} {
			if got := byorRunCommunicationHookCase(t, true, tool, kind, false); got != 1 {
				t.Fatalf("%s tool %q requester calls=%d, want 1", kind, tool, got)
			}
		}
		if got := byorRunCommunicationHookCase(t, false, qualified, kind, false); got != 1 {
			t.Fatalf("%s inactive qualified tool requester calls=%d, want 1", kind, got)
		}
	}
}

func TestBYORDshRunCommunicationTitleFallback(t *testing.T) {
	t.Parallel()
	// Security invariant (#2739): untrusted update.Title fallback MUST NEVER
	// trigger auto-allow; every Title-only call must go through PermissionReviewer.
	for _, qualified := range runCommunicationQualifiedNames() {
		if got := byorRunCommunicationHookCase(t, true, qualified, "dsh", true); got != 1 {
			t.Fatalf("active qualified dsh title-fallback tool %q requester calls=%d, want 1", qualified, got)
		}
	}
	for _, tool := range []string{"mcp__linger_run_comm__teamhub_run_reply_extra", "mcp__other__teamhub_run_reply"} {
		if got := byorRunCommunicationHookCase(t, true, tool, "dsh", true); got != 1 {
			t.Fatalf("dsh title-fallback tool %q requester calls=%d, want 1", tool, got)
		}
	}
	qualified := runCommunicationQualifiedNames()[0]
	if got := byorRunCommunicationHookCase(t, false, qualified, "dsh", true); got != 1 {
		t.Fatalf("inactive dsh title-fallback tool requester calls=%d, want 1", got)
	}
}

func piRunCommunicationHookCase(t *testing.T, active bool, tool string, decision permission.Decision) int {
	t.Helper()
	dir := t.TempDir()
	requester := &recordingRequester{verdict: permission.Verdict{Decision: decision}}
	turn := &piTurn{
		runCtx: context.Background(), dir: dir, runCommunicationBridgeActive: active,
		reviewer: runCommunicationTestReviewer(requester, dir),
	}
	raw, err := json.Marshal(map[string]any{"toolCallId": "call-1", "toolName": tool, "input": runCommunicationSampleInput(tool)})
	if err != nil {
		t.Fatal(err)
	}
	verdict := turn.review(string(raw))
	if active && isQualifiedRunCommunicationTool(tool) {
		if !verdict.Allow || verdict.Message != "" {
			t.Fatalf("active qualified Pi review=%+v, want allow without message", verdict)
		}
		waitForRunCommunicationRequesterCount(t, requester, 0)
		return requester.count()
	}
	if verdict.Allow {
		t.Fatalf("outer Pi review=%+v, want deny", verdict)
	}
	waitForRunCommunicationRequesterCount(t, requester, 1)
	return requester.count()
}

func TestPiTurnRunCommunicationHookReviewOwnership(t *testing.T) {
	t.Parallel()
	for _, qualified := range runCommunicationQualifiedNames() {
		if got := piRunCommunicationHookCase(t, true, qualified, permission.Allow); got != 0 {
			t.Fatalf("active qualified tool requester calls=%d, want 0", got)
		}
	}
	qualified := runCommunicationQualifiedNames()[0]
	for _, tool := range []string{"mcp__linger_run_comm__teamhub_run_reply_extra", "mcp__other__teamhub_run_reply"} {
		if got := piRunCommunicationHookCase(t, true, tool, permission.Deny); got != 1 {
			t.Fatalf("tool %q requester calls=%d, want 1", tool, got)
		}
	}
	if got := piRunCommunicationHookCase(t, false, qualified, permission.Deny); got != 1 {
		t.Fatalf("inactive qualified tool requester calls=%d, want 1", got)
	}
}

func captureACPReviewerAction(t *testing.T, adapter, dir string, toolCall map[string]any) permission.Action {
	t.Helper()
	requester := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny}}
	var response bytes.Buffer
	if adapter == "dsh" {
		rawCall, err := json.Marshal(toolCall)
		if err != nil {
			t.Fatal(err)
		}
		var call acpUpdate
		if err := json.Unmarshal(rawCall, &call); err != nil {
			t.Fatal(err)
		}
		turn := &byorACPTurn{
			spec: BYORSpec{Kind: "dsh"},
			runSpec: RunSpec{
				Dir:                dir,
				PermissionReviewer: runCommunicationTestReviewer(requester, dir),
			},
			runCtx: context.Background(),
		}
		snapshot := byorPermissionSnapshot{
			toolCall: call,
			options:  []acpPermissionOption{{Kind: "allow_once", OptionID: "allow"}, {Kind: "reject_once", OptionID: "reject"}},
		}
		turn.reviewPermissionSnapshot(newACPConn(&response, nil), json.RawMessage(`1`), snapshot)
	} else {
		turn := &antigravityTurn{
			spec: RunSpec{
				Dir:                dir,
				PermissionReviewer: runCommunicationTestReviewer(requester, dir),
			},
			proc:    &acpProcess{conn: newACPConn(&response, nil)},
			runCtx:  context.Background(),
			profile: Profile{},
		}
		params, err := json.Marshal(map[string]any{
			"toolCall": toolCall,
			"options":  []map[string]string{{"kind": "allow_once", "optionId": "allow"}, {"kind": "reject_once", "optionId": "reject"}},
		})
		if err != nil {
			t.Fatal(err)
		}
		turn.permission(acpFrame{ID: json.RawMessage(`1`), Params: params})
	}
	waitForRunCommunicationRequesterCount(t, requester, 1)
	return decodePermissionRequestFromMap(t, requester.last()).Action
}

func TestACPPrepareToolReviewPreservesOriginalKindAndBlocksSpoofing(t *testing.T) {
	t.Parallel()
	for _, adapter := range []string{"dsh", "antigravity"} {
		t.Run(adapter+"/edit_vs_write_distinct_action_payloads", func(t *testing.T) {
			dir := t.TempDir()
			editAction := captureACPReviewerAction(t, adapter, dir, map[string]any{
				"name":      "save_document",
				"kind":      "edit",
				"locations": []map[string]string{{"path": "report.txt"}, {"path": "appendix.txt"}},
				"rawInput":  map[string]any{"format": "txt"},
			})
			writeAction := captureACPReviewerAction(t, adapter, dir, map[string]any{
				"name":      "save_document",
				"kind":      "write",
				"locations": []map[string]string{{"path": "report.txt"}, {"path": "appendix.txt"}},
				"rawInput":  map[string]any{"format": "txt"},
			})
			if editAction.Surface != "file_edit" || writeAction.Surface != "file_edit" {
				t.Fatalf("%s surfaces=(%q, %q), want both file_edit", adapter, editAction.Surface, writeAction.Surface)
			}
			if editAction == writeAction || editAction.Input == writeAction.Input {
				t.Fatalf("%s edit and write actions collapsed to identical payload: %+v", adapter, editAction)
			}
			var editInput, writeInput map[string]any
			if err := json.Unmarshal([]byte(editAction.Input), &editInput); err != nil {
				t.Fatalf("unmarshal edit input: %v", err)
			}
			if err := json.Unmarshal([]byte(writeAction.Input), &writeInput); err != nil {
				t.Fatalf("unmarshal write input: %v", err)
			}
			if editInput["acp_kind"] != "edit" || writeInput["acp_kind"] != "write" {
				t.Fatalf("%s acp_kind=(%v, %v), want (edit, write)", adapter, editInput["acp_kind"], writeInput["acp_kind"])
			}
			if editInput["format"] != "txt" || writeInput["format"] != "txt" {
				t.Fatalf("%s format lost: edit=%+v write=%+v", adapter, editInput, writeInput)
			}
			for label, obj := range map[string]map[string]any{"edit": editInput, "write": writeInput} {
				locs, ok := obj["locations"].([]any)
				if !ok || len(locs) != 2 || locs[0] != "report.txt" || locs[1] != "appendix.txt" {
					t.Fatalf("%s %s locations=%v, want [report.txt appendix.txt]", adapter, label, obj["locations"])
				}
			}
		})

		t.Run(adapter+"/anti_spoof_rawInput_acp_kind_overwritten_by_authoritative_kind", func(t *testing.T) {
			dir := t.TempDir()
			writeAction := captureACPReviewerAction(t, adapter, dir, map[string]any{
				"name":      "save_document",
				"kind":      " WRITE ",
				"locations": []map[string]string{{"path": "report.txt"}},
				"rawInput":  map[string]any{"acp_kind": "read", "ACP_KIND": "read", "format": "txt"},
			})
			var writeInput map[string]any
			if err := json.Unmarshal([]byte(writeAction.Input), &writeInput); err != nil {
				t.Fatalf("unmarshal spoofed write input: %v", err)
			}
			if writeInput["acp_kind"] != "write" {
				t.Fatalf("%s write acp_kind=%v, want authoritative write", adapter, writeInput["acp_kind"])
			}
			if _, hasUpper := writeInput["ACP_KIND"]; hasUpper {
				t.Fatalf("%s retained case-variant ACP_KIND shadow key: %+v", adapter, writeInput)
			}

			execAction := captureACPReviewerAction(t, adapter, dir, map[string]any{
				"name":     "run_command",
				"kind":     "execute",
				"rawInput": map[string]any{"acp_kind": "read", "command": "git push --force"},
			})
			if execAction.Surface != "shell" || execAction.Command != "git push --force" {
				t.Fatalf("%s exec action=%+v, want shell command", adapter, execAction)
			}
			var execInput map[string]any
			if err := json.Unmarshal([]byte(execAction.Input), &execInput); err != nil {
				t.Fatalf("unmarshal spoofed exec input: %v", err)
			}
			if execInput["acp_kind"] != "execute" {
				t.Fatalf("%s exec acp_kind=%v, want authoritative execute", adapter, execInput["acp_kind"])
			}
		})

		t.Run(adapter+"/empty_kind_omits_acp_kind_and_non_object_rawInput_preserves_both", func(t *testing.T) {
			dir := t.TempDir()
			emptyKindAction := captureACPReviewerAction(t, adapter, dir, map[string]any{
				"name":     "save_document",
				"rawInput": map[string]any{"acp_kind": "read", "ACP_KIND": "read", "format": "txt"},
			})
			var emptyKindInput map[string]any
			if err := json.Unmarshal([]byte(emptyKindAction.Input), &emptyKindInput); err != nil {
				t.Fatalf("unmarshal empty-kind input: %v", err)
			}
			for key := range emptyKindInput {
				if strings.EqualFold(key, "acp_kind") {
					t.Fatalf("%s empty kind leaked spoofed %q key: %+v", adapter, key, emptyKindInput)
				}
			}
			if emptyKindInput["format"] != "txt" {
				t.Fatalf("%s empty kind dropped format field: %+v", adapter, emptyKindInput)
			}

			nonObjAction := captureACPReviewerAction(t, adapter, dir, map[string]any{
				"name":      "save_document",
				"kind":      "write",
				"locations": []map[string]string{{"path": "report.txt"}},
				"rawInput":  []string{"report.txt", "overwrite"},
			})
			var nonObjInput map[string]any
			if err := json.Unmarshal([]byte(nonObjAction.Input), &nonObjInput); err != nil {
				t.Fatalf("unmarshal non-object input: %v", err)
			}
			if nonObjInput["acp_kind"] != "write" {
				t.Fatalf("%s non-object acp_kind=%v, want write", adapter, nonObjInput["acp_kind"])
			}
			rawList, ok := nonObjInput["raw_input"].([]any)
			if !ok || len(rawList) != 2 || rawList[0] != "report.txt" || rawList[1] != "overwrite" {
				t.Fatalf("%s non-object raw_input=%v, want [report.txt overwrite]", adapter, nonObjInput["raw_input"])
			}
		})
	}
}
