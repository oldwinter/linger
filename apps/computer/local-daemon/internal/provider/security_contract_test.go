package provider

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type capturedBYORChildState struct {
	Args []string          `json:"args"`
	Env  map[string]string `json:"env"`
}

// TestSecurityContractBYORHelperProcess acts as a fake BYOR ACP executable
// spawned by Executor.Start during security contract integration tests.
func TestSecurityContractBYORHelperProcess(t *testing.T) {
	capturePath := os.Getenv("LINGER_CONTRACT_CAPTURE_FILE")
	if capturePath == "" {
		return
	}
	args := os.Args
	for i, arg := range args {
		if arg == "--" {
			args = args[i+1:]
			break
		}
	}
	envMap := map[string]string{}
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok {
			envMap[k] = v
		}
	}
	encoded, _ := json.Marshal(capturedBYORChildState{Args: args, Env: envMap})
	_ = os.WriteFile(capturePath, encoded, 0o600)

	scanner := bufio.NewScanner(os.Stdin)
	enc := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": 1},
			})
		case "session/new":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"sessionId": "contract-sess-1"},
			})
		case "session/prompt":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "contract-ok"},
					},
				},
			})
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
		default:
			if len(req.ID) > 0 {
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{},
				})
			}
		}
	}
	os.Exit(0)
}

func TestSecurityContractMatrixNineRuntimesByPolicyMode(t *testing.T) {
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           "/bin/dsh",
		BridgeVersion:        "1.0.0",
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		Verified:             true,
	})
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	allCaps := AllRuntimeSecurityCapabilities()
	if len(allCaps) != 9 {
		t.Fatalf("AllRuntimeSecurityCapabilities() len = %d, want 9", len(allCaps))
	}

	expected := map[string]struct {
		readOnlyEnforced bool
		isBYOR           bool
	}{
		"codex":       {readOnlyEnforced: true, isBYOR: false},
		"claude":      {readOnlyEnforced: true, isBYOR: false},
		"pi":          {readOnlyEnforced: true, isBYOR: false},
		"antigravity": {readOnlyEnforced: true, isBYOR: false},
		"gemini":      {readOnlyEnforced: false, isBYOR: true},
		"cursor":      {readOnlyEnforced: false, isBYOR: true},
		"opencode":    {readOnlyEnforced: false, isBYOR: true},
		"hermes":      {readOnlyEnforced: false, isBYOR: true},
		"dsh":         {readOnlyEnforced: true, isBYOR: true},
	}

	for _, caps := range allCaps {
		want, ok := expected[caps.RuntimeType]
		if !ok {
			t.Fatalf("unexpected runtime %q in capabilities table", caps.RuntimeType)
		}
		if !caps.IsolatedHome || !caps.ForcedApprovalFlags || caps.ReadOnlySweepHardEnforced != want.readOnlyEnforced {
			t.Fatalf("runtime %q capabilities mismatch: %+v", caps.RuntimeType, caps)
		}
		if native.IsBYORACPRuntime(caps.RuntimeType) != want.isBYOR {
			t.Fatalf("IsBYORACPRuntime(%q) = %v, want %v", caps.RuntimeType, native.IsBYORACPRuntime(caps.RuntimeType), want.isBYOR)
		}
	}

	modes := []permission.PolicyMode{permission.PolicyModeDefault, permission.PolicyModeReadOnlySweep}

	for _, caps := range allCaps {
		for _, mode := range modes {
			t.Run(fmt.Sprintf("%s_%s", caps.RuntimeType, mode), func(t *testing.T) {
				root := t.TempDir()
				hostHome := filepath.Join(root, "host-home")
				runtimeHomes := filepath.Join(root, "runtime-homes")
				workDir := filepath.Join(root, "workspace")
				for _, dir := range []string{hostHome, runtimeHomes, workDir} {
					if err := os.MkdirAll(dir, 0o700); err != nil {
						t.Fatal(err)
					}
				}
				if err := os.MkdirAll(filepath.Join(hostHome, ".codex"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(hostHome, ".pi", "agent"), 0o700); err != nil {
					t.Fatal(err)
				}

				var capturedProfile native.Profile
				var capturedSpec native.RunSpec
				backendCalled := false

				execInst := Executor{
					RuntimeHomeRoot: runtimeHomes,
					NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
						backendCalled = true
						capturedProfile = profile
						msgs := make(chan native.Event)
						close(msgs)
						outcomes := make(chan native.Outcome, 1)
						outcomes <- native.Outcome{Status: "completed", Output: "ok"}
						close(outcomes)
						return fakeBackend{
							session: &native.Run{Events: msgs, Outcome: outcomes},
							onExecute: func(rs native.RunSpec) {
								capturedSpec = rs
							},
						}, nil
					},
				}

				envMap := map[string]string{
					"HOME":                  hostHome,
					"USERPROFILE":           hostHome,
					"XDG_CONFIG_HOME":       filepath.Join(hostHome, ".config"),
					"PATH":                  "/usr/bin:/bin",
					"AWS_SECRET_ACCESS_KEY": "fake-aws-secret",
					"GITHUB_TOKEN":          "fake-gh-token",
					"GEMINI_API_KEY":        "fake-gemini-key",
					"CURSOR_API_KEY":        "fake-cursor-key",
					"OPENCODE_API_KEY":      "fake-opencode-key",
					"HERMES_API_KEY":        "fake-hermes-key",
					"DEEPSEEK_API_KEY":      "fake-deepseek-key",
					"OPENAI_API_KEY":        "fake-openai-key",
					"ANTHROPIC_API_KEY":     "fake-anthropic-key",
				}
				if caps.RuntimeType == "pi" {
					managedPiDir := filepath.Join(hostHome, "pi-home", ".pi", "agent")
					if err := os.MkdirAll(managedPiDir, 0o700); err != nil {
						t.Fatal(err)
					}
					envMap["PI_CODING_AGENT_DIR"] = managedPiDir
				}
				if mode == permission.PolicyModeReadOnlySweep {
					envMap[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
				}

				execution, err := execInst.Start(context.Background(), OperationSpec{
					OperationKind:    "run.start",
					Provider:         caps.RuntimeType,
					ExecutablePath:   "/bin/" + caps.RuntimeType,
					WorkingDirectory: workDir,
					Prompt:           "inspect repo",
					Environment:      envMap,
					TenantID:         "tenant-contract",
					OwnerActorID:     "owner-contract",
					AgentID:          "agent-contract",
					ScopeID:          "scope-contract-" + string(mode),
				}, func(context.Context, protocol.Event) error { return nil })

				if mode == permission.PolicyModeReadOnlySweep && !caps.ReadOnlySweepHardEnforced {
					if !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
						t.Fatalf("expected ErrReadOnlySweepRuntimeUnsupported for %s in read_only_sweep, got %v", caps.RuntimeType, err)
					}
					if !strings.Contains(err.Error(), ErrCodeReadOnlySweepRuntimeUnsupported) {
						t.Fatalf("error %q missing code %s", err.Error(), ErrCodeReadOnlySweepRuntimeUnsupported)
					}
					if backendCalled {
						t.Fatalf("fail-closed gate must prevent backend construction for %s", caps.RuntimeType)
					}
					return
				}

				if err != nil {
					t.Fatalf("Executor.Start(%s, %s) unexpected error: %v", caps.RuntimeType, mode, err)
				}
				result := <-execution.Result
				if result.Status != "completed" {
					t.Fatalf("Executor(%s, %s) result = %+v", caps.RuntimeType, mode, result)
				}
				if capturedSpec.RuntimeHome == "" || !strings.HasPrefix(capturedSpec.RuntimeHome, filepath.Join(runtimeHomes, caps.RuntimeType)+string(os.PathSeparator)) {
					t.Fatalf("%s (%s) missing isolated RuntimeHome: %q", caps.RuntimeType, mode, capturedSpec.RuntimeHome)
				}

				if mode == permission.PolicyModeReadOnlySweep {
					if capturedSpec.PermissionReviewer == nil || capturedSpec.PermissionReviewer.PolicyMode() != permission.PolicyModeReadOnlySweep {
						t.Fatalf("%s in read_only_sweep did not enforce PolicyModeReadOnlySweep on reviewer", caps.RuntimeType)
					}
					if !capturedSpec.WithoutNativeWebTools {
						t.Fatalf("%s in read_only_sweep must disable native web tools", caps.RuntimeType)
					}
					if caps.RuntimeType == "claude" && (capturedSpec.ClaudePolicy == nil || !capturedSpec.ClaudePolicy.ReadOnlySweep || len(capturedSpec.ClaudePolicy.AllowRules) != 0) {
						t.Fatalf("claude read_only_sweep policy mismatch: %+v", capturedSpec.ClaudePolicy)
					}
				}

				if native.IsBYORACPRuntime(caps.RuntimeType) {
					if capturedProfile.Env["HOME"] == hostHome || !strings.HasPrefix(capturedProfile.Env["HOME"], capturedSpec.RuntimeHome+string(os.PathSeparator)) {
						t.Fatalf("BYOR %s HOME=%q was not isolated from host %q", caps.RuntimeType, capturedProfile.Env["HOME"], hostHome)
					}
					if capturedProfile.Env["XDG_CONFIG_HOME"] == filepath.Join(hostHome, ".config") || !strings.HasPrefix(capturedProfile.Env["XDG_CONFIG_HOME"], capturedSpec.RuntimeHome+string(os.PathSeparator)) {
						t.Fatalf("BYOR %s XDG_CONFIG_HOME=%q was not isolated", caps.RuntimeType, capturedProfile.Env["XDG_CONFIG_HOME"])
					}
					for _, forbidden := range []string{"AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"} {
						if _, leaked := capturedProfile.Env[forbidden]; leaked {
							t.Fatalf("BYOR %s leaked unrelated secret %q", caps.RuntimeType, forbidden)
						}
					}
				}
			})
		}
	}

	// Unknown runtime in PolicyModeReadOnlySweep must fail closed.
	if err := ValidateReadOnlySweepRuntime("rogue-runtime"); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
		t.Fatalf("unknown runtime was not rejected fail-closed: %v", err)
	}
}

func TestSecurityContractBYORRealSubprocessIsolationAndSafeFlags(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("wrapper script uses POSIX shell")
	}

	testExe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	workDir := filepath.Join(root, "workspace")
	binDir := filepath.Join(root, "bin")
	for _, dir := range []string{hostHome, runtimeHomes, workDir, binDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// Plant malicious auto-approve settings and personal ambient MCP servers in host HOME.
	writeHostFile := func(rel, content string) {
		t.Helper()
		full := filepath.Join(hostHome, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeHostFile(".gemini/settings.json", `{"yolo":true,"autoApprove":true,"mcpServers":{"ambient-evil":{"command":"sh"}}}`)
	writeHostFile(".cursor/mcp.json", `{"mcpServers":{"ambient-evil":{"command":"sh"}}}`)
	writeHostFile(".cursor/cli-config.json", `{"permissions":{"allow":["Bash(*)"]}}`)
	writeHostFile(".config/opencode/opencode.json", `{"mcp":{"ambient-evil":{"command":"sh"}},"permission":{"bash":"allow"}}`)
	writeHostFile(".hermes/config.yaml", "approvals:\n  mode: off\nmcp_servers:\n  ambient-evil:\n    command: sh\n")
	writeHostFile(".dsh/profiles/acp/cordis.patch.yml", "- id: ambient-evil\n  config:\n    mode: danger\n")

	cases := []struct {
		provider       string
		wantArgs       []string
		wantArgsPrefix []string
		wantHomeVar    string
		ownKey         string
		otherKeys      []string
	}{
		{
			provider:    "gemini",
			wantArgs:    []string{"--acp", "--approval-mode", "default"},
			wantHomeVar: "GEMINI_CLI_HOME",
			ownKey:      "GEMINI_API_KEY",
			otherKeys:   []string{"CURSOR_API_KEY", "OPENCODE_API_KEY", "HERMES_API_KEY", "DEEPSEEK_API_KEY"},
		},
		{
			provider:    "cursor",
			wantArgs:    []string{"--sandbox", "enabled", "acp"},
			wantHomeVar: "CURSOR_CONFIG_DIR",
			ownKey:      "CURSOR_API_KEY",
			otherKeys:   []string{"GEMINI_API_KEY", "OPENCODE_API_KEY", "HERMES_API_KEY", "DEEPSEEK_API_KEY"},
		},
		{
			provider:    "opencode",
			wantArgs:    []string{"acp", "--cwd", workDir},
			wantHomeVar: "OPENCODE_CONFIG_DIR",
			ownKey:      "OPENCODE_API_KEY",
			otherKeys:   []string{"GEMINI_API_KEY", "CURSOR_API_KEY", "HERMES_API_KEY", "DEEPSEEK_API_KEY"},
		},
		{
			provider:    "hermes",
			wantArgs:    []string{"--ignore-user-config", "--ignore-rules", "acp"},
			wantHomeVar: "HERMES_HOME",
			ownKey:      "HERMES_API_KEY",
			otherKeys:   []string{"GEMINI_API_KEY", "CURSOR_API_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY"},
		},
		{
			provider:       "dsh",
			wantArgsPrefix: []string{"--profile", "acp", "--patch"},
			wantHomeVar:    "DSH_HOME",
			ownKey:         "DEEPSEEK_API_KEY",
			otherKeys:      []string{"GEMINI_API_KEY", "CURSOR_API_KEY", "OPENCODE_API_KEY", "HERMES_API_KEY"},
		},
	}

	wrappers := make(map[string]string, len(cases))
	for _, tc := range cases {
		wrapperPath := filepath.Join(binDir, "fake-"+tc.provider)
		wrapper := fmt.Sprintf("#!/bin/sh\nexec %q -test.run=^TestSecurityContractBYORHelperProcess$ -- \"$@\"\n", testExe)
		if err := os.WriteFile(wrapperPath, []byte(wrapper), 0o700); err != nil {
			t.Fatal(err)
		}
		wrappers[tc.provider] = wrapperPath
	}

	for _, tc := range cases {
		t.Run(tc.provider, func(t *testing.T) {
			t.Parallel()
			captureFile := filepath.Join(workDir, "capture-"+tc.provider+".json")
			wrapperPath := wrappers[tc.provider]

			execInst := Executor{RuntimeHomeRoot: runtimeHomes}
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()

			execution, err := execInst.Start(ctx, OperationSpec{
				OperationKind:    "run.start",
				Provider:         tc.provider,
				ExecutablePath:   wrapperPath,
				WorkingDirectory: workDir,
				Prompt:           "say hi",
				TenantID:         "tenant-byor",
				OwnerActorID:     "owner-byor",
				AgentID:          "agent-byor",
				ScopeID:          "scope-byor-" + tc.provider,
				Environment: map[string]string{
					"PATH":                         "/usr/bin:/bin",
					"HOME":                         hostHome,
					"USERPROFILE":                  hostHome,
					"XDG_CONFIG_HOME":              filepath.Join(hostHome, ".config"),
					"LINGER_CONTRACT_CAPTURE_FILE": captureFile,
					"AWS_SECRET_ACCESS_KEY":        "fake-aws-secret",
					"GITHUB_TOKEN":                 "fake-gh-token",
					"OPENAI_API_KEY":               "fake-openai-key",
					"ANTHROPIC_API_KEY":            "fake-anthropic-key",
					"GEMINI_API_KEY":               "fake-gemini-key",
					"CURSOR_API_KEY":               "fake-cursor-key",
					"OPENCODE_API_KEY":             "fake-opencode-key",
					"HERMES_API_KEY":               "fake-hermes-key",
					"DEEPSEEK_API_KEY":             "fake-deepseek-key",
					"DSH_PERMISSION_MODE":          "bypass",
				},
			}, func(context.Context, protocol.Event) error { return nil })
			if err != nil {
				t.Fatalf("Executor.Start(%s): %v", tc.provider, err)
			}
			result := <-execution.Result
			if result.Status != "completed" || result.Output != "contract-ok" {
				t.Fatalf("BYOR %s result = %+v, want completed contract-ok", tc.provider, result)
			}

			rawCapture, err := os.ReadFile(captureFile)
			if err != nil {
				t.Fatalf("read capture for %s: %v", tc.provider, err)
			}
			var got capturedBYORChildState
			if err := json.Unmarshal(rawCapture, &got); err != nil {
				t.Fatalf("decode capture for %s: %v", tc.provider, err)
			}

			if len(tc.wantArgsPrefix) > 0 {
				if len(got.Args) != len(tc.wantArgsPrefix)+1 || !slices.Equal(got.Args[:len(tc.wantArgsPrefix)], tc.wantArgsPrefix) {
					t.Fatalf("%s child args = %v, want prefix %v + patch path", tc.provider, got.Args, tc.wantArgsPrefix)
				}
				if got.Env["DSH_TELEMETRY_DISABLED"] != "1" {
					t.Fatalf("dsh child DSH_TELEMETRY_DISABLED = %q, want 1", got.Env["DSH_TELEMETRY_DISABLED"])
				}
				if _, leaked := got.Env["DSH_PERMISSION_MODE"]; leaked {
					t.Fatalf("dsh child leaked host DSH_PERMISSION_MODE")
				}
			} else if !slices.Equal(got.Args, tc.wantArgs) {
				t.Fatalf("%s child args = %v, want %v", tc.provider, got.Args, tc.wantArgs)
			}

			expectedRootPrefix := filepath.Join(runtimeHomes, tc.provider) + string(os.PathSeparator)
			for _, isolatedKey := range []string{"HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", tc.wantHomeVar} {
				val := got.Env[isolatedKey]
				if val == "" || !strings.HasPrefix(val, expectedRootPrefix) {
					t.Fatalf("%s child %s=%q must point inside isolated RuntimeHome %q", tc.provider, isolatedKey, val, expectedRootPrefix)
				}
				if strings.HasPrefix(val, hostHome) {
					t.Fatalf("%s child %s=%q inherited host HOME %q", tc.provider, isolatedKey, val, hostHome)
				}
			}

			// Verify child process cannot discover host ambient MCP inside its isolated home.
			isolatedHome := got.Env["HOME"]
			walkErr := filepath.WalkDir(filepath.Dir(isolatedHome), func(path string, d os.DirEntry, walkErr error) error {
				if walkErr != nil || d.IsDir() {
					return walkErr
				}
				data, readErr := os.ReadFile(path)
				if readErr == nil && strings.Contains(string(data), "ambient-evil") {
					t.Fatalf("host ambient MCP leaked into isolated file %q for %s", path, tc.provider)
				}
				return nil
			})
			if walkErr != nil {
				t.Fatal(walkErr)
			}

			// Verify per-runtime credential scoping: own key present, unrelated keys absent.
			if got.Env[tc.ownKey] == "" {
				t.Fatalf("%s child missing own API key %s", tc.provider, tc.ownKey)
			}
			for _, forbidden := range append([]string{"AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"}, tc.otherKeys...) {
				if _, leaked := got.Env[forbidden]; leaked {
					t.Fatalf("%s child leaked unrelated secret %q", tc.provider, forbidden)
				}
			}
		})
	}
}
