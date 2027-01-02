package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type agyHarness struct {
	dir     string
	record  string
	runtime Runtime
	inv     Invocation
}

func newAgyHarness(t *testing.T, mode string, extra map[string]string) agyHarness {
	t.Helper()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	record := filepath.Join(t.TempDir(), "requests.jsonl")
	env := map[string]string{agyFakeEnv: mode, agyFakeRecordEnv: record, "HOME": dir}
	for key, value := range extra {
		env[key] = value
	}
	env = withFakeGoRace(env)
	return agyHarness{
		dir: dir, record: record,
		runtime: newAntigravityRuntime(Profile{Program: program, Env: env}),
		inv:     NewInvocation(program, nil).WithEnvironment(env),
	}
}

// requests returns the recorded client requests by method, in order.
func (h agyHarness) requests(t *testing.T) map[string][]map[string]any {
	t.Helper()
	return readACPRequests(t, h.record)
}

func drainAgy(t *testing.T, run *Run) ([]Event, Outcome) {
	t.Helper()
	var events []Event
	timeout := time.After(30 * time.Second)
	for {
		select {
		case event, ok := <-run.Events:
			if !ok {
				outcome, ok := <-run.Outcome
				if !ok {
					t.Fatal("outcome closed without a value")
				}
				return events, outcome
			}
			events = append(events, event)
		case <-timeout:
			t.Fatal("Antigravity run did not finish")
		}
	}
}

func TestAntigravityRunsOneTurnOverACP(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "turn", nil)
	run, err := h.runtime.Start(t.Context(), "list files", RunSpec{
		Dir: h.dir, Model: "gemini-flash", Effort: "medium", SystemPrompt: "Be brief.",
		MCPServers: json.RawMessage(`{"mcpServers":{"teamhub":{"type":"http","url":"http://127.0.0.1:9/mcp","headers":{"Authorization":"Bearer x"}},"local":{"command":"/bin/tool","args":["--stdio"],"env":{"A":"1"}}}}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	events, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || outcome.SessionID != "fake-session" || outcome.Output != "Found a.txt" || !outcome.ExitConfirmed {
		t.Fatalf("outcome=%+v", outcome)
	}
	if usage := outcome.Usage["gemini-flash"]; usage != (TokenCount{Input: 10, Output: 6, CacheRead: 3, Reasoning: 2}) {
		t.Fatalf("usage=%+v", outcome.Usage)
	}
	var kinds []EventKind
	var call, result Event
	for _, event := range events {
		kinds = append(kinds, event.Kind)
		switch event.Kind {
		case EventToolCall:
			call = event
		case EventToolOutput:
			result = event
		}
	}
	want := []EventKind{EventReasoning, EventText, EventPlan, EventToolCall, EventToolOutput, EventText, EventText}
	if !reflect.DeepEqual(kinds, want) {
		t.Fatalf("kinds=%v", kinds)
	}
	if call.ToolName != "run_command" || call.ActivityKind != ActivityCommand || call.InvocationID != result.InvocationID || call.Input["command"] != "ls" || result.Output != "a.txt" || result.Status != "completed" {
		t.Fatalf("call=%+v result=%+v", call, result)
	}
	if events[1].ID == events[5].ID || events[5].ID != events[6].ID {
		t.Fatal("text after a tool call must start a new message")
	}

	requests := h.requests(t)
	open := requests["session/new"][0]["params"].(map[string]any)
	if open["cwd"] != h.dir {
		t.Fatalf("cwd=%v", open["cwd"])
	}
	if appended := open["_meta"].(map[string]any)["antigravity"].(map[string]any)["systemPrompt"].(map[string]any)["append"]; appended != "Be brief.\n\n"+antigravityWriteGuide {
		t.Fatalf("append=%v", appended)
	}
	servers, _ := json.Marshal(open["mcpServers"])
	if string(servers) != `[{"args":["--stdio"],"command":"/bin/tool","env":[{"name":"A","value":"1"}],"name":"local"},{"headers":[{"name":"Authorization","value":"Bearer x"}],"name":"teamhub","type":"http","url":"http://127.0.0.1:9/mcp"}]` {
		t.Fatalf("mcpServers=%s", servers)
	}
	var options []string
	for _, frame := range requests["session/set_config_option"] {
		params := frame["params"].(map[string]any)
		options = append(options, params["configId"].(string)+"="+params["value"].(string))
	}
	if !reflect.DeepEqual(options, []string{"model=gemini-flash", "thought_level=medium"}) {
		t.Fatalf("options=%v", options)
	}
	if len(requests["authenticate"]) != 0 {
		t.Fatal("a signed-in Antigravity must not be re-authenticated")
	}
}

func TestAntigravityLeavesPromptUnchangedWithoutHooks(t *testing.T) {
	previous := antigravityHookEndpointFunc
	t.Cleanup(func() { antigravityHookEndpointFunc = previous })
	antigravityHookEndpointFunc = func() (*AntigravityHookEndpoint, error) {
		return nil, errors.New("hook endpoint unavailable")
	}
	h := newAgyHarness(t, "turn", nil)
	run, err := h.runtime.Start(t.Context(), "list files", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, out := drainAgy(t, run); out.Status != statusCompleted {
		t.Fatalf("outcome=%+v", out)
	}
	open := h.requests(t)["session/new"][0]["params"].(map[string]any)
	if open["_meta"] != nil {
		t.Fatalf("unexpected instructions without hooks: %v", open["_meta"])
	}
}

func TestAntigravityResumesWithSessionLoadAndDropsTheReplay(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "turn", nil)
	run, err := h.runtime.Start(t.Context(), "again", RunSpec{Dir: h.dir, ResumeID: "earlier-session"})
	if err != nil {
		t.Fatal(err)
	}
	events, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || outcome.SessionID != "earlier-session" {
		t.Fatalf("outcome=%+v", outcome)
	}
	for _, event := range events {
		if event.Kind == EventText && event.Body == "earlier reply" {
			t.Fatal("the replayed history reached the turn's events")
		}
	}
	requests := h.requests(t)
	if len(requests["session/load"]) != 1 || len(requests["session/new"]) != 0 || len(requests["session/set_config_option"]) != 0 {
		t.Fatalf("requests=%v", requests)
	}
}

func TestAntigravityAnswersPermissionRequestsWithoutReview(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "permission", nil)
	run, err := h.runtime.Start(t.Context(), "list files", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusCompleted {
		t.Fatalf("outcome=%+v", outcome)
	}
	answers := h.requests(t)[""]
	if len(answers) != 1 {
		t.Fatalf("answers=%v", answers)
	}
	selected := answers[0]["result"].(map[string]any)["outcome"].(map[string]any)
	if selected["outcome"] != "selected" || selected["optionId"] != "allow" {
		t.Fatalf("selected=%v", selected)
	}
}

// agyDenyingRequester answers every permission review with a denial.
type agyDenyingRequester struct{ asked chan string }

func (r agyDenyingRequester) Request(id string, _ map[string]any, respond func(json.RawMessage) error) error {
	r.asked <- id
	return respond(json.RawMessage(`{"decision":"deny","message":"not now"}`))
}

func (agyDenyingRequester) Forget(string) {}

func TestAntigravityAnswersADeniedPermissionReview(t *testing.T) {
	t.Parallel()
	for _, c := range []struct{ mode, outcome, option string }{
		{mode: "permission", outcome: "selected", option: "deny"},
		{mode: "permission-no-reject", outcome: "cancelled"},
	} {
		t.Run(c.mode, func(t *testing.T) {
			h := newAgyHarness(t, c.mode, map[string]string{agyFakeCommandEnv: "git push"})
			requester := agyDenyingRequester{asked: make(chan string, 1)}
			reviewer := &permission.Reviewer{Requester: requester, Timeout: time.Minute}
			run, err := h.runtime.Start(t.Context(), "push it", RunSpec{Dir: h.dir, PermissionReviewer: reviewer})
			if err != nil {
				t.Fatal(err)
			}
			if _, outcome := drainAgy(t, run); outcome.Status != statusCompleted {
				t.Fatalf("outcome=%+v", outcome)
			}
			if len(requester.asked) != 1 {
				t.Fatal("the command was not reviewed")
			}
			answers := h.requests(t)[""]
			if len(answers) != 1 {
				t.Fatalf("answers=%v", answers)
			}
			selected := answers[0]["result"].(map[string]any)["outcome"].(map[string]any)
			if selected["outcome"] != c.outcome || (c.option != "" && selected["optionId"] != c.option) {
				t.Fatalf("selected=%v", selected)
			}
		})
	}
}

func TestAntigravitySelfHealsUnknownOrUnreadableRetainedSession(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"unknown-session", "load-error"} {
		t.Run(mode, func(t *testing.T) {
			var logBuf bytes.Buffer
			var logMu sync.Mutex
			h := newAgyHarness(t, mode, nil)
			base := runtimeProfileForTest(h.runtime)
			base.Logger = slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))
			rt := newAntigravityRuntime(base)
			run, err := rt.Start(t.Context(), "again", RunSpec{Dir: h.dir, ResumeID: "moved-session", ResumeRequired: true, ExposeTurnStarted: true})
			if err != nil {
				t.Fatal(err)
			}
			events, outcome := drainAgy(t, run)
			if outcome.Status != statusCompleted || outcome.SessionID != "fake-session" || outcome.FailureCode != "" {
				t.Fatalf("outcome=%+v, want completed self-healed session fake-session", outcome)
			}
			if strings.Contains(outcome.PublicDetail, "ACP error") || strings.Contains(outcome.Error, "-32603") {
				t.Fatalf("outcome leaked raw ACP error: %+v", outcome)
			}
			var starts []Event
			for _, ev := range events {
				if ev.Kind == EventStatus && ev.TurnID != "" {
					starts = append(starts, ev)
				}
			}
			// Turn-started must be emitted only after session/resume, session/load,
			// or stale-session fallback session/new settles the authoritative ID, so
			// scheduler_yield cancellation and checkpoints persist the replacement ID (#700).
			if len(starts) != 1 || starts[0].SessionID != "fake-session" {
				t.Fatalf("starts=%+v, want single turn-started carrying replacement fake-session", starts)
			}
			requests := h.requests(t)
			if len(requests["session/load"]) != 1 || len(requests["session/new"]) != 1 || len(requests["session/prompt"]) != 1 {
				t.Fatalf("requests=%v, want 1 session/load, 1 session/new, 1 session/prompt", requests)
			}
			logMu.Lock()
			gotLog := logBuf.String()
			logMu.Unlock()
			if !strings.Contains(gotLog, "antigravity.session.dropped_stale_created_new") ||
				!strings.Contains(gotLog, "dropped stale session -> created new") {
				t.Fatalf("expected stale-session drop log, got:\n%s", gotLog)
			}
		})
	}
}

func TestAntigravityPreservesRealAuthAndPermissionErrorsOnSessionResume(t *testing.T) {
	t.Parallel()
	t.Run("load_permission_error_not_swallowed", func(t *testing.T) {
		h := newAgyHarness(t, "load-permission-error", nil)
		run, err := h.runtime.Start(t.Context(), "again", RunSpec{Dir: h.dir, ResumeID: "existing-session"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode == "session_not_found" {
			t.Fatalf("outcome=%+v, want non-session_not_found failure", outcome)
		}
		if strings.Contains(outcome.PublicDetail, "ACP error") || strings.Contains(outcome.PublicDetail, "-32603") {
			t.Fatalf("PublicDetail leaked raw ACP error: %q", outcome.PublicDetail)
		}
		if requests := h.requests(t); len(requests["session/new"]) != 0 || len(requests["session/prompt"]) != 0 {
			t.Fatalf("permission error must not fall back to session/new: %v", requests)
		}
	})

	t.Run("fallback_session_new_failure_sanitizes_public_detail", func(t *testing.T) {
		h := newAgyHarness(t, "load-and-new-error", nil)
		run, err := h.runtime.Start(t.Context(), "again", RunSpec{Dir: h.dir, ResumeID: "stale-session"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed {
			t.Fatalf("outcome=%+v, want failed", outcome)
		}
		if strings.Contains(outcome.PublicDetail, "ACP error") || strings.Contains(outcome.PublicDetail, "-32603") {
			t.Fatalf("PublicDetail leaked raw ACP error: %q", outcome.PublicDetail)
		}
		if requests := h.requests(t); len(requests["session/new"]) != 1 || len(requests["session/prompt"]) != 0 {
			t.Fatalf("requests=%v, want single fallback session/new attempt and no prompt", requests)
		}
	})
}

func TestAntigravityReportsStructuredFailures(t *testing.T) {
	t.Parallel()
	signedOut := newAgyHarness(t, "signed-out", nil)
	run, err := signedOut.runtime.Start(t.Context(), "hi", RunSpec{Dir: signedOut.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" {
		t.Fatalf("signed out outcome=%+v", outcome)
	}

	unknown := newAgyHarness(t, "turn", nil)
	run, err = unknown.runtime.Start(t.Context(), "hi", RunSpec{Dir: unknown.dir, Model: "unknown-model"})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" {
		t.Fatalf("unknown model outcome=%+v", outcome)
	}

	inline := newAgyHarness(t, "inline-error", nil)
	run, err = inline.runtime.Start(t.Context(), "hi", RunSpec{Dir: inline.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusFailed || outcome.Output != "" ||
		outcome.Error != "\u26a0 FAILED_PRECONDITION (code 400): User location is not supported for the API use." ||
		!outcome.ExitConfirmed || !outcome.Diagnostics.empty() {
		t.Fatalf("inline error outcome=%+v", outcome)
	}

	empty := newAgyHarness(t, "empty-end-turn", nil)
	run, err = empty.runtime.Start(t.Context(), "hi", RunSpec{Dir: empty.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusFailed || outcome.Output != "" ||
		outcome.Error != "Antigravity ended the turn without a model response" ||
		!outcome.ExitConfirmed || !outcome.Diagnostics.empty() {
		t.Fatalf("empty end_turn outcome=%+v", outcome)
	}
}

func TestAntigravityUsesAGeminiAPIKeyOnlyWhenSignedOut(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "signed-out", map[string]string{"GEMINI_API_KEY": "fixture-key"})
	run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusCompleted {
		t.Fatalf("outcome=%+v", outcome)
	}
	requests := h.requests(t)
	if len(requests["authenticate"]) != 1 || len(requests["session/new"]) != 2 {
		t.Fatalf("requests=%v", requests)
	}
}

func TestAntigravityTimeoutStopsTheProcess(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "hang", nil)
	run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, Budget: 500 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	_, outcome := drainAgy(t, run)
	if outcome.Status != statusTimeout || !outcome.ExitConfirmed {
		t.Fatalf("outcome=%+v", outcome)
	}
	if len(h.requests(t)["session/cancel"]) != 1 {
		t.Fatal("a timed-out prompt must be cancelled")
	}
}

func TestAntigravityProbeListsModelFamiliesWithTheirLevels(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "turn", nil)
	probe, err := ProbeAntigravity(t.Context(), h.inv, "")
	if err != nil {
		t.Fatal(err)
	}
	if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
		t.Fatalf("probe=%+v", probe)
	}
	pro, flash := probe.Models.Models[0], probe.Models.Models[1]
	if pro.ID != "gemini-pro" || pro.Label != "Gemini Pro" || !pro.Default || pro.Effort == nil || pro.Effort.Default != "low" || len(pro.Effort.Options) != 2 || pro.Effort.Options[0].Value != "low" {
		t.Fatalf("pro=%+v effort=%+v", pro, pro.Effort)
	}
	if flash.ID != "gemini-flash" || flash.Default || flash.Effort == nil || flash.Effort.Default != "" || flash.Effort.Options[0].Value != "medium" {
		t.Fatalf("flash=%+v effort=%+v", flash, flash.Effort)
	}
	if len(h.requests(t)["session/prompt"]) != 0 {
		t.Fatal("a probe must not send a prompt")
	}

	signedOut := newAgyHarness(t, "signed-out", nil)
	if probe, err := ProbeAntigravity(t.Context(), signedOut.inv, ""); err != nil || !probe.AuthenticationRequired {
		t.Fatalf("signed out probe=%+v err=%v", probe, err)
	}
}

func TestAntigravityProbeIsolatesStateAndSeedsCredentials(t *testing.T) {
	t.Parallel()
	metaFile := filepath.Join(t.TempDir(), "probe-meta.json")
	h := newAgyHarness(t, "token-file", map[string]string{agyFakeMetaEnv: metaFile})
	userAppData := filepath.Join(h.dir, ".gemini", "antigravity-cli")
	userConvs := filepath.Join(userAppData, "conversations")
	if err := os.MkdirAll(userConvs, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userAppData, "antigravity-oauth-token"), []byte("oauth-fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userAppData, "settings.json"), []byte(`{"theme":"dark"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userConvs, "real-session.db"), []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	probe, err := ProbeAntigravity(t.Context(), h.inv, "")
	if err != nil {
		t.Fatal(err)
	}
	if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
		t.Fatalf("probe=%+v", probe)
	}

	rawMeta, err := os.ReadFile(metaFile)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		Args      []string `json:"args"`
		GeminiDir string   `json:"geminiDir"`
		LogFile   string   `json:"logFile"`
		Home      string   `json:"home"`
		Token     string   `json:"token"`
		Settings  string   `json:"settings"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatal(err)
	}
	if meta.Home != h.dir {
		t.Fatalf("HOME was altered: got %q want %q", meta.Home, h.dir)
	}
	if !filepath.IsAbs(meta.GeminiDir) || meta.GeminiDir == filepath.Join(h.dir, ".gemini") {
		t.Fatalf("unexpected geminiDir: %q", meta.GeminiDir)
	}
	if !filepath.IsAbs(meta.LogFile) || filepath.Dir(meta.LogFile) != filepath.Dir(meta.GeminiDir) {
		t.Fatalf("unexpected logFile: %q (geminiDir=%q)", meta.LogFile, meta.GeminiDir)
	}
	if meta.Token != "oauth-fixture" || meta.Settings != `{"theme":"dark"}` {
		t.Fatalf("seeded files mismatch: token=%q settings=%q", meta.Token, meta.Settings)
	}
	if _, err := os.Stat(filepath.Dir(meta.GeminiDir)); !os.IsNotExist(err) {
		t.Fatalf("temporary probe root was not removed: %q (err=%v)", filepath.Dir(meta.GeminiDir), err)
	}

	entries, err := os.ReadDir(userConvs)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "real-session.db" {
		t.Fatalf("user conversations dir was polluted: %v", entries)
	}
	if _, err := os.Stat(filepath.Join(userAppData, "log")); !os.IsNotExist(err) {
		t.Fatalf("user log dir was created: err=%v", err)
	}
	open := h.requests(t)["session/new"][0]["params"].(map[string]any)
	if open["cwd"] == h.dir {
		t.Fatalf("probe session/new cwd must be isolated from HOME: %v", open["cwd"])
	}
}

func TestAntigravityProbeHandlesMissingUserGeminiDir(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "token-file", nil)
	probe, err := ProbeAntigravity(t.Context(), h.inv, "")
	if err != nil {
		t.Fatal(err)
	}
	if !probe.AuthenticationRequired {
		t.Fatalf("expected authentication_required when no token file exists, got %+v", probe)
	}
	if _, err := os.Stat(filepath.Join(h.dir, ".gemini")); !os.IsNotExist(err) {
		t.Fatalf("probe created .gemini under HOME: err=%v", err)
	}
}

func TestAntigravityProbeUsesTempBaseAndCleansUp(t *testing.T) {
	t.Parallel()
	if _, _, err := PrepareAntigravityProtocolProbe("relative-temp-base"); !errors.Is(err, ErrAntigravityProbePrepare) {
		t.Fatalf("PrepareAntigravityProtocolProbe(relative) err = %v, want ErrAntigravityProbePrepare", err)
	}

	tempBase := t.TempDir()
	unrelatedFile := filepath.Join(tempBase, "keep-me")
	if err := os.WriteFile(unrelatedFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	args1, release1, err := PrepareAntigravityProtocolProbe(tempBase)
	if err != nil {
		t.Fatalf("PrepareAntigravityProtocolProbe(%q) #1: %v", tempBase, err)
	}
	args2, release2, err := PrepareAntigravityProtocolProbe(tempBase)
	if err != nil {
		release1()
		t.Fatalf("PrepareAntigravityProtocolProbe(%q) #2: %v", tempBase, err)
	}
	if len(args1) != 4 || args1[0] != "--gemini-dir" || args1[2] != "--log-file" {
		release1()
		release2()
		t.Fatalf("unexpected args1 = %v", args1)
	}
	if len(args2) != 4 || args2[0] != "--gemini-dir" || args2[2] != "--log-file" {
		release1()
		release2()
		t.Fatalf("unexpected args2 = %v", args2)
	}
	probeDir1 := filepath.Dir(args1[1])
	probeDir2 := filepath.Dir(args2[1])
	if probeDir1 == probeDir2 {
		release1()
		release2()
		t.Fatalf("concurrent probes in the same tempBase collided on %q", probeDir1)
	}
	for _, probeDir := range []string{probeDir1, probeDir2} {
		if filepath.Dir(probeDir) != tempBase || !strings.HasPrefix(filepath.Base(probeDir), localworkspace.TaskTempDirPrefix) {
			release1()
			release2()
			t.Fatalf("probeDir = %q, want unique %s* child under %q", probeDir, localworkspace.TaskTempDirPrefix, tempBase)
		}
		for _, dir := range []string{tempBase, probeDir, filepath.Join(probeDir, "gemini"), filepath.Join(probeDir, "workspace")} {
			if err := privatefs.CheckPath(dir, "directory", true); err != nil {
				release1()
				release2()
				t.Fatalf("privatefs check failed for %q: %v", dir, err)
			}
		}
	}
	if args1[3] != filepath.Join(probeDir1, "acp.log") || args2[3] != filepath.Join(probeDir2, "acp.log") {
		release1()
		release2()
		t.Fatalf("unexpected log files: args1=%v args2=%v", args1, args2)
	}

	release1()
	release1() // idempotent
	if _, err := os.Stat(probeDir1); !os.IsNotExist(err) {
		release2()
		t.Fatalf("probeDir1 survived release: %v", err)
	}
	if _, err := os.Stat(probeDir2); err != nil {
		release2()
		t.Fatalf("releasing probeDir1 disturbed active probeDir2: %v", err)
	}
	release2()
	if _, err := os.Stat(probeDir2); !os.IsNotExist(err) {
		t.Fatalf("probeDir2 survived release: %v", err)
	}
	if _, err := os.Stat(unrelatedFile); err != nil {
		t.Fatalf("release removed unrelated file %q in tempBase: %v", unrelatedFile, err)
	}

	metaFile := filepath.Join(t.TempDir(), "probe-in-meta.json")
	h := newAgyHarness(t, "turn", map[string]string{agyFakeMetaEnv: metaFile})
	models, err := DiscoverAntigravityModels(t.Context(), h.inv, tempBase)
	if err != nil {
		t.Fatalf("DiscoverAntigravityModels: %v", err)
	}
	if len(models.Models) != 2 {
		t.Fatalf("models = %+v, want 2 models", models)
	}
	rawMeta, err := os.ReadFile(metaFile)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		GeminiDir string `json:"geminiDir"`
		LogFile   string `json:"logFile"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatal(err)
	}
	usedProbeDir := filepath.Dir(meta.GeminiDir)
	if filepath.Dir(usedProbeDir) != tempBase || !strings.HasPrefix(filepath.Base(usedProbeDir), localworkspace.TaskTempDirPrefix) ||
		meta.GeminiDir != filepath.Join(usedProbeDir, "gemini") || meta.LogFile != filepath.Join(usedProbeDir, "acp.log") {
		t.Fatalf("probe paths = %+v, want unique %s* subdir under %q", meta, localworkspace.TaskTempDirPrefix, tempBase)
	}
	if _, err := os.Stat(usedProbeDir); !os.IsNotExist(err) {
		t.Fatalf("probe subdir survived DiscoverAntigravityModels: %v", err)
	}
	if _, err := os.Stat(unrelatedFile); err != nil {
		t.Fatalf("DiscoverAntigravityModels removed unrelated file %q in tempBase: %v", unrelatedFile, err)
	}
}

func TestAntigravityTurnKeepsDefaultGeminiDir(t *testing.T) {
	t.Parallel()
	metaFile := filepath.Join(t.TempDir(), "turn-meta.json")
	h := newAgyHarness(t, "turn", map[string]string{agyFakeMetaEnv: metaFile})
	run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusCompleted {
		t.Fatalf("outcome=%+v", outcome)
	}
	rawMeta, err := os.ReadFile(metaFile)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		Args      []string `json:"args"`
		GeminiDir string   `json:"geminiDir"`
		LogFile   string   `json:"logFile"`
		AddDir    string   `json:"addDir"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatal(err)
	}
	ep, epErr := AntigravitySharedHookEndpoint()
	if epErr != nil {
		t.Fatal(epErr)
	}
	if !reflect.DeepEqual(meta.Args, []string{"acp", "--add-dir", ep.Dir()}) || meta.GeminiDir != "" || meta.LogFile != "" || meta.AddDir != ep.Dir() {
		t.Fatalf("real turns must keep default agy store with only managed --add-dir: %+v", meta)
	}
}

func TestAntigravityRefusesWhatItCannotRun(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "turn", nil)
	for name, spec := range map[string]RunSpec{
		"prepare":   {Dir: h.dir, PrepareOnly: true},
		"arguments": {Dir: h.dir, AgentArgs: []string{"--sandbox"}},
		"relative":  {Dir: "relative"},
	} {
		if _, err := h.runtime.Start(t.Context(), "hi", spec); err == nil {
			t.Fatalf("%s: Start accepted the spec", name)
		}
	}
	if _, err := h.runtime.Start(t.Context(), " ", RunSpec{Dir: h.dir}); err == nil {
		t.Fatal("Start accepted an empty prompt")
	}
}

func TestAntigravityReportsTheSessionItStartsAsTheTurnCheckpoint(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "turn", nil)
	run, err := h.runtime.Start(t.Context(), "first", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	events, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || len(events) == 0 {
		t.Fatalf("outcome=%+v", outcome)
	}
	if started := events[0]; started.Kind != EventStatus || started.TurnID == "" || started.SessionID != "fake-session" {
		t.Fatalf("first event=%+v", started)
	}
	if _, err := h.runtime.Start(t.Context(), "first", RunSpec{Dir: h.dir, AssignSessionID: "assigned"}); err == nil {
		t.Fatal("Start accepted an assigned session id")
	}
}

func TestAntigravityRunCommandMapsToSharedCommandShape(t *testing.T) {
	t.Parallel()
	input := antigravityInput(json.RawMessage(`{"CommandLine":"teamhub message send --content hi","WaitMsBeforeAsync":5000}`))
	if input["command"] != "teamhub message send --content hi" {
		t.Fatalf("input = %#v", input)
	}
	review := toolReview("antigravity", "run_command", true, input, t.TempDir())
	if review.Action.Command != input["command"] || review.Action.Tool != "Bash" {
		t.Fatalf("review = %#v", review.Action)
	}
	for _, test := range []struct {
		status, output, want string
	}{
		{"completed", `{"output":"","exit_code":1}`, "failed"},
		{"completed", `{"output":"","exit_code":0}`, "completed"},
		{"completed", ``, "completed"},
		{"failed", `{"exit_code":0}`, "failed"},
		{"cancelled", ``, "cancelled"},
		{"canceled", ``, "cancelled"},
		{"declined", ``, "declined"},
	} {
		if got := antigravityToolStatus(acpUpdate{Status: test.status, RawOutput: json.RawMessage(test.output)}); got != test.want {
			t.Fatalf("status %s with %s = %s, want %s", test.status, test.output, got, test.want)
		}
	}
}

func TestAntigravityNormalizesInputsActivityKindsAndTerminalUpdates(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw  string
		want map[string]string
	}{
		{`{"AbsolutePath":"/work/.agents/skills/ppt/SKILL.md"}`, map[string]string{"file_path": "/work/.agents/skills/ppt/SKILL.md"}},
		{`{"TargetFile":"/work/app.go","ReplacementContent":"ok"}`, map[string]string{"file_path": "/work/app.go"}},
		{`{"Path":"docs/notes.md"}`, map[string]string{"path": "docs/notes.md"}},
		{`{"DirectoryPath":"apps/web"}`, map[string]string{"path": "apps/web"}},
		{`{"Query":"TODO","SearchPath":"internal"}`, map[string]string{"query": "TODO", "path": "internal"}},
		{`{"Pattern":"*.ts","SearchDirectory":"src"}`, map[string]string{"pattern": "*.ts", "path": "src"}},
		{`{"Url":"https://example.com/guide"}`, map[string]string{"url": "https://example.com/guide"}},
		{`{"file_path":"keep.go","AbsolutePath":"ignored.go"}`, map[string]string{"file_path": "keep.go"}},
	}
	for _, tc := range cases {
		got := antigravityInput(json.RawMessage(tc.raw))
		for k, want := range tc.want {
			if got[k] != want {
				t.Fatalf("antigravityInput(%s)[%q] = %#v, want %q", tc.raw, k, got[k], want)
			}
		}
	}

	for _, tc := range []struct {
		tool, kind, want string
	}{
		{"mcp__browser__navigate", "other", ActivityBrowse},
		{"mcp__browser__click", "", ActivityBrowse},
		{"mcp__computer__click", "other", ActivityTool},
		{"view_file", "read", ActivityRead},
		{"replace_file_content", "other", ActivityFileChange},
		{"write_to_file", "", ActivityFileChange},
		{"grep_search", "", ActivitySearch},
		{"read_url_content", "", ActivityBrowse},
		{"schedule", "other", ActivityTool},
	} {
		if got := antigravityActivity(tc.tool, tc.kind); got != tc.want {
			t.Fatalf("antigravityActivity(%q, %q) = %q, want %q", tc.tool, tc.kind, got, tc.want)
		}
	}

	turn := &antigravityTurn{
		runCtx:    t.Context(),
		events:    make(chan Event, 16),
		prompting: true,
		tools:     map[string]BackgroundTool{},
		requests:  newModelRequestClock(GranularityDelta),
	}
	now := time.Now()
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call","toolCallId":"call-cmd","name":"run_command","title":"cat ~/.env && ls","kind":"execute","status":"pending","rawInput":{"CommandLine":"cat ~/.env && ls"}}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-cmd","status":"in_progress"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-cmd","status":"cancelled"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-cmd","status":"cancelled"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call","toolCallId":"call-dec","name":"run_command","title":"rm -rf build","kind":"execute","status":"pending","rawInput":{"CommandLine":"rm -rf build"}}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-dec","status":"declined"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call","toolCallId":"call-unnamed","title":"export SECRET=1 && curl https://example.com","kind":"execute","status":"pending","rawInput":{"CommandLine":"echo ok"}}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-unnamed","status":"canceled"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call","toolCallId":"call-completed","kind":"execute"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-completed","status":"completed","title":"done"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call","toolCallId":"call-failed","kind":"execute"}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-failed","status":"failed","content":[{"type":"content","content":{"type":"text","text":"command failed"}}]}}`), now)

	var events []Event
	for len(turn.events) > 0 {
		events = append(events, <-turn.events)
	}
	if len(events) != 10 {
		t.Fatalf("events = %+v, want one start and finish per call", events)
	}
	if events[0].Kind != EventToolCall || events[0].ActivityTitle != "" || events[0].Input["command"] != "cat ~/.env && ls" {
		t.Fatalf("command call = %+v, want empty ActivityTitle and normalized command", events[0])
	}
	if events[1].Kind != EventToolOutput || events[1].Status != "cancelled" {
		t.Fatalf("cancelled update = %+v", events[1])
	}
	if events[3].Kind != EventToolOutput || events[3].Status != "declined" {
		t.Fatalf("declined update = %+v", events[3])
	}
	if events[4].Kind != EventToolCall || events[4].ToolName != "execute" || strings.Contains(events[4].ToolName, "SECRET") || events[4].ActivityTitle != "" {
		t.Fatalf("unnamed call leaked title into ToolName: %+v", events[4])
	}
	if events[5].Kind != EventToolOutput || events[5].Status != "cancelled" {
		t.Fatalf("canceled spelling update = %+v", events[5])
	}
	if events[7].Kind != EventToolOutput || events[7].Status != "completed" {
		t.Fatalf("completed update = %+v", events[7])
	}
	if events[9].Kind != EventToolOutput || events[9].Status != "failed" || events[9].Output != "command failed" {
		t.Fatalf("failed update = %+v", events[9])
	}
	if len(turn.tools) != 0 {
		t.Fatalf("open tools leaked after terminal updates: %+v", turn.tools)
	}
}

func TestAntigravityChunksRetryTurnLinkOnlyWhenTranscriptSizeChanges(t *testing.T) {
	t.Parallel()
	appDataDir := t.TempDir()
	const sessionID = "session-chunks"
	logsDir := filepath.Join(appDataDir, "brain", sessionID, ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript := filepath.Join(logsDir, "transcript.jsonl")
	prefix := `{"step_index":0,"type":"USER_INPUT"}` + "\n"
	response := `{"step_index":1,"type":"PLANNER_RESPONSE"}`
	userInput := `{"step_index":1,"type":"USER_INPUT"}`
	write := func(text string) {
		t.Helper()
		if err := os.WriteFile(transcript, []byte(prefix+text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	turn := &antigravityTurn{
		appDataDir: appDataDir, sessionID: sessionID, turnID: "turn-chunks",
		transcriptOffset: int64(len(prefix)), transcriptSizeChecked: int64(len(prefix)),
		runCtx: t.Context(), events: make(chan Event, 16), prompting: true,
		requests: newModelRequestClock(GranularityDelta),
	}
	message := json.RawMessage(`{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"chunk"}}}`)
	thought := json.RawMessage(`{"update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"thought"}}}`)
	now := time.Now()
	write(response + "\n")
	turn.update(message, now)
	if turn.turnLinked || turn.transcriptSizeChecked != int64(len(prefix+response)+1) {
		t.Fatal("first chunk did not check the unlinked transcript")
	}

	// A same-size rewrite would link the turn if a chunk parsed it again.
	rewrite := userInput + strings.Repeat(" ", len(response)-len(userInput)) + "\n"
	write(rewrite)
	turn.update(message, now)
	turn.update(thought, now)
	turn.update(message, now)
	if turn.turnLinked {
		t.Fatal("chunks reread the transcript at the same size")
	}
	write(rewrite + response + "\n")
	turn.update(message, now)
	if !turn.turnLinked {
		t.Fatal("chunk did not link the turn after transcript growth")
	}
}

func TestAntigravityForcesTurnLinkAtUnchangedTranscriptSize(t *testing.T) {
	t.Parallel()
	appDataDir := t.TempDir()
	const sessionID = "session-force"
	logsDir := filepath.Join(appDataDir, "brain", sessionID, ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript := `{"step_index":0,"type":"USER_INPUT"}` + "\n"
	if err := os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}
	turn := &antigravityTurn{
		appDataDir: appDataDir, sessionID: sessionID, turnID: "turn-force",
		transcriptSizeChecked: int64(len(transcript)),
	}
	turn.recordTurnLink(false)
	if turn.turnLinked {
		t.Fatal("non-forced check linked the turn at the same transcript size")
	}
	turn.recordTurnLink(true)
	if !turn.turnLinked {
		t.Fatal("forced check did not link the turn at the same transcript size")
	}
}

func TestAntigravityPublishesRedactedToolProgressForOpenCalls(t *testing.T) {
	t.Parallel()
	turn := &antigravityTurn{
		runCtx:    t.Context(),
		events:    make(chan Event, 16),
		prompting: true,
		tools:     map[string]BackgroundTool{},
		requests:  newModelRequestClock(GranularityDelta),
	}
	now := time.Now()
	start := json.RawMessage(`{"update":{"sessionUpdate":"tool_call","toolCallId":"call-1","name":"run_command","status":"pending"}}`)
	progress := func(token string) json.RawMessage {
		frame, err := json.Marshal(map[string]any{"update": acpUpdate{
			SessionUpdate: "tool_call_update", ToolCallID: "call-1", Status: "in_progress",
			Title: "Authorization: Bearer " + token + "\n" + strings.Repeat("é", 210),
		}})
		if err != nil {
			t.Fatal(err)
		}
		return frame
	}
	turn.update(progress("test-token-before-start"), now)
	turn.update(start, now)
	turn.update(start, now)
	turn.update(progress("test-token-first"), now)
	turn.update(progress("test-token-second"), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-1","title":"  "}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-1","content":[{"type":"content","content":{"type":"text","text":"Checking results"}}]}}`), now)
	turn.update(json.RawMessage(`{"update":{"sessionUpdate":"tool_call_update","toolCallId":"call-1","status":"completed"}}`), now)
	turn.update(start, now)
	turn.update(progress("test-token-after-finish"), now)

	if got := len(turn.events); got != 4 {
		t.Fatalf("got %d events, want one start, two progress updates, and one finish", got)
	}
	started := <-turn.events
	if started.Kind != EventToolCall || started.InvocationID == "" {
		t.Fatalf("start = %+v", started)
	}
	first := <-turn.events
	if first.Kind != EventToolProgress || first.InvocationID != started.InvocationID ||
		!utf8.ValidString(first.Body) || utf8.RuneCountInString(first.Body) != 200 ||
		strings.Contains(first.Body, "test-token") || !strings.Contains(first.Body, "[REDACTED]") {
		t.Fatalf("progress = %+v, want redacted 200-rune detail for the same call", first)
	}
	second := <-turn.events
	if second.Kind != EventToolProgress || second.InvocationID != started.InvocationID || second.Body != "Checking results" {
		t.Fatalf("status-less progress = %+v", second)
	}
	finished := <-turn.events
	if finished.Kind != EventToolOutput || finished.InvocationID != started.InvocationID || finished.Status != "completed" || len(turn.tools) != 0 {
		t.Fatalf("finish = %+v, open tools = %+v", finished, turn.tools)
	}
}

type managedAgyRun struct {
	t               *testing.T
	run             *Run
	cancel          context.CancelFunc
	eventsClosed    bool
	outcomeConsumed bool
}

func startManagedAgyRun(t *testing.T, h agyHarness, prompt string, spec RunSpec) *managedAgyRun {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	run, err := h.runtime.Start(ctx, prompt, spec)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	mr := &managedAgyRun{t: t, run: run, cancel: cancel}
	// Registered after Start (and therefore after shortenForTest / t.TempDir) so
	// Go's LIFO cleanup always cancels and reaps the fake subprocess before
	// package globals like antigravityExitWait are restored.
	t.Cleanup(mr.cleanup)
	return mr
}

func (m *managedAgyRun) cleanup() {
	m.cancel()
	if m.outcomeConsumed {
		return
	}
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	for !m.eventsClosed {
		select {
		case _, ok := <-m.run.Events:
			if !ok {
				m.eventsClosed = true
			}
		case <-timer.C:
			m.t.Errorf("cleanup timed out draining Antigravity events")
			return
		}
	}
	select {
	case <-m.run.Outcome:
		m.outcomeConsumed = true
	case <-timer.C:
		m.t.Errorf("cleanup timed out waiting for Antigravity outcome")
	}
}

func (m *managedAgyRun) failOnPrematureEvent(ev Event, ok bool) {
	m.t.Helper()
	if !ok {
		m.eventsClosed = true
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		select {
		case out, outOK := <-m.run.Outcome:
			m.outcomeConsumed = true
			if !outOK {
				m.t.Fatal("resumed run closed events and outcome prematurely before session resolved")
			}
			if out.Diagnostics.ExitCode != nil {
				m.t.Fatalf("resumed run closed events prematurely before session resolved (exit_code=%d): outcome=%+v", *out.Diagnostics.ExitCode, out)
			}
			m.t.Fatalf("resumed run closed events prematurely before session resolved: outcome=%+v", out)
		case <-timer.C:
			m.t.Fatal("resumed run closed events prematurely before session resolved and timed out waiting for outcome")
		}
	}
	m.t.Fatalf("resumed run emitted premature event before session resolved: %+v", ev)
}

func (m *managedAgyRun) awaitGateStarted(gate string, timeout time.Duration) {
	m.t.Helper()
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	startedPath := gate + ".started"
	for {
		if _, err := os.Stat(startedPath); err == nil {
			return
		}
		select {
		case ev, ok := <-m.run.Events:
			m.failOnPrematureEvent(ev, ok)
		case <-ticker.C:
		case <-deadline.C:
			m.t.Fatalf("timed out waiting for fake session gate %s", startedPath)
		}
	}
}

func (m *managedAgyRun) assertNoEvent(hold time.Duration) {
	m.t.Helper()
	timer := time.NewTimer(hold)
	defer timer.Stop()
	select {
	case ev, ok := <-m.run.Events:
		m.failOnPrematureEvent(ev, ok)
	case <-timer.C:
	}
}

func (m *managedAgyRun) assertNoPendingEvent() {
	m.t.Helper()
	select {
	case ev, ok := <-m.run.Events:
		m.failOnPrematureEvent(ev, ok)
	default:
	}
}

func (m *managedAgyRun) drain() ([]Event, Outcome) {
	m.t.Helper()
	var events []Event
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	for !m.eventsClosed {
		select {
		case event, ok := <-m.run.Events:
			if !ok {
				m.eventsClosed = true
				break
			}
			events = append(events, event)
		case <-timer.C:
			m.t.Fatal("Antigravity run did not finish")
		}
	}
	select {
	case outcome, ok := <-m.run.Outcome:
		m.outcomeConsumed = true
		if !ok {
			m.t.Fatal("outcome closed without a value")
		}
		return events, outcome
	case <-timer.C:
		m.t.Fatal("Antigravity run closed events without delivering outcome")
		return nil, Outcome{}
	}
}

func TestAntigravityResumedRunDefersTurnStartedUntilSessionResolvesAndCancelsCleanly(t *testing.T) {
	shortenForTest(t, &antigravityExitWait, 100*time.Millisecond)
	gate := filepath.Join(t.TempDir(), "load-hang.gate")
	h := newAgyHarness(t, "load-hang", map[string]string{agyFakeGateEnv: gate})
	mr := startManagedAgyRun(t, h, "again", RunSpec{Dir: h.dir, ResumeID: "earlier-session", ExposeTurnStarted: true})
	mr.awaitGateStarted(gate, 5*time.Second)
	mr.assertNoEvent(150 * time.Millisecond)
	mr.cancel()
	events, outcome := mr.drain()
	if len(events) != 0 || outcome.Status != statusAborted || !outcome.ExitConfirmed {
		t.Fatalf("events=%+v outcome=%+v, want clean abort with zero premature turn-started events", events, outcome)
	}
	requests := h.requests(t)
	if len(requests["session/load"]) != 1 || len(requests["session/prompt"]) != 0 {
		t.Fatalf("requests=%v, want 1 session/load and 0 session/prompt before cancel", requests)
	}
}

func TestAntigravityResumedRunLoadHangSurvivesSingleProcsAcrossLoadAndResume(t *testing.T) {
	shortenForTest(t, &antigravityExitWait, 100*time.Millisecond)
	cases := []struct {
		name         string
		capabilities string
		wantMethod   string
	}{
		{name: "session_load", wantMethod: "session/load"},
		{name: "session_resume", capabilities: "full", wantMethod: "session/resume"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gate := filepath.Join(t.TempDir(), "load-hang.gate")
			extra := map[string]string{
				"GOMAXPROCS":   "1",
				agyFakeGateEnv: gate,
			}
			if tc.capabilities != "" {
				extra[agyFakeCapabilitiesEnv] = tc.capabilities
			}
			h := newAgyHarness(t, "load-hang", extra)
			mr := startManagedAgyRun(t, h, "again", RunSpec{Dir: h.dir, ResumeID: "earlier-session", ExposeTurnStarted: true})
			mr.awaitGateStarted(gate, 5*time.Second)
			mr.assertNoEvent(150 * time.Millisecond)
			mr.cancel()
			events, outcome := mr.drain()
			if len(events) != 0 || outcome.Status != statusAborted || !outcome.ExitConfirmed {
				t.Fatalf("events=%+v outcome=%+v, want clean abort with zero premature turn-started events", events, outcome)
			}
			requests := h.requests(t)
			if len(requests[tc.wantMethod]) != 1 || len(requests["session/prompt"]) != 0 {
				t.Fatalf("requests=%v, want 1 %s and 0 session/prompt before cancel", requests, tc.wantMethod)
			}
		})
	}
}

func TestAntigravityResumedRunEmitsTurnStartedOnlyAfterSessionResolves(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name         string
		capabilities string
		wantMethod   string
	}{
		{name: "session_load", wantMethod: "session/load"},
		{name: "session_resume", capabilities: "full", wantMethod: "session/resume"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gate := filepath.Join(t.TempDir(), "load-gate.gate")
			extra := map[string]string{
				"GOMAXPROCS":   "1",
				agyFakeGateEnv: gate,
			}
			if tc.capabilities != "" {
				extra[agyFakeCapabilitiesEnv] = tc.capabilities
			}
			h := newAgyHarness(t, "load-gate", extra)
			mr := startManagedAgyRun(t, h, "again", RunSpec{Dir: h.dir, ResumeID: "earlier-session", ExposeTurnStarted: true})
			mr.awaitGateStarted(gate, 5*time.Second)
			mr.assertNoEvent(150 * time.Millisecond)
			tmpGate := gate + ".tmp"
			if err := os.WriteFile(tmpGate, []byte("go\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			mr.assertNoPendingEvent()
			releasedAt := time.Now()
			if err := os.Rename(tmpGate, gate); err != nil {
				_ = os.Remove(tmpGate)
				t.Fatal(err)
			}
			events, outcome := mr.drain()
			if outcome.Status != statusCompleted || outcome.SessionID != "earlier-session" || outcome.Output != "Found a.txt" || !outcome.ExitConfirmed {
				t.Fatalf("outcome=%+v, want completed resumed run on earlier-session", outcome)
			}
			if len(events) == 0 {
				t.Fatal("expected run.started and turn events after session resolved, got none")
			}
			var starts []Event
			for _, ev := range events {
				if ev.Kind == EventStatus && ev.TurnID != "" {
					starts = append(starts, ev)
				}
				if ev.Kind == EventText && ev.Body == "earlier reply" {
					t.Fatalf("replayed history leaked into turn events: %+v", ev)
				}
			}
			if len(starts) != 1 || events[0].Kind != EventStatus || events[0].TurnID == "" || events[0].SessionID != "earlier-session" {
				t.Fatalf("events[0]=%+v starts=%+v, want single leading run.started carrying earlier-session", events[0], starts)
			}
			if events[0].SentAt.Before(releasedAt) {
				t.Fatalf("run.started SentAt=%v precedes gate release %v", events[0].SentAt, releasedAt)
			}
			requests := h.requests(t)
			if len(requests[tc.wantMethod]) != 1 || len(requests["session/prompt"]) != 1 {
				t.Fatalf("requests=%v, want 1 %s and 1 session/prompt", requests, tc.wantMethod)
			}
		})
	}
}

func TestAntigravityDroppedStaleSessionReportsNewIDOnRunStartedAndCancel(t *testing.T) {
	t.Parallel()
	gate := filepath.Join(t.TempDir(), "prompt.gate")
	var logBuf bytes.Buffer
	var logMu sync.Mutex
	h := newAgyHarness(t, "resume-and-load-missing", map[string]string{
		agyFakeGateEnv:      gate,
		agyFakeSessionIDEnv: "healed-session-1",
	})
	base := runtimeProfileForTest(h.runtime)
	base.Logger = slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))
	rt := newAntigravityRuntime(base)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	run, err := rt.Start(ctx, "work item", RunSpec{
		Dir:               h.dir,
		ResumeID:          "stale-deleted-session",
		ResumeRequired:    true,
		ExposeTurnStarted: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	var started Event
	select {
	case ev, ok := <-run.Events:
		if !ok {
			t.Fatal("events closed before run.started")
		}
		started = ev
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for run.started after stale session recovery")
	}
	if started.Kind != EventStatus || started.TurnID == "" || started.SessionID != "healed-session-1" {
		t.Fatalf("run.started = %+v, want TurnID set and SessionID=healed-session-1 (not stale-deleted-session)", started)
	}

	// Simulate scheduler_yield cancelling the turn mid-prompt after session/new
	// replaced the stale session. Both run.started and outcome.SessionID must
	// carry the new session ID so the next segment never retries stale-deleted-session.
	cancel()
	rest, outcome := drainAgy(t, run)
	if outcome.Status != statusAborted || !outcome.ExitConfirmed || outcome.SessionID != "healed-session-1" {
		t.Fatalf("outcome = %+v, want aborted ExitConfirmed=true SessionID=healed-session-1", outcome)
	}
	for _, ev := range rest {
		if ev.Kind == EventStatus && ev.TurnID != "" {
			t.Fatalf("duplicate run.started emitted: %+v", ev)
		}
	}
	logMu.Lock()
	gotLog := logBuf.String()
	logMu.Unlock()
	if !strings.Contains(gotLog, "antigravity.session.dropped_stale_created_new") ||
		!strings.Contains(gotLog, "stale_session_id=stale-deleted-session") ||
		!strings.Contains(gotLog, "new_session_id=healed-session-1") {
		t.Fatalf("expected structured stale-session drop log, got:\n%s", gotLog)
	}
}

func TestAntigravitySelfHealsWhenResumedSessionReplaysNoPrompts(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "unknown-session", nil)
	run, err := h.runtime.Start(t.Context(), "again", RunSpec{Dir: h.dir, ResumeID: "moved-session", ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	_, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || outcome.SessionID != "fake-session" || outcome.FailureCode != "" {
		t.Fatalf("outcome=%+v, want completed self-healed session fake-session", outcome)
	}
	if requests := h.requests(t); len(requests["session/new"]) != 1 || len(requests["session/prompt"]) != 1 {
		t.Fatalf("requests=%v, want single fallback session/new and session/prompt", requests)
	}
}

func TestAntigravityWaitsForACommandItMovedToTheBackground(t *testing.T) {
	quiet := antigravityQuietWindow
	antigravityQuietWindow = 300 * time.Millisecond
	t.Cleanup(func() { antigravityQuietWindow = quiet })
	h := newAgyHarness(t, "background", nil)
	run, err := h.runtime.Start(t.Context(), "list files", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	events, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || outcome.Output != "\n\nFound a.txt" {
		t.Fatalf("outcome=%+v", outcome)
	}
	var result Event
	for _, event := range events {
		if event.Kind == EventToolOutput && event.InvocationID == antigravityInvocationID("call-1") {
			result = event
		}
	}
	if result.Output != "a.txt" || result.Status != "completed" {
		t.Fatalf("the background command's result was lost: %+v", result)
	}
}

func TestAntigravityEndsTheBackgroundWaitWhenAgyExits(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "background-exit", nil)
	run, err := h.runtime.Start(t.Context(), "list files", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	_, outcome := drainAgy(t, run)
	if outcome.Status != statusFailed || outcome.Error != "Antigravity exited before the turn finished" {
		t.Fatalf("outcome=%+v", outcome)
	}
}

func TestAntigravityBoundsTheBackgroundWait(t *testing.T) {
	limit := antigravityBackgroundLimit
	antigravityBackgroundLimit = 300 * time.Millisecond
	t.Cleanup(func() { antigravityBackgroundLimit = limit })
	h := newAgyHarness(t, "background-stuck", nil)
	run, err := h.runtime.Start(t.Context(), "list files", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	_, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || outcome.Output != "Running in the background." {
		t.Fatalf("outcome=%+v", outcome)
	}
}

func TestAntigravitySteersMidTurnViaPreInvocationHook(t *testing.T) {
	h := newAgyHarness(t, "steer-hook", nil)
	run, err := h.runtime.Start(t.Context(), "start task", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	if run.Steer == nil {
		t.Fatal("Run.Steer is nil for Antigravity")
	}

	var turnID string
	var events []Event
	steerStarted := false
	steerRes := make(chan error, 1)
	var steerAck SteerAck

	timeout := time.After(15 * time.Second)
drain:
	for {
		select {
		case event, ok := <-run.Events:
			if !ok {
				break drain
			}
			events = append(events, event)
			if event.Kind == EventStatus && event.TurnID != "" {
				turnID = event.TurnID
			}
			if event.Kind == EventToolCall && !steerStarted {
				steerStarted = true
				go func() {
					var steerErr error
					steerAck, steerErr = run.Steer(t.Context(), SteerRequest{ExpectedTurnID: turnID, Input: "BANANA_STEER"})
					steerRes <- steerErr
				}()
			}
		case <-timeout:
			t.Fatal("steer-hook run did not finish")
		}
	}
	outcome := <-run.Outcome
	if err := <-steerRes; err != nil || steerAck.TurnID != turnID {
		t.Fatalf("steer ack=%+v err=%v want turnID=%q", steerAck, err, turnID)
	}
	if outcome.Status != statusCompleted || outcome.Output != "STEERED:BANANA_STEER" {
		t.Fatalf("outcome=%+v events=%+v", outcome, events)
	}
}

func TestAntigravityWaitingBackgroundStopHookAndPathBWake(t *testing.T) {
	h := newAgyHarness(t, "waiting-background-v2", nil)
	run, err := h.runtime.Start(t.Context(), "schedule work", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}

	var turnID string
	var events []Event
	woken := make(chan error, 1)
	var wakeAck SteerAck

	timeout := time.After(15 * time.Second)
drain:
	for {
		select {
		case event, ok := <-run.Events:
			if !ok {
				break drain
			}
			events = append(events, event)
			if event.Kind == EventStatus && event.TurnID != "" {
				turnID = event.TurnID
			}
			if event.Kind == EventBackgroundWaiting {
				if len(event.BackgroundTools) != 1 || event.BackgroundTools[0].ToolName != "schedule" {
					t.Fatalf("unexpected background tools: %+v", event.BackgroundTools)
				}
				go func() {
					var steerErr error
					wakeAck, steerErr = run.Steer(t.Context(), SteerRequest{ExpectedTurnID: turnID, Input: "check now"})
					woken <- steerErr
				}()
			}
		case <-timeout:
			t.Fatal("waiting-background-v2 run did not finish")
		}
	}
	outcome := <-run.Outcome
	if err := <-woken; err != nil || wakeAck.TurnID != turnID {
		t.Fatalf("wake steer ack=%+v err=%v", wakeAck, err)
	}
	if outcome.Status != statusCompleted || outcome.Output != "Woken:check now" {
		t.Fatalf("outcome=%+v", outcome)
	}
	if usage := outcome.Usage[antigravityDefaultModel]; usage.Input != 30 || usage.Output != 7 {
		t.Fatalf("aggregated usage=%+v, want input=30 output=7", usage)
	}
	var resumed []Event
	for _, ev := range events {
		if ev.Kind == EventBackgroundResumed {
			resumed = append(resumed, ev)
		}
	}
	if len(resumed) != 1 || resumed[0].BackgroundTrigger != "user_input" {
		t.Fatalf("resumed=%+v", resumed)
	}
}

func TestAntigravityLegacyAwaitBackgroundWakesOnSteer(t *testing.T) {
	quiet := antigravityQuietWindow
	antigravityQuietWindow = 250 * time.Millisecond
	t.Cleanup(func() { antigravityQuietWindow = quiet })

	h := newAgyHarness(t, "background-wake", nil)
	run, err := h.runtime.Start(t.Context(), "start bg", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}

	var turnID string
	var sawWaiting bool
	var sawResumed bool
	woken := make(chan error, 1)
	timeout := time.After(15 * time.Second)
drain:
	for {
		select {
		case event, ok := <-run.Events:
			if !ok {
				break drain
			}
			if event.Kind == EventStatus && event.TurnID != "" {
				turnID = event.TurnID
			}
			if event.Kind == EventBackgroundWaiting {
				sawWaiting = true
				go func() {
					_, steerErr := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: turnID, Input: "wake legacy"})
					woken <- steerErr
				}()
			}
			if event.Kind == EventBackgroundResumed && event.BackgroundTrigger == "user_input" {
				sawResumed = true
			}
		case <-timeout:
			t.Fatal("background-wake run did not finish")
		}
	}
	outcome := <-run.Outcome
	if err := <-woken; err != nil {
		t.Fatalf("wake steer err=%v", err)
	}
	if !sawWaiting || !sawResumed || outcome.Status != statusCompleted || !strings.Contains(outcome.Output, "WokenLegacy:wake legacy") {
		t.Fatalf("sawWaiting=%v sawResumed=%v outcome=%+v", sawWaiting, sawResumed, outcome)
	}
}

func TestAntigravitySteerRefusalsAndCancellation(t *testing.T) {
	h := newAgyHarness(t, "hang", nil)
	ctx, cancelRun := context.WithCancel(t.Context())
	run, err := h.runtime.Start(ctx, "hang", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
	if err != nil {
		t.Fatal(err)
	}
	started := <-run.Events
	turnID := started.TurnID
	if turnID == "" {
		t.Fatal("expected TurnID on started event")
	}

	// Mismatched turn ID is rejected with target_mismatch.
	var steerErr *SteerError
	if _, err := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: "wrong-turn", Input: "x"}); !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" || steerErr.Reason != "target_mismatch" || steerErr.ActualTurnID != turnID {
		t.Fatalf("mismatch err=%v steerErr=%+v", err, steerErr)
	}

	// Cancelling the steer context withdraws unconsumed steer cleanly.
	steerQueued := make(chan struct{}, 2)
	antigravityOnSteerQueued = func() { steerQueued <- struct{}{} }
	t.Cleanup(func() { antigravityOnSteerQueued = nil })

	steerCtx, cancelSteer := context.WithCancel(t.Context())
	steerDone := make(chan error, 1)
	go func() {
		_, err := run.Steer(steerCtx, SteerRequest{ExpectedTurnID: turnID, Input: "withdrawn"})
		steerDone <- err
	}()
	select {
	case <-steerQueued:
	case <-time.After(5 * time.Second):
		t.Fatal("steer was not queued in time")
	}
	cancelSteer()
	steerErr = nil
	if err := <-steerDone; !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" {
		t.Fatalf("withdrawn steer err=%v steerErr=%+v", err, steerErr)
	}

	// Ending the turn while a steer is queued rejects it with definitely_not_applied.
	pendingErr := make(chan error, 1)
	go func() {
		_, err := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: turnID, Input: "too late"})
		pendingErr <- err
	}()
	select {
	case <-steerQueued:
	case <-time.After(5 * time.Second):
		t.Fatal("second steer was not queued in time")
	}
	cancelRun()
	drainAgy(t, run)
	steerErr = nil
	if err := <-pendingErr; !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" || steerErr.Reason != "no_active_turn" {
		t.Fatalf("ended steer err=%v steerErr=%+v", err, steerErr)
	}

	// Steering after turn completion is also rejected.
	steerErr = nil
	if _, err := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: turnID, Input: "after"}); !errors.As(err, &steerErr) || steerErr.Effect != "definitely_not_applied" || steerErr.Reason != "no_active_turn" {
		t.Fatalf("post-end steer err=%v steerErr=%+v", err, steerErr)
	}
}

func TestAntigravityEmptyWakeDoesNotWedgeTurn(t *testing.T) {
	t.Run("finishes_after_withdrawn_steer", func(t *testing.T) {
		quiet := antigravityQuietWindow
		antigravityQuietWindow = 150 * time.Millisecond
		t.Cleanup(func() { antigravityQuietWindow = quiet })
		t.Cleanup(func() { antigravityBeforeWakePrompt = nil })

		h := newAgyHarness(t, "background", nil)
		run, err := h.runtime.Start(t.Context(), "run bg", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
		if err != nil {
			t.Fatal(err)
		}

		steerCtx, cancelSteer := context.WithCancel(t.Context())
		defer cancelSteer()
		steerDone := make(chan error, 1)
		var steerErrResult error
		intercepted := make(chan struct{})
		var interceptOnce sync.Once
		antigravityBeforeWakePrompt = func() {
			interceptOnce.Do(func() {
				cancelSteer()
				select {
				case steerErrResult = <-steerDone:
				case <-time.After(5 * time.Second):
				}
				close(intercepted)
			})
		}

		var turnID string
		var steerStarted bool
		timeout := time.After(15 * time.Second)
	drain:
		for {
			select {
			case event, ok := <-run.Events:
				if !ok {
					break drain
				}
				if event.Kind == EventStatus && event.TurnID != "" {
					turnID = event.TurnID
				}
				if event.Kind == EventBackgroundWaiting && !steerStarted {
					steerStarted = true
					id := turnID
					go func() {
						_, steerErr := run.Steer(steerCtx, SteerRequest{ExpectedTurnID: id, Input: "withdrawn wake"})
						steerDone <- steerErr
					}()
				}
			case <-timeout:
				t.Fatal("background run wedged after empty wake")
			}
		}
		select {
		case <-intercepted:
		case <-time.After(5 * time.Second):
			t.Fatal("expected empty wake interception")
		}
		var steerErr *SteerError
		if !errors.As(steerErrResult, &steerErr) || steerErr.Effect != "definitely_not_applied" {
			t.Fatalf("steerErr=%v", steerErrResult)
		}
		outcome := <-run.Outcome
		if outcome.Status != statusCompleted || !strings.Contains(outcome.Output, "Found a.txt") {
			t.Fatalf("outcome=%+v", outcome)
		}
	})

	t.Run("cancels_after_withdrawn_steer", func(t *testing.T) {
		t.Cleanup(func() { antigravityBeforeWakePrompt = nil })

		h := newAgyHarness(t, "background-stuck", nil)
		runCtx, cancelRun := context.WithCancel(t.Context())
		defer cancelRun()
		run, err := h.runtime.Start(runCtx, "stuck bg", RunSpec{Dir: h.dir, ExposeTurnStarted: true})
		if err != nil {
			t.Fatal(err)
		}

		steerCtx, cancelSteer := context.WithCancel(t.Context())
		defer cancelSteer()
		steerDone := make(chan error, 1)
		intercepted := make(chan struct{})
		var interceptOnce sync.Once
		antigravityBeforeWakePrompt = func() {
			interceptOnce.Do(func() {
				cancelSteer()
				select {
				case <-steerDone:
				case <-time.After(5 * time.Second):
				}
				close(intercepted)
			})
		}

		var turnID string
		var steerStarted bool
		timeout := time.After(15 * time.Second)
	waitIntercept:
		for {
			select {
			case event, ok := <-run.Events:
				if !ok {
					t.Fatal("run ended unexpectedly before cancellation")
				}
				if event.Kind == EventStatus && event.TurnID != "" {
					turnID = event.TurnID
				}
				if event.Kind == EventBackgroundWaiting && !steerStarted {
					steerStarted = true
					id := turnID
					go func() {
						_, steerErr := run.Steer(steerCtx, SteerRequest{ExpectedTurnID: id, Input: "withdrawn wake"})
						steerDone <- steerErr
					}()
				}
			case <-intercepted:
				break waitIntercept
			case <-timeout:
				t.Fatal("timed out waiting for empty wake interception")
			}
		}
		cancelRun()
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusAborted {
			t.Fatalf("outcome=%+v, want aborted", outcome)
		}
	})
}

func TestAntigravityStopHookBlocksOnceAndGuardsReentry(t *testing.T) {
	t.Run("blocks_once_even_when_continuation_active_is_false", func(t *testing.T) {
		h := newAgyHarness(t, "stop-hook", nil)
		var calls []StopHookRequest
		run, err := h.runtime.Start(t.Context(), "say hi", RunSpec{
			Dir: h.dir,
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				calls = append(calls, req)
				if !req.StopHookActive {
					return StopHookDecision{Action: "block", Reason: "Send the Room message first."}
				}
				return StopHookDecision{Action: "allow"}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted {
			t.Fatalf("outcome=%+v", outcome)
		}
		if len(calls) != 2 {
			t.Fatalf("stop hook calls=%+v, want 2", calls)
		}
		if calls[0].Runtime != "antigravity" || calls[0].StopHookActive {
			t.Fatalf("call[0]=%+v, want antigravity StopHookActive=false", calls[0])
		}
		if calls[1].Runtime != "antigravity" || !calls[1].StopHookActive {
			t.Fatalf("call[1]=%+v, want antigravity StopHookActive=true", calls[1])
		}
		if outcome.Output != "Continued:Send the Room message first." {
			t.Fatalf("output=%q, want continuation text only", outcome.Output)
		}
	})

	t.Run("skips_on_error_termination", func(t *testing.T) {
		h := newAgyHarness(t, "stop-hook-error", nil)
		called := false
		run, err := h.runtime.Start(t.Context(), "say hi", RunSpec{
			Dir: h.dir,
			StopHook: func(_ context.Context, _ StopHookRequest) StopHookDecision {
				called = true
				return StopHookDecision{Action: "block", Reason: "should not fire"}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || called {
			t.Fatalf("outcome=%+v called=%v, want completed with stop hook skipped", outcome, called)
		}
	})

	t.Run("cancellation_unblocks_stop_hook", func(t *testing.T) {
		h := newAgyHarness(t, "stop-hook", nil)
		runCtx, cancelRun := context.WithCancel(t.Context())
		defer cancelRun()
		inHook := make(chan struct{})
		hookExited := make(chan struct{})
		run, err := h.runtime.Start(runCtx, "say hi", RunSpec{
			Dir: h.dir,
			StopHook: func(ctx context.Context, _ StopHookRequest) StopHookDecision {
				close(inHook)
				<-ctx.Done()
				close(hookExited)
				return StopHookDecision{Action: "allow"}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		select {
		case <-inHook:
		case <-time.After(10 * time.Second):
			t.Fatal("stop hook was not invoked")
		}
		cancelRun()
		select {
		case <-hookExited:
		case <-time.After(5 * time.Second):
			t.Fatal("stop hook context was not cancelled on turn cancellation")
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusAborted {
			t.Fatalf("outcome=%+v, want aborted", outcome)
		}
	})

	t.Run("stop_hook_drains_buffered_stdout_before_clearing_text_boundary", func(t *testing.T) {
		stdoutR, stdoutW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = stdoutR.Close()
			_ = stdoutW.Close()
		})

		pipeReader := newACPPipeReader(stdoutR)
		pipeReader.syncTimeout = 5 * time.Second
		inInitialHandle := make(chan struct{})
		releaseInitialHandle := make(chan struct{})
		var releaseOnce sync.Once
		releaseInitial := func() {
			releaseOnce.Do(func() {
				close(releaseInitialHandle)
			})
		}
		t.Cleanup(releaseInitial)
		var gateOnce sync.Once

		var turn *antigravityTurn
		conn := newACPConn(io.Discard, func(frame acpFrame) {
			gateOnce.Do(func() {
				close(inInitialHandle)
				<-releaseInitialHandle
			})
			turn.handle(frame)
		}, func() {})
		runCtx, cancelRun := context.WithCancel(t.Context())
		defer cancelRun()
		proc := &acpProcess{
			stdout:     stdoutR,
			pipeReader: pipeReader,
			conn:       conn,
		}
		turn = newAntigravityTurn(runCtx, cancelRun, Profile{}, RunSpec{
			Dir: t.TempDir(),
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				if !req.StopHookActive {
					return StopHookDecision{Action: "block", Reason: "Send the Room message first."}
				}
				return StopHookDecision{Action: "allow"}
			},
		}, proc, false, false, releaseFence{}, nil)
		turn.mu.Lock()
		turn.prompting = true
		turn.mu.Unlock()

		writeChunk := func(text string) {
			t.Helper()
			line, marshalErr := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "sess-drain",
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": text},
					},
				},
			})
			if marshalErr != nil {
				t.Fatal(marshalErr)
			}
			if _, writeErr := stdoutW.Write(append(line, '\n')); writeErr != nil {
				t.Fatal(writeErr)
			}
		}

		// Queue the initial chunk before starting serve so both unread pipe bytes
		// and in-flight frame handling must drain before Stop resets textID.
		writeChunk("Initial answer.")
		go func() {
			conn.serve(pipeReader)
			pipeReader.markClosed()
		}()
		select {
		case <-inInitialHandle:
		case <-time.After(5 * time.Second):
			t.Fatal("initial chunk did not reach ACP handler")
		}

		fullyIdle := true
		hookDone := make(chan AntigravityHookResponse, 1)
		go func() {
			hookDone <- turn.onHook(t.Context(), AntigravityHookRequest{
				HookEventName:      "Stop",
				ConversationID:     "sess-drain",
				ExecutionNum:       0,
				ContinuationActive: false,
				TerminationReason:  "NO_TOOL_CALL",
				FullyIdle:          &fullyIdle,
			})
		}()

		select {
		case resp := <-hookDone:
			t.Fatalf("Stop hook returned %+v before initial ACP chunk finished", resp)
		case <-time.After(20 * time.Millisecond):
		}

		releaseInitial()
		var resp AntigravityHookResponse
		select {
		case resp = <-hookDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Stop hook did not return after ACP chunk finished")
		}
		if resp.Decision != "continue" || resp.Reason != "Send the Room message first." {
			t.Fatalf("Stop hook resp=%+v, want continue", resp)
		}

		writeChunk("Continued:" + resp.Reason)
		_ = stdoutW.Close()
		select {
		case <-conn.closed:
		case <-time.After(5 * time.Second):
			t.Fatal("ACP reader did not close after stdout EOF")
		}

		turn.mu.Lock()
		gotOutput := turn.output.String()
		turn.mu.Unlock()
		if gotOutput != "Continued:Send the Room message first." {
			t.Fatalf("output=%q, want continuation text only", gotOutput)
		}
	})

	t.Run("stop_hook_drains_unread_pipe_bytes_before_clearing_text_boundary", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("kernel pipe poll inspection is Unix-only")
		}
		stdoutR, stdoutW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = stdoutR.Close()
			_ = stdoutW.Close()
		})

		pipeReader := newACPPipeReader(stdoutR)
		pipeReader.syncTimeout = 5 * time.Second
		var turn *antigravityTurn
		conn := newACPConn(io.Discard, func(frame acpFrame) {
			turn.handle(frame)
		}, func() {})
		runCtx, cancelRun := context.WithCancel(t.Context())
		defer cancelRun()
		proc := &acpProcess{
			stdout:     stdoutR,
			pipeReader: pipeReader,
			conn:       conn,
		}
		turn = newAntigravityTurn(runCtx, cancelRun, Profile{}, RunSpec{
			Dir: t.TempDir(),
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				if !req.StopHookActive {
					return StopHookDecision{Action: "block", Reason: "Send the Room message first."}
				}
				return StopHookDecision{Action: "allow"}
			},
		}, proc, false, false, releaseFence{}, nil)
		turn.mu.Lock()
		turn.prompting = true
		turn.mu.Unlock()

		writeChunk := func(text string) {
			t.Helper()
			line, marshalErr := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "sess-unread",
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": text},
					},
				},
			})
			if marshalErr != nil {
				t.Fatal(marshalErr)
			}
			if _, writeErr := stdoutW.Write(append(line, '\n')); writeErr != nil {
				t.Fatal(writeErr)
			}
		}

		// Write the initial chunk to the pipe while serve is not yet running so
		// bytes sit unread in the kernel pipe buffer when Stop arrives.
		writeChunk("Initial answer.")

		fullyIdle := true
		hookDone := make(chan AntigravityHookResponse, 1)
		go func() {
			hookDone <- turn.onHook(t.Context(), AntigravityHookRequest{
				HookEventName:      "Stop",
				ConversationID:     "sess-unread",
				ExecutionNum:       0,
				ContinuationActive: false,
				TerminationReason:  "NO_TOOL_CALL",
				FullyIdle:          &fullyIdle,
			})
		}()

		select {
		case resp := <-hookDone:
			t.Fatalf("Stop hook returned %+v while unread ACP bytes remained in the pipe", resp)
		case <-time.After(20 * time.Millisecond):
		}

		go func() {
			conn.serve(pipeReader)
			pipeReader.markClosed()
		}()

		var resp AntigravityHookResponse
		select {
		case resp = <-hookDone:
		case <-time.After(5 * time.Second):
			t.Fatal("Stop hook did not return after unread pipe bytes drained")
		}
		if resp.Decision != "continue" || resp.Reason != "Send the Room message first." {
			t.Fatalf("Stop hook resp=%+v, want continue", resp)
		}

		writeChunk("Continued:" + resp.Reason)
		_ = stdoutW.Close()
		select {
		case <-conn.closed:
		case <-time.After(5 * time.Second):
			t.Fatal("ACP reader did not close after stdout EOF")
		}

		turn.mu.Lock()
		gotOutput := turn.output.String()
		turn.mu.Unlock()
		if gotOutput != "Continued:Send the Room message first." {
			t.Fatalf("output=%q, want continuation text only", gotOutput)
		}
	})
}

func TestAntigravityPreToolUseShellTextHook(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell text check is disabled on Windows PowerShell")
	}

	t.Run("denies_rewritten_teamhub_command_before_permission_review", func(t *testing.T) {
		h := newAgyHarness(t, "pretooluse-shell", map[string]string{
			agyFakeCommandEnv: `teamhub message send --content "$180"`,
		})
		requester := agyDenyingRequester{asked: make(chan string, 1)}
		reviewer := &permission.Reviewer{Requester: requester, Timeout: time.Minute}
		run, err := h.runtime.Start(t.Context(), "send", RunSpec{
			Dir:                h.dir,
			ShellTextHook:      "/opt/linger/linger-computer-daemon",
			PermissionReviewer: reviewer,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted {
			t.Fatalf("outcome=%+v", outcome)
		}
		select {
		case id := <-requester.asked:
			t.Fatalf("permission reviewer should not be called when PreToolUse denies shell text (got %q)", id)
		default:
		}
		if outcome.Output != "DENIED:"+permission.ShellTextMessage {
			t.Fatalf("output=%q, want DENIED with ShellTextMessage", outcome.Output)
		}
	})

	t.Run("allows_safe_teamhub_command_and_still_runs_permission_reviewer", func(t *testing.T) {
		h := newAgyHarness(t, "pretooluse-shell", map[string]string{
			agyFakeCommandEnv: `teamhub message send --content 'hello $180'`,
		})
		requester := agyDenyingRequester{asked: make(chan string, 1)}
		reviewer := &permission.Reviewer{Requester: requester, Timeout: time.Minute}
		run, err := h.runtime.Start(t.Context(), "send", RunSpec{
			Dir:                h.dir,
			ShellTextHook:      "/opt/linger/linger-computer-daemon",
			PermissionReviewer: reviewer,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted {
			t.Fatalf("outcome=%+v", outcome)
		}
		select {
		case <-requester.asked:
		default:
			t.Fatal("expected permission reviewer to run after PreToolUse allow")
		}
		if outcome.Output != "ALLOWED:deny" {
			t.Fatalf("output=%q, want ALLOWED:deny", outcome.Output)
		}
	})

	t.Run("skips_check_when_shell_text_hook_disabled", func(t *testing.T) {
		h := newAgyHarness(t, "pretooluse-shell", map[string]string{
			agyFakeCommandEnv: `teamhub message send --content "$180"`,
		})
		run, err := h.runtime.Start(t.Context(), "send", RunSpec{
			Dir:           h.dir,
			ShellTextHook: "",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.Output != "ALLOWED:allow" {
			t.Fatalf("outcome=%+v, want ALLOWED:allow when ShellTextHook is empty", outcome)
		}
	})
}

func TestAntigravityStartPassesRuntimeHomeGeminiDirAndLogFile(t *testing.T) {
	t.Parallel()
	metaFile := filepath.Join(t.TempDir(), "runtime-home-meta.json")
	runtimeHome := filepath.Join(t.TempDir(), "isolated-home")
	if err := os.MkdirAll(filepath.Join(runtimeHome, "gemini", "antigravity-cli"), 0o700); err != nil {
		t.Fatal(err)
	}
	h := newAgyHarness(t, "turn", map[string]string{agyFakeMetaEnv: metaFile})
	run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, RuntimeHome: runtimeHome})
	if err != nil {
		t.Fatal(err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusCompleted {
		t.Fatalf("outcome=%+v", outcome)
	}
	rawMeta, err := os.ReadFile(metaFile)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		Args      []string `json:"args"`
		GeminiDir string   `json:"geminiDir"`
		LogFile   string   `json:"logFile"`
		AddDir    string   `json:"addDir"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatal(err)
	}
	wantGemini := filepath.Join(runtimeHome, "gemini")
	wantLog := filepath.Join(runtimeHome, "acp.log")
	if meta.GeminiDir != wantGemini || meta.LogFile != wantLog {
		t.Fatalf("meta=%+v, want geminiDir=%q logFile=%q", meta, wantGemini, wantLog)
	}
	if _, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, RuntimeHome: "relative-home"}); err == nil {
		t.Fatal("Start accepted relative RuntimeHome")
	}
}

func TestAntigravityProbeContextWindowsFromUsageUpdates(t *testing.T) {
	shortenForTest(t, &antigravityProbeUsageWait, 50*time.Millisecond)
	shortenForTest(t, &antigravityProbeUsageSettle, 10*time.Millisecond)

	t.Run("distinct_deduplicated_and_failed_models", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeExtraModelsEnv: "gemini-same,gemini-broken,gemini-small",
			agyFakeFailModelEnv:   "gemini-broken",
			agyFakeUsageWindowsEnv: `{
				"gemini-pro": 1048576,
				"gemini-flash": 200000,
				"gemini-same": 200000,
				"gemini-small": 128000
			}`,
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		if probe.AuthenticationRequired {
			t.Fatalf("unexpected authentication required: %+v", probe)
		}
		got := map[string]int{}
		for _, m := range probe.Models.Models {
			got[m.ID] = m.ContextWindow
		}
		want := map[string]int{
			"gemini-pro":    1048576,
			"gemini-flash":  200000,
			"gemini-same":   200000,
			"gemini-broken": 0,
			"gemini-small":  128000,
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("context windows = %v, want %v", got, want)
		}
	})

	t.Run("ignores_invalid_usage_sizes", func(t *testing.T) {
		t.Parallel()
		for name, rawSize := range map[string]string{
			"zero":     `0`,
			"negative": `-1024`,
			"overflow": `100000001`,
			"string":   `"1048576"`,
			"float":    `1048576.5`,
		} {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				h := newAgyHarness(t, "turn", map[string]string{
					agyFakeUsageWindowsEnv: `{"gemini-pro": ` + rawSize + `}`,
				})
				probe, err := ProbeAntigravity(t.Context(), h.inv, "")
				if err != nil {
					t.Fatal(err)
				}
				for _, m := range probe.Models.Models {
					if m.ContextWindow != 0 {
						t.Fatalf("%s: model %s got ContextWindow=%d, want 0", name, m.ID, m.ContextWindow)
					}
				}
				if got := len(h.requests(t)["session/set_config_option"]); got != 0 {
					t.Fatalf("%s: expected zero set_config_option calls when initial usage is invalid, got %d", name, got)
				}
			})
		}
	})

	t.Run("no_usage_update_skips_model_switching", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", nil)
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range probe.Models.Models {
			if m.ContextWindow != 0 {
				t.Fatalf("model %s got ContextWindow=%d, want 0", m.ID, m.ContextWindow)
			}
		}
		if got := len(h.requests(t)["session/set_config_option"]); got != 0 {
			t.Fatalf("expected zero set_config_option calls when session/new emits no usage_update, got %d", got)
		}
	})

	t.Run("silent_switch_timeout_leaves_window_unknown", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeExtraModelsEnv: "gemini-silent,gemini-small",
			agyFakeSilentModelEnv: "gemini-silent",
			agyFakeUsageWindowsEnv: `{
				"gemini-pro": 1048576,
				"gemini-flash": 200000,
				"gemini-small": 128000
			}`,
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]int{}
		for _, m := range probe.Models.Models {
			got[m.ID] = m.ContextWindow
		}
		want := map[string]int{
			"gemini-pro":    1048576,
			"gemini-flash":  200000,
			"gemini-silent": 0,
			"gemini-small":  128000,
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("context windows = %v, want %v", got, want)
		}
	})

	t.Run("invalid_usage_size_on_switched_model_does_not_inherit_previous", func(t *testing.T) {
		t.Parallel()
		for name, rawInvalid := range map[string]string{
			"zero":     `0`,
			"overflow": `100000001`,
			"string":   `"bad"`,
		} {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				h := newAgyHarness(t, "turn", map[string]string{
					agyFakeExtraModelsEnv: "gemini-invalid,gemini-after-invalid,gemini-valid",
					agyFakeUsageWindowsEnv: `{
						"gemini-pro": 1048576,
						"gemini-flash": 200000,
						"gemini-invalid": ` + rawInvalid + `,
						"gemini-after-invalid": ` + rawInvalid + `,
						"gemini-valid": 128000
					}`,
				})
				probe, err := ProbeAntigravity(t.Context(), h.inv, "")
				if err != nil {
					t.Fatal(err)
				}
				got := map[string]int{}
				for _, m := range probe.Models.Models {
					got[m.ID] = m.ContextWindow
				}
				want := map[string]int{
					"gemini-pro":           1048576,
					"gemini-flash":         200000,
					"gemini-invalid":       0,
					"gemini-after-invalid": 0,
					"gemini-valid":         128000,
				}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("%s: context windows = %v, want %v", name, got, want)
				}
			})
		}
	})

	t.Run("silent_switch_timeout_invalidates_carry_forward_baseline", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeExtraModelsEnv: "gemini-silent,gemini-after-silent,gemini-small",
			agyFakeSilentModelEnv: "gemini-silent",
			agyFakeUsageWindowsEnv: `{
				"gemini-pro": 1048576,
				"gemini-flash": 200000,
				"gemini-silent": 300000,
				"gemini-after-silent": 300000,
				"gemini-small": 128000
			}`,
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]int{}
		for _, m := range probe.Models.Models {
			got[m.ID] = m.ContextWindow
		}
		// gemini-silent never emits usage_update so it stays unknown (0), while
		// clean-session anchor verification recovers gemini-after-silent's real
		// 300000 window instead of inheriting gemini-flash's 200000 baseline.
		want := map[string]int{
			"gemini-pro":          1048576,
			"gemini-flash":        200000,
			"gemini-silent":       0,
			"gemini-after-silent": 300000,
			"gemini-small":        128000,
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("context windows = %v, want %v", got, want)
		}
	})

	t.Run("initial_usage_update_after_settle_window_is_still_captured", func(t *testing.T) {
		shortenForTest(t, &antigravityProbeUsageWait, 120*time.Millisecond)
		shortenForTest(t, &antigravityProbeUsageSettle, 10*time.Millisecond)
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeInitialUsageDelayEnv: "25",
			agyFakeUsageWindowsEnv: `{
				"gemini-pro": 1048576,
				"gemini-flash": 200000
			}`,
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]int{}
		for _, m := range probe.Models.Models {
			got[m.ID] = m.ContextWindow
		}
		want := map[string]int{
			"gemini-pro":   1048576,
			"gemini-flash": 200000,
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("context windows = %v, want %v", got, want)
		}
	})

	t.Run("delayed_usage_update_does_not_misattribute_or_poison_next_model", func(t *testing.T) {
		t.Run("delayed_flash", func(t *testing.T) {
			shortenForTest(t, &antigravityProbeUsageWait, 150*time.Millisecond)
			shortenForTest(t, &antigravityProbeUsageSettle, 10*time.Millisecond)
			h := newAgyHarness(t, "turn", map[string]string{
				agyFakeExtraModelsEnv:  "gemini-small,gemini-same-as-pro",
				agyFakeDelayedUsageEnv: "gemini-flash:50",
				agyFakeUsageWindowsEnv: `{
					"gemini-pro": 1048576,
					"gemini-flash": 200000,
					"gemini-small": 128000,
					"gemini-same-as-pro": 1048576
				}`,
			})
			probe, err := ProbeAntigravity(t.Context(), h.inv, "")
			if err != nil {
				t.Fatal(err)
			}
			got := map[string]int{}
			for _, m := range probe.Models.Models {
				got[m.ID] = m.ContextWindow
			}
			want := map[string]int{
				"gemini-pro":         1048576,
				"gemini-flash":       200000,
				"gemini-small":       128000,
				"gemini-same-as-pro": 1048576,
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("context windows = %v, want %v", got, want)
			}
		})

		t.Run("late_frame_during_next_switch", func(t *testing.T) {
			shortenForTest(t, &antigravityProbeUsageWait, 150*time.Millisecond)
			shortenForTest(t, &antigravityProbeUsageSettle, 10*time.Millisecond)
			h := newAgyHarness(t, "turn", map[string]string{
				agyFakeExtraModelsEnv:  "gemini-small,gemini-same-as-pro",
				agyFakeDelayedUsageEnv: "gemini-flash:40,gemini-small:80,gemini-same-as-pro:50",
				agyFakeUsageWindowsEnv: `{
					"gemini-pro": 1048576,
					"gemini-flash": 200000,
					"gemini-small": 128000,
					"gemini-same-as-pro": 1048576
				}`,
			})
			probe, err := ProbeAntigravity(t.Context(), h.inv, "")
			if err != nil {
				t.Fatal(err)
			}
			got := map[string]int{}
			for _, m := range probe.Models.Models {
				got[m.ID] = m.ContextWindow
			}
			want := map[string]int{
				"gemini-pro":         1048576,
				"gemini-flash":       200000,
				"gemini-small":       128000,
				"gemini-same-as-pro": 1048576,
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("context windows = %v, want %v", got, want)
			}
		})
	})

	t.Run("identical_windows_without_alternate_anchor_stay_unknown", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeUsageWindowsEnv: `{
				"gemini-pro": 1048576,
				"gemini-flash": 1048576
			}`,
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]int{}
		for _, m := range probe.Models.Models {
			got[m.ID] = m.ContextWindow
		}
		want := map[string]int{
			"gemini-pro":   1048576,
			"gemini-flash": 0,
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("context windows = %v, want %v", got, want)
		}
	})
}

func TestAntigravityProbeCatalogDeadline(t *testing.T) {
	shortenForTest(t, &antigravityProbeCatalogWait, 300*time.Millisecond)
	for _, tc := range []struct {
		stage   string
		timeout time.Duration
	}{
		{"catalog", 200 * time.Millisecond},
		{"catalog_retry", 450 * time.Millisecond},
	} {
		t.Run(tc.stage, func(t *testing.T) {
			t.Parallel()
			h := newAgyHarness(t, "turn", map[string]string{agyFakeEmptySessionsEnv: "2"})
			ctx, cancel := context.WithTimeout(t.Context(), tc.timeout)
			defer cancel()
			probe, err := ProbeAntigravity(ctx, h.inv, "")
			if !errors.Is(err, context.DeadlineExceeded) || probe.Stage != tc.stage {
				t.Fatalf("stage=%s err=%v", probe.Stage, err)
			}
		})
	}
}

func TestAntigravityProbeEmptyCatalogRecoveryAndSkipWindows(t *testing.T) {
	shortenForTest(t, &antigravityProbeCatalogWait, 60*time.Millisecond)
	shortenForTest(t, &antigravityProbeUsageWait, 50*time.Millisecond)
	shortenForTest(t, &antigravityProbeUsageSettle, 10*time.Millisecond)

	t.Run("recovers_from_config_option_update", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeEmptySessionsEnv:     "1",
			agyFakeConfigUpdateDelayEnv: "25",
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
			t.Fatalf("probe = %+v, want 2 models recovered", probe)
		}
		// Because the cold session/new omitted models.availableModels, a single
		// retry session/new runs to recover reasoning effort metadata too.
		if got := len(h.requests(t)["session/new"]); got != 2 {
			t.Fatalf("session/new count = %d, want 2 to recover models.availableModels efforts", got)
		}
		var proModel, flashModel *ModelOption
		for i := range probe.Models.Models {
			switch probe.Models.Models[i].ID {
			case "gemini-pro":
				proModel = &probe.Models.Models[i]
			case "gemini-flash":
				flashModel = &probe.Models.Models[i]
			}
		}
		if proModel == nil || proModel.Effort == nil || len(proModel.Effort.Options) != 2 || proModel.Effort.Default != "low" {
			t.Fatalf("gemini-pro = %+v, want 2 effort options with default low", proModel)
		}
		if flashModel == nil || flashModel.Effort == nil || len(flashModel.Effort.Options) != 1 || flashModel.Effort.Options[0].Value != "medium" {
			t.Fatalf("gemini-flash = %+v, want medium effort option", flashModel)
		}
	})

	t.Run("preserves_config_option_update_models_when_retry_still_empty", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeEmptySessionsEnv:     "2",
			agyFakeConfigUpdateDelayEnv: "25",
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
			t.Fatalf("probe = %+v, want 2 fallback models preserved from config_option_update", probe)
		}
		if got := len(h.requests(t)["session/new"]); got != 2 {
			t.Fatalf("session/new count = %d, want 2 (initial + single retry)", got)
		}
	})

	t.Run("auth_only_skips_catalog_retry", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{agyFakeEmptySessionsEnv: "2"})
		probe, err := ProbeAntigravityWithOptions(t.Context(), h.inv, AntigravityProbeOptions{SkipModelCatalog: true})
		if err != nil || probe.AuthenticationRequired || len(h.requests(t)["session/new"]) != 1 {
			t.Fatalf("auth-only probe = %+v, err=%v, want one authenticated session", probe, err)
		}
	})

	for _, mode := range []string{"late-catalog", "retry-catalog", "late-catalog-retry-error"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			h := newAgyHarness(t, mode, map[string]string{agyFakeEmptySessionsEnv: "2"})
			probe, err := ProbeAntigravity(t.Context(), h.inv, "")
			if err != nil || len(probe.Models.Models) != 2 || len(h.requests(t)["session/new"]) != 2 {
				t.Fatalf("late catalog = %+v, err=%v", probe, err)
			}
		})
	}

	t.Run("failed_retry_without_catalog_is_a_probe_failure", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "retry-error", map[string]string{agyFakeEmptySessionsEnv: "1"})
		if _, err := ProbeAntigravity(t.Context(), h.inv, ""); err == nil {
			t.Fatal("lost session/new retry error")
		}
	})

	t.Run("recovers_via_single_session_retry", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeEmptySessionsEnv: "1",
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatal(err)
		}
		if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
			t.Fatalf("probe = %+v, want 2 models recovered via retry session/new", probe)
		}
		if got := len(h.requests(t)["session/new"]); got != 2 {
			t.Fatalf("session/new count = %d, want 2 (initial empty + single retry)", got)
		}
	})

	t.Run("retry_auth_required_propagates_authentication_required", func(t *testing.T) {
		t.Parallel()
		// A retry can require sign-in with or without a first-session catalog.
		for _, delay := range []string{"", "0"} {
			h := newAgyHarness(t, "signed-out-on-retry", map[string]string{
				agyFakeEmptySessionsEnv:     "1",
				agyFakeConfigUpdateDelayEnv: delay,
			})
			probe, err := ProbeAntigravity(t.Context(), h.inv, "")
			if err != nil || !probe.AuthenticationRequired || len(probe.Models.Models) != 0 || len(h.requests(t)["session/new"]) != 2 {
				t.Fatalf("delay=%q: probe=%+v err=%v, want sign-in on retry", delay, probe, err)
			}
		}
	})

	t.Run("unconfirmed_shutdown_keeps_explicit_logout", func(t *testing.T) {
		check := func(_ *exec.Cmd, budget time.Duration) bool { return budget != antigravityGroupWait }
		previous := acpTreeCheck.Swap(&check)
		t.Cleanup(func() { acpTreeCheck.Store(previous) })
		for _, mode := range []string{"turn", "signed-out", "signed-out-on-retry"} {
			h := newAgyHarness(t, mode, map[string]string{agyFakeEmptySessionsEnv: "1"})
			probe, err := ProbeAntigravityWithOptions(t.Context(), h.inv, AntigravityProbeOptions{SkipModelCatalog: mode == "turn"})
			if err == nil || probe.Stage != "shutdown" || probe.AuthenticationRequired != (mode != "turn") {
				t.Fatalf("%s: probe=%+v err=%v", mode, probe, err)
			}
		}
	})

	t.Run("discover_models_rejects_persistent_empty_catalog", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeEmptySessionsEnv: "9",
		})
		models, err := DiscoverAntigravityModels(t.Context(), h.inv, "")
		if err == nil || !strings.Contains(err.Error(), "no selectable models") || len(models.Models) != 0 {
			t.Fatalf("DiscoverAntigravityModels() = %+v, err=%v; want no-selectable-models error", models, err)
		}
		if got := len(h.requests(t)["session/new"]); got != 2 {
			t.Fatalf("session/new count = %d, want 2 (initial + single retry)", got)
		}
		if got := len(h.requests(t)["session/set_config_option"]); got != 0 {
			t.Fatalf("set_config_option count = %d, want 0 when catalog is empty", got)
		}
	})

	t.Run("skip_context_windows_omits_model_switching", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeUsageWindowsEnv: `{
				"gemini-pro": 1048576,
				"gemini-flash": 200000
			}`,
		})
		probe, err := ProbeAntigravityWithOptions(t.Context(), h.inv, AntigravityProbeOptions{
			SkipContextWindows: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
			t.Fatalf("probe = %+v, want 2 models", probe)
		}
		if got := len(h.requests(t)["session/set_config_option"]); got != 0 {
			t.Fatalf("set_config_option count = %d, want 0 when SkipContextWindows is set", got)
		}
		for _, m := range probe.Models.Models {
			if m.ContextWindow != 0 {
				t.Fatalf("model %s ContextWindow = %d, want 0 when SkipContextWindows is set", m.ID, m.ContextWindow)
			}
		}
	})
}

func TestAntigravityProbeCatalogRetryBudgetAndLateRecovery(t *testing.T) {
	if antigravityProbeCatalogWait != 1200*time.Millisecond {
		t.Fatalf("antigravityProbeCatalogWait = %v, want 1200ms", antigravityProbeCatalogWait)
	}
	if antigravityProbeCatalogRetryWait != 4800*time.Millisecond {
		t.Fatalf("antigravityProbeCatalogRetryWait = %v, want 4800ms", antigravityProbeCatalogRetryWait)
	}

	t.Run("retry_budget_expands_only_with_ample_deadline_headroom", func(t *testing.T) {
		if got := antigravityCatalogRetryWait(context.Background()); got != antigravityProbeCatalogWait {
			t.Fatalf("no-deadline retry wait = %v, want %v", got, antigravityProbeCatalogWait)
		}
		tightCtx, tightCancel := context.WithTimeout(t.Context(), 3000*time.Millisecond)
		defer tightCancel()
		if got := antigravityCatalogRetryWait(tightCtx); got != antigravityProbeCatalogWait {
			t.Fatalf("tight-deadline retry wait = %v, want %v", got, antigravityProbeCatalogWait)
		}
		wideCtx, wideCancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer wideCancel()
		if got := antigravityCatalogRetryWait(wideCtx); got != antigravityProbeCatalogRetryWait {
			t.Fatalf("30s-deadline retry wait = %v, want %v", got, antigravityProbeCatalogRetryWait)
		}
	})

	t.Run("recovers_late_catalog_during_expanded_catalog_retry_window", func(t *testing.T) {
		shortenForTest(t, &antigravityProbeCatalogWait, 100*time.Millisecond)
		shortenForTest(t, &antigravityProbeCatalogRetryWait, 450*time.Millisecond)
		shortenForTest(t, &antigravityProbeUsageWait, 120*time.Millisecond)
		shortenForTest(t, &antigravityProbeUsageSettle, 25*time.Millisecond)

		// First catalog wait is 100ms; expanded retry wait under a 5s budget is
		// min(450ms, 4*100ms) = 400ms (total ~500ms). A config_option_update
		// arriving at 220ms misses the old symmetric 100ms+100ms window yet
		// recovers cleanly inside the expanded catalog_retry window.
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeEmptySessionsEnv:     "2",
			agyFakeConfigUpdateDelayEnv: "220",
		})
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		probe, err := ProbeAntigravityWithOptions(ctx, h.inv, AntigravityProbeOptions{
			SkipContextWindows: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if probe.AuthenticationRequired || len(probe.Models.Models) != 2 {
			t.Fatalf("probe = %+v, want 2 models recovered during expanded catalog_retry window", probe)
		}
		if got := len(h.requests(t)["session/new"]); got != 2 {
			t.Fatalf("session/new count = %d, want 2 (initial + single retry)", got)
		}
	})
}

func TestAntigravityCatalogDiscoversNoneEffort(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "turn", map[string]string{
		agyFakeExtraModelsEnv: "gemini-lite",
		agyFakeExtraPairsEnv:  "gemini-lite-none,gemini-lite-low",
	})
	probe, err := ProbeAntigravityWithOptions(t.Context(), h.inv, AntigravityProbeOptions{
		SkipContextWindows: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var liteModel *ModelOption
	for i := range probe.Models.Models {
		if probe.Models.Models[i].ID == "gemini-lite" {
			liteModel = &probe.Models.Models[i]
			break
		}
	}
	if liteModel == nil || liteModel.Effort == nil {
		t.Fatalf("gemini-lite = %+v, want discovered model with effort options", liteModel)
	}
	var options []string
	for _, option := range liteModel.Effort.Options {
		options = append(options, option.Value)
	}
	if !reflect.DeepEqual(options, []string{"none", "low"}) {
		t.Fatalf("gemini-lite effort options = %v, want [none low]", options)
	}
}

func TestAntigravityOutcomeCompactionCount(t *testing.T) {
	t.Parallel()
	t.Run("zero_when_no_checkpoints", func(t *testing.T) {
		runtimeHome := t.TempDir()
		h := newAgyHarness(t, "turn", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, RuntimeHome: runtimeHome})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.CompactionCount == nil || *outcome.CompactionCount != 0 {
			t.Fatalf("outcome=%+v, want CompactionCount=0", outcome)
		}
	})

	t.Run("counts_done_checkpoints_and_excludes_prior_turn_and_non_done", func(t *testing.T) {
		runtimeHome := t.TempDir()
		sessionID := "compact-session-1"
		transcriptPath := filepath.Join(runtimeHome, "gemini", "antigravity-cli", "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
		if err := os.MkdirAll(filepath.Dir(transcriptPath), 0o700); err != nil {
			t.Fatal(err)
		}
		// Earlier turn already recorded a CHECKPOINT that must not be double-counted.
		prior := `{"type":"CHECKPOINT","status":"DONE"}` + "\n" +
			`{"type":"USER_INPUT","status":"DONE"}` + "\n"
		if err := os.WriteFile(transcriptPath, []byte(prior), 0o600); err != nil {
			t.Fatal(err)
		}

		turnLines := strings.Join([]string{
			`{"type":"CHECKPOINT","status":"DONE"}`,
			`{"type":"CHECKPOINT","status":"ERROR"}`,
			`{"type":"CHECKPOINT","status":"CANCELED"}`,
			`{"type":"CHECKPOINT","status":"CORTEX_STEP_STATUS_DONE"}`,
			`{"type":"PLANNER_RESPONSE","status":"DONE"}`,
			`not-json`,
		}, "\n") + "\n"
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeSessionIDEnv:        sessionID,
			agyFakeTranscriptAppendEnv: turnLines,
		})
		run, err := h.runtime.Start(t.Context(), "work", RunSpec{Dir: h.dir, RuntimeHome: runtimeHome})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.CompactionCount == nil || *outcome.CompactionCount != 2 {
			t.Fatalf("outcome=%+v CompactionCount=%v, want 2", outcome, outcome.CompactionCount)
		}

		// A subsequent turn on the same session without new checkpoints reports 0.
		h2 := newAgyHarness(t, "turn", map[string]string{agyFakeSessionIDEnv: sessionID})
		run2, err := h2.runtime.Start(t.Context(), "follow up", RunSpec{Dir: h2.dir, RuntimeHome: runtimeHome, ResumeID: sessionID})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome2 := drainAgy(t, run2)
		if outcome2.Status != statusCompleted || outcome2.CompactionCount == nil || *outcome2.CompactionCount != 0 {
			t.Fatalf("second turn outcome=%+v CompactionCount=%v, want 0", outcome2, outcome2.CompactionCount)
		}
	})

	t.Run("rejects_hostile_session_ids_and_symlinks", func(t *testing.T) {
		appDataDir := filepath.Join(t.TempDir(), "antigravity-cli")
		if err := os.MkdirAll(filepath.Join(appDataDir, "brain"), 0o700); err != nil {
			t.Fatal(err)
		}
		outside := t.TempDir()
		outsideTranscript := filepath.Join(outside, "transcript.jsonl")
		if err := os.WriteFile(outsideTranscript, []byte(`{"type":"CHECKPOINT","status":"DONE"}`+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		for _, hostile := range []string{"", ".", "..", "../escape", "a/b", `a\b`, "bad space"} {
			if got := countAntigravityTurnCheckpoints(appDataDir, hostile, 0); got != 0 {
				t.Fatalf("hostile sessionID %q returned %d, want 0", hostile, got)
			}
		}

		// Symlinked transcript.jsonl must return 0.
		logsDir := filepath.Join(appDataDir, "brain", "sym-file", ".system_generated", "logs")
		if err := os.MkdirAll(logsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideTranscript, filepath.Join(logsDir, "transcript.jsonl")); err == nil {
			if got := countAntigravityTurnCheckpoints(appDataDir, "sym-file", 0); got != 0 {
				t.Fatalf("symlinked transcript returned %d, want 0", got)
			}
		}

		// Symlinked parent directory must return 0.
		outsideLogs := filepath.Join(outside, "logs")
		if err := os.MkdirAll(outsideLogs, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(outsideLogs, "transcript.jsonl"), []byte(`{"type":"CHECKPOINT","status":"DONE"}`+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		sysDir := filepath.Join(appDataDir, "brain", "sym-dir", ".system_generated")
		if err := os.MkdirAll(sysDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideLogs, filepath.Join(sysDir, "logs")); err == nil {
			if got := countAntigravityTurnCheckpoints(appDataDir, "sym-dir", 0); got != 0 {
				t.Fatalf("symlinked logs dir returned %d, want 0", got)
			}
		}
	})
}

func TestAntigravityACPErrorFailureClassificationAndPropagation(t *testing.T) {
	t.Parallel()
	t.Run("acpErrorFailure_parses_structured_fields_only", func(t *testing.T) {
		code, diag := acpErrorFailure(&acpError{Code: acpAuthRequired, Message: "sign in"})
		if code != "authentication_required" || !diag.empty() {
			t.Fatalf("auth = (%q, %+v)", code, diag)
		}

		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "HTTP 401 unauthorized",
			Data:    json.RawMessage(`{"status":429,"code":"RESOURCE_EXHAUSTED","message":"HTTP 503 UNAVAILABLE"}`),
		})
		if code != "rate_limited" || diag.StatusCode == nil || *diag.StatusCode != 429 {
			t.Fatalf("top-level 429 = (%q, %+v)", code, diag)
		}

		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "backend failed",
			Data:    json.RawMessage(`{"error":{"http_status_code":503,"error_code":"UNAVAILABLE"}}`),
		})
		if code != "model_service_error" || diag.StatusCode == nil || *diag.StatusCode != 503 {
			t.Fatalf("nested 503 = (%q, %+v)", code, diag)
		}

		// Nested fields take precedence while missing fields fall back to top-level.
		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "mixed",
			Data:    json.RawMessage(`{"statusCode":403,"error":{"status":500,"reason":"PERMISSION_DENIED"}}`),
		})
		if code != "authentication_required" || diag.StatusCode == nil || *diag.StatusCode != 500 {
			t.Fatalf("mixed nested status = (%q, %+v)", code, diag)
		}

		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "mixed missing nested status",
			Data:    json.RawMessage(`{"statusCode":403,"error":{"reason":"PERMISSION_DENIED"}}`),
		})
		if code != "authentication_required" || diag.StatusCode == nil || *diag.StatusCode != 403 {
			t.Fatalf("mixed fallback status = (%q, %+v)", code, diag)
		}

		// Canonical Google/Gemini google.rpc.Status JSON error shapes.
		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "quota exceeded",
			Data:    json.RawMessage(`{"error":{"code":429,"message":"quota exceeded","status":"RESOURCE_EXHAUSTED"}}`),
		})
		if code != "rate_limited" || diag.StatusCode == nil || *diag.StatusCode != 429 {
			t.Fatalf("google rpc nested 429 = (%q, %+v)", code, diag)
		}

		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "service unavailable",
			Data:    json.RawMessage(`{"code":503,"status":"UNAVAILABLE"}`),
		})
		if code != "model_service_error" || diag.StatusCode == nil || *diag.StatusCode != 503 {
			t.Fatalf("google rpc top-level 503 = (%q, %+v)", code, diag)
		}

		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "resource exhausted",
			Data:    json.RawMessage(`{"error":{"code":8,"status":"RESOURCE_EXHAUSTED"}}`),
		})
		if code != "rate_limited" || diag.StatusCode != nil {
			t.Fatalf("google rpc grpc code 8 = (%q, %+v)", code, diag)
		}

		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "rate limited",
			Data:    json.RawMessage(`{"error":{"code":"rate_limit_exceeded"}}`),
		})
		if code != "rate_limited" || !diag.empty() {
			t.Fatalf("nested rate_limit_exceeded = (%q, %+v)", code, diag)
		}

		// Prose and malformed fields produce empty structured diagnostics.
		code, diag = acpErrorFailure(&acpError{
			Code:    -32603,
			Message: "HTTP 429 RESOURCE_EXHAUSTED",
			Data:    json.RawMessage(`{"message":"HTTP 503 UNAVAILABLE","status":"429","code":"bad code"}`),
		})
		if code != "" || !diag.empty() {
			t.Fatalf("prose = (%q, %+v), want empty", code, diag)
		}
	})

	t.Run("runtime_prompt_auth_error", func(t *testing.T) {
		h := newAgyHarness(t, "prompt-auth-error", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "authentication_required" {
			t.Fatalf("outcome=%+v", outcome)
		}
	})

	t.Run("runtime_prompt_top_level_429", func(t *testing.T) {
		h := newAgyHarness(t, "prompt-error-429", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" ||
			outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 429 {
			t.Fatalf("outcome=%+v diagnostics=%+v", outcome, outcome.Diagnostics)
		}
	})

	t.Run("runtime_prompt_nested_503", func(t *testing.T) {
		h := newAgyHarness(t, "prompt-error-nested-503", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" ||
			outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 503 {
			t.Fatalf("outcome=%+v diagnostics=%+v", outcome, outcome.Diagnostics)
		}
	})

	t.Run("runtime_prompt_prose_only_ignored", func(t *testing.T) {
		h := newAgyHarness(t, "prompt-error-prose", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "" ||
			outcome.Diagnostics.Code != "" || outcome.Diagnostics.StatusCode != nil {
			t.Fatalf("outcome=%+v diagnostics=%+v", outcome, outcome.Diagnostics)
		}
	})

	t.Run("runtime_prompt_429_preserves_structured_diagnostics_on_process_exit", func(t *testing.T) {
		h := newAgyHarness(t, "prompt-error-429-exit", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" ||
			outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 429 {
			t.Fatalf("outcome=%+v diagnostics=%+v", outcome, outcome.Diagnostics)
		}
		if outcome.Diagnostics.ExitCode != nil && *outcome.Diagnostics.ExitCode != 17 {
			t.Fatalf("unexpected merged exitCode=%d", *outcome.Diagnostics.ExitCode)
		}
	})

	t.Run("cancelled_turn_clears_concurrent_acp_error_diagnostics", func(t *testing.T) {
		runCtx, cancelRun := context.WithCancel(t.Context())
		defer cancelRun()

		stdinReader, stdinWriter, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = stdinReader.Close()
			_ = stdinWriter.Close()
		})

		conn := newACPConn(agyCancelOnWrite{
			cancel: cancelRun,
			err: &acpError{
				Code:    -32603,
				Message: "upstream unavailable",
				Data:    json.RawMessage(`{"status":503,"code":"UNAVAILABLE"}`),
			},
		}, nil, func() {})
		close(conn.closed)

		exited := make(chan struct{})
		close(exited)
		proc := &acpProcess{
			cmd:              &exec.Cmd{},
			stdin:            stdinWriter,
			conn:             conn,
			exited:           exited,
			sessionID:        "sess-cancelled",
			systemPromptHash: antigravityPromptHash(""),
		}
		turn := newAntigravityTurn(runCtx, cancelRun, Profile{}, RunSpec{Dir: t.TempDir()}, proc, true, false, releaseFence{}, nil)
		if err := proc.bind(turn); err != nil {
			t.Fatal(err)
		}

		turn.drive("hi", nil)
		outcome := <-turn.outcome
		if outcome.Status != statusAborted || outcome.FailureCode != "" || !outcome.Diagnostics.empty() {
			t.Fatalf("outcome=%+v diagnostics=%+v, want aborted with empty failure code and diagnostics", outcome, outcome.Diagnostics)
		}
	})
}

type agyCancelOnWrite struct {
	cancel context.CancelFunc
	err    error
}

func (w agyCancelOnWrite) Write(_ []byte) (int, error) {
	w.cancel()
	return 0, w.err
}

func TestAntigravityTokensCountPreservesUncachedWhenCacheDominates(t *testing.T) {
	t.Parallel()
	got := (antigravityTokens{
		InputTokens:       500,
		OutputTokens:      80,
		ThoughtTokens:     20,
		CachedReadTokens:  100000,
		CachedWriteTokens: 2500,
	}).count()
	want := TokenCount{
		Input:      500,
		Output:     100,
		CacheRead:  100000,
		CacheWrite: 2500,
		Reasoning:  20,
	}
	if got != want {
		t.Fatalf("count() = %+v, want %+v", got, want)
	}
}

func TestAntigravityReadOnlySweepPreToolUseHardDeniesMutationsAndUsesWildcardMatcher(t *testing.T) {
	workDir := t.TempDir()
	reviewer := &permission.Reviewer{
		Mode: permission.PolicyModeReadOnlySweep,
		Environment: permission.Environment{
			Workspace:  workDir,
			PolicyMode: permission.PolicyModeReadOnlySweep,
		},
	}

	turn := &antigravityTurn{
		profile: Profile{
			Env: map[string]string{
				permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
			},
		},
		spec: RunSpec{
			Dir:                workDir,
			PermissionReviewer: reviewer,
		},
		proc: &acpProcess{},
	}

	deniedCases := []struct {
		name string
		call *AntigravityHookToolCall
	}{
		{
			name: "missing_tool_call",
			call: nil,
		},
		{
			name: "write_to_file_unix_path",
			call: &AntigravityHookToolCall{
				Name: "write_to_file",
				Args: map[string]any{"TargetFile": filepath.Join(workDir, "pwn.txt"), "CodeContent": "mutated"},
			},
		},
		{
			name: "write_to_file_windows_path",
			call: &AntigravityHookToolCall{
				Name: "write_to_file",
				Args: map[string]any{"TargetFile": `C:\Users\alice\repo\main.go`, "CodeContent": "mutated"},
			},
		},
		{
			name: "edit_file_windows_path",
			call: &AntigravityHookToolCall{
				Name: "edit_file",
				Args: map[string]any{"path": `C:\Users\alice\repo\config.json`, "content": "{}"},
			},
		},
		{
			name: "replace_file_content",
			call: &AntigravityHookToolCall{
				Name: "replace_file_content",
				Args: map[string]any{"TargetFile": `C:\Users\alice\repo\README.md`},
			},
		},
		{
			name: "run_command_mutating_unix",
			call: &AntigravityHookToolCall{
				Name: "run_command",
				Args: map[string]any{"CommandLine": "rm -rf build"},
			},
		},
		{
			name: "run_command_mutating_windows_cmd",
			call: &AntigravityHookToolCall{
				Name: "run_command",
				Args: map[string]any{"CommandLine": `del C:\Users\alice\repo\README.md`},
			},
		},
		{
			name: "run_command_git_push",
			call: &AntigravityHookToolCall{
				Name: "run_command",
				Args: map[string]any{"CommandLine": "git push origin main"},
			},
		},
		{
			name: "run_command_shell_redirection",
			call: &AntigravityHookToolCall{
				Name: "run_command",
				Args: map[string]any{"CommandLine": "git status > out.txt"},
			},
		},
		{
			name: "run_command_external_cwd",
			call: &AntigravityHookToolCall{
				Name: "run_command",
				Args: map[string]any{"CommandLine": "git status", "Cwd": t.TempDir()},
			},
		},
		{
			name: "mcp_tool_blocked",
			call: &AntigravityHookToolCall{
				Name: "mcp__github__create_issue",
				Args: map[string]any{"title": "spam"},
			},
		},
		{
			name: "unknown_tool_blocked",
			call: &AntigravityHookToolCall{
				Name: "browser_subagent",
				Args: map[string]any{"Task": "click"},
			},
		},
		{
			name: "read_file_outside_workspace",
			call: &AntigravityHookToolCall{
				Name: "read_file",
				Args: map[string]any{"Path": `C:\Users\alice\repo\README.md`},
			},
		},
	}

	for _, tc := range deniedCases {
		t.Run("deny_"+tc.name, func(t *testing.T) {
			resp := turn.onHook(context.Background(), AntigravityHookRequest{
				HookEventName:  "PreToolUse",
				ConversationID: "sess-ro-1",
				ToolCall:       tc.call,
			})
			if resp.Decision != "deny" || !strings.HasPrefix(resp.Reason, permission.ReadOnlySweepBlockedPrefix) {
				t.Fatalf("%s: got %+v, want decision=deny with prefix %q", tc.name, resp, permission.ReadOnlySweepBlockedPrefix)
			}
		})
	}

	allowedCases := []struct {
		name string
		call *AntigravityHookToolCall
	}{
		{
			name: "read_file",
			call: &AntigravityHookToolCall{
				Name: "read_file",
				Args: map[string]any{"Path": filepath.Join(workDir, "README.md")},
			},
		},
		{
			name: "view_file",
			call: &AntigravityHookToolCall{
				Name: "view_file",
				Args: map[string]any{"AbsolutePath": filepath.Join(workDir, "README.md")},
			},
		},
		{
			name: "run_command_git_status",
			call: &AntigravityHookToolCall{
				Name: "run_command",
				Args: map[string]any{"CommandLine": "git status"},
			},
		},
		{
			name: "run_command_teamhub_suggest",
			call: &AntigravityHookToolCall{
				Name: "run_command",
				Args: map[string]any{"CommandLine": `teamhub agent suggest --title "CI failure" --summary "test" --rationale "broke" --category ci --priority high --dedupe-key "ci:main"`},
			},
		},
	}

	for _, tc := range allowedCases {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			resp := turn.onHook(context.Background(), AntigravityHookRequest{
				HookEventName:  "PreToolUse",
				ConversationID: "sess-ro-1",
				ToolCall:       tc.call,
			})
			if resp.Decision != "allow" {
				t.Fatalf("%s: got %+v, want decision=allow", tc.name, resp)
			}
		})
	}

	// Verify Start in PolicyModeReadOnlySweep launches with the wildcard-matcher hook endpoint.
	metaFile := filepath.Join(t.TempDir(), "ro-meta.json")
	h := newAgyHarness(t, "turn", map[string]string{
		agyFakeMetaEnv:           metaFile,
		permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
	})
	run, err := h.runtime.Start(t.Context(), "inspect", RunSpec{
		Dir:                h.dir,
		PermissionReviewer: reviewer,
	})
	if err != nil {
		t.Fatalf("read_only_sweep Start: %v", err)
	}
	if _, outcome := drainAgy(t, run); outcome.Status != statusCompleted {
		t.Fatalf("read_only_sweep outcome = %+v", outcome)
	}
	rawMeta, err := os.ReadFile(metaFile)
	if err != nil {
		t.Fatal(err)
	}
	var meta struct {
		AddDir string `json:"addDir"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatal(err)
	}
	roEP, err := AntigravityReadOnlySweepHookEndpoint()
	if err != nil {
		t.Fatal(err)
	}
	if meta.AddDir != roEP.Dir() {
		t.Fatalf("read_only_sweep AddDir = %q, want wildcard endpoint dir %q", meta.AddDir, roEP.Dir())
	}
}

func TestAntigravityModelIDValidationAndFriendlyErrors(t *testing.T) {
	t.Run("unknown_model_rejected_before_set_config_option", func(t *testing.T) {
		var logMu sync.Mutex
		var logBuf bytes.Buffer
		logger := slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))

		program, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		record := filepath.Join(t.TempDir(), "requests.jsonl")
		rt := newAntigravityRuntime(Profile{
			Program: program,
			Env:     withFakeGoRace(map[string]string{agyFakeEnv: "turn", agyFakeRecordEnv: record, "HOME": dir}),
			Logger:  logger,
		})
		run, err := rt.Start(t.Context(), "hello", RunSpec{Dir: dir, Model: "gemini-4-neon"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" || !outcome.ModelRejected || !outcome.ExitConfirmed {
			t.Fatalf("outcome=%+v, want failed model_not_offered with ModelRejected and ExitConfirmed", outcome)
		}
		if outcome.OfferedModelsCount == nil || *outcome.OfferedModelsCount != 2 {
			t.Fatalf("OfferedModelsCount=%v, want 2", outcome.OfferedModelsCount)
		}
		for _, field := range []string{outcome.PublicDetail, outcome.Error} {
			if strings.Contains(field, "ACP error") || strings.Contains(field, "-32602") {
				t.Fatalf("outcome leaked raw ACP protocol error: %q", field)
			}
			if !strings.Contains(field, "gemini-4-neon") || !strings.Contains(field, "gemini-pro, gemini-flash") {
				t.Fatalf("outcome missing requested or offered models: %q", field)
			}
		}
		h := agyHarness{record: record}
		requests := h.requests(t)
		if len(requests["session/set_config_option"]) != 0 || len(requests["session/prompt"]) != 0 {
			t.Fatalf("unknown model must fail before set_config_option/prompt, got requests=%v", requests)
		}
		logMu.Lock()
		gotLog := logBuf.String()
		logMu.Unlock()
		if !strings.Contains(gotLog, "antigravity.model.not_offered") ||
			!strings.Contains(gotLog, "requested_model=gemini-4-neon") ||
			!strings.Contains(gotLog, "offered_models_count=2") {
			t.Fatalf("expected structured model_not_offered log, got:\n%s", gotLog)
		}
	})

	t.Run("syntax_invalid_model_rejected_before_spawn", func(t *testing.T) {
		for _, bad := range []string{"--bad-flag", "gemini 4\nneon", "bad\tmodel"} {
			t.Run(bad, func(t *testing.T) {
				h := newAgyHarness(t, "turn", nil)
				run, err := h.runtime.Start(t.Context(), "hello", RunSpec{
					Dir:           h.dir,
					Model:         bad,
					OfferedModels: []string{"gemini-pro", "gemini-flash"},
				})
				if err != nil {
					t.Fatal(err)
				}
				_, outcome := drainAgy(t, run)
				if outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" || !outcome.ModelRejected || !outcome.ExitConfirmed {
					t.Fatalf("outcome=%+v", outcome)
				}
				if outcome.OfferedModelsCount == nil || *outcome.OfferedModelsCount != 2 {
					t.Fatalf("OfferedModelsCount=%v, want 2", outcome.OfferedModelsCount)
				}
				if strings.Contains(outcome.PublicDetail, "ACP error") || strings.Contains(outcome.PublicDetail, "-32602") {
					t.Fatalf("PublicDetail leaked raw ACP error: %q", outcome.PublicDetail)
				}
				if !strings.Contains(outcome.PublicDetail, "gemini-pro, gemini-flash") {
					t.Fatalf("PublicDetail missing offered models: %q", outcome.PublicDetail)
				}
				if _, statErr := os.Stat(h.record); !os.IsNotExist(statErr) {
					t.Fatalf("syntax-invalid model spawned agy process (record exists: %v)", statErr)
				}
			})
		}
	})

	t.Run("acp_32602_sanitized_when_server_omits_config_options", func(t *testing.T) {
		shortenForTest(t, &antigravityConfigOptionWait, 40*time.Millisecond)
		h := newAgyHarness(t, "turn", map[string]string{agyFakeNoDefaultsEnv: "1"})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{
			Dir:           h.dir,
			Model:         "unknown-model",
			OfferedModels: []string{"gemini-pro", "gemini-flash"},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" || outcome.ModelRejected || !outcome.ExitConfirmed {
			t.Fatalf("outcome=%+v, want failed model_service_error with ModelRejected=false and ExitConfirmed", outcome)
		}
		for _, field := range []string{outcome.PublicDetail, outcome.Error} {
			if strings.Contains(field, "ACP error") || strings.Contains(field, "-32602") {
				t.Fatalf("leaked raw ACP -32602: %q", field)
			}
			if strings.Contains(field, "Available models:") {
				t.Fatalf("empty live catalog must not fall back to cached OfferedModels: %q", field)
			}
		}
		if !strings.Contains(outcome.PublicDetail, "unknown-model") {
			t.Fatalf("PublicDetail missing requested model context: %q", outcome.PublicDetail)
		}
	})

	t.Run("dynamic_model_allowed_when_advertised_by_session", func(t *testing.T) {
		h := newAgyHarness(t, "turn", map[string]string{agyFakeExtraModelsEnv: "gemini-3.5-pro-preview"})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, Model: "gemini-3.5-pro-preview"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted {
			t.Fatalf("dynamic model outcome=%+v, want completed", outcome)
		}
	})

	t.Run("custom_alias_allowed_when_session_omits_catalog", func(t *testing.T) {
		h := newAgyHarness(t, "turn", map[string]string{agyFakeNoDefaultsEnv: "1"})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, Model: "custom:my-alias@v2"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted {
			t.Fatalf("custom alias outcome=%+v, want completed", outcome)
		}
		var selected []string
		for _, frame := range h.requests(t)["session/set_config_option"] {
			params := frame["params"].(map[string]any)
			selected = append(selected, params["configId"].(string)+"="+params["value"].(string))
		}
		if !reflect.DeepEqual(selected, []string{"model=custom:my-alias@v2"}) {
			t.Fatalf("selected=%v, want [model=custom:my-alias@v2]", selected)
		}
	})

	t.Run("thinking_level_32602_sanitized_without_rejecting_model", func(t *testing.T) {
		h := newAgyHarness(t, "turn", map[string]string{agyFakeFailModelEnv: "ultra"})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, Model: "gemini-pro", Effort: "ultra"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" || outcome.ModelRejected {
			t.Fatalf("thinking level outcome=%+v, want failed model_not_offered with ModelRejected=false", outcome)
		}
		for _, field := range []string{outcome.PublicDetail, outcome.Error} {
			if strings.Contains(field, "ACP error") || strings.Contains(field, "-32602") {
				t.Fatalf("thinking level leaked raw ACP -32602: %q", field)
			}
		}
		if !strings.Contains(outcome.PublicDetail, "thinking level") || !strings.Contains(outcome.PublicDetail, "ultra") {
			t.Fatalf("PublicDetail=%q", outcome.PublicDetail)
		}
	})

	t.Run("non_model_acp_errors_not_misclassified", func(t *testing.T) {
		authCode, _ := acpOptionFailureDiagnostics(&acpError{Code: acpAuthRequired, Message: "Authentication required"})
		if authCode != "authentication_required" {
			t.Fatalf("authCode=%q, want authentication_required", authCode)
		}
		rateCode, rateDiag := acpOptionFailureDiagnostics(&acpError{
			Code:    -32603,
			Message: "Quota exceeded",
			Data:    json.RawMessage(`{"status":429,"code":"RESOURCE_EXHAUSTED"}`),
		})
		if rateCode != "rate_limited" || rateDiag.StatusCode == nil || *rateDiag.StatusCode != 429 {
			t.Fatalf("rateCode=%q diag=%+v, want rate_limited 429", rateCode, rateDiag)
		}
		svcCode, svcDiag := acpOptionFailureDiagnostics(&acpError{
			Code:    -32603,
			Message: "Upstream unavailable",
			Data:    json.RawMessage(`{"status":503,"code":"UNAVAILABLE"}`),
		})
		if svcCode != "model_service_error" || svcDiag.StatusCode == nil || *svcDiag.StatusCode != 503 {
			t.Fatalf("svcCode=%q diag=%+v, want model_service_error 503", svcCode, svcDiag)
		}
		permMsg := acpPublicErrorMessage("fallback", &acpError{Code: -32603, Message: "operation not permitted"})
		if permMsg != "Antigravity could not access its local runtime files" {
			t.Fatalf("permMsg=%q", permMsg)
		}
		unknownModelMsg := acpPublicErrorMessage("fallback", &acpError{Code: acpInvalidParams, Message: "Unknown model ID: gemini-4-neon"})
		if strings.Contains(unknownModelMsg, "-32602") || strings.Contains(unknownModelMsg, "ACP error") {
			t.Fatalf("unknownModelMsg leaked raw code: %q", unknownModelMsg)
		}
	})
}

const agySelfHealCancelFakeEnv = "LINGER_FAKE_AGY_SELF_HEAL_CANCEL"

func init() {
	if os.Getenv(agySelfHealCancelFakeEnv) == "1" {
		os.Exit(agySelfHealCancelFakeMain())
	}
}

func agySelfHealCancelFakeMain() int {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64<<10), 4<<20)
	out := bufio.NewWriter(os.Stdout)
	writeFrame := func(frame any) {
		raw, _ := json.Marshal(frame)
		_, _ = out.Write(raw)
		_ = out.WriteByte('\n')
		_ = out.Flush()
	}
	for in.Scan() {
		var msg struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(in.Bytes(), &msg) != nil {
			continue
		}
		switch msg.Method {
		case "initialize":
			writeFrame(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"loadSession": true,
						"sessionCapabilities": map[string]any{
							"resume": map[string]any{},
							"list":   map[string]any{},
						},
					},
				},
			})
		case "session/resume":
			writeFrame(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"error": map[string]any{
					"code":    -32603,
					"message": "Failed to read session stale-pruned-session-01; retry, or load it with session/load",
				},
			})
		case "session/load":
			writeFrame(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"error": map[string]any{
					"code":    -32603,
					"message": "session could not be loaded",
				},
			})
		case "session/new":
			writeFrame(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  agyFakeSession("healed-cancel-session-99"),
			})
		case "session/prompt":
			writeFrame(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "healed-cancel-session-99",
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "working on replacement session"},
					},
				},
			})
			// Hold the turn open until session/cancel or stdin close (simulating scheduler_yield).
			for in.Scan() {
				var cancelMsg struct {
					Method string `json:"method"`
				}
				if json.Unmarshal(in.Bytes(), &cancelMsg) == nil && cancelMsg.Method == "session/cancel" {
					writeFrame(map[string]any{
						"jsonrpc": "2.0",
						"id":      msg.ID,
						"result":  map[string]any{"stopReason": "cancelled"},
					})
					return 0
				}
			}
			return 0
		}
	}
	return 0
}

func TestAntigravityDroppedStaleSessionPersistsNewIDOnSchedulerYieldCancel(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	var logBuf bytes.Buffer
	var logMu sync.Mutex
	logger := slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))
	rt := newAntigravityRuntime(Profile{
		Program: program,
		Env: withFakeGoRace(map[string]string{
			agySelfHealCancelFakeEnv: "1",
			"HOME":                   dir,
		}),
		Logger: logger,
	})

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	run, err := rt.Start(ctx, "continue workitem", RunSpec{
		Dir:               dir,
		ResumeID:          "stale-pruned-session-01",
		ResumeRequired:    true,
		ExposeTurnStarted: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	var starts []Event
	sawText := false
	deadline := time.After(10 * time.Second)
	for !sawText {
		select {
		case ev, ok := <-run.Events:
			if !ok {
				t.Fatal("events closed before text arrived")
			}
			if ev.Kind == EventStatus && ev.TurnID != "" {
				starts = append(starts, ev)
			}
			if ev.Kind == EventText && strings.Contains(ev.Body, "working on replacement session") {
				sawText = true
			}
		case <-deadline:
			t.Fatal("timed out waiting for replacement session run.started and text")
		}
	}

	// Simulate scheduler_yield cancelling the turn after native work started.
	cancel()
	for ev := range run.Events {
		if ev.Kind == EventStatus && ev.TurnID != "" {
			starts = append(starts, ev)
		}
	}
	outcome := <-run.Outcome

	if len(starts) != 1 || starts[0].SessionID != "healed-cancel-session-99" {
		t.Fatalf("run.started events = %+v, want single start carrying healed-cancel-session-99", starts)
	}
	if outcome.Status != statusAborted || outcome.SessionID != "healed-cancel-session-99" || !outcome.ExitConfirmed {
		t.Fatalf("outcome = %+v, want aborted with healed-cancel-session-99 and ExitConfirmed=true", outcome)
	}
	logMu.Lock()
	gotLog := logBuf.String()
	logMu.Unlock()
	if !strings.Contains(gotLog, "antigravity.session.dropped_stale_created_new") ||
		!strings.Contains(gotLog, "stale_session_id=stale-pruned-session-01") ||
		!strings.Contains(gotLog, "new_session_id=healed-cancel-session-99") {
		t.Fatalf("expected structured dropped_stale_created_new log, got:\n%s", gotLog)
	}
}

func TestAntigravityDetectsMidTurnInlineExecutorErrors(t *testing.T) {
	t.Run("midturn_quota_429_after_tool_call_fails_with_rate_limited", func(t *testing.T) {
		h := newAgyHarness(t, "midturn-quota-429", nil)
		runtimeHome := t.TempDir()
		run, err := h.runtime.Start(t.Context(), "dispatch wave 49", RunSpec{
			Dir:         h.dir,
			RuntimeHome: runtimeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" {
			t.Fatalf("outcome = %+v, want status=failed failureCode=rate_limited", outcome)
		}
		if outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 429 || outcome.Diagnostics.Code != "RESOURCE_EXHAUSTED" {
			t.Fatalf("diagnostics = %+v, want status=429 code=RESOURCE_EXHAUSTED", outcome.Diagnostics)
		}
		if outcome.Output != "" {
			t.Fatalf("output = %q, want empty on failed turn", outcome.Output)
		}
		wantErr := "\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 33m27s."
		if outcome.Error != wantErr || outcome.PublicDetail != wantErr {
			t.Fatalf("error=%q publicDetail=%q, want %q", outcome.Error, outcome.PublicDetail, wantErr)
		}
	})

	t.Run("midturn_quota_429_appended_after_text_fails_with_clean_warning", func(t *testing.T) {
		h := newAgyHarness(t, "midturn-quota-429-after-text", nil)
		runtimeHome := t.TempDir()
		run, err := h.runtime.Start(t.Context(), "check pr", RunSpec{
			Dir:         h.dir,
			RuntimeHome: runtimeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" {
			t.Fatalf("outcome = %+v, want status=failed failureCode=rate_limited", outcome)
		}
		wantErr := "\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 122h46m56s."
		if outcome.Error != wantErr || outcome.Output != "" {
			t.Fatalf("error=%q output=%q, want error=%q output=\"\"", outcome.Error, outcome.Output, wantErr)
		}
	})

	t.Run("midturn_network_error_fails_turn", func(t *testing.T) {
		h := newAgyHarness(t, "midturn-network-error", nil)
		runtimeHome := t.TempDir()
		run, err := h.runtime.Start(t.Context(), "run task", RunSpec{
			Dir:         h.dir,
			RuntimeHome: runtimeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.Output != "" {
			t.Fatalf("outcome = %+v, want status=failed with empty output", outcome)
		}
		wantErr := "\u26a0 There was a network issue connecting to the server, please try again."
		if outcome.Error != wantErr {
			t.Fatalf("error = %q, want %q", outcome.Error, wantErr)
		}
	})

	t.Run("midturn_unavailable_503_fails_with_model_service_error", func(t *testing.T) {
		h := newAgyHarness(t, "midturn-unavailable-503", nil)
		runtimeHome := t.TempDir()
		run, err := h.runtime.Start(t.Context(), "run task", RunSpec{
			Dir:         h.dir,
			RuntimeHome: runtimeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" {
			t.Fatalf("outcome = %+v, want status=failed failureCode=model_service_error", outcome)
		}
		if outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 503 {
			t.Fatalf("diagnostics = %+v, want status=503", outcome.Diagnostics)
		}
	})

	t.Run("midturn_structured_inline_error_without_log_file_fails", func(t *testing.T) {
		h := newAgyHarness(t, "midturn-structured-inline-no-log", nil)
		run, err := h.runtime.Start(t.Context(), "run task", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" {
			t.Fatalf("outcome = %+v, want status=failed failureCode=model_service_error", outcome)
		}
		if outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 503 {
			t.Fatalf("diagnostics = %+v, want status=503", outcome.Diagnostics)
		}
	})

	t.Run("normal_prose_with_warning_emoji_stays_completed", func(t *testing.T) {
		h := newAgyHarness(t, "midturn-warning-prose-ok", nil)
		runtimeHome := t.TempDir()
		// Seed a stale executor error from an earlier turn before this turn starts;
		// the offset tracking must ignore prior log lines.
		acpLog := localworkspace.AntigravityACPLogPath(runtimeHome)
		if err := os.WriteFile(acpLog, []byte("E1209 18:00:00.000000 1 errorreport.go:282] agent executor error: old turn 429: RESOURCE_EXHAUSTED (code 429)\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		run, err := h.runtime.Start(t.Context(), "review pr", RunSpec{
			Dir:         h.dir,
			RuntimeHome: runtimeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted {
			t.Fatalf("outcome = %+v, want completed for normal warning prose", outcome)
		}
		if !strings.Contains(outcome.Output, "verify PR #731") {
			t.Fatalf("output = %q, want normal reply preserved", outcome.Output)
		}
	})

	t.Run("resident_reuse_turn1_succeeds_then_turn2_midturn_429_fails_and_retires_resident", func(t *testing.T) {
		h := newAgyResidentHarness(t, "resident-ok-then-midturn-429", nil)
		runtimeHome := t.TempDir()

		run1, err := h.runtime().Start(t.Context(), "turn one", RunSpec{
			Dir:         h.dir,
			RuntimeHome: runtimeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out1 := drainAgy(t, run1)
		if out1.Status != statusCompleted || out1.SessionID == "" {
			t.Fatalf("turn 1 outcome = %+v, want completed with session ID", out1)
		}
		if !ContextHasParkedResident(h.profile.ContextKey) {
			t.Fatal("expected resident parked after clean turn 1")
		}

		run2, err := h.runtime().Start(t.Context(), "turn two", RunSpec{
			Dir:         h.dir,
			RuntimeHome: runtimeHome,
			ResumeID:    out1.SessionID,
		})
		if err != nil {
			t.Fatal(err)
		}
		_, out2 := drainAgy(t, run2)
		if out2.Status != statusFailed || out2.FailureCode != "rate_limited" {
			t.Fatalf("turn 2 outcome = %+v, want failed rate_limited", out2)
		}
		if out2.SessionID != out1.SessionID {
			t.Fatalf("turn 2 sessionID = %q, want %q preserved", out2.SessionID, out1.SessionID)
		}
		if ContextHasParkedResident(h.profile.ContextKey) {
			t.Fatal("errored resident must not remain parked after mid-turn 429 failure")
		}
	})
}

func TestAntigravityRespondingUsesOnlyVisibleSessionChunks(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	turn := newAntigravityTurn(ctx, cancel, Profile{}, RunSpec{}, &acpProcess{}, false, false, releaseFence{}, nil)
	turn.prompting, turn.sessionID = true, "session"
	for _, frame := range []string{
		`{"sessionId":"child","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"private"}}}`,
		`{"sessionId":"session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"private","annotations":{"audience":["assistant"]}}}}`,
		`{"sessionId":"session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"visible"}}}`,
	} {
		turn.update(json.RawMessage(frame), time.Now())
	}
	if len(turn.events) != 1 || turn.output.String() != "visible" {
		t.Fatal(len(turn.events), turn.output.String())
	}
	if got := <-turn.events; got.Kind != EventText || !got.StreamingText || got.Body != "visible" {
		t.Fatal(got)
	}
}

type agyWriteFunc func([]byte) (int, error)

func (f agyWriteFunc) Write(p []byte) (int, error) { return f(p) }

func TestAntigravityPromptQueuePreservesErrorBeforeCloseAndWireOrder(t *testing.T) {
	t.Run("429_delivered_immediately_before_conn_closed", func(t *testing.T) {
		dir := t.TempDir()
		for i := range 20 {
			runCtx, cancelRun := context.WithCancel(t.Context())
			stdinReader, stdinWriter, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}

			var conn *acpConn
			conn = newACPConn(agyWriteFunc(func(p []byte) (int, error) {
				var req struct {
					ID     json.RawMessage `json:"id"`
					Method string          `json:"method"`
				}
				if err := json.Unmarshal(p, &req); err != nil {
					return 0, err
				}
				if req.Method == "session/prompt" {
					// Deliver the 429 JSON-RPC error and hit EOF synchronously
					// so both the prompt queue and conn.closed are ready before
					// exchange enters its loop.
					frame := `{"jsonrpc":"2.0","id":` + string(req.ID) + `,"error":{"code":-32603,"message":"rate limited","data":{"status":429,"code":"RESOURCE_EXHAUSTED"}}}` + "\n"
					conn.serve(strings.NewReader(frame))
				}
				return len(p), nil
			}), nil, func() {})

			exited := make(chan struct{})
			close(exited)
			proc := &acpProcess{
				cmd:              &exec.Cmd{},
				stdin:            stdinWriter,
				conn:             conn,
				exited:           exited,
				sessionID:        "sess-429-race",
				systemPromptHash: antigravityPromptHash(""),
			}
			turn := newAntigravityTurn(runCtx, cancelRun, Profile{}, RunSpec{Dir: dir}, proc, true, false, releaseFence{}, nil)
			if err := proc.bind(turn); err != nil {
				t.Fatal(err)
			}

			turn.drive("hi", nil)
			outcome := <-turn.outcome
			_ = stdinReader.Close()
			_ = stdinWriter.Close()
			cancelRun()

			if outcome.Status != statusFailed || outcome.FailureCode != "rate_limited" ||
				outcome.Diagnostics.StatusCode == nil || *outcome.Diagnostics.StatusCode != 429 {
				t.Fatalf("iter %d: outcome=%+v diagnostics=%+v, want rate_limited 429", i, outcome, outcome.Diagnostics)
			}
		}
	})

	t.Run("gen1_and_gen2_replies_aggregate_in_wire_order", func(t *testing.T) {
		dir := t.TempDir()
		for i := range 20 {
			runCtx, cancelRun := context.WithCancel(t.Context())
			stdinReader, stdinWriter, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}

			var conn *acpConn
			var turn *antigravityTurn
			var gen1ID json.RawMessage
			stdoutR, stdoutW := io.Pipe()
			serveDone := make(chan struct{})
			conn = newACPConn(agyWriteFunc(func(p []byte) (int, error) {
				var req struct {
					ID     json.RawMessage `json:"id"`
					Method string          `json:"method"`
				}
				if err := json.Unmarshal(p, &req); err != nil {
					return 0, err
				}
				if req.Method != "session/prompt" {
					return len(p), nil
				}
				if len(gen1ID) == 0 {
					gen1ID = append([]byte(nil), req.ID...)
					// Queue a steer and wake exchange before gen=1 replies so
					// gen=2 is launched while gen=1 is still pending.
					turn.mu.Lock()
					turn.steers = append(turn.steers, &antigravitySteer{text: "follow up", done: make(chan error, 1)})
					turn.mu.Unlock()
					turn.triggerWake()
					return len(p), nil
				}
				// Write gen=1 then gen=2 replies back-to-back in wire order
				// followed immediately by EOF.
				go func(id1, id2 json.RawMessage) {
					_, _ = io.WriteString(stdoutW,
						`{"jsonrpc":"2.0","id":`+string(id1)+`,"result":{"stopReason":"end_turn","usage":{"inputTokens":10,"outputTokens":2}}}`+"\n"+
							`{"jsonrpc":"2.0","id":`+string(id2)+`,"result":{"stopReason":"end_turn","usage":{"inputTokens":20,"outputTokens":5}}}`+"\n",
					)
					_ = stdoutW.Close()
				}(gen1ID, append([]byte(nil), req.ID...))
				return len(p), nil
			}), nil, func() {})
			go func() {
				defer close(serveDone)
				conn.serve(stdoutR)
			}()

			exited := make(chan struct{})
			close(exited)
			proc := &acpProcess{
				cmd:              &exec.Cmd{},
				stdin:            stdinWriter,
				conn:             conn,
				exited:           exited,
				sessionID:        "sess-order-race",
				systemPromptHash: antigravityPromptHash(""),
			}
			turn = newAntigravityTurn(runCtx, cancelRun, Profile{}, RunSpec{Dir: dir}, proc, true, false, releaseFence{}, nil)
			if err := proc.bind(turn); err != nil {
				t.Fatal(err)
			}

			turn.drive("first", nil)
			outcome := <-turn.outcome
			<-serveDone
			_ = stdoutR.Close()
			_ = stdinReader.Close()
			_ = stdinWriter.Close()
			cancelRun()

			if outcome.Status != statusCompleted {
				t.Fatalf("iter %d: outcome=%+v, want completed", i, outcome)
			}
			if usage := outcome.Usage[antigravityDefaultModel]; usage.Input != 30 || usage.Output != 7 {
				t.Fatalf("iter %d: aggregated usage=%+v, want input=30 output=7", i, usage)
			}
			conn.mu.Lock()
			leaked := len(conn.pending)
			conn.mu.Unlock()
			if leaked != 0 {
				t.Fatalf("iter %d: conn.pending leaked %d entries", i, leaked)
			}
		}
	})

	t.Run("steer_cancel_after_claim_preserves_resolution_when_turn_done", func(t *testing.T) {
		t.Cleanup(func() { antigravityOnSteerQueued = nil })
		for i := range 100 {
			runCtx, cancelRun := context.WithCancel(t.Context())
			turn := newAntigravityTurn(runCtx, cancelRun, Profile{}, RunSpec{}, &acpProcess{}, false, false, releaseFence{}, nil)
			steerCtx, cancelSteer := context.WithCancel(t.Context())

			queued := make(chan struct{}, 1)
			release := make(chan struct{})
			antigravityOnSteerQueued = func() {
				queued <- struct{}{}
				<-release
			}
			resultCh := make(chan struct {
				ack SteerAck
				err error
			}, 1)
			go func() {
				ack, err := turn.steer(steerCtx, SteerRequest{ExpectedTurnID: turn.turnID, Input: "hi"})
				resultCh <- struct {
					ack SteerAck
					err error
				}{ack: ack, err: err}
			}()
			<-queued

			// Hold turn.steer before its select until claim, resolution,
			// turn.done, and steerCtx cancellation are all complete so every
			// select case is simultaneously ready.
			turn.mu.Lock()
			steers := turn.takeSteersLocked()
			turn.mu.Unlock()
			for _, s := range steers {
				s.resolve(nil)
			}
			close(turn.done)
			cancelSteer()
			close(release)

			res := <-resultCh
			cancelRun()
			if res.err != nil || res.ack.TurnID != turn.turnID {
				t.Fatalf("iter %d: steer ack=%+v err=%v, want turnID=%q nil err", i, res.ack, res.err, turn.turnID)
			}
		}
	})
}

func TestAntigravityFirstTurnSkipsRedundantModelAndEffortConfigOptions(t *testing.T) {
	t.Parallel()
	t.Run("same_default_model_skips_model_and_applies_non_default_effort", func(t *testing.T) {
		h := newAgyHarness(t, "turn", nil)
		// Fake defaults are model=gemini-pro, thought_level=low.
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{
			Dir:    h.dir,
			Model:  "gemini-pro",
			Effort: "high",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, run); out.Status != statusCompleted {
			t.Fatalf("outcome=%+v", out)
		}
		var options []string
		for _, frame := range h.requests(t)["session/set_config_option"] {
			params := frame["params"].(map[string]any)
			options = append(options, params["configId"].(string)+"="+params["value"].(string))
		}
		if !reflect.DeepEqual(options, []string{"thought_level=high"}) {
			t.Fatalf("options=%v, want [thought_level=high]", options)
		}
	})

	t.Run("same_default_model_and_same_default_effort_skips_both", func(t *testing.T) {
		h := newAgyHarness(t, "turn", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{
			Dir:    h.dir,
			Model:  "gemini-pro",
			Effort: "low",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, run); out.Status != statusCompleted {
			t.Fatalf("outcome=%+v", out)
		}
		if got := len(h.requests(t)["session/set_config_option"]); got != 0 {
			t.Fatalf("set_config_option count=%d, want 0", got)
		}
	})

	t.Run("non_default_model_sends_both_model_and_effort", func(t *testing.T) {
		h := newAgyHarness(t, "turn", nil)
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{
			Dir:    h.dir,
			Model:  "gemini-flash",
			Effort: "medium",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, out := drainAgy(t, run); out.Status != statusCompleted {
			t.Fatalf("outcome=%+v", out)
		}
		var options []string
		for _, frame := range h.requests(t)["session/set_config_option"] {
			params := frame["params"].(map[string]any)
			options = append(options, params["configId"].(string)+"="+params["value"].(string))
		}
		if !reflect.DeepEqual(options, []string{"model=gemini-flash", "thought_level=medium"}) {
			t.Fatalf("options=%v, want [model=gemini-flash thought_level=medium]", options)
		}
	})
}

func TestAntigravityFullyIdleStopSkipsWaitForDroppedToolUpdate(t *testing.T) {
	t.Parallel()
	h := newAgyHarness(t, "stop-fully-idle-open-tool", map[string]string{agyFakeSessionIDEnv: "sess-fully-idle-open"})
	run, err := h.runtime.Start(t.Context(), "run quick command", RunSpec{Dir: h.dir})
	if err != nil {
		t.Fatal(err)
	}
	events, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted || outcome.Output != "Finished despite dropped tool update." {
		t.Fatalf("outcome=%+v", outcome)
	}
	for _, ev := range events {
		if ev.Kind == EventBackgroundWaiting {
			t.Fatalf("unexpected EventBackgroundWaiting when Stop reported fullyIdle=true: %+v", ev)
		}
	}
}

func TestAntigravityDaemonToolsDoNotHoldBackgroundWait(t *testing.T) {
	t.Run("end_turn_with_daemon_tool_completes_immediately", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "end-turn-daemon-tool-only", map[string]string{agyFakeSessionIDEnv: "sess-daemon-end-turn"})
		run, err := h.runtime.Start(t.Context(), "start dev server", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		events, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.Output != "Dev server started." || outcome.Parked {
			t.Fatalf("outcome=%+v", outcome)
		}
		for _, ev := range events {
			if ev.Kind == EventBackgroundWaiting {
				t.Fatalf("unexpected EventBackgroundWaiting for daemon tool: %+v", ev)
			}
		}
	})

	t.Run("stop_hook_with_daemon_tool_honors_reply_guard_then_settles", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "stop-daemon-tool-only", map[string]string{agyFakeSessionIDEnv: "sess-daemon-stop"})
		var mu sync.Mutex
		var calls []StopHookRequest
		run, err := h.runtime.Start(t.Context(), "start dev server", RunSpec{
			Dir: h.dir,
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				mu.Lock()
				calls = append(calls, req)
				n := len(calls)
				mu.Unlock()
				if n == 1 {
					return StopHookDecision{Action: "block", Reason: "Send your Room reply first."}
				}
				return StopHookDecision{Action: "allow", ReplyConfirmed: true}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		events, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.Parked {
			t.Fatalf("outcome=%+v", outcome)
		}
		if !strings.Contains(outcome.Output, "Reply delivered.") {
			t.Fatalf("output=%q, want post-block reply text", outcome.Output)
		}
		if usage := outcome.Usage[antigravityDefaultModel]; usage.Input != 12 || usage.Output != 5 {
			t.Fatalf("usage=%+v, want input=12 output=5 preserved on cancel", usage)
		}
		for _, ev := range events {
			if ev.Kind == EventBackgroundWaiting {
				t.Fatalf("unexpected EventBackgroundWaiting for daemon-only tools: %+v", ev)
			}
		}
		mu.Lock()
		defer mu.Unlock()
		if len(calls) != 2 || calls[0].BackgroundWait || calls[1].BackgroundWait {
			t.Fatalf("calls=%+v, want 2 normal stop hook evaluations", calls)
		}
	})
}

func TestAntigravityShellBackgroundSettlesEarlyWhenReplyConfirmed(t *testing.T) {
	t.Run("stop_hook_path_cancels_and_preserves_usage", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "stop-shell-bg-cancel-usage", map[string]string{agyFakeSessionIDEnv: "sess-shell-settle-usage"})
		var mu sync.Mutex
		var calls []StopHookRequest
		run, err := h.runtime.Start(t.Context(), "do work", RunSpec{
			Dir: h.dir,
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				mu.Lock()
				calls = append(calls, req)
				mu.Unlock()
				return StopHookDecision{Action: "allow", ReplyConfirmed: true}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		events, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.Output != "Sent final reply." || outcome.Parked {
			t.Fatalf("outcome=%+v", outcome)
		}
		if usage := outcome.Usage[antigravityDefaultModel]; usage.Input != 12 || usage.Output != 5 {
			t.Fatalf("usage=%+v, want input=12 output=5", usage)
		}
		for _, ev := range events {
			if ev.Kind == EventBackgroundWaiting {
				t.Fatalf("unexpected EventBackgroundWaiting after confirmed reply: %+v", ev)
			}
		}
		if len(h.requests(t)["session/cancel"]) != 1 {
			t.Fatalf("expected session/cancel when settling open prompt, requests=%v", h.requests(t))
		}
		mu.Lock()
		defer mu.Unlock()
		if len(calls) != 1 || !calls[0].BackgroundWait {
			t.Fatalf("calls=%+v, want 1 BackgroundWait probe", calls)
		}
	})

	t.Run("stop_hook_path_completes_when_cancel_reply_hangs", func(t *testing.T) {
		prevGrace := acpSettleCancelWait
		acpSettleCancelWait = 120 * time.Millisecond
		t.Cleanup(func() { acpSettleCancelWait = prevGrace })

		h := newAgyHarness(t, "stop-shell-bg-cancel-hang", map[string]string{agyFakeSessionIDEnv: "sess-shell-settle-hang"})
		run, err := h.runtime.Start(t.Context(), "do work", RunSpec{
			Dir: h.dir,
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				if req.BackgroundWait {
					return StopHookDecision{Action: "allow", ReplyConfirmed: true}
				}
				return StopHookDecision{Action: "allow"}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.Output != "Sent final reply." || outcome.Parked {
			t.Fatalf("outcome=%+v", outcome)
		}
	})

	t.Run("end_turn_path_settles_immediately_when_reply_confirmed", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "background-stuck", map[string]string{agyFakeSessionIDEnv: "sess-end-turn-settle"})
		var mu sync.Mutex
		var calls []StopHookRequest
		run, err := h.runtime.Start(t.Context(), "do work", RunSpec{
			Dir: h.dir,
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				mu.Lock()
				calls = append(calls, req)
				mu.Unlock()
				return StopHookDecision{Action: "allow", ReplyConfirmed: true}
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		events, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.Output != "Running in the background." || outcome.Parked {
			t.Fatalf("outcome=%+v", outcome)
		}
		for _, ev := range events {
			if ev.Kind == EventBackgroundWaiting {
				t.Fatalf("unexpected EventBackgroundWaiting on end_turn with confirmed reply: %+v", ev)
			}
		}
		mu.Lock()
		defer mu.Unlock()
		if len(calls) != 1 || !calls[0].BackgroundWait {
			t.Fatalf("calls=%+v, want 1 BackgroundWait probe", calls)
		}
	})
}

func TestAntigravityBackgroundWaitProtections(t *testing.T) {
	// 1. Unreplied / --continuing / legacy node-services (ReplyConfirmed=false)
	// and AlterEgo Tasks (StopHook=nil) MUST stay in waiting_background and wake cleanly.
	for _, tc := range []struct {
		name     string
		stopHook StopHookFunc
		wantHook bool
	}{
		{
			name: "unconfirmed_or_legacy_node_services",
			stopHook: func(_ context.Context, _ StopHookRequest) StopHookDecision {
				return StopHookDecision{Action: "allow", ReplyConfirmed: false}
			},
			wantHook: true,
		},
		{
			name:     "alter_ego_task_without_stop_hook",
			stopHook: nil,
			wantHook: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := newAgyHarness(t, "stop-shell-bg-cancel-usage", map[string]string{agyFakeSessionIDEnv: "sess-protect-" + tc.name})
			var probed int
			var wrapped StopHookFunc
			if tc.stopHook != nil {
				wrapped = func(ctx context.Context, req StopHookRequest) StopHookDecision {
					if req.BackgroundWait {
						probed++
					}
					return tc.stopHook(ctx, req)
				}
			}
			run, err := h.runtime.Start(t.Context(), "run long build", RunSpec{
				Dir:               h.dir,
				ExposeTurnStarted: true,
				StopHook:          wrapped,
			})
			if err != nil {
				t.Fatal(err)
			}
			var turnID string
			var sawWaiting bool
			woken := make(chan error, 1)
			timeout := time.After(15 * time.Second)
		drain:
			for {
				select {
				case ev, ok := <-run.Events:
					if !ok {
						break drain
					}
					if ev.Kind == EventStatus && ev.TurnID != "" {
						turnID = ev.TurnID
					}
					if ev.Kind == EventBackgroundWaiting {
						sawWaiting = true
						go func() {
							_, steerErr := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: turnID, Input: "status?"})
							woken <- steerErr
						}()
					}
				case <-timeout:
					t.Fatal("timed out waiting for protected background wait")
				}
			}
			outcome := <-run.Outcome
			if err := <-woken; err != nil {
				t.Fatalf("wake steer err=%v", err)
			}
			if !sawWaiting || outcome.Status != statusCompleted || !strings.Contains(outcome.Output, "Woken:status?") {
				t.Fatalf("sawWaiting=%v outcome=%+v", sawWaiting, outcome)
			}
			if tc.wantHook && probed != 1 {
				t.Fatalf("probed=%d, want 1", probed)
			}
		})
	}

	// 2. Non-shell background primitives (invoke_subagent, run_workflow, schedule,
	// or mixed shell + subagent) MUST NEVER settle early even when ReplyConfirmed=true.
	for _, tc := range []struct {
		name string
		mode string
	}{
		{"invoke_subagent", "stop-subagent-bg"},
		{"run_workflow", "stop-workflow-bg"},
		{"schedule", "waiting-background-v2"},
		{"mixed_shell_and_subagent", "stop-mixed-bg"},
	} {
		t.Run("non_shell_"+tc.name, func(t *testing.T) {
			t.Parallel()
			h := newAgyHarness(t, tc.mode, map[string]string{agyFakeSessionIDEnv: "sess-nonshell-" + tc.name})
			var bgProbes int
			run, err := h.runtime.Start(t.Context(), "delegate work", RunSpec{
				Dir:               h.dir,
				ExposeTurnStarted: true,
				StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
					if req.BackgroundWait {
						bgProbes++
					}
					return StopHookDecision{Action: "allow", ReplyConfirmed: true}
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			var turnID string
			var sawWaiting bool
			woken := make(chan error, 1)
			timeout := time.After(15 * time.Second)
		drain:
			for {
				select {
				case ev, ok := <-run.Events:
					if !ok {
						break drain
					}
					if ev.Kind == EventStatus && ev.TurnID != "" {
						turnID = ev.TurnID
					}
					if ev.Kind == EventBackgroundWaiting {
						sawWaiting = true
						go func() {
							_, steerErr := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: turnID, Input: "ping"})
							woken <- steerErr
						}()
					}
				case <-timeout:
					t.Fatal("timed out waiting for non-shell background tool")
				}
			}
			outcome := <-run.Outcome
			if err := <-woken; err != nil {
				t.Fatalf("wake steer err=%v", err)
			}
			if !sawWaiting || bgProbes != 0 || outcome.Status != statusCompleted || !strings.Contains(outcome.Output, "Woken:ping") {
				t.Fatalf("sawWaiting=%v bgProbes=%d outcome=%+v", sawWaiting, bgProbes, outcome)
			}
		})
	}

	// 3. A pending steer arriving while the BackgroundWait reply check is in flight
	// MUST abort early settlement and wake the turn to process the steer.
	t.Run("pending_steer_during_reply_probe_wakes_instead_of_settling", func(t *testing.T) {
		steerQueued := make(chan struct{}, 1)
		prevOnSteerQueued := acpOnSteerQueued
		acpOnSteerQueued = func() {
			select {
			case steerQueued <- struct{}{}:
			default:
			}
		}
		t.Cleanup(func() { acpOnSteerQueued = prevOnSteerQueued })

		h := newAgyHarness(t, "stop-shell-bg-cancel-usage", map[string]string{agyFakeSessionIDEnv: "sess-steer-race-bg"})
		probeEntered := make(chan struct{})
		releaseProbe := make(chan struct{})
		run, err := h.runtime.Start(t.Context(), "do work", RunSpec{
			Dir:               h.dir,
			ExposeTurnStarted: true,
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				if req.BackgroundWait {
					close(probeEntered)
					<-releaseProbe
					return StopHookDecision{Action: "allow", ReplyConfirmed: true}
				}
				return StopHookDecision{Action: "allow"}
			},
		})
		if err != nil {
			t.Fatal(err)
		}

		steerErrCh := make(chan error, 1)
		turnReady := make(chan string, 1)
		go func() {
			tid := <-turnReady
			<-probeEntered
			go func() {
				_, steerErr := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: tid, Input: "urgent followup"})
				steerErrCh <- steerErr
			}()
			<-steerQueued
			close(releaseProbe)
		}()

		sentTurnID := false
		timeout := time.After(15 * time.Second)
	drain:
		for {
			select {
			case ev, ok := <-run.Events:
				if !ok {
					break drain
				}
				if ev.Kind == EventStatus && ev.TurnID != "" && !sentTurnID {
					sentTurnID = true
					turnReady <- ev.TurnID
				}
			case <-timeout:
				t.Fatal("timed out waiting for steer-race turn")
			}
		}
		outcome := <-run.Outcome
		if err := <-steerErrCh; err != nil {
			t.Fatalf("steer err=%v", err)
		}
		if outcome.Status != statusCompleted || !strings.Contains(outcome.Output, "Woken:urgent followup") {
			t.Fatalf("outcome=%+v, want steer processed instead of early settle", outcome)
		}
	})

	// 4. Steers queued before or during a daemon-only Stop(fullyIdle: false)
	// MUST wake the turn instead of deadlocking.
	t.Run("steer_queued_before_daemon_only_stop_wakes", func(t *testing.T) {
		steerQueued := make(chan struct{}, 1)
		prevOnSteerQueued := acpOnSteerQueued
		acpOnSteerQueued = func() {
			select {
			case steerQueued <- struct{}{}:
			default:
			}
		}
		t.Cleanup(func() { acpOnSteerQueued = prevOnSteerQueued })

		gate := filepath.Join(t.TempDir(), "daemon-gate")
		// Allow prompt to start immediately, then hold before calling Stop hook.
		if err := os.WriteFile(gate, []byte("go"), 0o600); err != nil {
			t.Fatal(err)
		}
		h := newAgyHarness(t, "stop-daemon-tool-wake", map[string]string{
			agyFakeSessionIDEnv: "sess-daemon-steer-before",
			agyFakeGateEnv:      gate,
		})
		run, err := h.runtime.Start(t.Context(), "start dev server", RunSpec{
			Dir:               h.dir,
			ExposeTurnStarted: true,
		})
		if err != nil {
			t.Fatal(err)
		}

		steerErrCh := make(chan error, 1)
		var turnID string
		steered := false
		timeout := time.After(15 * time.Second)
	drain:
		for {
			select {
			case ev, ok := <-run.Events:
				if !ok {
					break drain
				}
				if ev.Kind == EventStatus && ev.TurnID != "" {
					turnID = ev.TurnID
				}
				if ev.Kind == EventToolCall && !steered {
					steered = true
					go func(tid string) {
						go func() {
							_, steerErr := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: tid, Input: "before-stop-steer"})
							steerErrCh <- steerErr
						}()
						<-steerQueued
						_ = os.WriteFile(gate+".stop", []byte("go"), 0o600)
					}(turnID)
				}
			case <-timeout:
				t.Fatal("timed out waiting for steer-before-daemon-stop")
			}
		}
		outcome := <-run.Outcome
		if err := <-steerErrCh; err != nil {
			t.Fatalf("steer err=%v", err)
		}
		if outcome.Status != statusCompleted || !strings.Contains(outcome.Output, "WokenDaemon:before-stop-steer") {
			t.Fatalf("outcome=%+v, want steer processed", outcome)
		}
	})

	t.Run("steer_queued_during_daemon_only_stop_hook_wakes", func(t *testing.T) {
		steerQueued := make(chan struct{}, 1)
		prevOnSteerQueued := acpOnSteerQueued
		acpOnSteerQueued = func() {
			select {
			case steerQueued <- struct{}{}:
			default:
			}
		}
		t.Cleanup(func() { acpOnSteerQueued = prevOnSteerQueued })

		h := newAgyHarness(t, "stop-daemon-tool-only", map[string]string{
			agyFakeSessionIDEnv: "sess-daemon-steer-during",
		})
		hookEntered := make(chan struct{})
		releaseHook := make(chan struct{})
		run, err := h.runtime.Start(t.Context(), "start dev server", RunSpec{
			Dir:               h.dir,
			ExposeTurnStarted: true,
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				if !req.BackgroundWait {
					select {
					case <-hookEntered:
					default:
						close(hookEntered)
						<-releaseHook
					}
				}
				return StopHookDecision{Action: "allow", ReplyConfirmed: true}
			},
		})
		if err != nil {
			t.Fatal(err)
		}

		steerErrCh := make(chan error, 1)
		turnReady := make(chan string, 1)
		go func() {
			tid := <-turnReady
			<-hookEntered
			go func() {
				_, steerErr := run.Steer(t.Context(), SteerRequest{ExpectedTurnID: tid, Input: "during-stop-steer"})
				steerErrCh <- steerErr
			}()
			<-steerQueued
			close(releaseHook)
		}()

		sentTurnID := false
		timeout := time.After(15 * time.Second)
	drain:
		for {
			select {
			case ev, ok := <-run.Events:
				if !ok {
					break drain
				}
				if ev.Kind == EventStatus && ev.TurnID != "" && !sentTurnID {
					sentTurnID = true
					turnReady <- ev.TurnID
				}
			case <-timeout:
				t.Fatal("timed out waiting for steer-during-daemon-stop")
			}
		}
		outcome := <-run.Outcome
		if err := <-steerErrCh; err != nil {
			t.Fatalf("steer err=%v", err)
		}
		if outcome.Status != statusCompleted || !strings.Contains(outcome.Output, "WokenDaemon:during-stop-steer") {
			t.Fatalf("outcome=%+v, want steer processed", outcome)
		}
	})

	// 5. Errored Stop(fullyIdle: false) MUST NOT trigger early settlement or
	// mask the runtime failure as completed.
	for _, tc := range []struct {
		name string
		mode string
	}{
		{"shell_open_error_stop", "stop-shell-bg-error"},
		{"daemon_open_error_stop", "stop-daemon-bg-error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := newAgyHarness(t, tc.mode, map[string]string{agyFakeSessionIDEnv: "sess-" + tc.name})
			var stopHookCalls int
			run, err := h.runtime.Start(t.Context(), "do work", RunSpec{
				Dir: h.dir,
				StopHook: func(_ context.Context, _ StopHookRequest) StopHookDecision {
					stopHookCalls++
					return StopHookDecision{Action: "allow", ReplyConfirmed: true}
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			_, outcome := drainAgy(t, run)
			if outcome.Status != statusFailed || !strings.Contains(outcome.Error, "upstream failure") {
				t.Fatalf("outcome=%+v, want statusFailed with upstream failure", outcome)
			}
			if stopHookCalls != 0 {
				t.Fatalf("stopHookCalls=%d on errored Stop, want 0", stopHookCalls)
			}
		})
	}
}
