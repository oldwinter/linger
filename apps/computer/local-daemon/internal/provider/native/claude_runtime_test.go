package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func claudeQuietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func claudeSpec(spec RunSpec) RunSpec {
	if spec.ClaudePolicy == nil {
		spec.ClaudePolicy = &ClaudeToolPolicy{}
	}
	return spec
}

func claudeStart(t *testing.T, profile Profile, prompt string, spec RunSpec) *Run {
	t.Helper()
	backend, err := Open("claude", profile)
	if err != nil {
		t.Fatal(err)
	}
	run, err := backend.Start(t.Context(), prompt, claudeSpec(spec))
	if err != nil {
		t.Fatal(err)
	}
	return run
}

// claudeFinish drains a Run and returns its events and Outcome.
func claudeFinish(t *testing.T, run *Run, within time.Duration) ([]Event, Outcome) {
	t.Helper()
	deadline := time.After(within)
	var events []Event
	for {
		select {
		case event, ok := <-run.Events:
			if !ok {
				select {
				case outcome, ok := <-run.Outcome:
					if !ok {
						t.Fatal("Outcome channel closed without a value")
					}
					return events, outcome
				case <-deadline:
					t.Fatal("Outcome did not arrive")
				}
			}
			events = append(events, event)
		case <-deadline:
			t.Fatal("Run did not finish")
		}
	}
}

func claudeFramesProfile(t *testing.T, mode string, frames []string, extra map[string]string) Profile {
	t.Helper()
	env := map[string]string{"CLAUDE_FAKE_FRAMES": "[" + strings.Join(frames, ",") + "]"}
	for key, value := range extra {
		env[key] = value
	}
	return claudeFakeProfile(t, mode, env)
}

func TestClaudeTerminalContract(t *testing.T) {
	t.Parallel()
	text := `{"type":"assistant","message":{"id":"a1","role":"assistant","content":[{"type":"text","text":"independent answer"}]}}`
	empty := `{"type":"result","subtype":"success","is_error":false,"terminal_reason":"completed","result":"","session_id":"s"}`
	for _, test := range []struct {
		name   string
		frames []string
		status string
		output string
		code   string
	}{
		{"terminal text wins", []string{text, `{"type":"result","subtype":"success","result":"terminal answer","terminal_reason":"completed"}`}, "completed", "terminal answer", ""},
		{"empty result", []string{empty}, "completed", "", ""},
		{"fallback", []string{text, empty}, "completed", "independent answer", ""},
		{"tool clears fallback", []string{text, `{"type":"assistant","message":{"id":"a2","content":[{"type":"tool_use","id":"t","name":"Read","input":{}}]}}`, empty}, "completed", "", ""},
		{"unknown block clears fallback", []string{text, `{"type":"assistant","message":{"id":"a2","content":[{"type":"mystery"}]}}`, empty}, "completed", "", ""},
		{"empty thinking keeps fallback", []string{text, `{"type":"assistant","message":{"id":"a2","content":[{"type":"thinking","text":""}]}}`, empty}, "completed", "independent answer", ""},
		{"no result", []string{text}, "failed", "", ""},
		{"error result", []string{`{"type":"result","is_error":true,"errors":["synthetic outage"],"terminal_reason":"completed"}`}, "failed", "", ""},
		{"prompt too long", []string{`{"type":"result","is_error":false,"terminal_reason":"prompt_too_long","result":"too big"}`}, "failed", "", "prompt_too_long"},
		{"child assistant ignored", []string{`{"type":"assistant","parent_tool_use_id":"p","message":{"id":"c","content":[{"type":"text","text":"child"}]}}`, empty}, "completed", "", ""},
		{"async launch", []string{`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":[{"type":"text","content":[{"status":"async_launched"}]}]}]}}`, empty}, "failed", "", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			run := claudeStart(t, claudeFramesProfile(t, "frames", test.frames, nil), "hello", RunSpec{})
			_, outcome := claudeFinish(t, run, 10*time.Second)
			if outcome.Status != test.status || outcome.Output != test.output || !outcome.ExitConfirmed || outcome.Diagnostics.Code != test.code {
				t.Fatalf("outcome = %+v", outcome)
			}
			if outcome.CompactionCount == nil {
				t.Fatal("CompactionCount is nil")
			}
			if wantContext := test.code == "prompt_too_long"; (outcome.FailureCode == "context_too_long") != wantContext {
				t.Fatalf("failure code = %q", outcome.FailureCode)
			}
		})
	}
}

func TestClaudeBurstDoesNotDeadlock(t *testing.T) {
	t.Parallel()
	result := `{"type":"result","subtype":"success","result":"ready","terminal_reason":"completed"}`
	run := claudeStart(t, claudeFramesProfile(t, "burst", []string{result}, nil), strings.Repeat("p", 640<<10), RunSpec{})
	events, outcome := claudeFinish(t, run, 20*time.Second)
	logs := 0
	for _, event := range events {
		if event.Kind == EventLog {
			logs++
		}
	}
	if logs != 150 || outcome.Status != statusCompleted || outcome.Output != "ready" {
		t.Fatalf("logs=%d outcome=%+v", logs, outcome)
	}
}

func TestClaudeEarlyExitAndRejectedInit(t *testing.T) {
	t.Parallel()
	run := claudeStart(t, claudeFakeProfile(t, "early-exit", nil), "hello", RunSpec{})
	_, outcome := claudeFinish(t, run, 10*time.Second)
	if outcome.Status != statusFailed || !strings.Contains(outcome.Error, claudeSubmitFailed) || strings.Contains(outcome.Error, "fake-secret-value") {
		t.Fatalf("early exit = %+v", outcome)
	}
	run = claudeStart(t, claudeFakeProfile(t, "reject-init", nil), "hello", RunSpec{})
	_, outcome = claudeFinish(t, run, 10*time.Second)
	if outcome.Status != statusFailed || !outcome.ExitConfirmed {
		t.Fatalf("rejected init = %+v", outcome)
	}
}

// The frame sequences below are what Claude Code 2.1.309 printed.
func TestClaudeFailureCodeComesFromTheAssistantAPIError(t *testing.T) {
	t.Parallel()
	const init = `{"type":"system","subtype":"init","session_id":"87654321-4321-4321-8321-210987654321"}`
	apiError := func(code, text string) string {
		return `{"type":"assistant","error":"` + code + `","is_api_error_message":true,"session_id":"87654321-4321-4321-8321-210987654321","message":{"id":"m","model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"` + text + `"}]}}`
	}
	failed := func(text string) string {
		return `{"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":null,"num_turns":1,"result":"` + text + `","session_id":"87654321-4321-4321-8321-210987654321"}`
	}
	for _, test := range []struct {
		name, code, want string
	}{
		{"not logged in", "authentication_failed", "authentication_required"},
		{"model not found", "model_not_found", "model_unavailable"},
		{"rate limit", "rate_limit", "rate_limited"},
		{"billing", "billing_error", "rate_limited"},
		{"server error", "server_error", "model_service_error"},
		{"unmapped", "unknown", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			frames := []string{init, apiError(test.code, "detail"), failed("detail")}
			_, outcome := claudeFinish(t, claudeStart(t, claudeFramesProfile(t, "frames", frames, nil), "hello", RunSpec{}), 10*time.Second)
			if outcome.Status != statusFailed || outcome.FailureCode != test.want || outcome.ResumeRefused {
				t.Fatalf("outcome = %+v", outcome)
			}
		})
	}
	// An API error the turn recovered from does not label a later success.
	frames := []string{init, apiError("rate_limit", "retrying"), `{"type":"result","subtype":"success","is_error":false,"terminal_reason":"completed","result":"ok","session_id":"87654321-4321-4321-8321-210987654321"}`}
	_, outcome := claudeFinish(t, claudeStart(t, claudeFramesProfile(t, "frames", frames, nil), "hello", RunSpec{}), 10*time.Second)
	if outcome.Status != statusCompleted || outcome.FailureCode != "" {
		t.Fatalf("recovered outcome = %+v", outcome)
	}
}

func TestClaudeResumeRefusalIsStructural(t *testing.T) {
	t.Parallel()
	const id = "12345678-1234-4234-8234-123456789012"
	// Structural refusal before init (without the missing-session self-heal text)
	// still surfaces ResumeRefused + FailureCode=session_not_found.
	refused := `{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"stop_reason":null,"session_id":"` + id + `","errors":["Session state rejected before init"]}`
	_, outcome := claudeFinish(t, claudeStart(t, claudeFramesProfile(t, "frames", []string{refused}, nil), "hello", RunSpec{ResumeID: id}), 10*time.Second)
	if outcome.Status != statusFailed || !outcome.ResumeRefused || outcome.SessionID != "" || outcome.FailureCode != "session_not_found" {
		t.Fatalf("refused conversation = %+v", outcome)
	}
	// Once init confirmed the resumed session, a later failure is ordinary
	// whatever its text says (including "No conversation found with session ID",
	// and never triggers session-not-found fallback).
	missing := `{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"stop_reason":null,"session_id":"` + id + `","errors":["No conversation found with session ID: ` + id + `"]}`
	confirmed := []string{`{"type":"system","subtype":"init","session_id":"` + id + `"}`, missing}
	_, outcome = claudeFinish(t, claudeStart(t, claudeFramesProfile(t, "frames", confirmed, nil), "hello", RunSpec{ResumeID: id}), 10*time.Second)
	if outcome.Status != statusFailed || outcome.ResumeRefused || outcome.SessionID != id || outcome.FailureCode != "" {
		t.Fatalf("confirmed resume = %+v", outcome)
	}
	// Without a requested resume there is nothing to refuse.
	_, outcome = claudeFinish(t, claudeStart(t, claudeFramesProfile(t, "frames", []string{missing}, nil), "hello", RunSpec{}), 10*time.Second)
	if outcome.Status != statusFailed || outcome.ResumeRefused || outcome.FailureCode != "" {
		t.Fatalf("fresh run = %+v", outcome)
	}
}

func TestClaudeSelfHealsNoConversationFoundOnResume(t *testing.T) {
	t.Parallel()
	const staleID = "774cea04-2c61-4e4d-8b55-49c5a94d5b0f"

	for _, tc := range []struct {
		name  string
		style string
	}{
		{name: "stderr_exit_before_initialize", style: "stderr-exit"},
		{name: "stdout_error_during_execution_frame", style: "stdout-frame"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakeDir := t.TempDir()
			sessionRoot := claudePrivateRoot(t)
			if err := claudeWriteMarker(sessionRoot, staleID, "old prompt"); err != nil {
				t.Fatal(err)
			}
			var logBuf bytes.Buffer
			var logMu sync.Mutex
			profile := claudeFakeProfile(t, "resume-missing", map[string]string{
				"CLAUDE_FAKE_DIR":           fakeDir,
				"CLAUDE_FAKE_MISSING_STYLE": tc.style,
				claudeSessionRoot:           sessionRoot,
			})
			profile.Logger = slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))

			run := claudeStart(t, profile, "continue work", RunSpec{
				ResumeID:          staleID,
				ResumeRequired:    true,
				SystemPrompt:      "fresh prompt",
				ExposeTurnStarted: true,
			})
			events, outcome := claudeFinish(t, run, 10*time.Second)
			if outcome.Status != statusCompleted || outcome.FailureCode != "" || outcome.ResumeRefused || outcome.Output != "healed ok" {
				t.Fatalf("outcome = %+v, want completed self-healed turn", outcome)
			}
			if outcome.SessionID == "" || outcome.SessionID == staleID || !claudeCanonicalUUID(outcome.SessionID) {
				t.Fatalf("outcome.SessionID = %q, want new canonical UUID != %q", outcome.SessionID, staleID)
			}

			var starts []Event
			for _, ev := range events {
				if ev.Kind == EventStatus && ev.TurnID != "" {
					starts = append(starts, ev)
				}
			}
			if len(starts) != 1 || starts[0].SessionID != outcome.SessionID {
				t.Fatalf("starts = %+v, want single run.started carrying healed SessionID %q", starts, outcome.SessionID)
			}

			launchesRaw, err := os.ReadFile(filepath.Join(fakeDir, "launches"))
			if err != nil {
				t.Fatal(err)
			}
			launches := strings.Split(strings.TrimSpace(string(launchesRaw)), "\n")
			if len(launches) != 2 ||
				launches[0] != "resume="+staleID+" assign=" ||
				launches[1] != "resume= assign="+outcome.SessionID {
				t.Fatalf("launches = %v, want 1 resume attempt followed by 1 fresh --session-id attempt", launches)
			}

			if claudeSessionMaterialized(sessionRoot, staleID) {
				t.Fatalf("stale marker for %s was not removed", staleID)
			}
			if marker, err := claudeReadMarker(sessionRoot, outcome.SessionID); err != nil || !marker.exists || marker.prompt != "fresh prompt" {
				t.Fatalf("new marker = %+v err=%v", marker, err)
			}

			logMu.Lock()
			gotLog := logBuf.String()
			logMu.Unlock()
			for _, needle := range []string{
				"claude.session.dropped_stale_created_new",
				"stale_session_id=" + staleID,
				"new_session_id=" + outcome.SessionID,
				"reason=session_not_found",
				"dropped stale session -> created new",
			} {
				if !strings.Contains(gotLog, needle) {
					t.Fatalf("expected log %q in:\n%s", needle, gotLog)
				}
			}
		})
	}

	t.Run("fallback_retry_bounded_to_once", func(t *testing.T) {
		fakeDir := t.TempDir()
		profile := claudeFakeProfile(t, "resume-missing", map[string]string{
			"CLAUDE_FAKE_DIR":           fakeDir,
			"CLAUDE_FAKE_FALLBACK_FAIL": "1",
		})
		run := claudeStart(t, profile, "continue work", RunSpec{
			ResumeID:       staleID,
			ResumeRequired: true,
		})
		_, outcome := claudeFinish(t, run, 10*time.Second)
		if outcome.Status != statusFailed || !outcome.ExitConfirmed {
			t.Fatalf("outcome = %+v, want failed ExitConfirmed=true", outcome)
		}
		launchesRaw, err := os.ReadFile(filepath.Join(fakeDir, "launches"))
		if err != nil {
			t.Fatal(err)
		}
		if launches := strings.Split(strings.TrimSpace(string(launchesRaw)), "\n"); len(launches) != 2 {
			t.Fatalf("launches = %v, want exactly 2 attempts (no retry loop)", launches)
		}
	})

	t.Run("real_auth_error_never_falls_back", func(t *testing.T) {
		fakeDir := t.TempDir()
		frames := []string{
			`{"type":"assistant","error":"authentication_failed","is_api_error_message":true,"session_id":"` + staleID + `","message":{"id":"m","model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"Not logged in"}]}}`,
			`{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"result":"Not logged in","session_id":"` + staleID + `"}`,
		}
		profile := claudeFramesProfile(t, "frames", frames, map[string]string{"CLAUDE_FAKE_DIR": fakeDir})
		_, outcome := claudeFinish(t, claudeStart(t, profile, "hello", RunSpec{ResumeID: staleID, ResumeRequired: true}), 10*time.Second)
		if outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" {
			t.Fatalf("outcome = %+v, want failed authentication_required", outcome)
		}
		argvRaw, err := os.ReadFile(filepath.Join(fakeDir, "argv"))
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Count(string(argvRaw), "--resume"); got != 1 {
			t.Fatalf("expected single spawn with --resume, got %d in:\n%s", got, argvRaw)
		}
		if strings.Contains(string(argvRaw), "--session-id") {
			t.Fatalf("auth failure must not trigger --session-id fallback:\n%s", argvRaw)
		}
	})

	t.Run("cancel_after_self_heal_preserves_new_session_on_run_started", func(t *testing.T) {
		fakeDir := t.TempDir()
		profile := claudeFakeProfile(t, "resume-missing", map[string]string{
			"CLAUDE_FAKE_DIR":           fakeDir,
			"CLAUDE_FAKE_FALLBACK_HANG": "1",
		})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		backend, err := Open("claude", profile)
		if err != nil {
			t.Fatal(err)
		}
		run, err := backend.Start(ctx, "continue work", claudeSpec(RunSpec{
			ResumeID:          staleID,
			ResumeRequired:    true,
			ExposeTurnStarted: true,
		}))
		if err != nil {
			t.Fatal(err)
		}
		var started Event
		select {
		case ev, ok := <-run.Events:
			if !ok {
				t.Fatal("events closed before healed run.started")
			}
			started = ev
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for healed run.started")
		}
		if started.Kind != EventStatus || started.TurnID == "" || started.SessionID == "" || started.SessionID == staleID {
			t.Fatalf("started = %+v, want run.started with new session ID != %q", started, staleID)
		}
		cancel()
		_, outcome := claudeFinish(t, run, 10*time.Second)
		if outcome.Status != statusAborted || !outcome.ExitConfirmed {
			t.Fatalf("outcome = %+v, want aborted ExitConfirmed=true", outcome)
		}
	})
}

func TestClaudeStrictResumeRejectsDifferentSession(t *testing.T) {
	t.Parallel()
	const x = "12345678-1234-4234-8234-123456789012"
	result := `{"type":"result","subtype":"success","result":"ok","terminal_reason":"completed","session_id":"87654321-4321-4321-8321-210987654321"}`
	run := claudeStart(t, claudeFramesProfile(t, "frames", []string{result}, nil), "hello", RunSpec{ResumeID: x, ResumeRequired: true})
	_, outcome := claudeFinish(t, run, 10*time.Second)
	if outcome.Status != statusFailed || !outcome.ResumeRefused || outcome.SessionID != "" || outcome.Output != "" || outcome.FailureCode != "session_not_found" {
		t.Fatalf("outcome = %+v", outcome)
	}
}

func TestClaudeUsageTotals(t *testing.T) {
	t.Parallel()
	frames := []string{
		`{"type":"assistant","message":{"id":"a","model":"fixture","content":[{"type":"text","text":"x"}],"usage":{"input_tokens":100}}}`,
		`{"type":"result","result":"ok","terminal_reason":"completed","modelUsage":{"fixture":{"inputTokens":21,"outputTokens":7,"cacheReadInputTokens":13,"cacheCreationInputTokens":5},"auxiliary":{"inputTokens":3},"":{"inputTokens":9},"zero":{}}}`,
	}
	run := claudeStart(t, claudeFramesProfile(t, "frames", frames, nil), "hello", RunSpec{})
	_, outcome := claudeFinish(t, run, 10*time.Second)
	if outcome.Usage["fixture"] != (TokenCount{21, 7, 13, 5, 0}) || outcome.Usage["auxiliary"].Input != 3 || len(outcome.Usage) != 2 || outcome.LastUsage["fixture"].Input != 100 {
		t.Fatalf("usage = %+v last = %+v", outcome.Usage, outcome.LastUsage)
	}
	if got := claudeResultTotals(claudeFrame{Usage: &claudeTokenTally{InputTokens: 4}}, "spec-model"); got["spec-model"].Input != 4 {
		t.Fatalf("top-level usage = %+v", got)
	}
}

func TestClaudeUnsupportedEffortNeverSpawns(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	backend, _ := Open("claude", claudeFakeProfile(t, "frames", map[string]string{"CLAUDE_FAKE_DIR": dir}))
	for _, invalid := range []string{"-low", "bad effort", "too_long_effort_token"} {
		_, err := backend.Start(t.Context(), "hello", claudeSpec(RunSpec{Effort: invalid}))
		if err == nil || !strings.Contains(err.Error(), "unsupported") {
			t.Fatalf("Effort %q err = %v", invalid, err)
		}
		if _, err := os.Stat(filepath.Join(dir, "argv")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("the fake was spawned for invalid effort %q", invalid)
		}
	}
	if _, err := backend.Start(t.Context(), "hello", RunSpec{}); err == nil || !strings.Contains(err.Error(), "policy is required") {
		t.Fatalf("missing policy err = %v", err)
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := backend.Start(cancelled, "hello", claudeSpec(RunSpec{})); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled err = %v", err)
	}
	missing, _ := Open("claude", Profile{Program: filepath.Join(dir, "missing-claude")})
	if _, err := missing.Start(t.Context(), "hello", claudeSpec(RunSpec{})); err == nil || !strings.HasPrefix(err.Error(), "resolve Claude executable:") {
		t.Fatalf("missing program err = %v", err)
	}
	if _, err := backend.Start(t.Context(), "hello", claudeSpec(RunSpec{AssignSessionID: "not-a-uuid"})); err == nil || !strings.Contains(err.Error(), "not a UUID") {
		t.Fatalf("identity err = %v", err)
	}
}

func TestClaudeDynamicReasoningEffortTokens(t *testing.T) {
	t.Parallel()
	logger := claudeQuietLogger()
	for _, effort := range []string{"", "none", "minimal", "ultra", "custom_2"} {
		if err := claudeCheckEffort(effort); err != nil {
			t.Fatalf("claudeCheckEffort(%q) = %v, want nil", effort, err)
		}
	}
	for _, invalid := range []string{"-low", "bad effort", "too_long_effort_token", "_leading"} {
		if err := claudeCheckEffort(invalid); err == nil {
			t.Fatalf("claudeCheckEffort(%q) = nil, want error", invalid)
		}
	}
	for _, effort := range []string{"minimal", "ultra", "custom_2"} {
		_, argv := claudeBuildArgv(logger, claudeSpec(RunSpec{Effort: effort}))
		if v := claudeFlagValue(argv, "--effort"); len(v) != 1 || v[0] != effort || !slices.Contains(claudeFlagValue(argv, "--thinking"), "adaptive") {
			t.Fatalf("effort %q argv = %v", effort, argv)
		}
	}
}

func claudeFlagValue(argv []string, flag string) []string {
	var values []string
	for i, arg := range argv {
		if arg == flag && i+1 < len(argv) {
			values = append(values, argv[i+1])
		}
	}
	return values
}

func TestClaudeArgv(t *testing.T) {
	logger := claudeQuietLogger()
	_, none := claudeBuildArgv(logger, claudeSpec(RunSpec{Effort: "none"}))
	if !slices.Contains(none, "disabled") || slices.Contains(none, "--effort") {
		t.Fatalf("none argv = %v", none)
	}
	_, low := claudeBuildArgv(logger, claudeSpec(RunSpec{Effort: "low"}))
	if v := claudeFlagValue(low, "--effort"); len(v) != 1 || v[0] != "low" || !slices.Contains(claudeFlagValue(low, "--thinking"), "adaptive") {
		t.Fatalf("low argv = %v", low)
	}
	for _, overrides := range [][]string{
		{"--settings", "x", "--managed-settings", "y", "--dangerously-skip-permissions", "--include-partial-messages"},
		{"--settings=x", "--managed-settings='y'", "--dangerously-skip-permissions", "--model", "kept"},
	} {
		for _, spec := range []RunSpec{{ComputerArgs: overrides}, {AgentArgs: overrides}} {
			shape, argv := claudeBuildArgv(logger, claudeSpec(spec))
			for _, args := range [][]string{shape, argv} {
				if strings.Count(strings.Join(args, " "), "--include-partial-messages") != 1 {
					t.Fatal(args)
				}
			}
			settings, managed := claudeFlagValue(argv, "--settings"), claudeFlagValue(argv, "--managed-settings")
			if len(settings) != 1 || len(managed) != 1 || slices.Contains(argv, "--dangerously-skip-permissions") || slices.Contains(argv, "x") || slices.Contains(argv, "y") {
				t.Fatalf("filtered argv = %v", argv)
			}
			for _, arg := range argv {
				if strings.HasPrefix(arg, "--settings=") || strings.HasPrefix(arg, "--managed-settings=") {
					t.Fatalf("inline override survived: %v", argv)
				}
			}
		}
	}
	policy := &ClaudeToolPolicy{AllowRules: []string{"Bash(teamhub message read:*)"}, MCPToolNames: []string{"mcp__a__b", "plain", "mcp__a__b"}}
	_, argv := claudeBuildArgv(logger, RunSpec{ClaudePolicy: policy, Model: "m", AssignSessionID: "id"})
	joined := strings.Join(argv, " ")
	for _, want := range []string{"--permission-mode acceptEdits", "--permission-prompt-tool stdio", "--strict-mcp-config", "--setting-sources project,user", "--disallowedTools AskUserQuestion", "--replay-user-messages", "--include-partial-messages", "--model m", "--session-id id"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("argv lacks %q: %s", want, joined)
		}
	}
	if strings.Contains(joined, "bypassPermissions") || strings.Contains(joined, "--allowedTools") {
		t.Fatalf("argv widens permissions: %s", joined)
	}
	if tools := claudeFlagValue(argv, "--tools"); len(tools) != 1 || tools[0] != "Read,Glob,Grep,Write,Edit,Bash,TodoWrite,Skill,Agent,WebSearch,WebFetch,ToolSearch" {
		t.Fatalf("tools = %v", tools)
	}
	_, gatewayArgv := claudeBuildArgv(logger, RunSpec{ClaudePolicy: policy, Model: "m", WithoutNativeWebTools: true})
	if tools := claudeFlagValue(gatewayArgv, "--tools"); len(tools) != 1 || tools[0] != "Read,Glob,Grep,Write,Edit,Bash,TodoWrite,Skill,Agent,ToolSearch" {
		t.Fatalf("gateway tools = %v", tools)
	}
	var managed, settings map[string]any
	_ = json.Unmarshal([]byte(claudeFlagValue(argv, "--managed-settings")[0]), &managed)
	_ = json.Unmarshal([]byte(claudeFlagValue(argv, "--settings")[0]), &settings)
	wantManaged := `{"allowManagedPermissionRulesOnly":true,"permissions":{"allow":["Bash(teamhub message read:*)"],"disableBypassPermissionsMode":"disable"}}`
	if encoded, _ := json.Marshal(managed); string(encoded) != wantManaged {
		t.Fatalf("managed = %s", encoded)
	}
	wantSettings := `{"attribution":{"commit":"","pr":""},"autoCompactWindow":200000,"autoMemoryEnabled":false,"cleanupPeriodDays":36500,"disableAgentView":true,"disableBundledSkills":true,"disableRemoteControl":true,"env":{"CLAUDE_CODE_DISABLE_BACKGROUND_TASKS":"1","CLAUDE_CODE_DISABLE_CLAUDE_MDS":"1","ENABLE_TOOL_SEARCH":"true"},"syncClaudeAiPlugins":false,"syncClaudeAiSkills":false}`
	if encoded, _ := json.Marshal(settings); string(encoded) != wantSettings {
		t.Fatalf("settings = %s", encoded)
	}
	_, resumed := claudeBuildArgv(logger, claudeSpec(RunSpec{ResumeID: "r"}))
	if v := claudeFlagValue(resumed, "--resume"); len(v) != 1 || v[0] != "r" {
		t.Fatalf("resume argv = %v", resumed)
	}
	if empty := claudeManagedSettings(&ClaudeToolPolicy{}); empty != `{"allowManagedPermissionRulesOnly":true,"permissions":{"disableBypassPermissionsMode":"disable"}}` {
		t.Fatalf("empty managed = %s", empty)
	}
	t.Setenv("LINGER_GATEWAY_TOKEN", "daemon-secret")
	if env := childEnvironment(map[string]string{"PATH": "/bin"}); len(env) != 1 || env[0] != "PATH=/bin" {
		t.Fatalf("env = %v", env)
	}
}

func TestClaudeSettingsFollowContextWindow(t *testing.T) {
	t.Parallel()
	settingsFor := func(window int) (map[string]any, map[string]any) {
		t.Helper()
		var settings map[string]any
		if err := json.Unmarshal([]byte(claudeSettings(window)), &settings); err != nil {
			t.Fatal(err)
		}
		env, _ := settings["env"].(map[string]any)
		return settings, env
	}
	small, env := settingsFor(64896)
	if small["autoCompactWindow"] != float64(200000) || small["bashOutputMaxChars"] != float64(12978) ||
		env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] != "64896" || env["CLAUDE_CODE_DISABLE_1M_CONTEXT"] != "1" ||
		env["CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS"] != "9734" || env["MAX_MCP_OUTPUT_TOKENS"] != "9734" ||
		env["CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"] != "1" || env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] != "1" {
		t.Fatalf("64k settings = %v", small)
	}
	// A large window caps tool output at Claude's own Read and MCP limit;
	// only a 1M one keeps the [1m] variants.
	large, env := settingsFor(400000)
	if large["bashOutputMaxChars"] != float64(33333) || env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] != "400000" ||
		env["CLAUDE_CODE_DISABLE_1M_CONTEXT"] != "1" || env["MAX_MCP_OUTPUT_TOKENS"] != "25000" {
		t.Fatalf("400k settings = %v", large)
	}
	if _, env := settingsFor(1000000); env["CLAUDE_CODE_DISABLE_1M_CONTEXT"] != nil {
		t.Fatalf("1M settings env = %v", env)
	}
	if claudeSettings(0) != `{"attribution":{"commit":"","pr":""},"autoCompactWindow":200000,"autoMemoryEnabled":false,"cleanupPeriodDays":36500,"disableAgentView":true,"disableBundledSkills":true,"disableRemoteControl":true,"env":{"CLAUDE_CODE_DISABLE_BACKGROUND_TASKS":"1","CLAUDE_CODE_DISABLE_CLAUDE_MDS":"1","ENABLE_TOOL_SEARCH":"true"},"syncClaudeAiPlugins":false,"syncClaudeAiSkills":false}` {
		t.Fatalf("unknown window settings = %s", claudeSettings(0))
	}
}

func TestClaudeInitializeFrameUsesCompactSkillsIndexByDefault(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	writeSkill := func(name, desc string) {
		t.Helper()
		skillDir := filepath.Join(dir, ".agents", "skills", name)
		if err := os.MkdirAll(skillDir, 0o700); err != nil {
			t.Fatal(err)
		}
		body := "---\nname: " + name + "\ndescription: " + desc + "\n---\n# Body\n"
		if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeSkill("alpha-skill", "Analyze alpha artifacts and verify every detail thoroughly across large repositories")
	writeSkill("secret-unauth", "Unauthorized skill that must never be advertised")

	policy := &ClaudeToolPolicy{
		SkillNames: []string{"alpha-skill", "inherited-user-skill"},
	}
	decode := func(raw []byte) (skills []string, systemPrompt string) {
		t.Helper()
		var parsed struct {
			Request struct {
				Skills       []string `json:"skills"`
				SystemPrompt string   `json:"systemPrompt"`
			} `json:"request"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			t.Fatal(err)
		}
		return parsed.Request.Skills, parsed.Request.SystemPrompt
	}

	// Default (including 200K/1M cloud models): workspace skills move to compact
	// single-line <skills> index, while non-workspace inherited skills remain in initialize.skills.
	skills, prompt := decode(claudeInitializeFrame(RunSpec{
		Dir:           dir,
		ContextWindow: 200_000,
		SystemPrompt:  "StaticPrompt",
		ClaudePolicy:  policy,
	}))
	if !slices.Equal(skills, []string{"inherited-user-skill"}) {
		t.Fatalf("initialize skills = %v, want [inherited-user-skill]", skills)
	}
	if !strings.Contains(prompt, "<skills>\nRead .agents/skills/<name>/SKILL.md when a task matches:\nalpha-skill: Analyze alpha artifacts and verify every detail thoroughly across large repositories\n</skills>") {
		t.Fatalf("compact skill index missing or malformed:\n%s", prompt)
	}
	if strings.Contains(prompt, "secret-unauth") {
		t.Fatalf("unauthorized skill leaked into compact index:\n%s", prompt)
	}
	if strings.Index(prompt, "StaticPrompt") >= strings.Index(prompt, "<skills>") {
		t.Fatalf("compact skill index must follow static prompt:\n%s", prompt)
	}

	// DisableMicroPrefix rollback restores legacy full initialize.skills without inline index.
	legacySkills, legacyPrompt := decode(claudeInitializeFrame(RunSpec{
		Dir:                dir,
		ContextWindow:      200_000,
		SystemPrompt:       "StaticPrompt",
		ClaudePolicy:       policy,
		DisableMicroPrefix: true,
	}))
	if !slices.Equal(legacySkills, []string{"alpha-skill", "inherited-user-skill"}) {
		t.Fatalf("rollback initialize skills = %v, want all authorized skills", legacySkills)
	}
	if strings.Contains(legacyPrompt, "<skills>") {
		t.Fatalf("rollback prompt unexpectedly included inline <skills>:\n%s", legacyPrompt)
	}

	// ReadOnlySweep never advertises skills in initialize.skills or inline <skills>.
	sweepSkills, sweepPrompt := decode(claudeInitializeFrame(RunSpec{
		Dir:          dir,
		SystemPrompt: "StaticPrompt",
		ClaudePolicy: &ClaudeToolPolicy{SkillNames: policy.SkillNames, ReadOnlySweep: true},
	}))
	if len(sweepSkills) != 0 || strings.Contains(sweepPrompt, "<skills>") {
		t.Fatalf("read_only_sweep leaked skills: skills=%v prompt=%s", sweepSkills, sweepPrompt)
	}
}

func TestClaudeSettingsShapedArgvFollowsContextWindow(t *testing.T) {
	t.Parallel()
	// The settings are part of the argv a parked process keeps, so another
	// window starts a new process.
	shaped, _ := claudeBuildArgv(claudeQuietLogger(), claudeSpec(RunSpec{Model: "local", ContextWindow: 64896}))
	if !slices.Equal(claudeFlagValue(shaped, "--settings"), []string{claudeSettings(64896)}) {
		t.Fatalf("shaped argv = %v", shaped)
	}
}

func TestClaudeLaunchWritesManagedMCPConfig(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	result := `{"type":"result","result":"ok","terminal_reason":"completed"}`
	profile := claudeFramesProfile(t, "frames", []string{result}, map[string]string{"CLAUDE_FAKE_DIR": dir})
	run := claudeStart(t, profile, "hello", RunSpec{MCPServers: json.RawMessage(`{"mcpServers":{"local":{"type":"stdio","command":"x"}}}`)})
	if _, outcome := claudeFinish(t, run, 10*time.Second); outcome.Status != statusCompleted {
		t.Fatalf("outcome = %+v", outcome)
	}
	argv, _ := os.ReadFile(filepath.Join(dir, "argv"))
	paths := claudeFlagValue(strings.Split(string(argv), "\n"), "--mcp-config")
	if len(paths) != 1 || !strings.HasPrefix(filepath.Base(filepath.Dir(paths[0])), claudeMCPDirPrefix) {
		t.Fatalf("mcp config = %v", paths)
	}
	if _, err := os.Stat(filepath.Dir(paths[0])); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("MCP config directory survived the confirmed exit")
	}
	backend, _ := Open("claude", profile)
	if _, err := backend.Start(t.Context(), "hello", claudeSpec(RunSpec{MCPServers: json.RawMessage(`{"mcpServers":`)})); err == nil || !strings.Contains(err.Error(), "invalid MCP configuration JSON") {
		t.Fatalf("invalid MCP err = %v", err)
	}
}

func TestClaudeRemoveMCPConfigKeepsForeignLayout(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	foreign := filepath.Join(dir, "config.json")
	sibling := filepath.Join(dir, "keep")
	_ = os.WriteFile(foreign, []byte("{}"), 0o600)
	_ = os.WriteFile(sibling, []byte("x"), 0o600)
	claudeRemoveMCPConfig(foreign)
	if _, err := os.Stat(foreign); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("foreign file survived")
	}
	if _, err := os.Stat(sibling); err != nil {
		t.Fatal("foreign directory was removed")
	}
	path, cleanup, err := claudeWriteMCPConfig("", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || (info.Mode().Perm() != 0o600 && os.PathSeparator == '/') {
		t.Fatalf("mcp file = %v %v", info, err)
	}
	cleanup()
	if _, err := os.Stat(filepath.Dir(path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("MCP directory survived")
	}
}

func TestClaudeWriteMCPConfigUsesOperationTempBaseAndCleansUp(t *testing.T) {
	t.Parallel()
	opTempBase := filepath.Join(t.TempDir(), "daemon-state", "operation-tmp")
	path, cleanup, err := claudeWriteMCPConfig(opTempBase, []byte(`{"mcpServers":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	mcpDir := filepath.Dir(path)
	opTempDir := filepath.Dir(mcpDir)
	if !strings.HasPrefix(opTempDir, opTempBase+string(os.PathSeparator)) {
		cleanup()
		t.Fatalf("mcp config path %q is not under operation-tmp base %q", path, opTempBase)
	}
	if !strings.HasPrefix(filepath.Base(mcpDir), claudeMCPDirPrefix) {
		cleanup()
		t.Fatalf("mcp dir %q missing prefix %q", mcpDir, claudeMCPDirPrefix)
	}
	if info, err := os.Stat(path); err != nil || (info.Mode().Perm() != 0o600 && os.PathSeparator == '/') {
		cleanup()
		t.Fatalf("mcp file = %v %v", info, err)
	}
	cleanup()
	if _, err := os.Stat(opTempDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("mcp operation temp dir survived cleanup: %v", err)
	}
}

func TestClaudeReadOnlySweepArgvAndManagedSettings(t *testing.T) {
	t.Parallel()
	logger := claudeQuietLogger()
	policy := &ClaudeToolPolicy{
		ReadOnlySweep:     true,
		ReviewPermissions: true,
		AllowRules:        []string{"Bash(teamhub message read:*)"},
		SkillNames:        []string{"bound-skill"},
		MCPToolNames:      []string{"mcp__a__b"},
	}
	_, argv := claudeBuildArgv(logger, RunSpec{ClaudePolicy: policy, Model: "m"})
	if mode := claudeFlagValue(argv, "--permission-mode"); len(mode) != 1 || mode[0] != "default" {
		t.Fatalf("read_only_sweep --permission-mode = %v, want [default]", mode)
	}
	if tools := claudeFlagValue(argv, "--tools"); len(tools) != 1 || tools[0] != "Read,Glob,Grep,Bash" {
		t.Fatalf("read_only_sweep --tools = %v, want [Read,Glob,Grep,Bash]", tools)
	}
	wantDisallowed := strings.Join(permission.ClaudeReadOnlySweepDisallowedTools(), ",")
	if disallowed := claudeFlagValue(argv, "--disallowedTools"); len(disallowed) != 1 || disallowed[0] != wantDisallowed {
		t.Fatalf("read_only_sweep --disallowedTools = %v, want [%s]", disallowed, wantDisallowed)
	}
	var managed map[string]any
	if err := json.Unmarshal([]byte(claudeFlagValue(argv, "--managed-settings")[0]), &managed); err != nil {
		t.Fatal(err)
	}
	perms, _ := managed["permissions"].(map[string]any)
	if _, hasAllow := perms["allow"]; hasAllow {
		t.Fatalf("read_only_sweep --managed-settings must omit allow rules: %+v", managed)
	}

	// Even with WithoutNativeWebTools=false or true, read_only_sweep never exposes WebSearch/WebFetch.
	_, argvNoWeb := claudeBuildArgv(logger, RunSpec{ClaudePolicy: policy, WithoutNativeWebTools: true})
	if tools := claudeFlagValue(argvNoWeb, "--tools"); len(tools) != 1 || tools[0] != "Read,Glob,Grep,Bash" {
		t.Fatalf("read_only_sweep without web --tools = %v", tools)
	}

	// Initialize frame omits all skills in read_only_sweep.
	frame := claudeInitializeFrame(RunSpec{ClaudePolicy: policy, Dir: "/work/context"})
	var decoded struct {
		Request struct {
			Skills json.RawMessage `json:"skills"`
		} `json:"request"`
	}
	if err := json.Unmarshal(frame, &decoded); err != nil {
		t.Fatal(err)
	}
	if string(decoded.Request.Skills) != "[]" {
		t.Fatalf("read_only_sweep initialize skills = %s, want []", decoded.Request.Skills)
	}
}

const claudeSelfHealFakeKey = "CLAUDE_SELF_HEAL_FAKE_MODE"

func init() {
	if mode := os.Getenv(claudeSelfHealFakeKey); mode != "" {
		os.Exit(claudeSelfHealFakeMain(mode))
	}
}

func claudeSelfHealFakeMain(mode string) int {
	dir := os.Getenv("CLAUDE_SELF_HEAL_DIR")
	if dir != "" {
		if f, err := os.OpenFile(filepath.Join(dir, "spawns.jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
			raw, _ := json.Marshal(os.Args[1:])
			_, _ = fmt.Fprintln(f, string(raw))
			_ = f.Close()
		}
	}
	resumeVals := claudeFlagValue(os.Args[1:], "--resume")
	sessionVals := claudeFlagValue(os.Args[1:], "--session-id")

	switch mode {
	case "stderr-session-not-found":
		if len(resumeVals) > 0 {
			fmt.Fprintf(os.Stderr, "No conversation found with session ID: %s\n", resumeVals[0])
			return 1
		}
	case "json-and-stderr-session-not-found":
		if len(resumeVals) > 0 {
			fmt.Fprintf(os.Stderr, "No conversation found with session ID: %s\n", resumeVals[0])
			out := bufio.NewWriter(os.Stdout)
			in := bufio.NewReaderSize(os.Stdin, 1<<20)
			if line, err := in.ReadString('\n'); err == nil && line != "" {
				var req claudeFakeFrame
				if json.Unmarshal([]byte(line), &req) == nil && req.Type == "control_request" {
					resp, _ := json.Marshal(map[string]any{
						"type": "control_response",
						"response": map[string]any{
							"subtype":    "success",
							"request_id": req.RequestID,
							"response":   map[string]any{},
						},
					})
					_, _ = out.Write(resp)
					_ = out.WriteByte('\n')
					_ = out.Flush()
				}
			}
			_, _ = in.ReadString('\n')
			errFrame, _ := json.Marshal(map[string]any{
				"type":        "result",
				"subtype":     "error_during_execution",
				"is_error":    true,
				"num_turns":   0,
				"stop_reason": nil,
				"session_id":  resumeVals[0],
				"errors":      []string{"No conversation found with session ID: " + resumeVals[0]},
			})
			_, _ = out.Write(errFrame)
			_ = out.WriteByte('\n')
			_ = out.Flush()
			return 1
		}
	case "always-fail-session-not-found":
		fmt.Fprintln(os.Stderr, "No conversation found with session ID: permanent-failure")
		return 1
	case "non-session-error":
		fmt.Fprintln(os.Stderr, "fatal: authentication failed")
		return 1
	default:
		return 2
	}

	// Fresh --session-id attempt succeeds.
	assignedID := ""
	if len(sessionVals) > 0 {
		assignedID = sessionVals[0]
	}
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	out := bufio.NewWriter(os.Stdout)
	emit := func(v any) {
		raw, _ := json.Marshal(v)
		_, _ = out.Write(raw)
		_ = out.WriteByte('\n')
		_ = out.Flush()
	}
	for {
		line, err := in.ReadString('\n')
		if err != nil && line == "" {
			return 0
		}
		var frame claudeFakeFrame
		if json.Unmarshal([]byte(line), &frame) != nil {
			continue
		}
		switch frame.Type {
		case "control_request":
			emit(map[string]any{
				"type": "control_response",
				"response": map[string]any{
					"subtype":    "success",
					"request_id": frame.RequestID,
					"response":   map[string]any{},
				},
			})
		case "user":
			emit(map[string]any{
				"type":       "system",
				"subtype":    "init",
				"session_id": assignedID,
			})
			emit(map[string]any{
				"type": "assistant",
				"message": map[string]any{
					"id":      "msg-recovered",
					"role":    "assistant",
					"content": []any{map[string]any{"type": "text", "text": "recovered after prune"}},
				},
			})
			emit(map[string]any{
				"type":            "result",
				"subtype":         "success",
				"is_error":        false,
				"terminal_reason": "completed",
				"result":          "recovered after prune",
				"session_id":      assignedID,
			})
			return 0
		}
	}
}

func claudeSelfHealProfile(t *testing.T, mode, spawnDir, sessionRoot string, logger *slog.Logger) Profile {
	t.Helper()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		claudeSelfHealFakeKey:  mode,
		"CLAUDE_SELF_HEAL_DIR": spawnDir,
	}
	if sessionRoot != "" {
		env[claudeSessionRoot] = sessionRoot
	}
	return Profile{Program: program, Env: withFakeGoRace(env), Logger: logger}
}

func claudeReadSpawnArgvs(t *testing.T, spawnDir string) [][]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(spawnDir, "spawns.jsonl"))
	if err != nil {
		t.Fatalf("read spawns.jsonl: %v", err)
	}
	var out [][]string
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var argv []string
		if err := json.Unmarshal([]byte(line), &argv); err != nil {
			t.Fatalf("decode spawn argv %q: %v", line, err)
		}
		out = append(out, argv)
	}
	return out
}

func TestClaudeSelfHealsSessionNotFoundWithFreshSession(t *testing.T) {
	t.Parallel()
	const staleID = "774cea04-2c61-4e4d-8b55-49c5a94d5b0f"

	for _, mode := range []string{"stderr-session-not-found", "json-and-stderr-session-not-found"} {
		t.Run(mode, func(t *testing.T) {
			spawnDir := t.TempDir()
			sessionRoot := claudePrivateRoot(t)
			if err := claudeWriteMarker(sessionRoot, staleID, "old prompt"); err != nil {
				t.Fatal(err)
			}
			var logBuf bytes.Buffer
			var logMu sync.Mutex
			logger := slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))

			profile := claudeSelfHealProfile(t, mode, spawnDir, sessionRoot, logger)
			run := claudeStart(t, profile, "hello after restart", RunSpec{
				ResumeID:          staleID,
				ResumeRequired:    true,
				SystemPrompt:      "fresh prompt",
				ExposeTurnStarted: true,
			})
			events, outcome := claudeFinish(t, run, 15*time.Second)

			if outcome.Status != statusCompleted || outcome.Output != "recovered after prune" || outcome.FailureCode != "" || outcome.ResumeRefused || !outcome.ExitConfirmed {
				t.Fatalf("outcome = %+v, want completed self-healed run", outcome)
			}
			if outcome.SessionID == "" || outcome.SessionID == staleID || !claudeCanonicalUUID(outcome.SessionID) {
				t.Fatalf("outcome.SessionID = %q, want new canonical UUID != %q", outcome.SessionID, staleID)
			}
			var starts []Event
			for _, ev := range events {
				if ev.Kind == EventStatus && ev.TurnID != "" {
					starts = append(starts, ev)
				}
			}
			if len(starts) != 1 || starts[0].SessionID != outcome.SessionID {
				t.Fatalf("turn-started events = %+v, want single start on %q", starts, outcome.SessionID)
			}

			spawns := claudeReadSpawnArgvs(t, spawnDir)
			if len(spawns) != 2 {
				t.Fatalf("spawn count = %d, want 2 (stale resume + fresh retry)", len(spawns))
			}
			if got := claudeFlagValue(spawns[0], "--resume"); len(got) != 1 || got[0] != staleID {
				t.Fatalf("attempt 1 --resume = %v, want [%s]", got, staleID)
			}
			if got := claudeFlagValue(spawns[1], "--resume"); len(got) != 0 {
				t.Fatalf("attempt 2 unexpectedly passed --resume = %v", got)
			}
			if got := claudeFlagValue(spawns[1], "--session-id"); len(got) != 1 || got[0] != outcome.SessionID {
				t.Fatalf("attempt 2 --session-id = %v, want [%s]", got, outcome.SessionID)
			}
			if _, err := os.Lstat(claudeMarkerPath(sessionRoot, staleID)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("stale marker was not cleaned up: err=%v", err)
			}
			if marker, err := claudeReadMarker(sessionRoot, outcome.SessionID); err != nil || !marker.exists || marker.prompt != "fresh prompt" {
				t.Fatalf("new marker = %+v err=%v", marker, err)
			}
			logMu.Lock()
			gotLog := logBuf.String()
			logMu.Unlock()
			if !strings.Contains(gotLog, "claude.session.dropped_stale_created_new") ||
				!strings.Contains(gotLog, "stale_session_id="+staleID) ||
				!strings.Contains(gotLog, "new_session_id="+outcome.SessionID) ||
				!strings.Contains(gotLog, "reason=session_not_found") {
				t.Fatalf("expected structured WARN log, got:\n%s", gotLog)
			}
		})
	}

	t.Run("retries_at_most_once_if_fallback_also_fails", func(t *testing.T) {
		spawnDir := t.TempDir()
		profile := claudeSelfHealProfile(t, "always-fail-session-not-found", spawnDir, "", claudeQuietLogger())
		run := claudeStart(t, profile, "hello", RunSpec{
			ResumeID:       staleID,
			ResumeRequired: true,
		})
		_, outcome := claudeFinish(t, run, 15*time.Second)
		if outcome.Status != statusFailed || !outcome.ExitConfirmed {
			t.Fatalf("outcome = %+v, want failed with confirmed exit", outcome)
		}
		if spawns := claudeReadSpawnArgvs(t, spawnDir); len(spawns) != 2 {
			t.Fatalf("spawn count = %d, want exactly 2 (one fallback retry)", len(spawns))
		}
	})

	t.Run("non_session_not_found_error_does_not_retry", func(t *testing.T) {
		spawnDir := t.TempDir()
		profile := claudeSelfHealProfile(t, "non-session-error", spawnDir, "", claudeQuietLogger())
		run := claudeStart(t, profile, "hello", RunSpec{
			ResumeID:       staleID,
			ResumeRequired: true,
		})
		_, outcome := claudeFinish(t, run, 15*time.Second)
		if outcome.Status != statusFailed || !outcome.ExitConfirmed {
			t.Fatalf("outcome = %+v, want failed with confirmed exit", outcome)
		}
		if spawns := claudeReadSpawnArgvs(t, spawnDir); len(spawns) != 1 {
			t.Fatalf("spawn count = %d, want 1 (must not retry non-session error)", len(spawns))
		}
	})
}
