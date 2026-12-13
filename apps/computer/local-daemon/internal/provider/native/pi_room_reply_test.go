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
	for _, invalid := range []string{
		"private answer", "NO_REPLY",
		`{"action":"NO_REPLY","content":"internal"}`,
		`{"action":"send_message","content":"   "}`,
		`{"action":"send_message","content":"ok","analysis":"private"}`,
		`{"action":"send_message","content":"<think>private</think>answer"}`,
		`{"action":"send_message","content":"<tool_call>private"}`,
		`{"action":"send_message","content":"ok"}trailing`,
	} {
		if piPublicReply(invalid) != "" {
			t.Fatalf("accepted %q", invalid)
		}
	}
	if got := piPublicReply(`{"action":"send_message","content":" **Answer** "}`); got != "**Answer**" {
		t.Fatalf("public reply = %q", got)
	}
	for _, output := range []string{"NO_REPLY", `{"action":"NO_REPLY"}`, `{"no_reply":true}`} {
		turn := &piTurn{}
		turn.output = output
		if !turn.intentionallySilent() {
			t.Fatal("ignored intentional silence")
		}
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
