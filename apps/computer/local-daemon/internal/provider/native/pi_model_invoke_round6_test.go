package native

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInvokePiModelPassesPinnedLocalModelFlag(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const pinnedModel = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
	argvFile := filepath.Join(t.TempDir(), "argv.txt")
	outcome, reportedModel, err := InvokePiModel(t.Context(), Profile{
		Program: program,
		Env: withFakeGoRace(map[string]string{
			piFakeEnv:             "invoke-clamp",
			piFakeArgvEnv:         argvFile,
			"PI_FAKE_STATE_MODEL": pinnedModel,
		}),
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
	t.Parallel()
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
					Env: withFakeGoRace(map[string]string{
						piFakeEnv:             "invoke-clamp",
						piFakeLogEnv:          commandsFile,
						"PI_FAKE_STATE_MODEL": tc.reportedState,
					}),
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
					Environment: withFakeGoRace(map[string]string{
						fixtureEnvKey:                 "pi-model-session",
						piFakeLogEnv:                  commandsFile,
						piSessionFixtureRecordEnv:     recordFile,
						piSessionFixtureStateModelEnv: tc.reportedState,
					}),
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

func TestInvokePiModelLocalConstraintRejectsEmptyDefaultAndByokModels(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	reqEndpoint := &piProviderEndpointMeta{BaseURL: "http://127.0.0.1:18100/v1"}

	// Empty, pi-default, and BYOK models must be rejected BEFORE launching Pi
	// whenever LocalOnly=true applies.
	for _, badModel := range []string{"", "pi-default", "default", "localmodels-byok/o3", "extgw-magpie/gpt-4o"} {
		commandsFile := filepath.Join(t.TempDir(), "commands.log")
		_, _, err := invokePiModelStreaming(t.Context(), Profile{
			Program:     program,
			LocalEngine: "llama.cpp",
			LocalOnly:   true,
			Env: withFakeGoRace(map[string]string{
				piFakeEnv:             "invoke-clamp",
				piFakeLogEnv:          commandsFile,
				"PI_FAKE_STATE_MODEL": "localmodels-byok/o3",
			}),
		}, t.TempDir(), t.TempDir(), "", "", badModel, "hello", "low", nil, reqEndpoint)
		if err == nil {
			t.Fatalf("expected local constraint to reject model %q", badModel)
		}
		if _, statErr := os.Stat(commandsFile); statErr == nil {
			t.Fatalf("local constraint must reject %q BEFORE spawning Pi", badModel)
		}
	}

	// Even when a valid local model is requested, if Pi's get_state resolves to a
	// managed BYOK provider, LocalOnly=true rejects it before prompting.
	commandsFile := filepath.Join(t.TempDir(), "byok-resolved.log")
	_, _, err = invokePiModelStreaming(t.Context(), Profile{
		Program:     program,
		LocalEngine: "llama.cpp",
		LocalOnly:   true,
		Env: withFakeGoRace(map[string]string{
			piFakeEnv:             "invoke-clamp",
			piFakeLogEnv:          commandsFile,
			"PI_FAKE_STATE_MODEL": "localmodels-byok/o3",
		}),
	}, t.TempDir(), t.TempDir(), "", "", "localmodels-lib-spark/Spark-X2.6-4B", "hello", "low", nil, nil)
	if err == nil {
		t.Fatal("expected local constraint to reject BYOK resolved state")
	}
	if raw, readErr := os.ReadFile(commandsFile); readErr == nil && strings.Contains(string(raw), "prompt") {
		t.Fatalf("must not send prompt when Pi resolved BYOK under local constraint: %q", string(raw))
	}
}

func TestInvokePiModelDecouplesLocalEngineFromLocalOnlyForPolyStrataBYOK(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const byokModel = "localmodels-byok/demo"

	// P1-1: PolyStrata BYOK populates Profile.LocalEngine="polystrata" while
	// LocalOnly=false — ordinary BYOK invocation MUST succeed cleanly.
	outcome, reportedModel, err := InvokePiModel(t.Context(), Profile{
		Program:     program,
		LocalEngine: "polystrata",
		LocalOnly:   false,
		Env: withFakeGoRace(map[string]string{
			piFakeEnv:             "invoke-clamp",
			"PI_FAKE_STATE_MODEL": byokModel,
		}),
	}, t.TempDir(), t.TempDir(), "", byokModel, "hello", "low")
	if err != nil || outcome.Status != statusCompleted {
		t.Fatalf("expected LocalOnly=false PolyStrata BYOK %q to succeed, got outcome=%+v err=%v", byokModel, outcome, err)
	}
	if reportedModel != byokModel {
		t.Fatalf("reportedModel = %q, want %q", reportedModel, byokModel)
	}

	// Same PolyStrata BYOK with LocalOnly=true MUST be rejected BEFORE spawning Pi.
	commandsFile := filepath.Join(t.TempDir(), "polystrata-localonly.log")
	_, _, err = InvokePiModel(t.Context(), Profile{
		Program:     program,
		LocalEngine: "polystrata",
		LocalOnly:   true,
		Env: withFakeGoRace(map[string]string{
			piFakeEnv:             "invoke-clamp",
			piFakeLogEnv:          commandsFile,
			"PI_FAKE_STATE_MODEL": byokModel,
		}),
	}, t.TempDir(), t.TempDir(), "", byokModel, "hello", "low")
	if err == nil {
		t.Fatalf("expected LocalOnly=true to reject PolyStrata BYOK %q", byokModel)
	}
	if _, statErr := os.Stat(commandsFile); statErr == nil {
		t.Fatalf("LocalOnly=true must reject %q BEFORE spawning Pi", byokModel)
	}
}
