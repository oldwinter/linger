package native

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPiModelSessionReusedTurnRejectsModelDriftWithoutPrompt(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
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
			recordFile := filepath.Join(tmp, "records.jsonl")
			if err := os.WriteFile(stateModelFile, []byte(requestedModelA), 0o600); err != nil {
				t.Fatal(err)
			}

			sessions := &PiModelSessions{}
			defer sessions.Close()
			rt := PiModelRuntime{
				Executable: program,
				Model:      requestedModelA,
				Dir:        t.TempDir(),
				Root:       t.TempDir(),
				Environment: withFakeGoRace(map[string]string{
					fixtureEnvKey:                     "pi-model-session",
					piFakeLogEnv:                      commandsFile,
					piSessionFixtureRecordEnv:         recordFile,
					piSessionFixtureStateModelFileEnv: stateModelFile,
				}),
			}

			// Turn 1: get_state returns A, prompt succeeds, session is retained.
			ans1, err := sessions.Run(t.Context(), rt, PiModelCall{
				Session: "reuse-drift-session",
				Input:   "turn 1",
				Effort:  "low",
			})
			if err != nil {
				t.Fatalf("turn 1 failed: %v", err)
			}
			if !ans1.SessionRetained || ans1.SessionInstanceID == "" {
				t.Fatalf("expected turn 1 session retained, got %+v", ans1)
			}

			// Drift Pi's live get_state before Turn 2 on the reused same-signature session.
			if err := os.WriteFile(stateModelFile, []byte(tc.driftedState), 0o600); err != nil {
				t.Fatal(err)
			}

			ans2, err := sessions.Run(t.Context(), rt, PiModelCall{
				Session:                   "reuse-drift-session",
				ExpectedSessionInstanceID: ans1.SessionInstanceID,
				Input:                     "turn 2 must not be sent",
				Effort:                    "low",
			})
			if err == nil {
				t.Fatalf("expected turn 2 to fail closed on drifted model %q, got answer=%+v", tc.driftedState, ans2)
			}
			if !errors.Is(err, errPiModelMismatch) {
				t.Fatalf("turn 2 err = %v, want errPiModelMismatch", err)
			}
			if ans2.SessionRetained {
				t.Fatalf("drifted session must be retired and evicted, got SessionRetained=true")
			}

			commandsRaw, readErr := os.ReadFile(commandsFile)
			if readErr != nil {
				t.Fatalf("read commands log: %v", readErr)
			}
			getStateCount := 0
			promptCount := 0
			for _, line := range strings.Split(strings.TrimSpace(string(commandsRaw)), "\n") {
				switch strings.TrimSpace(line) {
				case "get_state":
					getStateCount++
				case "prompt":
					promptCount++
				}
			}
			if getStateCount < 2 {
				t.Fatalf("expected get_state on both turn 1 and reused turn 2, got %d; log=%q", getStateCount, string(commandsRaw))
			}
			if promptCount != 1 {
				t.Fatalf("must NOT send prompt on drifted turn 2; promptCount=%d log=%q", promptCount, string(commandsRaw))
			}

			recorded, readRecErr := os.ReadFile(recordFile)
			if readRecErr != nil {
				t.Fatalf("read record file: %v", readRecErr)
			}
			if strings.Contains(string(recorded), "turn 2 must not be sent") {
				t.Fatalf("drifted turn 2 prompt reached fake Pi: %s", string(recorded))
			}
		})
	}
}

func TestPiNormalRunRejectsMismatchedOrEmptyModelFreshAndReused(t *testing.T) {
	const (
		requestedModelA = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
		driftedModelB   = "localmodels-lib-qwen3-model-b/Qwen3-Model-B"
	)

	t.Run("fresh_run_rejects_managed_model_B_and_empty_model_id", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			reportedState string
		}{
			{name: "different_managed_model_B", reportedState: driftedModelB},
			{name: "empty_model_id", reportedState: "localmodels/"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				commandsFile := filepath.Join(t.TempDir(), "commands.log")
				h := piNewHarness(t, "ok", map[string]string{
					piFakeLogEnv:          commandsFile,
					"PI_FAKE_STATE_MODEL": tc.reportedState,
				})
				run := h.start(t.Context(), "must not run", RunSpec{Model: requestedModelA})
				_, outcome := piCollect(t, run)
				if outcome.Status != statusFailed {
					t.Fatalf("expected statusFailed when get_state returned %q for requested %q, got %+v",
						tc.reportedState, requestedModelA, outcome)
				}
				commandsRaw, readErr := os.ReadFile(commandsFile)
				if readErr != nil {
					t.Fatalf("read commands log %q: %v", commandsFile, readErr)
				}
				if !strings.Contains(string(commandsRaw), "get_state") {
					t.Fatalf("expected get_state before failing closed; commands=%q", string(commandsRaw))
				}
				if strings.Contains(string(commandsRaw), "prompt") {
					t.Fatalf("must NOT send prompt on model mismatch %q; commands=%q", tc.reportedState, string(commandsRaw))
				}
			})
		}
	})

	t.Run("reused_resident_run_rejects_drifted_model_B_and_empty_model_id", func(t *testing.T) {
		for _, tc := range []struct {
			name         string
			driftedState string
		}{
			{name: "drifted_to_managed_model_B", driftedState: driftedModelB},
			{name: "drifted_to_empty_model_id", driftedState: "localmodels/"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tmp := t.TempDir()
				stateModelFile := filepath.Join(tmp, "resident-state-model.txt")
				commandsFile := filepath.Join(tmp, "resident-commands.log")
				if err := os.WriteFile(stateModelFile, []byte(requestedModelA), 0o600); err != nil {
					t.Fatal(err)
				}
				h := piNewResidentHome(t, map[string]string{
					piFakeLogEnv:                commandsFile,
					piResidentStateModelFileEnv: stateModelFile,
				})

				// Turn 1 parks a live resident running pinned model A.
				proc := h.createParked("reuse-model-drift", RunSpec{Model: requestedModelA})
				if h.lines("spawn") != 1 || h.lines("prompt") != 1 {
					t.Fatalf("turn 1 unexpected counts: spawns=%d prompts=%d", h.lines("spawn"), h.lines("prompt"))
				}

				// Drift live Pi get_state before Turn 2 reuses the parked resident.
				if err := os.WriteFile(stateModelFile, []byte(tc.driftedState), 0o600); err != nil {
					t.Fatal(err)
				}

				_, err := h.runtime().Start(t.Context(), "turn 2 must not run", RunSpec{
					Dir:      h.dir,
					ResumeID: "reuse-model-drift",
					Model:    requestedModelA,
				})
				if err == nil {
					t.Fatalf("expected reused resident Start to fail closed on drifted model %q", tc.driftedState)
				}
				if !errors.Is(err, errPiModelMismatch) {
					t.Fatalf("reused resident err = %v, want errPiModelMismatch", err)
				}
				if h.parked("reuse-model-drift") != nil {
					t.Fatal("drifted resident must be retired and removed from resident table")
				}
				piAwaitGone(t, proc)

				commandsRaw, readErr := os.ReadFile(commandsFile)
				if readErr != nil {
					t.Fatalf("read resident commands log: %v", readErr)
				}
				getStateCount := 0
				promptCount := 0
				for _, line := range strings.Split(strings.TrimSpace(string(commandsRaw)), "\n") {
					switch strings.TrimSpace(line) {
					case "get_state":
						getStateCount++
					case "prompt":
						promptCount++
					}
				}
				if getStateCount < 2 {
					t.Fatalf("expected get_state on both turn 1 and reused turn 2, got %d; log=%q", getStateCount, string(commandsRaw))
				}
				if promptCount != 1 || h.lines("prompt") != 1 {
					t.Fatalf("must NOT send prompt on drifted reused turn; promptCount=%d residentPrompts=%d log=%q",
						promptCount, h.lines("prompt"), string(commandsRaw))
				}
			})
		}
	})
}
