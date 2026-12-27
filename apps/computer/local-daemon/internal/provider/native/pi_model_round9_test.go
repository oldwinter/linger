package native

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// TestPiContinuationStopHookBlockRejectsDriftedModelWithoutSecondPrompt
// reproduces Codex Round-9 P1-4 (Stop Hook block path): after Turn 1 completes
// on pinned model A, if the Stop Hook switches PI_FAKE_STATE_MODEL_FILE to
// model B (or empty model ID) and returns Action="block", pi_finish.go MUST
// re-query get_state before the second prompt, fail closed on mismatch, and
// NEVER emit a second prompt RPC command.
func TestPiContinuationStopHookBlockRejectsDriftedModelWithoutSecondPrompt(t *testing.T) {
	t.Parallel()
	const (
		requestedModelA = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
		driftedModelB   = "localmodels-lib-qwen3-model-b/Qwen3-Model-B"
	)

	for _, tc := range []struct {
		name         string
		driftedState string
	}{
		{name: "drifted_to_managed_model_B", driftedState: driftedModelB},
		{name: "drifted_to_empty_model_id", driftedState: "localmodels/"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			stateModelFile := filepath.Join(tmp, "state-model.txt")
			commandsFile := filepath.Join(tmp, "commands.log")
			promptFile := filepath.Join(tmp, "last-prompt.txt")
			if err := os.WriteFile(stateModelFile, []byte(requestedModelA), 0o600); err != nil {
				t.Fatal(err)
			}

			h := piNewHarness(t, "finish", map[string]string{
				piFakeLogEnv:               commandsFile,
				piFakeRecordEnv:            promptFile,
				"PI_FAKE_STATE_MODEL_FILE": stateModelFile,
			})
			var stopCalls atomic.Int32
			run := h.start(t.Context(), "initial prompt", RunSpec{
				Model: requestedModelA,
				StopHook: func(context.Context, StopHookRequest) StopHookDecision {
					if stopCalls.Add(1) == 1 {
						if err := os.WriteFile(stateModelFile, []byte(tc.driftedState), 0o600); err != nil {
							t.Errorf("write drifted state model: %v", err)
						}
						return StopHookDecision{
							Action: "block",
							Reason: "continuation prompt must not be sent",
						}
					}
					return StopHookDecision{Action: "allow"}
				},
			})
			_, outcome := piCollect(t, run)
			if outcome.Status != statusFailed {
				t.Fatalf("expected statusFailed when StopHook continuation drifted to %q, got %+v", tc.driftedState, outcome)
			}
			if !strings.Contains(outcome.Error, errPiModelMismatch.Error()) {
				t.Fatalf("outcome.Error = %q, want substring %q", outcome.Error, errPiModelMismatch.Error())
			}

			commandsRaw, err := os.ReadFile(commandsFile)
			if err != nil {
				t.Fatalf("read commands log: %v", err)
			}
			getStateCount := 0
			promptCount := 0
			for _, line := range strings.Fields(string(commandsRaw)) {
				switch line {
				case "get_state":
					getStateCount++
				case "prompt":
					promptCount++
				}
			}
			if getStateCount < 2 {
				t.Fatalf("expected get_state before both initial and continuation prompt, got %d; log=%q", getStateCount, string(commandsRaw))
			}
			if promptCount != 1 {
				t.Fatalf("must NOT send second prompt on drifted StopHook continuation; promptCount=%d log=%q", promptCount, string(commandsRaw))
			}

			lastPrompt, err := os.ReadFile(promptFile)
			if err != nil {
				t.Fatalf("read last-prompt file: %v", err)
			}
			if string(lastPrompt) != "initial prompt" {
				t.Fatalf("lastPrompt = %q, want only initial prompt", string(lastPrompt))
			}
		})
	}
}

// TestPiInvalidToolCallRetryRejectsDriftedModelWithoutSecondPrompt reproduces
// Codex Round-9 P1-4 (invalid_tool_call retry path): when prompt 1 fails with
// invalid_tool_call and Pi's live model drifts to B (or empty ID) before the
// retry prompt, pi_finish.go MUST re-query get_state, fail closed on mismatch,
// and NEVER send the retry prompt.
func TestPiInvalidToolCallRetryRejectsDriftedModelWithoutSecondPrompt(t *testing.T) {
	t.Parallel()
	const (
		requestedModelA = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
		driftedModelB   = "localmodels-lib-qwen3-model-b/Qwen3-Model-B"
	)

	for _, tc := range []struct {
		name         string
		driftedState string
	}{
		{name: "drifted_to_managed_model_B", driftedState: driftedModelB},
		{name: "drifted_to_empty_model_id", driftedState: "localmodels/"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			stateModelFile := filepath.Join(tmp, "state-model.txt")
			commandsFile := filepath.Join(tmp, "commands.log")
			promptFile := filepath.Join(tmp, "last-prompt.txt")
			if err := os.WriteFile(stateModelFile, []byte(requestedModelA), 0o600); err != nil {
				t.Fatal(err)
			}

			h := piNewHarness(t, "invalid-tool-call-recover", map[string]string{
				piFakeLogEnv:               commandsFile,
				piFakeRecordEnv:            promptFile,
				"PI_FAKE_STATE_MODEL_FILE": stateModelFile,
				"PI_FAKE_DRIFT_STATE_MODEL_AFTER_FIRST_PROMPT": tc.driftedState,
			})
			run := h.start(t.Context(), "call a tool", RunSpec{
				AssignSessionID: "itc-drift-" + tc.name,
				Model:           requestedModelA,
			})
			_, outcome := piCollect(t, run)
			if outcome.Status != statusFailed {
				t.Fatalf("expected statusFailed when invalid_tool_call retry drifted to %q, got %+v", tc.driftedState, outcome)
			}
			if !strings.Contains(outcome.Error, errPiModelMismatch.Error()) {
				t.Fatalf("outcome.Error = %q, want substring %q", outcome.Error, errPiModelMismatch.Error())
			}

			commandsRaw, err := os.ReadFile(commandsFile)
			if err != nil {
				t.Fatalf("read commands log: %v", err)
			}
			getStateCount := 0
			promptCount := 0
			for _, line := range strings.Fields(string(commandsRaw)) {
				switch line {
				case "get_state":
					getStateCount++
				case "prompt":
					promptCount++
				}
			}
			if getStateCount < 2 {
				t.Fatalf("expected get_state before both initial and retry prompt, got %d; log=%q", getStateCount, string(commandsRaw))
			}
			if promptCount != 1 {
				t.Fatalf("must NOT send retry prompt on drifted model; promptCount=%d log=%q", promptCount, string(commandsRaw))
			}

			lastPrompt, err := os.ReadFile(promptFile)
			if err != nil {
				t.Fatalf("read last-prompt file: %v", err)
			}
			if string(lastPrompt) != "call a tool" {
				t.Fatalf("lastPrompt = %q, want only initial prompt", string(lastPrompt))
			}
		})
	}
}
