package native

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestPiPublicReplyRequiresExplicitAction(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ output, reason string }{
		{"NO_REPLY", "explicit_silence"},
		{`{"action":"NO_REPLY","content":"internal"}`, "explicit_silence"},
		{`{"no_reply":true}`, "explicit_silence"},
		{"  ", "empty_draft"},
		{"\u200b", "empty_draft"},
		{"\ufeff\u2060", "empty_draft"},
		{`{"action":"send_message","content":"   "}`, "empty_draft"},
		{`{"action":"send_message","content":"\u200b"}`, "empty_draft"},
		{`{"action":"send_message","content":"\ufeff\u2060"}`, "empty_draft"},
		{`{"action":"send_message","content":" \u200c\u200d\t\n"}`, "empty_draft"},
		{"private answer", "invalid_structure"},
		{`{"action":"send_message","content":null}`, "invalid_structure"},
		{`{"action":"send_message","content":"ok","analysis":"private"}`, "invalid_structure"},
		{`{"action":"send_message","content":"ok"}trailing`, "invalid_structure"},
		{`{"action":"NO_REPLY","action":"send_message","content":"internal"}`, "invalid_structure"},
		{`{"action":"send_message","content":"internal","content":"other"}`, "invalid_structure"},
		{`{"action":"send_message","content":"<think>private</think>answer"}`, "invalid_content"},
		{`{"action":"send_message","content":"<tool_call>private"}`, "invalid_content"},
		{`{"action":"send_message","content":"` + strings.Repeat("x", 50001) + `"}`, "invalid_content"},
	} {
		if body, reason := piPublicReply(tc.output); body != "" || reason != tc.reason {
			t.Fatalf("got %q, %q; want no public text and %q", body, reason, tc.reason)
		}
	}
	if got, reason := piPublicReply(`{"content":" **Answer** ","action":"send_message"}`); got != "**Answer**" || reason != "" {
		t.Fatalf("public reply = %q, %q", got, reason)
	}
	for _, visible := range []string{"?", "!", "...", "👍", "👨‍👩‍👧"} {
		payload, _ := json.Marshal(map[string]string{"action": "send_message", "content": visible})
		if got, reason := piPublicReply(string(payload)); got != visible || reason != "" {
			t.Fatalf("visible reply %q rejected: got %q, %q", visible, got, reason)
		}
	}
	for _, output := range []string{"NO_REPLY", `{"action":"NO_REPLY"}`, `{"no_reply":true}`} {
		turn := &piTurn{}
		turn.output = output
		if !turn.intentionallySilent() {
			t.Fatal("ignored intentional silence")
		}
	}
}

func TestPiDraftRoomReplyOnlyRetriesEmptyOnce(t *testing.T) {
	const valid = `{"action":"send_message","content":"Answer"}`
	const empty = `{"action":"send_message","content":" "}`
	const silent = `{"action":"NO_REPLY","content":""}`
	for _, tc := range []struct {
		name, first, second, want, reason string
	}{
		{"immediate", valid, "", "Answer", ""},
		{"empty then valid", empty, valid, "Answer", ""},
		{"no text then valid", "", valid, "Answer", ""},
		{"still empty", empty, empty, "", "empty_draft"},
		{"silent on retry", empty, silent, "", "explicit_silence"},
		{"silent", silent, "", "", "explicit_silence"},
		{"malformed", "private-marker", "", "", "invalid_structure"},
		{"unsafe", `{"action":"send_message","content":"<think>private-marker</think>"}`, "", "", "invalid_content"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var log strings.Builder
			turn := &piTurn{proc: &piProcess{}, profile: &Profile{TempBase: t.TempDir()}, logger: slog.New(slog.NewTextHandler(&log, nil))}
			turn.output = "private-marker"
			attempts := []string{tc.first}
			if tc.second != "" {
				attempts = append(attempts, tc.second)
			}
			got, silent := turn.draftRoomReply(t.Context(), "public question", func(scratch, extension string) (Outcome, error) {
				var config struct{ Messages []map[string]string }
				data, err := os.ReadFile(filepath.Join(scratch, "structured.json"))
				if err != nil || json.Unmarshal(data, &config) != nil || len(config.Messages) != 2 ||
					config.Messages[0]["role"] != "system" || config.Messages[1]["role"] != "user" ||
					config.Messages[1]["content"] != "public question" || filepath.Dir(extension) != scratch {
					t.Fatal("incorrect draft request")
				}
				if len(attempts) == 0 || strings.Contains(string(data), turn.output) {
					t.Fatal("extra attempt or private output included")
				}
				output := attempts[0]
				attempts = attempts[1:]
				return Outcome{Output: output, Status: statusCompleted, ExitConfirmed: true}, nil
			})
			FlushTimings()
			wantSilent := tc.reason == piReplySilent
			if got != tc.want || silent != wantSilent || len(attempts) != 0 || strings.Contains(log.String(), turn.output) {
				t.Fatalf("got %q silent=%v (want %v) with %d attempts left or leaked diagnostics", got, silent, wantSilent, len(attempts))
			}
			if strings.Contains(log.String(), "pi.room_reply_skipped") != (tc.reason != "") ||
				(tc.reason != "" && !strings.Contains(log.String(), "reason="+tc.reason)) ||
				strings.Contains(log.String(), "pi.room_reply_retry") != (tc.second != "") {
				t.Fatalf("unexpected events: %s", log.String())
			}
		})
	}
}

func TestPiDraftRoomReplyStopsOnInterruption(t *testing.T) {
	t.Parallel()
	for _, stop := range []string{"cancel", "abort", "unconfirmed", "failed"} {
		t.Run(stop, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			turn := &piTurn{proc: &piProcess{}, profile: &Profile{TempBase: t.TempDir()}}
			attempts := 0
			body, silent := turn.draftRoomReply(ctx, "question", func(string, string) (Outcome, error) {
				attempts++
				outcome := Outcome{Status: statusCompleted, ExitConfirmed: true}
				switch stop {
				case "cancel":
					cancel()
				case "abort":
					turn.aborted = true
				case "unconfirmed":
					outcome.ExitConfirmed = false
				case "failed":
					outcome.Status = statusFailed
				}
				return outcome, nil
			})
			if body != "" || silent || attempts != 1 {
				t.Fatalf("got %q silent=%v in %d attempts", body, silent, attempts)
			}
		})
	}
}

func TestPiRoomReplyOnlyForLocalModelAndRoomCLI(t *testing.T) {
	t.Parallel()
	p := &piProcess{providerEndpoints: map[string]piProviderEndpointMeta{}}
	turn := &piTurn{proc: p, profile: &Profile{Env: map[string]string{"TEAMHUB_CONFIG": "config"}, TeamHubCLIBin: t.TempDir(), ExecutionRunRef: "run"}}
	for _, tc := range []struct {
		provider, base, api string
		want                bool
	}{
		{"localmodels-byok", "http://127.0.0.1:49789/v1", "openai-completions", true},
		{"localmodels", "http://localhost:49789/v1", "openai-completions", true},
		{"localmodels-byok", "https://example.test", "openai-completions", false},
		{"extgw-magpie", "http://127.0.0.1:49789/v1", "openai-completions", false},
		{"localmodels", "http://127.0.0.1:49789/v1", "anthropic-messages", false},
	} {
		p.lastModel = tc.provider + "/qwen"
		p.providerEndpoints[tc.provider] = piProviderEndpointMeta{API: tc.api, BaseURL: tc.base}
		if turn.canDraftRoomReply() != tc.want {
			t.Fatalf("unexpected capability: %+v", tc)
		}
	}
	p.lastModel = "localmodels-byok/qwen"
	base := "http://127.0.0.1:49789/p/" + strings.Repeat("a", 64) + "/v1"
	p.providerEndpoints["localmodels-byok"] = piProviderEndpointMeta{API: "openai-completions", BaseURL: base}
	if turn.canDraftRoomReply() {
		t.Fatal("accepted a proxy without knowing its upstream")
	}
	turn.profile.IsLocalPiProxy = func(endpoint string) bool { return endpoint == base }
	if !turn.canDraftRoomReply() {
		t.Fatal("rejected the local Privacy Airlock")
	}
	turn.profile.ExecutionRunRef = ""
	if turn.canDraftRoomReply() {
		t.Fatal("advertised a reply without a bound Run")
	}
}

func TestPiRoomReplyFailedCLIIsNotDelivery(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX CLI fixture")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "teamhub"), []byte("#!/bin/sh\nprintf '%s' \"$*\" > args\n/bin/cat > payload\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	turn := newPiTurn(ctx, cancel, &piProcess{}, false, releaseFence{}, slog.Default())
	turn.dir = dir
	turn.profile = &Profile{TeamHubCLIBin: dir}
	turn.output = "private scratch"
	if got := turn.sendRoomReply(ctx, "msg-1", "Public reply with $HOME and quotes."); got != piRoomReplyFailed {
		t.Fatalf("failed send outcome = %v, want piRoomReplyFailed", got)
	}
	if len(turn.events) != 2 {
		t.Fatalf("got %d events", len(turn.events))
	}
	call, result := <-turn.events, <-turn.events
	if call.Kind != EventToolCall || call.ActivityKind != ActivityMessage || result.Kind != EventToolOutput || !result.IsError || result.Status != "failed" || call.InvocationID != result.InvocationID {
		t.Fatal("failed send reported incorrectly")
	}
	args, err := os.ReadFile(filepath.Join(dir, "args"))
	if err != nil || string(args) != "message send --if-unanswered --reply-to msg-1 --operation-id room-reply-msg-1 --message-file -" {
		t.Fatalf("unexpected CLI arguments: %s %v", args, err)
	}
	payload, err := os.ReadFile(filepath.Join(dir, "payload"))
	if err != nil || !json.Valid(payload) || strings.Contains(string(payload), turn.output) || !strings.Contains(string(payload), "Public reply with $HOME and quotes.") {
		t.Fatal("unexpected CLI input")
	}
	// Permission denial returns piRoomReplyReviewDenied without invoking the CLI.
	turn.reviewer = &permission.Reviewer{
		Requester:   &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "owner denied"}},
		Timeout:     time.Minute,
		Mode:        permission.PolicyModeDefault,
		Environment: permission.Environment{Workspace: dir, PolicyMode: permission.PolicyModeDefault},
	}
	if got := turn.sendRoomReply(ctx, "msg-2", "Denied reply"); got != piRoomReplyReviewDenied {
		t.Fatalf("denied send outcome = %v, want piRoomReplyReviewDenied", got)
	}
	if len(turn.events) != 0 {
		t.Fatal("emitted tool events after permission denial")
	}
	turn.reviewer = nil
	cancel()
	if got := turn.sendRoomReply(ctx, "msg-1", "Too late"); got != piRoomReplyFailed {
		t.Fatalf("canceled send outcome = %v, want piRoomReplyFailed", got)
	}
	if len(turn.events) != 0 {
		t.Fatal("attempted send after cancellation")
	}
}

func TestPiReplyToRoomRejectsZeroWidthSourceBody(t *testing.T) {
	t.Parallel()
	p := &piProcess{
		lastModel: "localmodels-byok/model",
		providerEndpoints: map[string]piProviderEndpointMeta{
			"localmodels-byok": {API: "openai-completions", BaseURL: "http://127.0.0.1:49789/v1"},
		},
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	turn := newPiTurn(ctx, cancel, p, false, releaseFence{}, slog.Default())
	turn.profile = &Profile{
		TeamHubCLIBin:   t.TempDir(),
		Env:             map[string]string{"TEAMHUB_CONFIG": "config"},
		ExecutionRunRef: "run-1",
	}
	for _, body := range []string{"", "   ", "\u200b", "\ufeff\u2060", " \u200c\u200d\n"} {
		if got := turn.replyToRoom(piRoomQuestion{MessageID: "msg-1", Body: body}); got != piRoomReplyFailed {
			t.Fatalf("replyToRoom accepted invisible source body %q: outcome=%v", body, got)
		}
	}
}

func piFakeRoomReply(args []string) int {
	if !slices.Contains(args, "--no-session") {
		return piFake("room-reply-main", args)
	}
	reader := bufio.NewReader(os.Stdin)
	send := func(value any) {
		encoded, _ := json.Marshal(value)
		_, _ = os.Stdout.Write(append(encoded, '\n'))
	}
	for {
		line, err := reader.ReadBytes('\n')
		if err == io.EOF {
			return 0
		}
		if err != nil {
			return 23
		}
		var command struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		}
		if json.Unmarshal(line, &command) != nil {
			return 22
		}
		switch command.Type {
		case "get_state":
			send(map[string]any{
				"type": "response", "id": command.ID, "command": "get_state", "success": true,
				"data": map[string]any{
					"model":         map[string]any{"provider": "localmodels-byok", "id": "model"},
					"thinkingLevel": "off",
				},
			})
		case "set_thinking_level":
			send(map[string]any{"type": "response", "id": command.ID, "command": "set_thinking_level", "success": true})
		case "prompt":
			draft := os.Getenv("PI_FAKE_DRAFT_OUTPUT")
			if draft == "FAIL" {
				return 1
			}
			send(map[string]any{"type": "response", "id": command.ID, "command": "prompt", "success": true, "data": map[string]any{"disposition": "started"}})
			send(map[string]any{"type": "agent_start"})
			send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
			send(map[string]any{
				"type": "message_end",
				"message": map[string]any{
					"role": "assistant", "model": "localmodels-byok/model", "stopReason": "stop",
					"content": []any{map[string]any{"type": "text", "text": draft}},
					"usage":   map[string]any{"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0},
				},
			})
			send(map[string]any{"type": "agent_end"})
			send(map[string]any{"type": "agent_settled", "aborted": false})
		default:
			return 25
		}
	}
}

func TestPiDriveRoomReplyFallbackOnDraftOrSendFailure(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX CLI fixture")
	}
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const reminder = "Send your reply via teamhub message send."
	for _, tc := range []struct {
		name           string
		initialOutput  string
		draftOutput    string
		cliExitCode    string
		denyReview     bool
		wantCommands   []string
		wantLastPrompt string
		wantStopCalls  int
		wantCLICalled  bool
	}{
		{
			name:           "draft failure falls back to stop-hook continuation",
			draftOutput:    "FAIL",
			cliExitCode:    "0",
			wantCommands:   []string{"get_state", "prompt", "get_state", "prompt"},
			wantLastPrompt: reminder,
			wantStopCalls:  2,
		},
		{
			name:           "send CLI failure falls back to stop-hook continuation",
			draftOutput:    `{"action":"send_message","content":"Drafted answer"}`,
			cliExitCode:    "1",
			wantCommands:   []string{"get_state", "prompt", "get_state", "prompt"},
			wantLastPrompt: reminder,
			wantStopCalls:  2,
			wantCLICalled:  true,
		},
		{
			name:           "successful draft and send breaks without fallback",
			draftOutput:    `{"action":"send_message","content":"Drafted answer"}`,
			cliExitCode:    "0",
			wantCommands:   []string{"get_state", "prompt"},
			wantLastPrompt: "initial prompt",
			wantStopCalls:  1,
			wantCLICalled:  true,
		},
		{
			name:           "intentional silence breaks without fallback",
			initialOutput:  "NO_REPLY",
			draftOutput:    "FAIL",
			cliExitCode:    "1",
			wantCommands:   []string{"get_state", "prompt"},
			wantLastPrompt: "initial prompt",
			wantStopCalls:  1,
		},
		{
			name:           "draft explicit NO_REPLY breaks without fallback",
			draftOutput:    `{"action":"NO_REPLY","content":""}`,
			cliExitCode:    "0",
			wantCommands:   []string{"get_state", "prompt"},
			wantLastPrompt: "initial prompt",
			wantStopCalls:  1,
		},
		{
			name:           "permission reviewer denial breaks without fallback or CLI send",
			draftOutput:    `{"action":"send_message","content":"Drafted answer"}`,
			cliExitCode:    "0",
			denyReview:     true,
			wantCommands:   []string{"get_state", "prompt"},
			wantLastPrompt: "initial prompt",
			wantStopCalls:  1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			sessionRoot := filepath.Join(base, "sessions")
			workDir := filepath.Join(base, "context")
			agentDir := filepath.Join(base, "pi-agent")
			cliDir := filepath.Join(base, "bin")
			for _, d := range []string{sessionRoot, workDir, agentDir, cliDir} {
				if mkErr := os.MkdirAll(d, 0o700); mkErr != nil {
					t.Fatal(mkErr)
				}
			}
			modelsJSON := `{"providers":{"localmodels-byok":{"baseUrl":"http://127.0.0.1:49789/v1","api":"openai-completions","models":[{"id":"model"}]}}}`
			if writeErr := os.WriteFile(filepath.Join(agentDir, "models.json"), []byte(modelsJSON), 0o600); writeErr != nil {
				t.Fatal(writeErr)
			}
			cliMarker := filepath.Join(base, "cli-called")
			cliScript := "#!/bin/sh\n/bin/cat >/dev/null\n: > \"" + cliMarker + "\"\nexit " + tc.cliExitCode + "\n"
			if writeErr := os.WriteFile(filepath.Join(cliDir, "teamhub"), []byte(cliScript), 0o700); writeErr != nil {
				t.Fatal(writeErr)
			}
			commandsLog := filepath.Join(base, "commands.log")
			promptFile := filepath.Join(base, "last-prompt.txt")
			env := map[string]string{
				piFakeEnv:              "room-reply",
				piSessionRootKey:       sessionRoot,
				piFakeLogEnv:           commandsLog,
				piFakeRecordEnv:        promptFile,
				"PI_CODING_AGENT_DIR":  agentDir,
				"TEAMHUB_CONFIG":       "config",
				"PI_FAKE_DRAFT_OUTPUT": tc.draftOutput,
			}
			if tc.initialOutput != "" {
				env["PI_FAKE_INITIAL_OUTPUT"] = tc.initialOutput
			}
			profile := Profile{
				Program:         program,
				Env:             withFakeGoRace(env),
				TeamHubCLIBin:   cliDir,
				ExecutionRunRef: "run-1",
				TempBase:        t.TempDir(),
			}
			var reviewer *permission.Reviewer
			if tc.denyReview {
				extPath := filepath.Join(base, "review-ext.mjs")
				if writeErr := os.WriteFile(extPath, []byte("export default {}\n"), 0o600); writeErr != nil {
					t.Fatal(writeErr)
				}
				profile.ManagedMCPExtension = extPath
				reviewer = &permission.Reviewer{
					Requester:   &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "owner denied"}},
					Timeout:     time.Minute,
					Mode:        permission.PolicyModeDefault,
					Environment: permission.Environment{Workspace: workDir, PolicyMode: permission.PolicyModeDefault},
				}
			}
			rt, openErr := Open("pi", profile)
			if openErr != nil {
				t.Fatalf("Open: %v", openErr)
			}
			id, idErr := piSessionIdentity(RunSpec{})
			if idErr != nil {
				t.Fatal(idErr)
			}
			var mu sync.Mutex
			var calls []StopHookRequest
			stopHook := func(_ context.Context, req StopHookRequest) StopHookDecision {
				mu.Lock()
				calls = append(calls, req)
				n := len(calls)
				mu.Unlock()
				if n == 1 {
					return StopHookDecision{
						Action:    "block",
						Reason:    reminder,
						RoomReply: &piRoomQuestion{MessageID: "msg-1", Body: "Hello?"},
					}
				}
				return StopHookDecision{Action: "allow"}
			}
			run, startErr := rt.Start(t.Context(), "initial prompt", RunSpec{
				Dir:                workDir,
				Model:              "localmodels-byok/model",
				AssignSessionID:    id,
				StopHook:           stopHook,
				PermissionReviewer: reviewer,
			})
			if startErr != nil {
				t.Fatalf("Start: %v", startErr)
			}
			_, outcome := piCollect(t, run)
			if outcome.Status != statusCompleted {
				t.Fatalf("outcome = %+v", outcome)
			}
			_, statErr := os.Stat(cliMarker)
			cliCalled := statErr == nil
			if cliCalled != tc.wantCLICalled {
				t.Fatalf("cliCalled = %v, want %v", cliCalled, tc.wantCLICalled)
			}
			rawCommands, readErr := os.ReadFile(commandsLog)
			if readErr != nil {
				t.Fatal(readErr)
			}
			commands := strings.Fields(string(rawCommands))
			if !slices.Equal(commands, tc.wantCommands) {
				t.Fatalf("commands = %v, want %v", commands, tc.wantCommands)
			}
			lastPrompt, readErr := os.ReadFile(promptFile)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if string(lastPrompt) != tc.wantLastPrompt {
				t.Fatalf("lastPrompt = %q, want %q", string(lastPrompt), tc.wantLastPrompt)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(calls) != tc.wantStopCalls {
				t.Fatalf("stop hook calls = %d (%+v), want %d", len(calls), calls, tc.wantStopCalls)
			}
			if !calls[0].CanDraftRoomReply {
				t.Fatalf("expected CanDraftRoomReply=true on first stop hook call, got %+v", calls[0])
			}
			if len(calls) > 1 && !calls[1].StopHookActive {
				t.Fatalf("expected StopHookActive=true on fallback stop hook call, got %+v", calls[1])
			}
		})
	}
}

func TestPiTruncatedRoomReplyDeliveryAndGuards(t *testing.T) {
	t.Parallel()
	// 1. piSafeTruncatedPublicBody filters private/unsafe/silence payloads.
	for _, tc := range []struct {
		raw        string
		wantReason string
	}{
		{"  \u200b ", piReplyEmpty},
		{"NO_REPLY", piReplySilent},
		{`{"action":"NO_REPLY","content":""}`, piReplySilent},
		{`Halfway <tool_call>{"name":"bash"`, piReplyInvalidContent},
		{`{"action":"send_message","content":"raw json"}`, piReplyInvalidContent},
		{`{"tool_call":"bash","args":{}}`, piReplyInvalidContent},
		// Round-2 P1-1: truncated mid-JSON control envelopes never parse, so
		// they must fail closed on prefix inspection alone.
		{`{"action":"NO_REPLY","content":"private-note`, piReplyInvalidContent},
		{`{"tool_call":{"name":"read","args":"private-note`, piReplyInvalidContent},
		{`{"tool_calls":[{"name":"read","arguments":{"path":"x`, piReplyInvalidContent},
		{`{"name":"read","arguments":{"path":"private-note`, piReplyInvalidContent},
		{`{"function":{"name":"read","arguments":"private-note`, piReplyInvalidContent},
		{`{"type":"tool_call","name":"read","arguments":"private-note`, piReplyInvalidContent},
		{`{"act`, piReplyInvalidContent},
		// Round-2 P1-2: private channels and scratchpad/thought reasoning.
		{"<|channel|>analysis<|message|>private-note", piReplyInvalidContent},
		{"<scratchpad>private-note", piReplyInvalidContent},
		{"<thought>private-note", piReplyInvalidContent},
		{"<think>private-note", piReplyInvalidContent},
		// Round-3 P1-1/P1-2: escape-decoded keys, envelopes after closed
		// private blocks, direct private tokens, attributed tool headers.
		{`{"\u0061ction":"NO_REPLY","content":"private-note`, piReplyInvalidContent},
		{`<think>plan</think>{"action":"NO_REPLY","content":"private-note`, piReplyInvalidContent},
		{"<|analysis|> private-note", piReplyInvalidContent},
		{`<tool_call id="1">private-note`, piReplyInvalidContent},
		// Round-4: nested unclosed think, sticky lead-JSON control keys.
		{"<think><think>plan</think>private-note", piReplyInvalidContent},
		{"<think><analysis>plan</think>private-note", piReplyInvalidContent},
		{"<TOOL_CALL>private-note", piReplyInvalidContent},
		{"<TOOL_CALL><tool_call>x</tool_call>private-note</TOOL_CALL>OK", piReplyInvalidContent},
		{`{"meta":0,"\u0061ction":"NO_REPLY","content":"private-note`, piReplyInvalidContent},
	} {
		if body, reason := piSafeTruncatedPublicBody(tc.raw); body != "" || reason != tc.wantReason {
			t.Fatalf("piSafeTruncatedPublicBody(%q) = (%q, %q), want (\"\", %q)", tc.raw, body, reason, tc.wantReason)
		}
	}
	if body, reason := piSafeTruncatedPublicBody("  Section 1: Overview.\nSection 2: Details  "); body != "Section 1: Overview.\nSection 2: Details" || reason != "" {
		t.Fatalf("safe prose rejected: (%q, %q)", body, reason)
	}
	// Round-3 P2: closed private blocks preserve/deliver the sanitized
	// public prose cleanly at stopReason=length.
	for _, raw := range []string{
		"<think>plan</think>Visible answer",
		"<|channel|>analysis<|message|>plan<|channel|>final<|message|>Visible answer",
		`<think>{"action":"plan"}</think>Visible answer`,
	} {
		if body, reason := piSafeTruncatedPublicBody(raw); body != "Visible answer" || reason != "" {
			t.Fatalf("closed-block prose %q rejected: (%q, %q)", raw, body, reason)
		}
	}

	if body, reason := piSafeTruncatedPublicBody(`<tool_call id="1">private-note` + strings.Repeat("x", 16354)); body != "" || reason != piReplyInvalidContent {
		t.Fatalf("overflow tool block = (%q, %q), want invalid_content", body, reason)
	}
	if body, reason := piSafeTruncatedPublicBody(`{"summary":"ok","id":1}`); body != `{"summary":"ok","id":1}` || reason != "" {
		t.Fatalf("summary+id JSON = (%q, %q), want intact delivery", body, reason)
	}
	if body, reason := piSafeTruncatedPublicBody("<|channel|> analysis<|message|>private-note<|end|> OK"); body != "OK" || reason != "" {
		t.Fatalf("whitespace channel prose = (%q, %q), want clean OK delivery", body, reason)
	}

	if runtime.GOOS == "windows" {
		t.Skip("POSIX CLI fixture")
	}

	// 2. deliverTruncatedRoomReply commits Room & Thread partial replies with
	// structured truncated_message_id receipts and respects permission review.
	dir := t.TempDir()
	cliScript := "#!/bin/sh\nprintf '%s' \"$*\" > args\n/bin/cat > payload\nprintf '{\"accepted\":true,\"message_id\":\"msg_partial_42\",\"duplicate_request\":false}\\n'\n"
	if err := os.WriteFile(filepath.Join(dir, "teamhub"), []byte(cliScript), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	turn := newPiTurn(ctx, cancel, &piProcess{}, false, releaseFence{}, slog.Default())
	turn.dir = dir
	turn.profile = &Profile{
		TeamHubCLIBin:   dir,
		Env:             map[string]string{"TEAMHUB_CONFIG": "config"},
		ExecutionRunRef: "run-trunc-1",
	}

	if got := turn.deliverTruncatedRoomReply(ctx, piTruncatedReplyTarget{MessageID: "msg-human-1"}, "Partial prose body"); got != piRoomReplyDelivered {
		t.Fatalf("Room deliverTruncatedRoomReply = %v, want piRoomReplyDelivered", got)
	}
	call, result := <-turn.events, <-turn.events
	if call.Kind != EventToolCall || call.ActivityKind != ActivityMessage || call.InvocationID != "truncated-reply-msg-human-1" {
		t.Fatalf("unexpected tool call event: %+v", call)
	}
	if result.Kind != EventToolOutput || result.IsError || result.Status != "completed" || result.InvocationID != call.InvocationID {
		t.Fatalf("unexpected tool output event: %+v", result)
	}
	if result.Output != `{"truncated_message_id":"msg_partial_42"}` {
		t.Fatalf("receipt output = %q, want truncated_message_id JSON", result.Output)
	}
	args, err := os.ReadFile(filepath.Join(dir, "args"))
	if err != nil || string(args) != "message send --if-unanswered --reply-to msg-human-1 --operation-id truncated-reply-msg-human-1 --message-file - --json" {
		t.Fatalf("Room CLI args = %q (%v)", string(args), err)
	}

	// Thread inbox target omits --if-unanswered and targets --thread.
	if got := turn.deliverTruncatedRoomReply(ctx, piTruncatedReplyTarget{MessageID: "msg-human-2", ThreadID: "th-9"}, "Thread partial prose"); got != piRoomReplyDelivered {
		t.Fatalf("Thread deliverTruncatedRoomReply = %v, want piRoomReplyDelivered", got)
	}
	_, _ = <-turn.events, <-turn.events
	args, err = os.ReadFile(filepath.Join(dir, "args"))
	if err != nil || string(args) != "message send --thread th-9 --reply-to msg-human-2 --operation-id truncated-reply-msg-human-2 --message-file - --json" {
		t.Fatalf("Thread CLI args = %q (%v)", string(args), err)
	}

	// Permission denial blocks delivery without emitting tool events.
	turn.reviewer = &permission.Reviewer{
		Requester:   &recordingRequester{verdict: permission.Verdict{Decision: permission.Deny, Message: "denied"}},
		Timeout:     time.Minute,
		Mode:        permission.PolicyModeDefault,
		Environment: permission.Environment{Workspace: dir, PolicyMode: permission.PolicyModeDefault},
	}
	if got := turn.deliverTruncatedRoomReply(ctx, piTruncatedReplyTarget{MessageID: "msg-human-3"}, "Denied partial"); got != piRoomReplyReviewDenied {
		t.Fatalf("denied deliverTruncatedRoomReply = %v, want piRoomReplyReviewDenied", got)
	}
	if len(turn.events) != 0 {
		t.Fatalf("emitted %d events after permission denial", len(turn.events))
	}
}

func TestPiDriveTruncatedRoomReplyDeliversPartialWithoutContinuation(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX CLI fixture")
	}
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name              string
		decision          StopHookDecision
		wantCLICalled     bool
		wantReceiptOutput string
	}{
		{
			name: "unanswered truncated turn commits partial reply with receipt and never auto-continues",
			decision: StopHookDecision{
				Action:               "block",
				Reason:               "Send your reply",
				TruncatedReplyTarget: &piTruncatedReplyTarget{MessageID: "msg-human-99"},
			},
			wantCLICalled:     true,
			wantReceiptOutput: `{"truncated_message_id":"msg_partial_e2e_99"}`,
		},
		{
			name: "already answered truncated turn skips CLI delivery and never auto-continues",
			decision: StopHookDecision{
				Action: "allow",
			},
			wantCLICalled: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			sessionRoot := filepath.Join(base, "sessions")
			workDir := filepath.Join(base, "context")
			cliDir := filepath.Join(base, "bin")
			for _, d := range []string{sessionRoot, workDir, cliDir} {
				if mkErr := os.MkdirAll(d, 0o700); mkErr != nil {
					t.Fatal(mkErr)
				}
			}
			cliMarker := filepath.Join(base, "cli-called")
			payloadFile := filepath.Join(base, "payload.json")
			cliScript := "#!/bin/sh\n/bin/cat > \"" + payloadFile + "\"\n: > \"" + cliMarker + "\"\nprintf '{\"accepted\":true,\"message_id\":\"msg_partial_e2e_99\",\"duplicate_request\":false}\\n'\n"
			if writeErr := os.WriteFile(filepath.Join(cliDir, "teamhub"), []byte(cliScript), 0o700); writeErr != nil {
				t.Fatal(writeErr)
			}
			commandsLog := filepath.Join(base, "commands.log")
			profile := Profile{
				Program: program,
				Env: withFakeGoRace(map[string]string{
					piFakeEnv:        "length-after-tool",
					piSessionRootKey: sessionRoot,
					piFakeLogEnv:     commandsLog,
					"TEAMHUB_CONFIG": "config",
				}),
				TeamHubCLIBin:   cliDir,
				ExecutionRunRef: "run-trunc-drive",
				TempBase:        t.TempDir(),
			}
			rt, openErr := Open("pi", profile)
			if openErr != nil {
				t.Fatalf("Open: %v", openErr)
			}
			id, idErr := piSessionIdentity(RunSpec{})
			if idErr != nil {
				t.Fatal(idErr)
			}
			var mu sync.Mutex
			var hookCalls []StopHookRequest
			run, startErr := rt.Start(t.Context(), "write a detailed guide", RunSpec{
				Dir:             workDir,
				AssignSessionID: id,
				StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
					mu.Lock()
					hookCalls = append(hookCalls, req)
					mu.Unlock()
					return tc.decision
				},
			})
			if startErr != nil {
				t.Fatalf("Start: %v", startErr)
			}
			events, outcome := piCollect(t, run)
			if outcome.Status != statusCompleted || outcome.Output != "partial" {
				t.Fatalf("outcome = %+v, want completed with preserved partial output", outcome)
			}
			mu.Lock()
			if len(hookCalls) != 1 || !hookCalls[0].TruncatedPartialReply {
				mu.Unlock()
				t.Fatalf("hookCalls = %+v, want single TruncatedPartialReply=true call", hookCalls)
			}
			mu.Unlock()

			rawCommands, readErr := os.ReadFile(commandsLog)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if got := strings.Fields(string(rawCommands)); !slices.Equal(got, []string{"get_state", "prompt"}) {
				t.Fatalf("commands = %v, want only [get_state prompt] with zero continuation prompts", got)
			}

			_, statErr := os.Stat(cliMarker)
			cliCalled := statErr == nil
			if cliCalled != tc.wantCLICalled {
				t.Fatalf("cliCalled = %v, want %v", cliCalled, tc.wantCLICalled)
			}
			var sawReceipt bool
			for _, ev := range events {
				if ev.Kind == EventToolOutput && ev.InvocationID == "truncated-reply-msg-human-99" && ev.Output == tc.wantReceiptOutput {
					sawReceipt = true
				}
			}
			if tc.wantReceiptOutput != "" && !sawReceipt {
				t.Fatalf("missing expected truncated_message_id receipt %q in events=%+v", tc.wantReceiptOutput, events)
			}
			if tc.wantCLICalled {
				payload, err := os.ReadFile(payloadFile)
				if err != nil || !strings.Contains(string(payload), `"content":"partial"`) {
					t.Fatalf("unexpected delivered CLI payload: %q (%v)", string(payload), err)
				}
			}
		})
	}
}
