package provider

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestRuntimeDiagnosticAvailableCommandsPropagationAndJSON(t *testing.T) {
	commands := []RuntimeCommand{
		{Name: "goal", Description: "Run until complete.", Input: &RuntimeCommandInput{Hint: "objective"}},
		{Name: "plan", Description: "Plan carefully."},
	}
	outcome := antigravityProbeOutcome(context.Background(), time.Now(), native.AntigravityProbe{
		Models: native.ModelList{
			Models: []native.ModelOption{{ID: "gemini-pro", Label: "Gemini Pro", Provider: "antigravity", Default: true}},
		},
		AvailableCommands: commands,
	}, nil, false)
	if outcome.Status != "ready" {
		t.Fatalf("outcome.Status = %q, want ready", outcome.Status)
	}

	diag := RuntimeDiagnostic{
		Type:     "antigravity",
		Status:   "ready",
		Protocol: "acp",
		Models:   []RuntimeModel{{ID: "gemini-pro", Label: "Gemini Pro"}},
	}
	diag.applyReadyIdentity(outcome)
	if !reflect.DeepEqual(diag.AvailableCommands, commands) {
		t.Fatalf("diag.AvailableCommands = %#v, want %#v", diag.AvailableCommands, commands)
	}

	encoded, err := DiagnosticsJSON([]RuntimeDiagnostic{diag})
	if err != nil {
		t.Fatalf("DiagnosticsJSON: %v", err)
	}
	var decoded []map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal diagnostics JSON: %v", err)
	}
	if len(decoded) != 1 {
		t.Fatalf("decoded len = %d, want 1", len(decoded))
	}
	rawCmds, ok := decoded[0]["available_commands"]
	if !ok {
		t.Fatalf("expected available_commands key in DiagnosticsJSON: %s", string(encoded))
	}
	roundTripBytes, err := json.Marshal(rawCmds)
	if err != nil {
		t.Fatal(err)
	}
	var roundTrip []RuntimeCommand
	if err := json.Unmarshal(roundTripBytes, &roundTrip); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(roundTrip, commands) {
		t.Fatalf("round-trip available_commands = %#v, want %#v", roundTrip, commands)
	}

	// Empty AvailableCommands is omitted cleanly for backward compatibility.
	emptyEncoded, err := DiagnosticsJSON([]RuntimeDiagnostic{{
		Type:     "codex",
		Status:   "ready",
		Protocol: "app-server",
		Models:   []RuntimeModel{},
	}})
	if err != nil {
		t.Fatalf("DiagnosticsJSON(empty): %v", err)
	}
	var emptyDecoded []map[string]any
	if err := json.Unmarshal(emptyEncoded, &emptyDecoded); err != nil {
		t.Fatal(err)
	}
	if _, exists := emptyDecoded[0]["available_commands"]; exists {
		t.Fatalf("expected available_commands omitted when empty: %s", string(emptyEncoded))
	}
}

func TestExecutorForwardsRuntimeDirectivesToNativeRunSpec(t *testing.T) {
	var captured *native.RuntimeDirectives
	exec := Executor{
		NewBackend: func(kind string, _ native.Profile) (native.Runtime, error) {
			return fakeNativeRuntimeFunc(func(_ context.Context, _ string, spec native.RunSpec) (*native.Run, error) {
				captured = spec.RuntimeDirectives
				events := make(chan native.Event)
				close(events)
				outcome := make(chan native.Outcome, 1)
				outcome <- native.Outcome{Status: "completed", Output: "ok", ExitConfirmed: true}
				close(outcome)
				return &native.Run{Events: events, Outcome: outcome}, nil
			}), nil
		},
	}
	dir := &RuntimeDirectives{
		Runtime:    "antigravity",
		Commands:   []string{"/goal"},
		PromptBody: "Ship PR 1",
	}
	run, err := exec.Start(context.Background(), OperationSpec{
		OperationKind:     "run.start",
		Provider:          "antigravity",
		ExecutablePath:    "/local/bin/agy",
		WorkingDirectory:  t.TempDir(),
		Prompt:            "Context prompt",
		RuntimeDirectives: dir,
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start: %v", err)
	}
	res := <-run.Result
	if res.Status != "completed" {
		t.Fatalf("res = %+v, want completed", res)
	}
	if !reflect.DeepEqual(captured, dir) {
		t.Fatalf("captured RuntimeDirectives = %#v, want %#v", captured, dir)
	}
	if captured == dir {
		t.Fatal("expected RuntimeDirectives to be cloned before passing to native.RunSpec")
	}
}

type fakeNativeRuntimeFunc func(context.Context, string, native.RunSpec) (*native.Run, error)

func (f fakeNativeRuntimeFunc) Start(ctx context.Context, prompt string, spec native.RunSpec) (*native.Run, error) {
	return f(ctx, prompt, spec)
}
