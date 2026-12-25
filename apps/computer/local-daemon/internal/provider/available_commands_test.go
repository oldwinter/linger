package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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

func TestDiagnosticsJSONRedactsAndBoundsAvailableCommandsWithoutMutatingCaller(t *testing.T) {
	secret := "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890"
	origHint := "token " + secret + "\x00\x1b[31m\r\n" + strings.Repeat("x", native.MaxACPCommandHintRunes+40)
	origDesc := "use " + secret + "\x00\x1b[31mred\x1b[0m\r\n" + strings.Repeat("y", native.MaxACPCommandDescriptionRunes+40)

	inputCmds := make([]RuntimeCommand, 0, native.MaxACPAvailableCommands+10)
	inputCmds = append(inputCmds,
		RuntimeCommand{Name: strings.Repeat("z", native.MaxACPCommandNameLen+1), Description: "dropped"},
		RuntimeCommand{Name: "/Goal", Description: origDesc, Input: &RuntimeCommandInput{Hint: origHint}},
	)
	for i := range native.MaxACPAvailableCommands + 5 {
		inputCmds = append(inputCmds, RuntimeCommand{Name: fmt.Sprintf("cmd-%d", i), Description: "ok"})
	}
	caller := []RuntimeDiagnostic{{
		Type:              "antigravity",
		Status:            "ready",
		Protocol:          "acp",
		Models:            []RuntimeModel{},
		AvailableCommands: inputCmds,
	}}

	encoded, err := DiagnosticsJSON(caller)
	if err != nil {
		t.Fatalf("DiagnosticsJSON: %v", err)
	}
	if strings.Contains(string(encoded), secret) {
		t.Fatalf("DiagnosticsJSON leaked secret in available_commands: %s", string(encoded))
	}
	var wire []RuntimeDiagnostic
	if err := json.Unmarshal(encoded, &wire); err != nil {
		t.Fatalf("unmarshal wire diagnostics: %v", err)
	}
	if len(wire) != 1 || len(wire[0].AvailableCommands) != native.MaxACPAvailableCommands {
		t.Fatalf("wire available_commands count = %d, want %d", len(wire[0].AvailableCommands), native.MaxACPAvailableCommands)
	}
	first := wire[0].AvailableCommands[0]
	if first.Name != "goal" {
		t.Fatalf("first.Name = %q, want goal", first.Name)
	}
	if utf8.RuneCountInString(first.Description) > native.MaxACPCommandDescriptionRunes {
		t.Fatalf("description runes = %d, want <= %d", utf8.RuneCountInString(first.Description), native.MaxACPCommandDescriptionRunes)
	}
	if strings.ContainsAny(first.Description, "\x00\x1b\r\n") {
		t.Fatalf("description still contains control chars: %q", first.Description)
	}
	if first.Input == nil || utf8.RuneCountInString(first.Input.Hint) > native.MaxACPCommandHintRunes {
		t.Fatalf("hint = %+v, want <= %d runes", first.Input, native.MaxACPCommandHintRunes)
	}
	if strings.ContainsAny(first.Input.Hint, "\x00\x1b\r\n") {
		t.Fatalf("hint still contains control chars: %q", first.Input.Hint)
	}

	// Verify caller slice was never mutated.
	if caller[0].AvailableCommands[1].Name != "/Goal" || caller[0].AvailableCommands[1].Description != origDesc || caller[0].AvailableCommands[1].Input.Hint != origHint {
		t.Fatal("DiagnosticsJSON mutated caller AvailableCommands slice")
	}
}

func TestPreserveInconclusiveIdentityPreservesAvailableCommands(t *testing.T) {
	prevCmds := []RuntimeCommand{
		{Name: "goal", Description: "Run until done", Input: &RuntimeCommandInput{Hint: "objective"}},
		{Name: "plan", Description: "Plan carefully"},
	}
	previous := RuntimeDiagnostic{
		Type:                   "antigravity",
		Status:                 "ready",
		Protocol:               "acp",
		Version:                "1.6.4",
		ExecutablePath:         "/usr/local/bin/agy",
		AccountEmail:           "user@example.com",
		AccountKeyHash:         "hash-1",
		AccountIdentityKnown:   true,
		AntigravityLoginSource: localworkspace.AntigravityStorageKeychain,
		AvailableCommands:      native.CloneRuntimeCommands(prevCmds),
	}

	t.Run("ready_inconclusive_with_empty_commands_preserves_and_clones", func(t *testing.T) {
		current := RuntimeDiagnostic{
			Type:                        "antigravity",
			Status:                      "ready",
			Protocol:                    "acp",
			Version:                     "1.6.4",
			ExecutablePath:              "/usr/local/bin/agy",
			AccountIdentityInconclusive: true,
		}
		current.PreserveInconclusiveIdentity(previous)
		if !reflect.DeepEqual(current.AvailableCommands, prevCmds) {
			t.Fatalf("current.AvailableCommands = %#v, want %#v", current.AvailableCommands, prevCmds)
		}
		// Mutating current must not alias previous.
		current.AvailableCommands[0].Input.Hint = "mutated"
		if previous.AvailableCommands[0].Input.Hint != "objective" {
			t.Fatal("PreserveInconclusiveIdentity aliased previous.AvailableCommands")
		}
	})

	t.Run("error_inconclusive_clones_previous_commands", func(t *testing.T) {
		current := RuntimeDiagnostic{
			Type:                        "antigravity",
			Status:                      "error",
			Protocol:                    "acp",
			Version:                     "1.6.4",
			ExecutablePath:              "/usr/local/bin/agy",
			AccountIdentityInconclusive: true,
		}
		current.PreserveInconclusiveIdentity(previous)
		if !reflect.DeepEqual(current.AvailableCommands, prevCmds) {
			t.Fatalf("current.AvailableCommands = %#v, want %#v", current.AvailableCommands, prevCmds)
		}
		current.AvailableCommands[0].Input.Hint = "mutated-error"
		if previous.AvailableCommands[0].Input.Hint != "objective" {
			t.Fatal("PreserveInconclusiveIdentity(error) aliased previous.AvailableCommands")
		}
	})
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
