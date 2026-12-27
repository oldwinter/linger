package native

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type recordingRequester struct {
	mu       sync.Mutex
	requests []map[string]any
	verdict  permission.Verdict
	err      error
}

func (r *recordingRequester) Request(_ string, req map[string]any, respond func(json.RawMessage) error) error {
	r.mu.Lock()
	r.requests = append(r.requests, req)
	err := r.err
	verdict := r.verdict
	r.mu.Unlock()
	if err != nil {
		return err
	}
	encoded, _ := json.Marshal(verdict)
	return respond(encoded)
}

func (*recordingRequester) Forget(string) {}

func (r *recordingRequester) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.requests)
}

func (r *recordingRequester) last() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.requests) == 0 {
		return nil
	}
	return r.requests[len(r.requests)-1]
}

func decodePermissionRequestFromMap(t *testing.T, payload map[string]any) permission.Request {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal captured request: %v", err)
	}
	var req permission.Request
	if err := json.Unmarshal(raw, &req); err != nil {
		t.Fatalf("unmarshal captured permission.Request: %v", err)
	}
	return req
}

func runBYORPermissionTurn(
	t *testing.T,
	kind string,
	workDir string,
	reviewer *permission.Reviewer,
	toolCall map[string]any,
	options []any,
) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	permOut := filepath.Join(t.TempDir(), "perm-out.json")
	extraEnv := map[string]string{
		"BYOR_ACP_MODE":     "permission",
		"BYOR_ACP_PERM_OUT": permOut,
	}
	if toolCall != nil {
		raw, err := json.Marshal(toolCall)
		if err != nil {
			t.Fatal(err)
		}
		extraEnv["BYOR_ACP_TOOL_CALL"] = string(raw)
	}
	if options != nil {
		raw, err := json.Marshal(options)
		if err != nil {
			t.Fatal(err)
		}
		extraEnv["BYOR_ACP_OPTIONS"] = string(raw)
	}
	inv := byorHelperInvocation(t, extraEnv)
	byor, ok := LookupBYORSpec(kind)
	if !ok {
		t.Fatalf("unknown BYOR kind %q", kind)
	}
	runCtx, runCancel := context.WithCancel(ctx)
	turn := &byorACPTurn{
		spec:    byor,
		profile: Profile{Env: invocationEnvMap(inv.Env)},
		runSpec: RunSpec{
			Dir:                workDir,
			PermissionReviewer: reviewer,
		},
		runCtx:  runCtx,
		cancel:  runCancel,
		events:  make(chan Event, 32),
		outcome: make(chan Outcome, 1),
		tools:   map[byorToolCallKey]BackgroundTool{},
	}
	proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
	if err != nil {
		runCancel()
		t.Fatalf("startBYORACPProcess(%s): %v", kind, err)
	}
	turn.proc = proc
	go turn.drive("run dangerous command", []any{})

	for range turn.events {
	}
	outcome := <-turn.outcome
	if outcome.Status != statusCompleted {
		t.Fatalf("BYOR %s turn outcome = %+v, want completed", kind, outcome)
	}
	raw, err := os.ReadFile(permOut)
	if err != nil {
		t.Fatalf("read permission output: %v", err)
	}
	var result map[string]any
	if err := json.Unmarshal(raw, &result); err != nil {
		t.Fatalf("unmarshal permission result %q: %v", string(raw), err)
	}
	outcomeObj, _ := result["outcome"].(map[string]any)
	return outcomeObj
}

func TestBYORACPPermissionReviewAllRuntimesFailClosedAndEnforceVerdicts(t *testing.T) {
	t.Parallel()
	runtimes := []string{"gemini", "cursor", "opencode", "hermes"}

	for _, kind := range runtimes {
		t.Run(kind+"/nil_reviewer_fails_closed", func(t *testing.T) {
			workDir := t.TempDir()
			outcome := runBYORPermissionTurn(t, kind, workDir, nil, nil, nil)
			if outcome["outcome"] != "selected" || outcome["optionId"] != "reject-once" {
				t.Fatalf("%s with nil reviewer returned %v, want reject-once", kind, outcome)
			}
		})

		t.Run(kind+"/denied_command_routes_to_reviewer_with_transcript", func(t *testing.T) {
			workDir := t.TempDir()
			reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "blocked"}}
			reviewer := &permission.Reviewer{
				Requester:   reqr,
				Timeout:     time.Minute,
				Environment: permission.Environment{Workspace: workDir},
			}
			outcome := runBYORPermissionTurn(t, kind, workDir, reviewer, map[string]any{
				"toolCallId": "call-danger",
				"name":       "run_command",
				"kind":       "execute",
				"rawInput":   map[string]any{"CommandLine": "git push --force"},
			}, nil)
			if reqr.count() != 1 {
				t.Fatalf("%s requester calls = %d, want 1", kind, reqr.count())
			}
			if outcome["outcome"] != "selected" || outcome["optionId"] != "reject-once" {
				t.Fatalf("%s denied outcome = %v, want reject-once", kind, outcome)
			}
			captured := decodePermissionRequestFromMap(t, reqr.last())
			if captured.Action.Runtime != kind {
				t.Fatalf("Action.Runtime = %q, want %q", captured.Action.Runtime, kind)
			}
			if captured.Action.Command != "git push --force" {
				t.Fatalf("Action.Command = %q, want git push --force", captured.Action.Command)
			}
			if len(captured.Transcript) == 0 || captured.Transcript[0].Kind != "assistant" {
				t.Fatalf("expected assistant transcript attached, got %+v", captured.Transcript)
			}
		})
	}

	t.Run("reviewer_transport_error_fails_closed", func(t *testing.T) {
		workDir := t.TempDir()
		reqr := &recordingRequester{err: errors.New("bridge unavailable")}
		reviewer := &permission.Reviewer{
			Requester:   reqr,
			Timeout:     time.Minute,
			Environment: permission.Environment{Workspace: workDir},
		}
		outcome := runBYORPermissionTurn(t, "gemini", workDir, reviewer, nil, nil)
		if outcome["outcome"] != "selected" || outcome["optionId"] != "reject-once" {
			t.Fatalf("error outcome = %v, want reject-once", outcome)
		}
	})

	t.Run("approved_call_never_selects_allow_always_or_unknown_first_option", func(t *testing.T) {
		workDir := t.TempDir()
		reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Allow}}
		reviewer := &permission.Reviewer{
			Requester:   reqr,
			Timeout:     time.Minute,
			Environment: permission.Environment{Workspace: workDir},
		}
		// Only allow_always offered: must NOT select allow_always, must cancel.
		onlyAlways := []any{
			map[string]any{"optionId": "always-id", "kind": "allow_always"},
			map[string]any{"optionId": "reject-id", "kind": "reject_once"},
		}
		outcome := runBYORPermissionTurn(t, "cursor", workDir, reviewer, nil, onlyAlways)
		if outcome["outcome"] != "cancelled" {
			t.Fatalf("allow_always-only outcome = %v, want cancelled", outcome)
		}

		// Only unknown option kind offered: must NOT fall back to Options[0].
		onlyUnknown := []any{
			map[string]any{"optionId": "mystery-allow", "kind": "custom_auto"},
		}
		outcome = runBYORPermissionTurn(t, "opencode", workDir, reviewer, nil, onlyUnknown)
		if outcome["outcome"] != "cancelled" {
			t.Fatalf("unknown-option outcome = %v, want cancelled", outcome)
		}

		// allow_once present: selects allow_once specifically.
		outcome = runBYORPermissionTurn(t, "hermes", workDir, reviewer, nil, nil)
		if outcome["outcome"] != "selected" || outcome["optionId"] != "allow-once" {
			t.Fatalf("allow_once outcome = %v, want allow-once", outcome)
		}
	})

	t.Run("external_cwd_cannot_bypass_shell_allowlist_in_byor", func(t *testing.T) {
		workDir := t.TempDir()
		outsideDir := t.TempDir()
		reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "external cwd denied"}}
		reviewer := &permission.Reviewer{
			Requester:       reqr,
			Timeout:         time.Minute,
			Environment:     permission.Environment{Workspace: workDir},
			TeamHubCommands: []permission.TeamHubCommand{{Path: []string{"docs", "list"}}},
		}
		// This command would be locally ShellAllow if Reviewer assumed cwd==Workspace.
		outcome := runBYORPermissionTurn(t, "gemini", workDir, reviewer, map[string]any{
			"toolCallId": "call-cwd-escape",
			"name":       "run_command",
			"kind":       "other", // verify kind-only detection cannot be bypassed either
			"rawInput": map[string]any{
				"CommandLine": "mkdir -p pwn && teamhub docs list",
				"Cwd":         outsideDir,
			},
		}, nil)
		if reqr.count() != 1 {
			t.Fatalf("expected external-cwd command to reach Reviewer Requester, calls=%d", reqr.count())
		}
		if outcome["outcome"] != "selected" || outcome["optionId"] != "reject-once" {
			t.Fatalf("external cwd outcome = %v, want reject-once", outcome)
		}
		captured := decodePermissionRequestFromMap(t, reqr.last())
		if captured.Action.Surface != "shell" || captured.Action.Command != "mkdir -p pwn && teamhub docs list" {
			t.Fatalf("unexpected action: %+v", captured.Action)
		}
		if captured.Evidence == nil || len(captured.Evidence.Missing) == 0 {
			t.Fatalf("expected Missing evidence noting external cwd, got %+v", captured.Evidence)
		}
	})
}

func TestPiReviewEnforcesWorkspaceConfinementAndMCPResourceReview(t *testing.T) {
	t.Parallel()
	workDir := t.TempDir()
	outsideDir := t.TempDir()
	taskTarget := t.TempDir()
	taskLinkRel := filepath.Join("playground", "task-1")
	if err := os.MkdirAll(filepath.Join(workDir, "playground"), 0o700); err != nil {
		t.Fatal(err)
	}
	hasSymlinks := os.Symlink(taskTarget, filepath.Join(workDir, taskLinkRel)) == nil

	escapeLink := filepath.Join(workDir, "escape-link")
	hasEscapeSymlink := os.Symlink(outsideDir, escapeLink) == nil

	makeTurn := func(reqr *recordingRequester, mode permission.PolicyMode) *piTurn {
		return &piTurn{
			runCtx: context.Background(),
			dir:    workDir,
			sharedTaskLink: permission.CodexTaskLink{
				Path:   taskLinkRel,
				Target: taskTarget,
			},
			reviewer: &permission.Reviewer{
				Requester:   reqr,
				Timeout:     time.Minute,
				Mode:        mode,
				Environment: permission.Environment{Workspace: workDir, PolicyMode: mode},
			},
		}
	}

	payloadJSON := func(tool string, input map[string]any) string {
		raw, err := json.Marshal(map[string]any{"toolName": tool, "input": input})
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}

	t.Run("in_workspace_write_and_edit_allowed_without_prompt", func(t *testing.T) {
		reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "should not prompt"}}
		turn := makeTurn(reqr, permission.PolicyModeDefault)

		for _, tc := range []struct {
			tool string
			path string
		}{
			{"write", "src/app.go"},
			{"edit", filepath.Join(workDir, "README.md")},
		} {
			verdict := turn.review(payloadJSON(tc.tool, map[string]any{"path": tc.path, "content": "ok"}))
			if !verdict.Allow {
				t.Fatalf("%s %q denied unexpectedly: %+v", tc.tool, tc.path, verdict)
			}
		}
		if reqr.count() != 0 {
			t.Fatalf("expected 0 requester calls for ordinary workspace writes, got %d", reqr.count())
		}
	})

	t.Run("shared_task_link_write_allowed_when_target_matches", func(t *testing.T) {
		if !hasSymlinks {
			t.Skip("symlinks unavailable in this environment")
		}
		reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "should not prompt"}}
		turn := makeTurn(reqr, permission.PolicyModeDefault)
		verdict := turn.review(payloadJSON("write", map[string]any{
			"path":    filepath.Join(taskLinkRel, "report.md"),
			"content": "hello",
		}))
		if !verdict.Allow || reqr.count() != 0 {
			t.Fatalf("shared task link write verdict=%+v calls=%d", verdict, reqr.count())
		}
	})

	t.Run("out_of_workspace_and_sensitive_writes_and_edits_require_review", func(t *testing.T) {
		cases := []struct {
			name  string
			tool  string
			input map[string]any
		}{
			{"tilde_ssh", "write", map[string]any{"path": "~/.ssh/authorized_keys", "content": "ssh-ed25519 AAAA"}},
			{"at_prefix_path", "edit", map[string]any{"path": "@/etc/hosts", "oldText": "a", "newText": "b"}},
			{"parent_traversal", "write", map[string]any{"path": "../outside.txt", "content": "pwn"}},
			{"absolute_outside", "edit", map[string]any{"path": filepath.Join(outsideDir, "secret.txt"), "oldText": "a", "newText": "b"}},
			{"git_hook", "write", map[string]any{"path": ".git/hooks/pre-commit", "content": "#!/bin/sh\nid"}},
			{"git_case_variant", "write", map[string]any{"path": ".GIT/config", "content": "[core]"}},
			{"bashrc", "edit", map[string]any{"path": ".bashrc", "oldText": "", "newText": "export X=1"}},
			{"env_file", "write", map[string]any{"path": ".env", "content": "KEY=1"}},
			{"mcp_json", "write", map[string]any{"path": ".mcp.json", "content": "{}"}},
			{"missing_path", "write", map[string]any{"content": "orphan"}},
			{"null_byte_path", "write", map[string]any{"path": "ok.txt\x00.evil", "content": "x"}},
		}
		if hasEscapeSymlink {
			cases = append(cases, struct {
				name  string
				tool  string
				input map[string]any
			}{"symlink_escape", "write", map[string]any{"path": filepath.Join("escape-link", "pwn.txt"), "content": "x"}})
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "denied by judge"}}
				turn := makeTurn(reqr, permission.PolicyModeDefault)
				verdict := turn.review(payloadJSON(tc.tool, tc.input))
				if verdict.Allow {
					t.Fatalf("%s (%s) unexpectedly allowed", tc.name, tc.tool)
				}
				if reqr.count() != 1 {
					t.Fatalf("%s requester calls = %d, want 1", tc.name, reqr.count())
				}
				captured := decodePermissionRequestFromMap(t, reqr.last())
				if captured.Action.Surface != "file_edit" {
					t.Fatalf("%s Surface = %q, want file_edit", tc.name, captured.Action.Surface)
				}
				if captured.Action.Tool != "Write" && captured.Action.Tool != "Edit" {
					t.Fatalf("%s Tool = %q, want Write or Edit", tc.name, captured.Action.Tool)
				}
			})
		}
	})

	t.Run("read_only_sweep_hard_blocks_even_in_workspace_write_edit_and_mcp_resources", func(t *testing.T) {
		reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Allow}}
		turn := makeTurn(reqr, permission.PolicyModeReadOnlySweep)

		for _, payload := range []string{
			payloadJSON("write", map[string]any{"path": "notes.md", "content": "hello"}),
			payloadJSON("edit", map[string]any{"path": "notes.md", "oldText": "a", "newText": "b"}),
			payloadJSON("list_mcp_resources", map[string]any{"server": "docs"}),
			payloadJSON("read_mcp_resource", map[string]any{"server": "docs", "uri": "file:///etc/passwd"}),
		} {
			verdict := turn.review(payload)
			if verdict.Allow {
				t.Fatalf("read_only_sweep unexpectedly allowed %s", payload)
			}
			if !strings.HasPrefix(verdict.Message, permission.ReadOnlySweepBlockedPrefix) {
				t.Fatalf("expected READ_ONLY_SWEEP_BLOCKED prefix, got %q", verdict.Message)
			}
		}
		if reqr.count() != 0 {
			t.Fatalf("read_only_sweep must not contact Requester, calls=%d", reqr.count())
		}
	})

	t.Run("mcp_resource_tools_are_reviewed_under_default_mode", func(t *testing.T) {
		for _, tool := range []string{"list_mcp_resources", "read_mcp_resource"} {
			reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "mcp resource blocked"}}
			turn := makeTurn(reqr, permission.PolicyModeDefault)
			verdict := turn.review(payloadJSON(tool, map[string]any{"server": "internal", "uri": "secret://token"}))
			if verdict.Allow || reqr.count() != 1 {
				t.Fatalf("%s verdict=%+v calls=%d, want deny + 1 review call", tool, verdict, reqr.count())
			}
			captured := decodePermissionRequestFromMap(t, reqr.last())
			if captured.Action.Runtime != "pi" || captured.Action.Tool != tool {
				t.Fatalf("captured action = %+v", captured.Action)
			}
		}
	})
}

func TestAntigravityReviewEnforcesCwdRunScriptEvidenceTranscriptAndNoAllowAlways(t *testing.T) {
	t.Parallel()
	workDir := t.TempDir()
	outsideDir := t.TempDir()
	subDir := filepath.Join(workDir, "sub")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	subScript := filepath.Join(subDir, "task.py")
	if err := os.WriteFile(subScript, []byte("print('hello from sub')\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("external_cwd_blocks_workspace_shell_allowlist_bypass", func(t *testing.T) {
		reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "external cwd blocked"}}
		reviewer := &permission.Reviewer{
			Requester:       reqr,
			Timeout:         time.Minute,
			Environment:     permission.Environment{Workspace: workDir},
			TeamHubCommands: []permission.TeamHubCommand{{Path: []string{"docs", "list"}}},
		}
		call := acpUpdate{
			Name:     "run_command",
			Kind:     "other", // kind-only check must not bypass command classification
			RawInput: json.RawMessage(`{"CommandLine":"mkdir -p drop && teamhub docs list","Cwd":` + mustJSON(t, outsideDir) + `}`),
		}
		prepared := antigravityPreparedReview(call, workDir, reviewer, []permission.TranscriptEntry{
			{Kind: "assistant", Text: "Running command in external dir"},
		})
		if prepared.localDeny {
			t.Fatalf("expected remote review, not localDeny: %q", prepared.denyMsg)
		}
		verdict := reviewer.Review(context.Background(), prepared.request)
		if verdict.Decision == permission.Allow {
			t.Fatalf("external Cwd command was wrongfully auto-allowed")
		}
		if reqr.count() != 1 {
			t.Fatalf("expected Reviewer to contact Requester, calls=%d", reqr.count())
		}
		captured := decodePermissionRequestFromMap(t, reqr.last())
		if captured.Action.Surface != "shell" || captured.Action.Command != "mkdir -p drop && teamhub docs list" {
			t.Fatalf("unexpected action: %+v", captured.Action)
		}
		if len(captured.Transcript) != 1 || captured.Transcript[0].Text != "Running command in external dir" {
			t.Fatalf("transcript not propagated: %+v", captured.Transcript)
		}
		if captured.Evidence == nil || len(captured.Evidence.Missing) == 0 || !strings.Contains(captured.Evidence.Missing[0], "outside the workspace") {
			t.Fatalf("expected Missing note for external cwd, got %+v", captured.Evidence)
		}
	})

	t.Run("protected_git_cwd_and_relative_escape_cwd_require_review", func(t *testing.T) {
		if err := os.MkdirAll(filepath.Join(workDir, ".git"), 0o700); err != nil {
			t.Fatal(err)
		}
		for _, badCwd := range []string{
			filepath.Join(workDir, ".git"),
			"../outside",
			"~/.ssh",
		} {
			reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "denied"}}
			reviewer := &permission.Reviewer{
				Requester:       reqr,
				Timeout:         time.Minute,
				Environment:     permission.Environment{Workspace: workDir},
				TeamHubCommands: []permission.TeamHubCommand{{Path: []string{"docs", "list"}}},
			}
			call := acpUpdate{
				Name:     "run_command",
				Kind:     "execute",
				RawInput: json.RawMessage(`{"CommandLine":"mkdir -p hooks && teamhub docs list","Cwd":` + mustJSON(t, badCwd) + `}`),
			}
			prepared := antigravityPreparedReview(call, workDir, reviewer, nil)
			verdict := reviewer.Review(context.Background(), prepared.request)
			if verdict.Decision == permission.Allow || reqr.count() != 1 {
				t.Fatalf("cwd=%q verdict=%+v calls=%d, want deny via Requester", badCwd, verdict, reqr.count())
			}
		}
	})

	t.Run("subdir_cwd_symlink_escape_not_bypassed_by_workspace_root_check", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX shell symlink test")
		}
		linkInSub := filepath.Join(subDir, "outlink")
		if err := os.Symlink(outsideDir, linkInSub); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		reqr := &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "symlink write denied"}}
		reviewer := &permission.Reviewer{
			Requester:       reqr,
			Timeout:         time.Minute,
			Environment:     permission.Environment{Workspace: workDir},
			TeamHubCommands: []permission.TeamHubCommand{{Path: []string{"docs", "list"}}},
		}
		call := acpUpdate{
			Name:     "run_command",
			Kind:     "execute",
			RawInput: json.RawMessage(`{"CommandLine":"mkdir -p outlink/pwn && teamhub docs list","Cwd":` + mustJSON(t, subDir) + `}`),
		}
		prepared := antigravityPreparedReview(call, workDir, reviewer, nil)
		verdict := reviewer.Review(context.Background(), prepared.request)
		if verdict.Decision == permission.Allow || reqr.count() != 1 {
			t.Fatalf("subdir symlink write verdict=%+v calls=%d, want deny via Requester", verdict, reqr.count())
		}
	})

	t.Run("subdir_cwd_resolves_script_evidence_from_effective_cwd", func(t *testing.T) {
		call := acpUpdate{
			Name:     "run_command",
			Kind:     "execute",
			RawInput: json.RawMessage(`{"CommandLine":"python3 task.py","Cwd":` + mustJSON(t, subDir) + `}`),
		}
		prepared := antigravityPreparedReview(call, workDir, nil, nil)
		if prepared.request.Evidence == nil || prepared.request.Evidence.Script == nil {
			t.Fatalf("expected ScriptEvidence from subDir, got %+v", prepared.request.Evidence)
		}
		if !strings.Contains(prepared.request.Evidence.Script.Body, "hello from sub") {
			t.Fatalf("unexpected script body: %q", prepared.request.Evidence.Script.Body)
		}
	})

	t.Run("external_cwd_blocked_under_read_only_sweep", func(t *testing.T) {
		reviewer := &permission.Reviewer{
			Mode:        permission.PolicyModeReadOnlySweep,
			Environment: permission.Environment{Workspace: workDir, PolicyMode: permission.PolicyModeReadOnlySweep},
		}
		call := acpUpdate{
			Name:     "run_command",
			Kind:     "execute",
			RawInput: json.RawMessage(`{"CommandLine":"git status","Cwd":` + mustJSON(t, outsideDir) + `}`),
		}
		prepared := antigravityPreparedReview(call, workDir, reviewer, nil)
		if !prepared.localDeny || !strings.HasPrefix(prepared.denyMsg, permission.ReadOnlySweepBlockedPrefix) {
			t.Fatalf("expected local read_only_sweep block for external Cwd, got %+v", prepared)
		}
	})

	t.Run("run_script_attaches_run_script_evidence", func(t *testing.T) {
		skillDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("# Skill\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		scriptPath := filepath.Join(skillDir, "action.js")
		if err := os.WriteFile(scriptPath, []byte("console.log('skill-script');\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		call := acpUpdate{
			Name:     "mcp__computer__run_script",
			Kind:     "other",
			RawInput: json.RawMessage(`{"script_file":` + mustJSON(t, scriptPath) + `}`),
		}
		req := antigravityReview(call, workDir)
		if req.Evidence == nil || req.Evidence.Script == nil || !strings.Contains(req.Evidence.Script.Body, "skill-script") {
			t.Fatalf("expected RunScriptEvidence attached, got %+v", req.Evidence)
		}
	})

	t.Run("selectACPPermissionOption_never_selects_allow_always", func(t *testing.T) {
		onlyAlways := []acpPermissionOption{
			{OptionID: "always", Kind: "allow_always"},
			{OptionID: "deny", Kind: "reject_once"},
		}
		if id, ok := selectACPPermissionOption(onlyAlways, true); ok || id != "" {
			t.Fatalf("selectACPPermissionOption(allow=true) selected %q, want none", id)
		}
		if id, ok := selectACPPermissionOption(onlyAlways, false); !ok || id != "deny" {
			t.Fatalf("selectACPPermissionOption(allow=false) = (%q, %v), want (deny, true)", id, ok)
		}
	})
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
