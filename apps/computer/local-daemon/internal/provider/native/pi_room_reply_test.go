package native

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestPiPublicReplyRequiresExplicitAction(t *testing.T) {
	for _, tc := range []struct{ output, reason string }{
		{"NO_REPLY", "explicit_silence"},
		{`{"action":"NO_REPLY","content":"internal"}`, "explicit_silence"},
		{`{"no_reply":true}`, "explicit_silence"},
		{"  ", "empty_draft"},
		{`{"action":"send_message","content":"   "}`, "empty_draft"},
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
			got := turn.draftRoomReply(t.Context(), "public question", func(scratch, extension string) (Outcome, error) {
				var config struct{ Messages []map[string]string }
				data, err := os.ReadFile(filepath.Join(scratch, "schema.json"))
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
			if got != tc.want || len(attempts) != 0 || strings.Contains(log.String(), turn.output) {
				t.Fatalf("got %q with %d attempts left or leaked diagnostics", got, len(attempts))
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
	for _, stop := range []string{"cancel", "abort", "unconfirmed", "failed"} {
		t.Run(stop, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			turn := &piTurn{proc: &piProcess{}, profile: &Profile{TempBase: t.TempDir()}}
			attempts := 0
			body := turn.draftRoomReply(ctx, "question", func(string, string) (Outcome, error) {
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
			if body != "" || attempts != 1 {
				t.Fatalf("got %q in %d attempts", body, attempts)
			}
		})
	}
}

func TestPiRoomReplyOnlyForLocalModelAndRoomCLI(t *testing.T) {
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
	turn.sendRoomReply(ctx, "msg-1", "Public reply with $HOME and quotes.")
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
	cancel()
	turn.sendRoomReply(ctx, "msg-1", "Too late")
	if len(turn.events) != 0 {
		t.Fatal("attempted send after cancellation")
	}
}
