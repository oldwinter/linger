package native

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInvokePiModelPassesPinnedLocalModelFlag(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const pinnedModel = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
	argvFile := filepath.Join(t.TempDir(), "argv.txt")
	outcome, reportedModel, err := InvokePiModel(t.Context(), Profile{
		Program: program,
		Env: map[string]string{
			piFakeEnv:             "invoke-clamp",
			piFakeArgvEnv:         argvFile,
			"PI_FAKE_STATE_MODEL": pinnedModel,
		},
	}, t.TempDir(), t.TempDir(), "", pinnedModel, "hello", "low")
	if err != nil || outcome.Status != statusCompleted {
		t.Fatalf("InvokePiModel(%q) = %+v, err=%v", pinnedModel, outcome, err)
	}
	if reportedModel != pinnedModel {
		t.Fatalf("reportedModel = %q, want %q", reportedModel, pinnedModel)
	}
	rawArgv, err := os.ReadFile(argvFile)
	if err != nil {
		t.Fatalf("read argv file: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
	foundFlag := false
	for i := 0; i+1 < len(lines); i++ {
		if lines[i] == "--model" && lines[i+1] == pinnedModel {
			foundFlag = true
			break
		}
	}
	if !foundFlag {
		t.Fatalf("expected Pi argv to include --model %q, got %q", pinnedModel, lines)
	}
}

func TestInvokePiModelAndSessionRejectMismatchedResolvedModelWithoutPrompt(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const (
		requestedModelA = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
		reportedModelB  = "localmodels-lib-qwen3-model-b/Qwen3-Model-B"
	)

	t.Run("invoke_rejects_model_B_when_requiredEndpoint_is_nil", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			reportedState string
		}{
			{name: "different_model_B", reportedState: reportedModelB},
			{name: "default_spark_model", reportedState: "localmodels/Spark-X2.6-4B-Q8_0"},
			{name: "empty_model_id", reportedState: "localmodels/"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				commandsFile := filepath.Join(t.TempDir(), "commands.log")
				_, _, err := InvokePiModel(t.Context(), Profile{
					Program: program,
					Env: map[string]string{
						piFakeEnv:             "invoke-clamp",
						piFakeLogEnv:          commandsFile,
						"PI_FAKE_STATE_MODEL": tc.reportedState,
					},
				}, t.TempDir(), t.TempDir(), "", requestedModelA, "hello", "low")
				if err == nil {
					t.Fatalf("expected fail-closed error when Pi get_state returned %q for requested %q", tc.reportedState, requestedModelA)
				}
				commands, readErr := os.ReadFile(commandsFile)
				if readErr != nil {
					t.Fatalf("read commands log %q: %v", commandsFile, readErr)
				}
				if !strings.Contains(string(commands), "get_state") {
					t.Fatalf("expected Pi get_state to execute before failing closed; commands=%q", string(commands))
				}
				if strings.Contains(string(commands), "prompt") {
					t.Fatalf("must NOT send prompt when Pi resolved wrong model %q; commands=%q", tc.reportedState, string(commands))
				}
			})
		}
	})

	t.Run("session_rejects_model_B_without_sending_prompt", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			reportedState string
		}{
			{name: "different_model_B", reportedState: reportedModelB},
			{name: "empty_model_id", reportedState: "localmodels/"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				recordFile := filepath.Join(t.TempDir(), "session-record.jsonl")
				commandsFile := filepath.Join(t.TempDir(), "session-commands.log")
				sessions := &PiModelSessions{}
				defer sessions.Close()
				_, err := sessions.Run(t.Context(), PiModelRuntime{
					Executable: program,
					Model:      requestedModelA,
					Dir:        t.TempDir(),
					Root:       t.TempDir(),
					Environment: map[string]string{
						fixtureEnvKey:                 "pi-model-session",
						piFakeLogEnv:                  commandsFile,
						piSessionFixtureRecordEnv:     recordFile,
						piSessionFixtureStateModelEnv: tc.reportedState,
					},
				}, PiModelCall{
					Session: "session-mismatch-check",
					Input:   "hello",
					Effort:  "low",
				})
				if err == nil {
					t.Fatalf("expected PiModelSessions.Run to fail closed when get_state returned %q for requested %q", tc.reportedState, requestedModelA)
				}
				commands, readErr := os.ReadFile(commandsFile)
				if readErr != nil {
					t.Fatalf("read session commands log %q: %v", commandsFile, readErr)
				}
				if !strings.Contains(string(commands), "get_state") {
					t.Fatalf("expected session get_state to execute before failing closed; commands=%q", string(commands))
				}
				if strings.Contains(string(commands), "prompt") {
					t.Fatalf("must NOT send prompt on session model mismatch; commands=%q", string(commands))
				}
				if recorded, err := os.ReadFile(recordFile); err == nil && len(strings.TrimSpace(string(recorded))) > 0 {
					t.Fatalf("must NOT record prompt on session model mismatch; recorded=%q", string(recorded))
				}
			})
		}
	})
}
