package native

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestWarmupPiPrefix(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extDir := filepath.Join(temp, "tools", "ext")
	if err := os.MkdirAll(extDir, 0o700); err != nil {
		t.Fatal(err)
	}
	extPath := filepath.Join(extDir, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static prefix\n\n<!-- LINGER_STATIC_PREFIX_END -->"), 0o600); err != nil {
		t.Fatal(err)
	}
	pin := StrataPinSpec{
		Name:        "linger-meta",
		PrefillOnly: true,
		Resident:    "ram",
		Anchor:      "<!-- LINGER_STATIC_PREFIX_END -->",
	}

	baseTools := piBaseToolsFor(runtime.GOOS, false)
	for _, tc := range []struct {
		name      string
		mcpConfig json.RawMessage
		wantTools string
		wantMCP   bool
	}{
		{
			name:      "without_mcp",
			mcpConfig: nil,
			wantTools: baseTools,
			wantMCP:   false,
		},
		{
			name:      "with_mcp",
			mcpConfig: json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321/mcp/warmup","tool_timeout_sec":600}}}`),
			wantTools: baseTools + ",tool_search,mcp__*",
			wantMCP:   true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workDir := filepath.Join(temp, "work-"+tc.name)
			if err := os.MkdirAll(workDir, 0o700); err != nil {
				t.Fatal(err)
			}
			argvPath := filepath.Join(temp, "argv-"+tc.name+".txt")
			recordPath := filepath.Join(temp, "record-"+tc.name+".json")
			profile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: withFakeGoRace(map[string]string{
					piFakeEnv:       "prefix-warmup",
					piFakeArgvEnv:   argvPath,
					piFakeRecordEnv: recordPath,
					"NODE_PATH":     "/existing/node_modules",
				}),
			}
			if err := WarmupPiPrefix(t.Context(), profile, workDir, instructionsPath, "localmodels/test-qwen", "", pin, tc.mcpConfig); err != nil {
				t.Fatalf("WarmupPiPrefix: %v", err)
			}

			rawArgv, err := os.ReadFile(argvPath)
			if err != nil {
				t.Fatal(err)
			}
			argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
			for _, flag := range []string{"--mode", "--no-session", "--system-prompt", "--model", "--extension", "--tools"} {
				if !slices.Contains(argv, flag) {
					t.Fatalf("missing flag %s in argv %q", flag, argv)
				}
			}
			toolsIdx := slices.Index(argv, "--tools")
			if toolsIdx < 0 || toolsIdx+1 >= len(argv) || argv[toolsIdx+1] != tc.wantTools {
				t.Fatalf("tools argv = %q, want %q", argv, tc.wantTools)
			}
			sysIdx := slices.Index(argv, "--system-prompt")
			if sysIdx < 0 || sysIdx+1 >= len(argv) || argv[sysIdx+1] != instructionsPath {
				t.Fatalf("system-prompt argv = %q, want %q", argv, instructionsPath)
			}
			extIdx := slices.Index(argv, "--extension")
			if extIdx < 0 || extIdx+1 >= len(argv) || argv[extIdx+1] != extPath {
				t.Fatalf("extension argv = %q, want %q", argv, extPath)
			}

			rawRecord, err := os.ReadFile(recordPath)
			if err != nil {
				t.Fatal(err)
			}
			var record struct {
				StrataPin         string `json:"strata_pin"`
				NodePath          string `json:"node_path"`
				InheritedNodePath string `json:"inherited_node_path"`
				Prompt            string `json:"prompt"`
				MCPConfigPath     string `json:"mcp_config_path"`
				MCPConfig         string `json:"mcp_config"`
				MCPConfigMode     uint32 `json:"mcp_config_mode"`
			}
			if err := json.Unmarshal(rawRecord, &record); err != nil {
				t.Fatal(err)
			}
			if record.Prompt != "." {
				t.Fatalf("prompt = %q, want \".\"", record.Prompt)
			}
			expectedModules := filepath.Join(filepath.Dir(extDir), "node_modules")
			if !strings.HasPrefix(record.NodePath, expectedModules) {
				t.Fatalf("NODE_PATH = %q, want prefix %q", record.NodePath, expectedModules)
			}
			if record.InheritedNodePath != "/existing/node_modules" {
				t.Fatalf("inherited NODE_PATH = %q", record.InheritedNodePath)
			}

			if !tc.wantMCP {
				if record.MCPConfigPath != "" || record.MCPConfig != "" {
					t.Fatalf("unexpected MCP env without config: path=%q config=%q", record.MCPConfigPath, record.MCPConfig)
				}
			} else {
				wantPath := filepath.Join(workDir, piMCPConfigName)
				if record.MCPConfigPath != wantPath {
					t.Fatalf("LINGER_PI_MANAGED_MCP_CONFIG = %q, want %q", record.MCPConfigPath, wantPath)
				}
				if record.MCPConfig != string(tc.mcpConfig) {
					t.Fatalf("written MCP config = %q, want %q", record.MCPConfig, tc.mcpConfig)
				}
				if record.MCPConfigMode != 0o600 {
					t.Fatalf("MCP config mode = %#o, want 0o600", record.MCPConfigMode)
				}
				if _, err := os.Stat(wantPath); !os.IsNotExist(err) {
					t.Fatalf("expected MCP config %s to be cleaned up, stat err = %v", wantPath, err)
				}
			}

			var decodedPin map[string]any
			if err := json.Unmarshal([]byte(record.StrataPin), &decodedPin); err != nil {
				t.Fatal(err)
			}
			if _, hasPersist := decodedPin["persist"]; hasPersist {
				t.Fatalf("strata_pin unexpectedly carried persist field: %s", record.StrataPin)
			}
			if decodedPin["name"] != "linger-meta" || decodedPin["prefill_only"] != true ||
				decodedPin["resident"] != "ram" || decodedPin["anchor"] != "<!-- LINGER_STATIC_PREFIX_END -->" {
				t.Fatalf("unexpected strata_pin payload: %#v", decodedPin)
			}
		})
	}
}

func TestWarmupPiPrefixCancelsCleanly(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static"), 0o600); err != nil {
		t.Fatal(err)
	}
	promptedPath := filepath.Join(temp, "prompted")

	profile := Profile{
		Program:             program,
		ManagedMCPExtension: extPath,
		Env: withFakeGoRace(map[string]string{
			piFakeEnv:    "prefix-warmup-cancel",
			piFakeLogEnv: promptedPath,
		}),
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	errCh := make(chan error, 1)
	go func() {
		errCh <- WarmupPiPrefix(ctx, profile, temp, instructionsPath, "localmodels/test", "", StrataPinSpec{
			Name:        "linger-meta",
			PrefillOnly: true,
			Resident:    "ram",
		}, nil)
	}()

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(promptedPath); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()

	select {
	case err := <-errCh:
		if err == nil {
			t.Fatal("expected cancellation error")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("WarmupPiPrefix did not unwind after context cancellation")
	}
}

func TestWarmupPiPrefixStopReasonHandling(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static"), 0o600); err != nil {
		t.Fatal(err)
	}
	pin := StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram"}

	t.Run("prefill_only_accepts_stop_reason_length", func(t *testing.T) {
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env:                 withFakeGoRace(map[string]string{piFakeEnv: "prefix-warmup-length"}),
		}
		if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil); err != nil {
			t.Fatalf("WarmupPiPrefix with prefill_only stopReason=length = %v, want nil", err)
		}
	})

	t.Run("stop_reason_error_fails_cleanly", func(t *testing.T) {
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env:                 withFakeGoRace(map[string]string{piFakeEnv: "prefix-warmup-error"}),
		}
		err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil)
		if err == nil || !strings.Contains(err.Error(), "exceed_context_size_error") {
			t.Fatalf("WarmupPiPrefix error = %v, want exceed_context_size_error failure", err)
		}
	})
}

func TestWarmupPiOMLXPrefix(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extDir := filepath.Join(temp, "tools", "ext")
	if err := os.MkdirAll(extDir, 0o700); err != nil {
		t.Fatal(err)
	}
	extPath := filepath.Join(extDir, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static prefix\n\n<!-- LINGER_STATIC_PREFIX_END -->"), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name              string
		contextWindow     int
		wantDeferExternal string
	}{
		{name: "64k_defers_external_mcp", contextWindow: 64 * 1024, wantDeferExternal: "1"},
		{name: "128k_defers_external_mcp", contextWindow: 128 * 1024, wantDeferExternal: "1"},
		{name: "200k_defers_external_mcp", contextWindow: 200 * 1024, wantDeferExternal: "1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workDir := filepath.Join(temp, "work-"+tc.name)
			if err := os.MkdirAll(workDir, 0o700); err != nil {
				t.Fatal(err)
			}
			argvPath := filepath.Join(temp, "argv-"+tc.name+".txt")
			recordPath := filepath.Join(temp, "record-"+tc.name+".json")
			profile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: withFakeGoRace(map[string]string{
					piFakeEnv:       "prefix-warmup-length",
					piFakeArgvEnv:   argvPath,
					piFakeRecordEnv: recordPath,
				}),
			}
			if err := WarmupPiOMLXPrefix(t.Context(), profile, workDir, instructionsPath, "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e", nil, PiOMLXWarmupOptions{ContextWindow: tc.contextWindow}); err != nil {
				t.Fatalf("WarmupPiOMLXPrefix: %v", err)
			}
			rawArgv, err := os.ReadFile(argvPath)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(rawArgv), "--skill") {
				t.Fatalf("oMLX warmup must not pass --skill: %q", rawArgv)
			}
			rawRecord, err := os.ReadFile(recordPath)
			if err != nil {
				t.Fatal(err)
			}
			var record struct {
				StrataPin        string `json:"strata_pin"`
				OMLXWarmup       string `json:"omlx_warmup"`
				DeferExternalMCP string `json:"defer_external_mcp"`
			}
			if err := json.Unmarshal(rawRecord, &record); err != nil {
				t.Fatal(err)
			}
			if record.StrataPin != "" {
				t.Fatalf("oMLX warmup must omit LINGER_PI_STRATA_PIN, got %q", record.StrataPin)
			}
			if record.OMLXWarmup != "1" {
				t.Fatalf("LINGER_PI_OMLX_WARMUP = %q, want 1", record.OMLXWarmup)
			}
			if record.DeferExternalMCP != tc.wantDeferExternal {
				t.Fatalf("LINGER_PI_DEFER_EXTERNAL_MCP = %q, want %q", record.DeferExternalMCP, tc.wantDeferExternal)
			}
		})
	}
}

func TestWarmupPiPrefixClearsCrossProtocolAmbientEnv(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static prefix"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("omlx_warmup_strips_inherited_strata_pin", func(t *testing.T) {
		recordPath := filepath.Join(temp, "omlx-strip-record.json")
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env: withFakeGoRace(map[string]string{
				piFakeEnv:         "prefix-warmup-length",
				piFakeRecordEnv:   recordPath,
				piStrataPinEnvKey: `{"name":"stale-pin","prefill_only":true}`,
			}),
		}
		if err := WarmupPiOMLXPrefix(t.Context(), profile, temp, instructionsPath, "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e", nil, PiOMLXWarmupOptions{ContextWindow: 64 * 1024}); err != nil {
			t.Fatalf("WarmupPiOMLXPrefix: %v", err)
		}
		raw, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		var record struct {
			StrataPin  string `json:"strata_pin"`
			OMLXWarmup string `json:"omlx_warmup"`
		}
		if err := json.Unmarshal(raw, &record); err != nil {
			t.Fatal(err)
		}
		if record.StrataPin != "" || record.OMLXWarmup != "1" {
			t.Fatalf("oMLX warmup leaked strata_pin: %+v", record)
		}
	})

	t.Run("strata_warmup_strips_inherited_omlx_warmup", func(t *testing.T) {
		recordPath := filepath.Join(temp, "strata-strip-record.json")
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env: withFakeGoRace(map[string]string{
				piFakeEnv:          "prefix-warmup",
				piFakeRecordEnv:    recordPath,
				piOMLXWarmupEnvKey: "1",
			}),
		}
		pin := StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram"}
		if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil); err != nil {
			t.Fatalf("WarmupPiPrefix: %v", err)
		}
		raw, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		var record struct {
			StrataPin  string `json:"strata_pin"`
			OMLXWarmup string `json:"omlx_warmup"`
		}
		if err := json.Unmarshal(raw, &record); err != nil {
			t.Fatal(err)
		}
		if record.OMLXWarmup != "" || record.StrataPin == "" {
			t.Fatalf("Strata warmup leaked omlx_warmup: %+v", record)
		}
	})
}

func TestWarmupPiPrefixEffortAndDiskPin(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static"), 0o600); err != nil {
		t.Fatal(err)
	}

	argvPath := filepath.Join(temp, "argv.txt")
	recordPath := filepath.Join(temp, "record.json")
	profile := Profile{
		Program:             program,
		ManagedMCPExtension: extPath,
		Env: withFakeGoRace(map[string]string{
			piFakeEnv:       "prefix-warmup-reasoning",
			piFakeArgvEnv:   argvPath,
			piFakeRecordEnv: recordPath,
		}),
	}
	pin := StrataPinSpec{
		Name:        "linger-meta-xhigh",
		PrefillOnly: true,
		Resident:    "disk",
		Anchor:      "<!-- LINGER_STATIC_PREFIX_END -->",
	}
	if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "xhigh", pin, nil); err != nil {
		t.Fatalf("WarmupPiPrefix xhigh disk: %v", err)
	}
	rawArgv, err := os.ReadFile(argvPath)
	if err != nil {
		t.Fatal(err)
	}
	argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
	thinkIdx := slices.Index(argv, "--thinking")
	if thinkIdx < 0 || thinkIdx+1 >= len(argv) || argv[thinkIdx+1] != "xhigh" {
		t.Fatalf("argv = %q, want --thinking xhigh", argv)
	}
	rawRecord, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatal(err)
	}
	var record struct {
		StrataPin        string `json:"strata_pin"`
		SetThinkingLevel string `json:"set_thinking_level"`
	}
	if err := json.Unmarshal(rawRecord, &record); err != nil {
		t.Fatal(err)
	}
	if record.SetThinkingLevel != "xhigh" {
		t.Fatalf("set_thinking_level = %q, want xhigh (reconciled when get_state starts at low)", record.SetThinkingLevel)
	}
	var decodedPin map[string]any
	if err := json.Unmarshal([]byte(record.StrataPin), &decodedPin); err != nil {
		t.Fatal(err)
	}
	if decodedPin["name"] != "linger-meta-xhigh" || decodedPin["resident"] != "disk" {
		t.Fatalf("strata_pin = %#v, want name=linger-meta-xhigh resident=disk", decodedPin)
	}

	// Explicit-effort warm-up must fail closed when Pi clamps the effort (including
	// "none" when a reasoning model sets "off": null), returns malformed get_state
	// JSON, or runs against a non-reasoning model profile.
	for _, tc := range []struct {
		name      string
		mode      string
		effort    string
		wantMatch string
	}{
		{name: "clamped", mode: "prefix-warmup-clamped", effort: "xhigh", wantMatch: "does not support warm-up effort"},
		{name: "reasoning_off_null", mode: "prefix-warmup-reasoning", effort: "none", wantMatch: "does not support warm-up effort"},
		{name: "bad_state", mode: "prefix-warmup-bad-state", effort: "xhigh", wantMatch: "could not be parsed"},
		{name: "non_reasoning", mode: "prefix-warmup-non-reasoning", effort: "xhigh", wantMatch: "does not support reasoning"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recPath := filepath.Join(temp, tc.name+"-record.json")
			failProfile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: withFakeGoRace(map[string]string{
					piFakeEnv:       tc.mode,
					piFakeRecordEnv: recPath,
				}),
			}
			err := WarmupPiPrefix(t.Context(), failProfile, temp, instructionsPath, "localmodels/test-qwen", tc.effort, pin, nil)
			if err == nil || !strings.Contains(err.Error(), tc.wantMatch) {
				t.Fatalf("WarmupPiPrefix(%s) error = %v, want substring %q", tc.name, err, tc.wantMatch)
			}
			if _, statErr := os.Stat(recPath); !os.IsNotExist(statErr) {
				t.Fatalf("WarmupPiPrefix(%s) sent prompt despite unsupported effort", tc.name)
			}
		})
	}

	// Explicit "none" succeeds when a reasoning model maps "off" to a non-null
	// effort or when the model is non-reasoning.
	for _, tc := range []struct {
		name               string
		mode               string
		wantSetThinkingLvl string
	}{
		{name: "reasoning_with_off", mode: "prefix-warmup-reasoning-with-off", wantSetThinkingLvl: "off"},
		{name: "non_reasoning_none", mode: "prefix-warmup-non-reasoning", wantSetThinkingLvl: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recPath := filepath.Join(temp, tc.name+"-record.json")
			okProfile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: withFakeGoRace(map[string]string{
					piFakeEnv:       tc.mode,
					piFakeRecordEnv: recPath,
				}),
			}
			nonePin := StrataPinSpec{Name: "linger-meta-none", PrefillOnly: true, Resident: "disk"}
			if err := WarmupPiPrefix(t.Context(), okProfile, temp, instructionsPath, "localmodels/test-qwen", "none", nonePin, nil); err != nil {
				t.Fatalf("WarmupPiPrefix(%s) error = %v, want nil", tc.name, err)
			}
			rawRec, err := os.ReadFile(recPath)
			if err != nil {
				t.Fatal(err)
			}
			var rec struct {
				SetThinkingLevel string `json:"set_thinking_level"`
			}
			if err := json.Unmarshal(rawRec, &rec); err != nil {
				t.Fatal(err)
			}
			if rec.SetThinkingLevel != tc.wantSetThinkingLvl {
				t.Fatalf("WarmupPiPrefix(%s) set_thinking_level = %q, want %q", tc.name, rec.SetThinkingLevel, tc.wantSetThinkingLvl)
			}
		})
	}
}

func TestWarmupPiPrefixRejectsModelMismatchAndBadStateWithoutPrompt(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static"), 0o600); err != nil {
		t.Fatal(err)
	}
	pin := StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram"}

	for _, tc := range []struct {
		name           string
		omlx           bool
		mode           string
		requestedModel string
		effort         string
		reportedModel  string
		wantMismatch   bool
		wantErrSub     string
	}{
		{
			name:           "omlx_model_mismatch_without_effort",
			omlx:           true,
			mode:           "prefix-warmup-length",
			requestedModel: "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e",
			reportedModel:  "localmodels/test-qwen",
			wantMismatch:   true,
		},
		{
			name:           "strata_model_mismatch_without_effort",
			mode:           "prefix-warmup",
			requestedModel: "localmodels-lib-qwen3-model-a/Qwen3-Model-A",
			reportedModel:  "localmodels-lib-qwen3-model-b/Qwen3-Model-B",
			wantMismatch:   true,
		},
		{
			name:           "strata_empty_model_id_without_effort",
			mode:           "prefix-warmup",
			requestedModel: "localmodels/test-qwen",
			reportedModel:  "localmodels/",
			wantMismatch:   true,
		},
		{
			name:           "strata_model_mismatch_with_explicit_effort",
			mode:           "prefix-warmup-reasoning",
			requestedModel: "localmodels-lib-qwen3-model-a/Qwen3-Model-A",
			effort:         "xhigh",
			reportedModel:  "localmodels-lib-qwen3-model-b/Qwen3-Model-B",
			wantMismatch:   true,
		},
		{
			name:           "strata_bad_get_state_json_without_effort",
			mode:           "prefix-warmup-bad-state",
			requestedModel: "localmodels/test-qwen",
			wantErrSub:     "could not be parsed",
		},
		{
			name:           "omlx_bad_get_state_json_without_effort",
			omlx:           true,
			mode:           "prefix-warmup-bad-state",
			requestedModel: "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e",
			wantErrSub:     "could not be parsed",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recPath := filepath.Join(temp, tc.name+"-record.json")
			env := map[string]string{
				piFakeEnv:       tc.mode,
				piFakeRecordEnv: recPath,
			}
			if tc.reportedModel != "" {
				env["PI_FAKE_STATE_MODEL"] = tc.reportedModel
			}
			profile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env:                 withFakeGoRace(env),
			}
			var runErr error
			if tc.omlx {
				runErr = WarmupPiOMLXPrefix(t.Context(), profile, temp, instructionsPath, tc.requestedModel, nil, PiOMLXWarmupOptions{ContextWindow: 64 * 1024})
			} else {
				runErr = WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, tc.requestedModel, tc.effort, pin, nil)
			}
			if runErr == nil {
				t.Fatalf("expected fail-closed error for %s, got nil", tc.name)
			}
			if tc.wantMismatch && !errors.Is(runErr, errPiModelMismatch) {
				t.Fatalf("err = %v, want errPiModelMismatch", runErr)
			}
			if tc.wantErrSub != "" && !strings.Contains(runErr.Error(), tc.wantErrSub) {
				t.Fatalf("err = %v, want substring %q", runErr, tc.wantErrSub)
			}
			if _, statErr := os.Stat(recPath); !os.IsNotExist(statErr) {
				t.Fatalf("warm-up sent prompt despite %s failure", tc.name)
			}
		})
	}

	t.Run("rejects_unresolved_default_aliases_without_prompt", func(t *testing.T) {
		for _, alias := range []string{"default", " default ", "DEFAULT", "pi-default", " pi-default ", "PI-DEFAULT"} {
			for _, omlx := range []bool{false, true} {
				kind := "strata"
				if omlx {
					kind = "omlx"
				}
				t.Run(kind+"_"+strings.TrimSpace(alias), func(t *testing.T) {
					recPath := filepath.Join(temp, kind+"-alias-"+strings.ReplaceAll(strings.TrimSpace(alias), " ", "_")+"-record.json")
					profile := Profile{
						Program:             program,
						ManagedMCPExtension: extPath,
						Env: withFakeGoRace(map[string]string{
							piFakeEnv:             "prefix-warmup",
							piFakeRecordEnv:       recPath,
							"PI_FAKE_STATE_MODEL": "localmodels/B",
						}),
					}
					var runErr error
					if omlx {
						runErr = WarmupPiOMLXPrefix(t.Context(), profile, temp, instructionsPath, alias, nil, PiOMLXWarmupOptions{ContextWindow: 64 * 1024})
					} else {
						runErr = WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, alias, "", pin, nil)
					}
					if runErr == nil || !strings.Contains(runErr.Error(), "requires a resolved model") {
						t.Fatalf("warm-up(%s, %q) error = %v, want resolved-model rejection", kind, alias, runErr)
					}
					if _, statErr := os.Stat(recPath); !os.IsNotExist(statErr) {
						t.Fatalf("warm-up(%s, %q) sent prompt despite unresolved default alias", kind, alias)
					}
					if valErr := validateWarmupStateModel(piCatalogModel{Provider: "localmodels", ID: "B"}, alias); !errors.Is(valErr, errPiModelMismatch) {
						t.Fatalf("validateWarmupStateModel(%q) error = %v, want errPiModelMismatch", alias, valErr)
					}
				})
			}
		}
	})

	t.Run("explicit_effort_rejects_model_drift_after_set_thinking_level", func(t *testing.T) {
		stateFile := filepath.Join(temp, "drift-state-model.txt")
		if err := os.WriteFile(stateFile, []byte("localmodels-lib-qwen3-model-a/Qwen3-Model-A"), 0o600); err != nil {
			t.Fatal(err)
		}
		recPath := filepath.Join(temp, "drift-after-thinking-record.json")
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env: withFakeGoRace(map[string]string{
				piFakeEnv:                  "prefix-warmup-reasoning",
				piFakeRecordEnv:            recPath,
				"PI_FAKE_STATE_MODEL_FILE": stateFile,
				"PI_FAKE_DRIFT_STATE_MODEL_AFTER_SET_THINKING": "localmodels-lib-qwen3-model-b/Qwen3-Model-B",
			}),
		}
		err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels-lib-qwen3-model-a/Qwen3-Model-A", "xhigh", pin, nil)
		if !errors.Is(err, errPiModelMismatch) {
			t.Fatalf("err = %v, want errPiModelMismatch", err)
		}
		if _, statErr := os.Stat(recPath); !os.IsNotExist(statErr) {
			t.Fatal("warm-up sent prompt despite model drift after set_thinking_level")
		}
	})
}

func TestWarmupPiOMLXPrefixForwardsContextWindowDisableMicroPrefixEffortAndSkills(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extDir := filepath.Join(temp, "tools", "ext")
	if err := os.MkdirAll(extDir, 0o700); err != nil {
		t.Fatal(err)
	}
	extPath := filepath.Join(extDir, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static oMLX prefix"), 0o600); err != nil {
		t.Fatal(err)
	}
	scratchDir := filepath.Join(temp, "scratch")
	workDir := filepath.Join(temp, "workspace")
	skillsDir := filepath.Join(workDir, ".agents", "skills")
	for _, dir := range []string{scratchDir, skillsDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("disable_micro_prefix_honors_context_window_for_external_mcp_deferral", func(t *testing.T) {
		for _, tc := range []struct {
			name              string
			contextWindow     int
			disableMicro      bool
			wantDeferExternal string
		}{
			{name: "legacy_16k_defers", contextWindow: 16 * 1024, disableMicro: true, wantDeferExternal: "1"},
			{name: "legacy_64k_does_not_defer", contextWindow: 64 * 1024, disableMicro: true, wantDeferExternal: "0"},
			{name: "legacy_128k_does_not_defer", contextWindow: 128 * 1024, disableMicro: true, wantDeferExternal: "0"},
			{name: "default_128k_defers", contextWindow: 128 * 1024, disableMicro: false, wantDeferExternal: "1"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				recordPath := filepath.Join(temp, "defer-"+tc.name+".json")
				profile := Profile{
					Program:             program,
					ManagedMCPExtension: extPath,
					Env: withFakeGoRace(map[string]string{
						piFakeEnv:       "prefix-warmup-length",
						piFakeRecordEnv: recordPath,
					}),
				}
				tokens, err := WarmupPiOMLXPrefixWithResult(
					t.Context(),
					profile,
					workDir,
					instructionsPath,
					"localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e",
					nil,
					PiOMLXWarmupOptions{
						ContextWindow:      tc.contextWindow,
						DisableMicroPrefix: tc.disableMicro,
					},
				)
				if err != nil {
					t.Fatalf("WarmupPiOMLXPrefixWithResult: %v", err)
				}
				if tokens != 200 {
					t.Fatalf("tokens = %d, want 200", tokens)
				}
				raw, err := os.ReadFile(recordPath)
				if err != nil {
					t.Fatal(err)
				}
				var rec struct {
					DeferExternalMCP string `json:"defer_external_mcp"`
					OMLXWarmup       string `json:"omlx_warmup"`
					StrataPin        string `json:"strata_pin"`
				}
				if err := json.Unmarshal(raw, &rec); err != nil {
					t.Fatal(err)
				}
				if rec.DeferExternalMCP != tc.wantDeferExternal || rec.OMLXWarmup != "1" || rec.StrataPin != "" {
					t.Fatalf("record = %+v, want defer=%q omlx_warmup=1 strata_pin=''", rec, tc.wantDeferExternal)
				}
			})
		}
	})

	t.Run("forwards_effort_skills_dir_scratch_dir_and_prompt_with_real_tokens", func(t *testing.T) {
		argvPath := filepath.Join(temp, "omlx-effort-argv.txt")
		recordPath := filepath.Join(temp, "omlx-effort-record.json")
		mcpConfig := json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321/mcp/warmup","tool_timeout_sec":600}}}`)
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env: withFakeGoRace(map[string]string{
				piFakeEnv:       "prefix-warmup-reasoning",
				piFakeArgvEnv:   argvPath,
				piFakeRecordEnv: recordPath,
			}),
		}
		tokens, err := WarmupPiOMLXPrefixWithResult(
			t.Context(),
			profile,
			workDir,
			instructionsPath,
			"localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e",
			mcpConfig,
			PiOMLXWarmupOptions{
				ContextWindow: 64 * 1024,
				Effort:        "high",
				Prompt:        "a",
				ScratchDir:    scratchDir,
				SkillsDir:     skillsDir,
			},
		)
		if err != nil {
			t.Fatalf("WarmupPiOMLXPrefixWithResult: %v", err)
		}
		if tokens != 200 {
			t.Fatalf("tokens = %d, want 200", tokens)
		}
		rawArgv, err := os.ReadFile(argvPath)
		if err != nil {
			t.Fatal(err)
		}
		argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
		thinkIdx := slices.Index(argv, "--thinking")
		if thinkIdx < 0 || thinkIdx+1 >= len(argv) || argv[thinkIdx+1] != "high" {
			t.Fatalf("argv = %q, want --thinking high", argv)
		}
		skillIdx := slices.Index(argv, "--skill")
		if skillIdx < 0 || skillIdx+1 >= len(argv) || argv[skillIdx+1] != skillsDir {
			t.Fatalf("argv = %q, want --skill %q", argv, skillsDir)
		}
		rawRec, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		var rec struct {
			Prompt           string `json:"prompt"`
			Cwd              string `json:"cwd"`
			MCPConfigPath    string `json:"mcp_config_path"`
			SetThinkingLevel string `json:"set_thinking_level"`
		}
		if err := json.Unmarshal(rawRec, &rec); err != nil {
			t.Fatal(err)
		}
		if rec.Prompt != "a" || rec.SetThinkingLevel != "high" {
			t.Fatalf("record = %+v, want prompt=a set_thinking_level=high", rec)
		}
		resolvedWork, err := filepath.EvalSymlinks(workDir)
		if err != nil {
			t.Fatal(err)
		}
		resolvedCwd, err := filepath.EvalSymlinks(rec.Cwd)
		if err != nil {
			t.Fatal(err)
		}
		if resolvedCwd != resolvedWork {
			t.Fatalf("child cwd = %q, want %q", resolvedCwd, resolvedWork)
		}
		if !strings.HasPrefix(rec.MCPConfigPath, scratchDir+string(os.PathSeparator)) {
			t.Fatalf("mcp_config_path = %q, want inside scratchDir %q", rec.MCPConfigPath, scratchDir)
		}
	})

	t.Run("clamps_unsupported_effort_on_omlx_matching_live_runs", func(t *testing.T) {
		recordPath := filepath.Join(temp, "omlx-clamped-record.json")
		profile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env: withFakeGoRace(map[string]string{
				piFakeEnv:       "prefix-warmup-clamped",
				piFakeRecordEnv: recordPath,
			}),
		}
		tokens, err := WarmupPiOMLXPrefixWithResult(
			t.Context(),
			profile,
			workDir,
			instructionsPath,
			"localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e",
			nil,
			PiOMLXWarmupOptions{ContextWindow: 64 * 1024, Effort: "xhigh"},
		)
		if err != nil {
			t.Fatalf("WarmupPiOMLXPrefixWithResult clamped: %v", err)
		}
		if tokens != 200 {
			t.Fatalf("tokens = %d, want 200", tokens)
		}
		rawRec, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		var rec struct {
			SetThinkingLevel string `json:"set_thinking_level"`
		}
		if err := json.Unmarshal(rawRec, &rec); err != nil {
			t.Fatal(err)
		}
		if rec.SetThinkingLevel != "high" {
			t.Fatalf("set_thinking_level = %q, want high", rec.SetThinkingLevel)
		}
	})
}

func TestWarmupPiPrefixWithResult(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extDir := filepath.Join(temp, "tools", "ext")
	if err := os.MkdirAll(extDir, 0o700); err != nil {
		t.Fatal(err)
	}
	extPath := filepath.Join(extDir, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "room.md")
	if err := os.WriteFile(instructionsPath, []byte("Room system instructions"), 0o600); err != nil {
		t.Fatal(err)
	}
	scratchDir := filepath.Join(temp, "scratch")
	workDir := filepath.Join(temp, "workspace")
	skillsDir := filepath.Join(workDir, ".agents", "skills")
	for _, dir := range []string{scratchDir, skillsDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	argvPath := filepath.Join(temp, "argv.txt")
	recordPath := filepath.Join(temp, "record.json")
	profile := Profile{
		Program:             program,
		ManagedMCPExtension: extPath,
		Env: withFakeGoRace(map[string]string{
			piFakeEnv:       "prefix-warmup",
			piFakeArgvEnv:   argvPath,
			piFakeRecordEnv: recordPath,
		}),
	}

	// resident="cache" requires prefill_only=true.
	if _, err := WarmupPiPrefixWithResult(
		t.Context(),
		profile,
		PiPrefixWarmupOptions{ScratchDir: scratchDir, WorkDir: workDir},
		instructionsPath,
		"localmodels/test-qwen",
		"",
		StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: false, Resident: "cache"},
		nil,
	); err == nil {
		t.Fatal("expected error when resident=cache without prefill_only=true")
	}

	// require_transactional=true requires resident="cache".
	for _, invalidResident := range []string{"", "ram", "disk"} {
		if _, err := WarmupPiPrefixWithResult(
			t.Context(),
			profile,
			PiPrefixWarmupOptions{ScratchDir: scratchDir, WorkDir: workDir},
			instructionsPath,
			"localmodels/test-qwen",
			"",
			StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: invalidResident, RequireTransactional: true},
			nil,
		); err == nil || !strings.Contains(err.Error(), "require_transactional") {
			t.Fatalf("RequireTransactional with resident=%q err = %v, want require_transactional validation error", invalidResident, err)
		}
	}

	mcpConfig := json.RawMessage(`{"mcpServers":{"computer":{"type":"http","url":"http://127.0.0.1:4321/mcp/warmup","tool_timeout_sec":600}}}`)
	tokens, err := WarmupPiPrefixWithResult(
		t.Context(),
		profile,
		PiPrefixWarmupOptions{
			ScratchDir: scratchDir,
			WorkDir:    workDir,
			SkillsDir:  skillsDir,
		},
		instructionsPath,
		"localmodels/test-qwen",
		"",
		StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache", RequireTransactional: true},
		mcpConfig,
	)
	if err != nil {
		t.Fatalf("WarmupPiPrefixWithResult: %v", err)
	}
	// pi_fake_test emits input=100, cacheRead=0, cacheWrite=100 -> 200 total prompt tokens.
	if tokens != 200 {
		t.Fatalf("tokens = %d, want 200", tokens)
	}
	rawArgv, err := os.ReadFile(argvPath)
	if err != nil {
		t.Fatal(err)
	}
	argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
	skillIdx := slices.Index(argv, "--skill")
	if skillIdx < 0 || skillIdx+1 >= len(argv) || argv[skillIdx+1] != skillsDir {
		t.Fatalf("argv missing --skill %q: %v", skillsDir, argv)
	}
	rawRec, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatal(err)
	}
	var rec struct {
		Cwd           string `json:"cwd"`
		StrataPin     string `json:"strata_pin"`
		MCPConfigPath string `json:"mcp_config_path"`
	}
	if err := json.Unmarshal(rawRec, &rec); err != nil {
		t.Fatal(err)
	}
	resolvedWork, err := filepath.EvalSymlinks(workDir)
	if err != nil {
		t.Fatal(err)
	}
	resolvedCwd, err := filepath.EvalSymlinks(rec.Cwd)
	if err != nil {
		t.Fatal(err)
	}
	if resolvedCwd != resolvedWork {
		t.Fatalf("child cwd = %q, want %q", resolvedCwd, resolvedWork)
	}
	if !strings.HasPrefix(rec.MCPConfigPath, scratchDir+string(os.PathSeparator)) {
		t.Fatalf("mcp_config_path = %q, want inside scratchDir %q", rec.MCPConfigPath, scratchDir)
	}

	t.Run("nonexistent_skills_dir_is_ignored_cleanly", func(t *testing.T) {
		missingArgvPath := filepath.Join(temp, "missing-skill-argv.txt")
		missingProfile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env: withFakeGoRace(map[string]string{
				piFakeEnv:     "prefix-warmup",
				piFakeArgvEnv: missingArgvPath,
			}),
		}
		gotTokens, err := WarmupPiPrefixWithResult(
			t.Context(),
			missingProfile,
			PiPrefixWarmupOptions{
				ScratchDir: scratchDir,
				WorkDir:    workDir,
				SkillsDir:  filepath.Join(temp, "does-not-exist"),
			},
			instructionsPath,
			"localmodels/test-qwen",
			"",
			StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"},
			nil,
		)
		if err != nil || gotTokens != 200 {
			t.Fatalf("WarmupPiPrefixWithResult(missing skillsDir) = (%d, %v), want (200, nil)", gotTokens, err)
		}
		rawMissingArgv, err := os.ReadFile(missingArgvPath)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(rawMissingArgv), "--skill") {
			t.Fatalf("argv unexpectedly passed --skill for nonexistent dir: %q", rawMissingArgv)
		}
	})

	t.Run("zero_usage_never_fabricates_tokens_and_error_returns_zero", func(t *testing.T) {
		zeroProfile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env:                 withFakeGoRace(map[string]string{piFakeEnv: "prefix-warmup-zero-usage"}),
		}
		gotTokens, err := WarmupPiPrefixWithResult(
			t.Context(),
			zeroProfile,
			PiPrefixWarmupOptions{ScratchDir: scratchDir, WorkDir: workDir},
			instructionsPath,
			"localmodels/test-qwen",
			"",
			StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"},
			nil,
		)
		if err != nil || gotTokens != 0 {
			t.Fatalf("zero-usage WarmupPiPrefixWithResult = (%d, %v), want (0, nil)", gotTokens, err)
		}

		errProfile := Profile{
			Program:             program,
			ManagedMCPExtension: extPath,
			Env:                 withFakeGoRace(map[string]string{piFakeEnv: "prefix-warmup-error"}),
		}
		gotTokens, err = WarmupPiPrefixWithResult(
			t.Context(),
			errProfile,
			PiPrefixWarmupOptions{ScratchDir: scratchDir, WorkDir: workDir},
			instructionsPath,
			"localmodels/test-qwen",
			"",
			StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"},
			nil,
		)
		if err == nil || gotTokens != 0 {
			t.Fatalf("error WarmupPiPrefixWithResult = (%d, %v), want (0, error)", gotTokens, err)
		}
	})

	t.Run("resident_cache_clamps_unsupported_or_non_reasoning_effort", func(t *testing.T) {
		for _, tc := range []struct {
			name               string
			mode               string
			effort             string
			wantSetThinkingLvl string
		}{
			{name: "clamped_reasoning", mode: "prefix-warmup-clamped", effort: "xhigh", wantSetThinkingLvl: "high"},
			{name: "non_reasoning", mode: "prefix-warmup-non-reasoning", effort: "xhigh", wantSetThinkingLvl: ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				recPath := filepath.Join(temp, "cache-"+tc.name+"-record.json")
				clampProfile := Profile{
					Program:             program,
					ManagedMCPExtension: extPath,
					Env: withFakeGoRace(map[string]string{
						piFakeEnv:       tc.mode,
						piFakeRecordEnv: recPath,
					}),
				}
				gotTokens, gotErr := WarmupPiPrefixWithResult(
					t.Context(),
					clampProfile,
					PiPrefixWarmupOptions{ScratchDir: scratchDir, WorkDir: workDir},
					instructionsPath,
					"localmodels/test-qwen",
					tc.effort,
					StrataPinSpec{Name: "linger-room-ephemeral", PrefillOnly: true, Resident: "cache"},
					nil,
				)
				if gotErr != nil || gotTokens != 200 {
					t.Fatalf("WarmupPiPrefixWithResult(%s) = (%d, %v), want (200, nil)", tc.name, gotTokens, gotErr)
				}
				rawClampRec, readErr := os.ReadFile(recPath)
				if readErr != nil {
					t.Fatal(readErr)
				}
				var clampRec struct {
					SetThinkingLevel string `json:"set_thinking_level"`
				}
				if err := json.Unmarshal(rawClampRec, &clampRec); err != nil {
					t.Fatal(err)
				}
				if clampRec.SetThinkingLevel != tc.wantSetThinkingLvl {
					t.Fatalf("set_thinking_level = %q, want %q", clampRec.SetThinkingLevel, tc.wantSetThinkingLvl)
				}
			})
		}
	})
}

func TestWarmupPiPrefixDeferExternalMCPAndOptionsForwarding(t *testing.T) {
	t.Parallel()
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	temp := t.TempDir()
	extPath := filepath.Join(temp, "pi-mcp.mjs")
	if err := os.WriteFile(extPath, []byte("// fake extension\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	instructionsPath := filepath.Join(temp, "meta.md")
	if err := os.WriteFile(instructionsPath, []byte("Static prefix"), 0o600); err != nil {
		t.Fatal(err)
	}
	skillsDir := filepath.Join(temp, "workspace", ".agents", "skills")
	if err := os.MkdirAll(skillsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	pin := StrataPinSpec{Name: "linger-meta", PrefillOnly: true, Resident: "ram"}

	for _, tc := range []struct {
		name              string
		ambientDefer      string
		opts              []PiPrefixWarmupOptions
		wantDeferExternal string
		wantSkillsDir     string
	}{
		{
			name:              "default_without_opts_overrides_ambient_zero_to_one",
			ambientDefer:      "0",
			wantDeferExternal: "1",
		},
		{
			name:              "disable_micro_prefix_64k_overrides_ambient_one_to_zero_and_forwards_skills",
			ambientDefer:      "1",
			opts:              []PiPrefixWarmupOptions{{ContextWindow: 64 * 1024, DisableMicroPrefix: true, SkillsDir: skillsDir}},
			wantDeferExternal: "0",
			wantSkillsDir:     skillsDir,
		},
		{
			name:              "disable_micro_prefix_16k_defers_external_mcp",
			ambientDefer:      "0",
			opts:              []PiPrefixWarmupOptions{{ContextWindow: 16 * 1024, DisableMicroPrefix: true}},
			wantDeferExternal: "1",
		},
		{
			name:              "default_micro_prefix_128k_defers_external_mcp",
			ambientDefer:      "0",
			opts:              []PiPrefixWarmupOptions{{ContextWindow: 128 * 1024, DisableMicroPrefix: false}},
			wantDeferExternal: "1",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			argvPath := filepath.Join(temp, tc.name+"-argv.txt")
			recordPath := filepath.Join(temp, tc.name+"-record.json")
			profile := Profile{
				Program:             program,
				ManagedMCPExtension: extPath,
				Env: withFakeGoRace(map[string]string{
					piFakeEnv:                "prefix-warmup",
					piFakeArgvEnv:            argvPath,
					piFakeRecordEnv:          recordPath,
					piDeferExternalMCPEnvKey: tc.ambientDefer,
				}),
			}
			if err := WarmupPiPrefix(t.Context(), profile, temp, instructionsPath, "localmodels/test-qwen", "", pin, nil, tc.opts...); err != nil {
				t.Fatalf("WarmupPiPrefix: %v", err)
			}
			rawRec, err := os.ReadFile(recordPath)
			if err != nil {
				t.Fatal(err)
			}
			var rec struct {
				DeferExternalMCP string `json:"defer_external_mcp"`
			}
			if err := json.Unmarshal(rawRec, &rec); err != nil {
				t.Fatal(err)
			}
			if rec.DeferExternalMCP != tc.wantDeferExternal {
				t.Fatalf("LINGER_PI_DEFER_EXTERNAL_MCP = %q, want %q", rec.DeferExternalMCP, tc.wantDeferExternal)
			}
			rawArgv, err := os.ReadFile(argvPath)
			if err != nil {
				t.Fatal(err)
			}
			argv := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
			skillIdx := slices.Index(argv, "--skill")
			if tc.wantSkillsDir != "" {
				if skillIdx < 0 || skillIdx+1 >= len(argv) || argv[skillIdx+1] != tc.wantSkillsDir {
					t.Fatalf("argv = %q, want --skill %q", argv, tc.wantSkillsDir)
				}
			} else if skillIdx >= 0 {
				t.Fatalf("argv unexpectedly passed --skill: %q", argv)
			}
		})
	}
}
