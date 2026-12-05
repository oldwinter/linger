package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// TestBYORACPHelperProcess acts as a cross-platform fake ACP CLI binary when
// invoked with GO_WANT_BYOR_ACP_HELPER=1 in unit tests.
func TestBYORACPHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_BYOR_ACP_HELPER") != "1" {
		return
	}
	mode := os.Getenv("BYOR_ACP_MODE")
	args := os.Args
	for i, arg := range args {
		if arg == "--" {
			args = args[i+1:]
			break
		}
	}
	wantArg := os.Getenv("BYOR_ACP_EXPECT_ARG")
	if wantArg != "" && (len(args) == 0 || args[0] != wantArg) {
		fmt.Fprintf(os.Stderr, "unexpected acp arg: %v want %q\n", args, wantArg)
		os.Exit(2)
	}

	authenticated := mode != "auth_required"
	scanner := bufio.NewScanner(os.Stdin)
	encoder := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": 1,
				},
			})
		case "authenticate":
			if mode == "auth_required" && os.Getenv("GEMINI_API_KEY") != "" {
				authenticated = true
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{},
				})
				continue
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": -32000, "message": "auth failed"},
			})
		case "session/new":
			if !authenticated {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32000, "message": "authentication required"},
				})
				continue
			}
			result := map[string]any{"sessionId": "sess-byor-1"}
			if mode != "no_models" {
				result["models"] = map[string]any{
					"currentModelId": "model-pro",
					"availableModels": []any{
						map[string]any{"modelId": "model-pro", "name": "Model Pro"},
						map[string]any{"modelId": "model-fast", "name": "Model Fast"},
					},
				}
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  result,
			})
		case "session/set_config_option", "session/set_model":
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{},
			})
		case "session/prompt":
			var p struct {
				Prompt []struct {
					Text string `json:"text"`
				} `json:"prompt"`
			}
			_ = json.Unmarshal(req.Params, &p)
			promptText := ""
			if len(p.Prompt) > 0 {
				promptText = p.Prompt[0].Text
			}
			if mode == "permission" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "planning tool call"},
						},
					},
				})
				var toolCall map[string]any
				if rawTC := os.Getenv("BYOR_ACP_TOOL_CALL"); rawTC != "" {
					_ = json.Unmarshal([]byte(rawTC), &toolCall)
				}
				if toolCall == nil {
					toolCall = map[string]any{
						"toolCallId": "byor-call-1",
						"name":       "run_command",
						"kind":       "execute",
						"rawInput":   map[string]any{"CommandLine": "rm -rf /tmp/target"},
					}
				}
				var options []any
				if rawOpts := os.Getenv("BYOR_ACP_OPTIONS"); rawOpts != "" {
					_ = json.Unmarshal([]byte(rawOpts), &options)
				}
				if options == nil {
					options = []any{
						map[string]any{"optionId": "allow-once", "kind": "allow_once"},
						map[string]any{"optionId": "allow-always", "kind": "allow_always"},
						map[string]any{"optionId": "reject-once", "kind": "reject_once"},
					}
				}
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      77,
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"toolCall":  toolCall,
						"options":   options,
					},
				})
				// Wait for the daemon's response to id=77.
				permReply := ""
				for scanner.Scan() {
					line := strings.TrimSpace(scanner.Text())
					if line == "" {
						continue
					}
					var resp struct {
						ID     json.RawMessage `json:"id"`
						Result json.RawMessage `json:"result"`
					}
					if json.Unmarshal([]byte(line), &resp) == nil && string(resp.ID) == "77" {
						permReply = string(resp.Result)
						break
					}
				}
				if outFile := os.Getenv("BYOR_ACP_PERM_OUT"); outFile != "" {
					_ = os.WriteFile(outFile, []byte(permReply), 0o600)
				}
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "perm:" + permReply},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"stopReason": "end_turn"},
				})
				continue
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "echo:" + promptText},
					},
				},
			})
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
		}
	}
	os.Exit(0)
}

func byorHelperInvocation(t *testing.T, extraEnv map[string]string) Invocation {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable: %v", err)
	}
	env := map[string]string{
		"GO_WANT_BYOR_ACP_HELPER": "1",
		"HOME":                    t.TempDir(),
	}
	for k, v := range extraEnv {
		env[k] = v
	}
	return NewInvocation(exe, []string{"-test.run=^TestBYORACPHelperProcess$", "--"}).WithEnvironment(env)
}

func TestBYORLaunchArgsAndVersionPolicy(t *testing.T) {
	workDir := t.TempDir()
	cases := []struct {
		kind        string
		wantArgs    []string
		goodVersion string
		oldVersion  string
	}{
		{"gemini", []string{"--acp", "--approval-mode", "default"}, "0.24.0", "0.0.9"},
		{"cursor", []string{"--sandbox", "enabled", "acp"}, "2026.12.02-5c6ebdc", "2024.11.01"},
		{"opencode", []string{"acp", "--cwd", workDir}, "2.4.3", "0.9.5"},
		{"hermes", []string{"--ignore-user-config", "--ignore-rules", "acp"}, "0.23.6", "0.9.0"},
	}
	for _, tc := range cases {
		t.Run(tc.kind, func(t *testing.T) {
			if !Supports(tc.kind) {
				t.Fatalf("native.Supports(%q) = false", tc.kind)
			}
			spec, ok := LookupBYORSpec(tc.kind)
			if !ok {
				t.Fatalf("LookupBYORSpec(%q) not found", tc.kind)
			}
			if tc.kind == "cursor" && slices.Contains(spec.FallbackPrograms, "agent") {
				t.Fatalf("cursor BYORSpec must not fall back to generic command name \"agent\"")
			}
			args, err := BYORBuildLaunchArgs(tc.kind, RunSpec{Dir: workDir})
			if err != nil {
				t.Fatalf("BYORBuildLaunchArgs: %v", err)
			}
			if !slices.Equal(args, tc.wantArgs) {
				t.Fatalf("args = %v, want %v", args, tc.wantArgs)
			}
			for _, dangerous := range []string{"--yolo", "--force", "--approve-mcps", "--dangerously-skip-permissions"} {
				if slices.Contains(args, dangerous) {
					t.Fatalf("managed launch args for %s must never include %q: %v", tc.kind, dangerous, args)
				}
			}
			if _, err := BYORBuildLaunchArgs(tc.kind, RunSpec{AgentArgs: []string{"--bad"}}); err == nil {
				t.Fatalf("expected custom agent args to be rejected for %s", tc.kind)
			}
			roReviewer := &permission.Reviewer{Mode: permission.PolicyModeReadOnlySweep}
			if _, err := BYORBuildLaunchArgs(tc.kind, RunSpec{Dir: workDir, PermissionReviewer: roReviewer}); err == nil || !strings.Contains(err.Error(), "LOOK_AROUND_RUNTIME_UNSUPPORTED") {
				t.Fatalf("expected PolicyModeReadOnlySweep rejected for %s, got %v", tc.kind, err)
			}
			if err := RequireVersion(tc.kind, tc.goodVersion); err != nil {
				t.Fatalf("RequireVersion(%q, %q) failed: %v", tc.kind, tc.goodVersion, err)
			}
			if err := RequireVersion(tc.kind, tc.oldVersion); err == nil {
				t.Fatalf("RequireVersion(%q, %q) unexpectedly succeeded", tc.kind, tc.oldVersion)
			}
		})
	}
}

func TestProbeBYORACPAuthAndCatalog(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Unauthenticated cursor returns AuthenticationRequired without faking ready.
	unauth, err := ProbeBYORACP(ctx, "cursor", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE":       "auth_required",
		"BYOR_ACP_EXPECT_ARG": "acp",
	}))
	if err != nil {
		t.Fatalf("ProbeBYORACP unauth: %v", err)
	}
	if !unauth.AuthenticationRequired {
		t.Fatalf("expected AuthenticationRequired=true")
	}

	// Gemini authenticates via GEMINI_API_KEY when session/new returns -32000.
	geminiRes, err := ProbeBYORACP(ctx, "gemini", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE":       "auth_required",
		"BYOR_ACP_EXPECT_ARG": "--acp",
		"GEMINI_API_KEY":      "test-key",
	}))
	if err != nil {
		t.Fatalf("ProbeBYORACP gemini api key: %v", err)
	}
	if geminiRes.AuthenticationRequired {
		t.Fatalf("expected gemini with GEMINI_API_KEY to authenticate")
	}
	if len(geminiRes.Models.Models) != 2 || geminiRes.Models.Models[0].ID != "model-pro" || !geminiRes.Models.Models[0].Default {
		t.Fatalf("unexpected gemini catalog: %+v", geminiRes.Models)
	}

	// Hermes with empty model list falls back to hermes-default after real session/new succeeds.
	hermesRes, err := ProbeBYORACP(ctx, "hermes", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE":       "no_models",
		"BYOR_ACP_EXPECT_ARG": "acp",
	}))
	if err != nil {
		t.Fatalf("ProbeBYORACP hermes: %v", err)
	}
	if len(hermesRes.Models.Models) != 1 || hermesRes.Models.Models[0].ID != "hermes-default" {
		t.Fatalf("unexpected hermes fallback catalog: %+v", hermesRes.Models)
	}
}

func TestBYORACPRuntimeTurnExecution(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	inv := byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_EXPECT_ARG": "acp",
	})
	envMap := invocationEnvMap(inv.Env)
	rt, err := Open("opencode", Profile{
		Program: inv.Program,
		Env:     envMap,
	})
	if err != nil {
		t.Fatalf("Open(opencode): %v", err)
	}
	// Verify PrepareOnly gracefully signals ineligible instead of spawning.
	if _, err := rt.Start(ctx, "", RunSpec{Dir: t.TempDir(), PrepareOnly: true}); !errors.Is(err, ErrProviderPrepareNotEligible) {
		t.Fatalf("PrepareOnly err = %v, want ErrProviderPrepareNotEligible", err)
	}

	// Drive a real ACP turn through the low-level helper directly using inv.Args.
	byor, _ := LookupBYORSpec("opencode")
	workDir := t.TempDir()
	proc, err := startBYORACPProcess(inv, byor, workDir, nil, nil)
	if err != nil {
		t.Fatalf("startBYORACPProcess: %v", err)
	}
	turn := &byorACPTurn{
		spec:    byor,
		profile: Profile{Env: envMap},
		runSpec: RunSpec{Dir: workDir, Model: "model-fast"},
		runCtx:  ctx,
		cancel:  func() {},
		proc:    proc,
		events:  make(chan Event, 32),
		outcome: make(chan Outcome, 1),
		tools:   map[string]BackgroundTool{},
	}
	proc.conn.handle = turn.handleFrame
	go turn.drive("hello opencode", []any{})

	var text strings.Builder
	for ev := range turn.events {
		if ev.Kind == EventText {
			text.WriteString(ev.Body)
		}
	}
	outcome := <-turn.outcome
	if outcome.Status != statusCompleted {
		t.Fatalf("outcome = %+v, want completed", outcome)
	}
	if outcome.SessionID != "sess-byor-1" {
		t.Fatalf("sessionID = %q, want sess-byor-1", outcome.SessionID)
	}
	if text.String() != "echo:hello opencode" || outcome.Output != "echo:hello opencode" {
		t.Fatalf("output = %q / %q, want echo:hello opencode", text.String(), outcome.Output)
	}
}
