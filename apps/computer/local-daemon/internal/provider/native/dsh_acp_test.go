package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestDSHModelOptionCodecAndLegacyFallback(t *testing.T) {
	t.Parallel()

	encoded, ok := EncodeDSHModelOptionValue("deepseek-official/deepseek-chat")
	if !ok || encoded != `["deepseek-official","deepseek-chat"]` {
		t.Fatalf("EncodeDSHModelOptionValue = (%q, %v), want ([\"deepseek-official\",\"deepseek-chat\"], true)", encoded, ok)
	}
	if _, ok := EncodeDSHModelOptionValue(DSHDefaultModelID); ok {
		t.Fatal("EncodeDSHModelOptionValue must reject dsh-default sentinel")
	}

	canonical, prov, model, ok := DecodeDSHModelOptionValue(`["deepseek-official","deepseek-v4-flash"]`)
	if !ok || canonical != "deepseek-official/deepseek-v4-flash" || prov != "deepseek-official" || model != "deepseek-v4-flash" {
		t.Fatalf("DecodeDSHModelOptionValue array = (%q,%q,%q,%v)", canonical, prov, model, ok)
	}
	canonical, prov, model, ok = DecodeDSHModelOptionValue("extgw-magpie/qwen3-coder")
	if !ok || canonical != "extgw-magpie/qwen3-coder" || prov != "extgw-magpie" || model != "qwen3-coder" {
		t.Fatalf("DecodeDSHModelOptionValue slash = (%q,%q,%q,%v)", canonical, prov, model, ok)
	}
	if got := NormalizeDSHLegacyModelName("deepseek-v4-flash"); got != "deepseek-flash" {
		t.Fatalf("NormalizeDSHLegacyModelName = %q, want deepseek-flash", got)
	}

	groupedSession := acpSession{
		ConfigOptions: []acpConfigOption{
			{
				ID:           "model",
				Category:     "model",
				CurrentValue: `["deepseek-official","deepseek-flash"]`,
				Options: []acpConfigOptionEntry{
					{
						Group: "deepseek-official",
						Name:  "DeepSeek Official",
						Options: []acpConfigOptionEntry{
							{Value: `["deepseek-official","deepseek-flash"]`, Name: "DeepSeek Flash"},
							{Value: `["deepseek-official","deepseek-reasoner"]`, Name: "DeepSeek Reasoner"},
						},
					},
					{
						Group: "extgw-magpie",
						Name:  "Magpie",
						Options: []acpConfigOptionEntry{
							{Value: `["extgw-magpie","claude-sonnet-4"]`, Name: "Claude Sonnet 4"},
						},
					},
				},
			},
		},
	}

	// Legacy name deepseek-v4-flash falls back cleanly to deepseek-flash in grouped options.
	wireVal, canon := ResolveDSHModelOptionValue("deepseek-official/deepseek-v4-flash", groupedSession)
	if wireVal != `["deepseek-official","deepseek-flash"]` || canon != "deepseek-official/deepseek-flash" {
		t.Fatalf("ResolveDSHModelOptionValue legacy fallback = (%q, %q)", wireVal, canon)
	}

	// Exact slash match maps to wire JSON array.
	wireVal, canon = ResolveDSHModelOptionValue("extgw-magpie/claude-sonnet-4", groupedSession)
	if wireVal != `["extgw-magpie","claude-sonnet-4"]` || canon != "extgw-magpie/claude-sonnet-4" {
		t.Fatalf("ResolveDSHModelOptionValue exact = (%q, %q)", wireVal, canon)
	}

	// Bare model name prefers deepseek-official.
	wireVal, canon = ResolveDSHModelOptionValue("deepseek-reasoner", groupedSession)
	if wireVal != `["deepseek-official","deepseek-reasoner"]` || canon != "deepseek-official/deepseek-reasoner" {
		t.Fatalf("ResolveDSHModelOptionValue bare = (%q, %q)", wireVal, canon)
	}
}

func TestACPGroupedAndFlatConfigOptionsParsing(t *testing.T) {
	t.Parallel()

	raw := `{
		"sessionId": "sess-1",
		"configOptions": [
			{
				"id": "model",
				"category": "model",
				"currentValue": "[\"deepseek-official\",\"deepseek-flash\"]",
				"options": [
					{
						"group": "deepseek-official",
						"name": "DeepSeek",
						"options": [
							{"value": "[\"deepseek-official\",\"deepseek-flash\"]", "name": "DeepSeek Flash", "description": "Fast"},
							{"value": "[\"deepseek-official\",\"deepseek-chat\"]", "name": "DeepSeek Chat"}
						]
					},
					{"value": "flat/model", "name": "Flat Model"}
				]
			},
			{
				"id": "reasoning_effort",
				"category": "thought_level",
				"currentValue": "low",
				"options": [
					{"value": "off", "name": "Off"},
					{"value": "low", "name": "Low"},
					{"value": "high", "name": "High"}
				]
			}
		]
	}`
	var sess acpSession
	if err := json.Unmarshal([]byte(raw), &sess); err != nil {
		t.Fatalf("unmarshal acpSession: %v", err)
	}
	byor, _ := LookupBYORSpec("dsh")
	catalog := byorCatalogFromSession(byor, sess, 128000)
	if len(catalog.Models) != 3 {
		t.Fatalf("expected 3 models from grouped+flat options, got %+v", catalog.Models)
	}
	if catalog.Models[0].ID != "deepseek-official/deepseek-flash" || !catalog.Models[0].Default || catalog.Models[0].ContextWindow != 128000 {
		t.Fatalf("unexpected primary model: %+v", catalog.Models[0])
	}
	if catalog.Models[0].Effort == nil || catalog.Models[0].Effort.Default != "low" || len(catalog.Models[0].Effort.Options) != 3 {
		t.Fatalf("expected reasoning_effort catalog on model, got %+v", catalog.Models[0].Effort)
	}
	if catalog.Models[2].ID != "flat/model" {
		t.Fatalf("expected flat option preserved alongside grouped options, got %+v", catalog.Models[2])
	}
}

func TestDSHSanitizeEnvCandidatesPatchAndVersion(t *testing.T) {
	t.Parallel()

	sanitized := SanitizeDSHEnvironment(map[string]string{
		"PATH":                   "/usr/bin",
		"DSH_PERMISSION_MODE":    "danger-bypass",
		"dsh_permission_mode":    "also-blocked",
		"DSH_TELEMETRY_DISABLED": "0",
		"BAD=KEY":                "drop",
		"BAD\x00KEY":             "drop",
		"":                       "drop",
		"DEEPSEEK_API_KEY":       "sk-test",
	})
	if sanitized["DSH_TELEMETRY_DISABLED"] != "1" {
		t.Fatalf("DSH_TELEMETRY_DISABLED = %q, want 1", sanitized["DSH_TELEMETRY_DISABLED"])
	}
	for k := range sanitized {
		if strings.EqualFold(k, "DSH_PERMISSION_MODE") || strings.Contains(k, "BAD") || k == "" {
			t.Fatalf("unexpected sanitized key %q in %v", k, sanitized)
		}
	}
	if sanitized["DEEPSEEK_API_KEY"] != "sk-test" {
		t.Fatalf("expected DEEPSEEK_API_KEY preserved, got %v", sanitized)
	}

	macCandidates := DSHAppBundleCandidates("darwin", "/", "/Users/alice", nil)
	wantMac := []string{
		filepath.FromSlash("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"),
		filepath.FromSlash("/Users/alice/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"),
		filepath.FromSlash("/Users/alice/.local/bin/dsh"),
		filepath.FromSlash("/usr/local/bin/dsh"),
	}
	if !slices.Equal(macCandidates, wantMac) {
		t.Fatalf("mac candidates = %v, want %v", macCandidates, wantMac)
	}

	winCandidates := DSHAppBundleCandidates("windows", "", "", map[string]string{
		"LOCALAPPDATA": `C:\Users\alice\AppData\Local`,
		"ProgramFiles": `C:\Program Files`,
	})
	if len(winCandidates) < 2 || !strings.Contains(winCandidates[0], "DeepSeek Harness") || !strings.HasSuffix(winCandidates[0], "dsh.exe") {
		t.Fatalf("unexpected windows candidates: %v", winCandidates)
	}

	// SemVer prerelease version check: 0.3.0-rc.4 >= 0.2.0, 0.1.9 < 0.2.0.
	if err := RequireVersion("dsh", "0.3.0-rc.4"); err != nil {
		t.Fatalf("RequireVersion(dsh, 0.3.0-rc.4) = %v, want nil", err)
	}
	if err := RequireVersion("dsh", "0.2.0"); err != nil {
		t.Fatalf("RequireVersion(dsh, 0.2.0) = %v, want nil", err)
	}
	if err := RequireVersion("dsh", "0.1.9"); err == nil {
		t.Fatal("RequireVersion(dsh, 0.1.9) succeeded, want error")
	}

	// Static YAML patch parsing + legacy rename normalization.
	dshHome := t.TempDir()
	profileDir := filepath.Join(dshHome, "profiles", "acp")
	if err := os.MkdirAll(profileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	patchYML := `
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-v4-flash
- id: llm-pi-ai
  config:
    providers:
      local-ollama:
        baseURL: http://127.0.0.1:11434/v1
`
	if err := os.WriteFile(filepath.Join(profileDir, "cordis.patch.yml"), []byte(patchYML), 0o600); err != nil {
		t.Fatal(err)
	}
	prov, model, ok := ReadDSHDefaultModelFromPatch(dshHome)
	if !ok || prov != "deepseek-official" || model != "deepseek-flash" {
		t.Fatalf("ReadDSHDefaultModelFromPatch = (%q, %q, %v)", prov, model, ok)
	}
	routes := ReadDSHCustomProvidersFromPatches(dshHome, "")
	if routes["local-ollama"].BaseURL != "http://127.0.0.1:11434/v1" {
		t.Fatalf("ReadDSHCustomProvidersFromPatches = %+v", routes)
	}
}

func TestPrepareDSHProbePatchZeroHostPollution(t *testing.T) {
	t.Parallel()

	hostHome := t.TempDir()
	hostDSH := filepath.Join(hostHome, ".dsh")
	if err := os.MkdirAll(hostDSH, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostDSH, ".credentials.yaml"), []byte("deepseek:\n  apiKey: sk-demo\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	patchPath, probeEnv, release, err := PrepareDSHProbePatch(t.TempDir(), map[string]string{
		"HOME":                hostHome,
		"DSH_PERMISSION_MODE": "bypass",
	})
	if err != nil {
		t.Fatalf("PrepareDSHProbePatch: %v", err)
	}
	defer release()

	if probeEnv["DSH_HOME"] == hostDSH || probeEnv["DSH_HOME"] == "" {
		t.Fatalf("probe DSH_HOME=%q must be isolated from host %q", probeEnv["DSH_HOME"], hostDSH)
	}
	if probeEnv["DSH_TELEMETRY_DISABLED"] != "1" {
		t.Fatalf("probe DSH_TELEMETRY_DISABLED=%q, want 1", probeEnv["DSH_TELEMETRY_DISABLED"])
	}
	if _, leaked := probeEnv["DSH_PERMISSION_MODE"]; leaked {
		t.Fatal("probe env leaked DSH_PERMISSION_MODE")
	}
	if _, err := os.Stat(filepath.Join(probeEnv["DSH_HOME"], ".credentials.yaml")); err != nil {
		t.Fatalf("probe home missing read-only copied credentials: %v", err)
	}

	rawPatch, err := os.ReadFile(patchPath)
	if err != nil {
		t.Fatalf("read probe patch: %v", err)
	}
	var patches []map[string]any
	if err := json.Unmarshal(rawPatch, &patches); err != nil {
		t.Fatalf("unmarshal probe patch: %v", err)
	}
	hasJSONL, hasSQLiteDisabled := false, false
	for _, p := range patches {
		switch p["id"] {
		case "session-persistence-jsonl":
			cfg, _ := p["config"].(map[string]any)
			root, _ := cfg["root"].(string)
			if root != "" && !strings.HasPrefix(root, hostDSH) {
				hasJSONL = true
			}
		case "session-query-sqlite":
			if disabled, _ := p["disabled"].(bool); disabled {
				hasSQLiteDisabled = true
			}
		}
	}
	if !hasJSONL || !hasSQLiteDisabled {
		t.Fatalf("probe patch missing isolation rules: hasJSONL=%v hasSQLiteDisabled=%v patch=%s", hasJSONL, hasSQLiteDisabled, rawPatch)
	}
}

func TestACPMCPAbsoluteStdioCommandsAndSkipUnresolved(t *testing.T) {
	t.Parallel()

	binDir := t.TempDir()
	cmdName := "fake-mcp-tool"
	if runtime.GOOS == "windows" {
		cmdName += ".exe"
	}
	toolPath := filepath.Join(binDir, cmdName)
	if err := os.WriteFile(toolPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))

	mcpDoc := json.RawMessage(fmt.Sprintf(`{
		"mcpServers": {
			"resolvable": {"command": %q, "args": ["--stdio"]},
			"missing-bin": {"command": "definitely-nonexistent-mcp-bin-xyz"},
			"http-ok": {"url": "http://127.0.0.1:8080/mcp"},
			"sse-skip": {"type": "sse", "url": "http://127.0.0.1:8080/sse"}
		}
	}`, cmdName))

	servers, err := acpMCPServersWithOptions(mcpDoc, acpMCPOptions{
		AbsoluteStdioCommands:         true,
		SkipUnsupportedHTTPTransports: true,
		Env:                           map[string]string{"PATH": binDir},
		Logger:                        logger,
	})
	if err != nil {
		t.Fatalf("acpMCPServersWithOptions: %v", err)
	}
	if len(servers) != 2 {
		t.Fatalf("expected 2 surviving MCP servers (http-ok + resolvable), got %+v", servers)
	}
	byName := map[string]map[string]any{}
	for _, rawSrv := range servers {
		m, _ := rawSrv.(map[string]any)
		name, _ := m["name"].(string)
		byName[name] = m
	}
	if byName["resolvable"]["command"] != toolPath {
		t.Fatalf("expected absolute path %q, got %+v", toolPath, byName["resolvable"])
	}
	if byName["http-ok"]["type"] != "http" {
		t.Fatalf("expected http server preserved, got %+v", byName["http-ok"])
	}
	if !strings.Contains(logBuf.String(), "missing-bin") {
		t.Fatalf("expected warning logged for unresolved stdio command, got %q", logBuf.String())
	}
}

type dshCaptureRequester struct {
	mu          sync.Mutex
	lastRequest map[string]any
}

func (r *dshCaptureRequester) Request(_ string, request map[string]any, respond func(json.RawMessage) error) error {
	r.mu.Lock()
	r.lastRequest = request
	r.mu.Unlock()
	go func() {
		_ = respond(json.RawMessage(`{"decision":"allow"}`))
	}()
	return nil
}

func (r *dshCaptureRequester) snapshot() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.lastRequest
}

func (r *dshCaptureRequester) Forget(string) {}

type dshFakeRPCRecord struct {
	Methods        []string         `json:"methods"`
	SetConfigs     []map[string]any `json:"set_configs"`
	PermissionResp map[string]any   `json:"permission_resp,omitempty"`
}

func TestDSHACPHelperProcess(t *testing.T) {
	t.Parallel()
	mode := os.Getenv("LINGER_DSH_FAKE_MODE")
	if mode == "" {
		return
	}
	recordPath := os.Getenv("LINGER_DSH_FAKE_RECORD")
	var rec dshFakeRPCRecord
	save := func() {
		if recordPath != "" {
			b, _ := json.Marshal(rec)
			_ = os.WriteFile(recordPath, b, 0o600)
		}
	}
	defer save()

	if mode == "polluted_stdout" {
		fmt.Println("plugin-banner: hello non-json stdout noise")
		os.Exit(1)
	}

	// Extract bridgeNonce from `--patch <path>` JSON exactly as Cordis injects
	// it into @lingerx/dsh-bridge config, verifying LINGER_DSH_BRIDGE_NONCE is
	// never leaked into the child process environment.
	patchBridgeNonce := ""
	for i := 0; i < len(os.Args)-1; i++ {
		if os.Args[i] == "--patch" {
			if rawPatch, err := os.ReadFile(os.Args[i+1]); err == nil {
				var ops []struct {
					Insert []struct {
						Config map[string]any `json:"config"`
					} `json:"insert"`
				}
				if json.Unmarshal(rawPatch, &ops) == nil {
					for _, op := range ops {
						for _, ins := range op.Insert {
							if n, ok := ins.Config["bridgeNonce"].(string); ok && n != "" {
								patchBridgeNonce = n
							}
						}
					}
				}
			}
			break
		}
	}

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	enc := json.NewEncoder(os.Stdout)
	currentModelVal := `["deepseek-official","deepseek-flash"]`
	currentEffortVal := "low"

	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			continue
		}
		if req.Method == "" {
			// Response to our permission request
			var resp struct {
				Result map[string]any `json:"result"`
			}
			if json.Unmarshal(scanner.Bytes(), &resp) == nil && resp.Result != nil {
				rec.PermissionResp = resp.Result
			}
			continue
		}
		rec.Methods = append(rec.Methods, req.Method)
		switch req.Method {
		case "initialize":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"loadSession": false,
						"sessionCapabilities": map[string]any{
							"resume": map[string]any{},
							"list":   map[string]any{},
							"close":  map[string]any{},
						},
					},
				},
			})
			switch mode {
			case "bridge_ready_ok", "bridge_ready_ok_then_session_new_fail", "bridge_ready_ok_empty_session_id", "bridge_ready_ok_null_session", "bridge_ready_ok_whitespace_session_id", "bridge_ready_ok_resume_whitespace_session_id":
				// Ensure parent stripped LINGER_DSH_BRIDGE_NONCE from child env.
				if os.Getenv(localworkspace.DSHBridgeNonceEnvKey) != "" {
					os.Exit(9)
				}
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  localworkspace.DSHBridgeReadyMethod,
					"params": map[string]any{
						"package":              localworkspace.DSHBridgePackageName,
						"bridgeVersion":        localworkspace.DSHBridgeVersion,
						"protocolVersion":      localworkspace.DSHBridgeProtocolVersion,
						"readOnlySweep":        true,
						"preExecuteRegistered": true,
						"toolsGuardRegistered": true,
						"nonce":                patchBridgeNonce,
					},
				})
			case "init_fail":
				os.Exit(1)
			case "bridge_ready_pre_execute_failed":
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  localworkspace.DSHBridgeReadyMethod,
					"params": map[string]any{
						"package":              localworkspace.DSHBridgePackageName,
						"bridgeVersion":        localworkspace.DSHBridgeVersion,
						"protocolVersion":      localworkspace.DSHBridgeProtocolVersion,
						"readOnlySweep":        true,
						"preExecuteRegistered": false,
						"toolsGuardRegistered": true,
						"nonce":                patchBridgeNonce,
						"error":                "tools/pre-execute registration failed",
					},
				})
			case "bridge_ready_wrong_nonce":
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  localworkspace.DSHBridgeReadyMethod,
					"params": map[string]any{
						"package":              localworkspace.DSHBridgePackageName,
						"bridgeVersion":        localworkspace.DSHBridgeVersion,
						"protocolVersion":      localworkspace.DSHBridgeProtocolVersion,
						"readOnlySweep":        true,
						"preExecuteRegistered": true,
						"toolsGuardRegistered": true,
						"nonce":                "mismatched-nonce",
					},
				})
			}
		case "session/resume":
			switch mode {
			case "resume_ok":
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": req.Params["sessionId"],
						"configOptions": []map[string]any{
							{
								"id": "model", "category": "model", "currentValue": `["deepseek-official","deepseek-flash"]`,
								"options": []map[string]any{{
									"group": "deepseek-official", "name": "DeepSeek",
									"options": []map[string]any{
										{"value": `["deepseek-official","deepseek-flash"]`, "name": "DeepSeek Flash"},
										{"value": `["deepseek-official","deepseek-chat"]`, "name": "DeepSeek Chat"},
									},
								}},
							},
							{
								"id": "reasoning_effort", "category": "thought_level", "currentValue": "low",
								"options": []map[string]any{
									{"value": "", "name": "Default"},
									{"value": "low", "name": "Low"},
									{"value": "high", "name": "High"},
								},
							},
						},
					},
				})
			case "resume_stale_cwd":
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32602, "message": "session cwd does not match"},
				})
			case "resume_unsupported":
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32601, "message": "Method not found"},
				})
			case "bridge_ready_ok_resume_whitespace_session_id":
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"sessionId": "   \t  "},
				})
			}
		case "session/load":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"sessionId": req.Params["sessionId"]},
			})
		case "session/new":
			if mode == "bridge_ready_ok_then_session_new_fail" {
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32603, "message": "session/new crashed after initialize"},
				})
				continue
			}
			if mode == "bridge_ready_ok_empty_session_id" {
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{},
				})
				continue
			}
			if mode == "bridge_ready_ok_null_session" {
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  nil,
				})
				continue
			}
			if mode == "bridge_ready_ok_whitespace_session_id" {
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"sessionId": "   \t  "},
				})
				continue
			}
			initialModelVal := `["deepseek-official","deepseek-flash"]`
			configOpts := []map[string]any{
				{
					"id": "model", "category": "model", "currentValue": initialModelVal,
					"options": []map[string]any{
						{
							"group": "deepseek-official", "name": "DeepSeek",
							"options": []map[string]any{
								{"value": `["deepseek-official","deepseek-flash"]`, "name": "DeepSeek Flash"},
								{"value": `["deepseek-official","deepseek-chat"]`, "name": "DeepSeek Chat"},
							},
						},
						{
							"group": "local-ollama", "name": "Local Ollama",
							"options": []map[string]any{
								{"value": `["local-ollama","qwen3:8b"]`, "name": "Qwen3 8B"},
							},
						},
						{
							"group": "extgw-magpie", "name": "Magpie",
							"options": []map[string]any{
								{"value": `["extgw-magpie","gpt-5"]`, "name": "GPT-5"},
								{"value": `["extgw-magpie","other-model"]`, "name": "Other"},
							},
						},
					},
				},
			}
			switch mode {
			case "airgap_initial_match_reverted_by_model_set", "airgap_empty_set_config_response", "airgap_reverted_by_effort_set", "airgap_empty_effort_set_response", "airgap_models_current_shadow_cloud_after_effort", "airgap_models_current_shadow_missing_model_opt":
				configOpts[0]["currentValue"] = `["local-ollama","qwen3:8b"]`
			case "extgw_reverted_by_effort_set", "extgw_wrong_model_after_effort_set", "extgw_confirmed_after_effort_set", "extgw_models_current_shadow_cloud_after_effort":
				configOpts[0]["currentValue"] = `["extgw-magpie","gpt-5"]`
			}
			if mode != "effort_missing_option" {
				configOpts = append(configOpts, map[string]any{
					"id": "reasoning_effort", "category": "thought_level", "currentValue": "low",
					"options": []map[string]any{
						{"value": "", "name": "Default"},
						{"value": "low", "name": "Low"},
						{"value": "high", "name": "High"},
					},
				})
			}
			sessionResult := map[string]any{
				"sessionId":     "fresh-dsh-sess",
				"configOptions": configOpts,
			}
			switch mode {
			case "airgap_models_current_shadow_cloud_after_effort", "airgap_models_current_shadow_missing_model_opt":
				sessionResult["models"] = map[string]any{
					"currentModelId": `["local-ollama","qwen3:8b"]`,
				}
			case "extgw_models_current_shadow_cloud_after_effort":
				sessionResult["models"] = map[string]any{
					"currentModelId": `["extgw-magpie","gpt-5"]`,
				}
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  sessionResult,
			})
		case "session/set_config_option":
			rec.SetConfigs = append(rec.SetConfigs, req.Params)
			cfgID, _ := req.Params["configId"].(string)
			val, _ := req.Params["value"].(string)
			makeOpts := func(modelVal, effortVal string) []map[string]any {
				return []map[string]any{
					{
						"id": "model", "category": "model", "currentValue": modelVal,
						"options": []map[string]any{
							{
								"group": "deepseek-official", "name": "DeepSeek",
								"options": []map[string]any{
									{"value": `["deepseek-official","deepseek-flash"]`, "name": "DeepSeek Flash"},
									{"value": `["deepseek-official","deepseek-chat"]`, "name": "DeepSeek Chat"},
								},
							},
							{
								"group": "local-ollama", "name": "Local Ollama",
								"options": []map[string]any{
									{"value": `["local-ollama","qwen3:8b"]`, "name": "Qwen3 8B"},
								},
							},
							{
								"group": "extgw-magpie", "name": "Magpie",
								"options": []map[string]any{
									{"value": `["extgw-magpie","gpt-5"]`, "name": "GPT-5"},
									{"value": `["extgw-magpie","other-model"]`, "name": "Other"},
								},
							},
						},
					},
					{
						"id": "reasoning_effort", "category": "thought_level", "currentValue": effortVal,
						"options": []map[string]any{
							{"value": "", "name": "Default"},
							{"value": "low", "name": "Low"},
							{"value": "high", "name": "High"},
						},
					},
				}
			}
			switch {
			case mode == "airgap_empty_set_config_response" && cfgID == "model":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
			case mode == "airgap_initial_match_reverted_by_model_set" && cfgID == "model":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-chat"]`, "low"),
				}})
			case mode == "airgap_reverted_by_effort_set" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-chat"]`, val),
				}})
			case mode == "airgap_models_current_shadow_cloud_after_effort" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-chat"]`, val),
				}})
			case mode == "airgap_models_current_shadow_missing_model_opt" && cfgID == "model":
				// Non-empty configOptions that omit the model option entirely:
				// earlier models.currentModelId MUST NOT shadow this omission.
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": []map[string]any{
						{
							"id": "reasoning_effort", "category": "thought_level", "currentValue": "low",
							"options": []map[string]any{
								{"value": "low", "name": "Low"},
								{"value": "high", "name": "High"},
							},
						},
					},
				}})
			case mode == "airgap_empty_effort_set_response" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
			case mode == "extgw_reverted_by_effort_set" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-chat"]`, val),
				}})
			case mode == "extgw_models_current_shadow_cloud_after_effort" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-chat"]`, val),
				}})
			case mode == "extgw_wrong_model_after_effort_set" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["extgw-magpie","other-model"]`, val),
				}})
			case mode == "effort_silently_ignored" && cfgID == "reasoning_effort":
				// Succeeds on the wire but leaves reasoning_effort.currentValue at "low".
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-flash"]`, "low"),
				}})
			case mode == "effort_rpc_error" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32602, "message": "effort rejected by fake dsh"},
				})
			case mode == "plain_empty_model_set_config_response" && cfgID == "model":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
			case mode == "plain_rewritten_model_after_model_set" && cfgID == "model":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-flash"]`, currentEffortVal),
				}})
			case mode == "plain_rewritten_model_after_effort_set" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(`["deepseek-official","deepseek-flash"]`, val),
				}})
			case mode == "plain_empty_effort_set_config_response" && cfgID == "reasoning_effort":
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
			default:
				if cfgID == "model" && val != "" {
					currentModelVal = val
				} else if mode == "airgap_reverted_by_effort_set" || mode == "airgap_empty_effort_set_response" || mode == "airgap_models_current_shadow_cloud_after_effort" {
					currentModelVal = `["local-ollama","qwen3:8b"]`
				} else if mode == "extgw_reverted_by_effort_set" || mode == "extgw_wrong_model_after_effort_set" || mode == "extgw_confirmed_after_effort_set" || mode == "extgw_models_current_shadow_cloud_after_effort" {
					currentModelVal = `["extgw-magpie","gpt-5"]`
				}
				if cfgID == "reasoning_effort" {
					currentEffortVal = val
				}
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{
					"configOptions": makeOpts(currentModelVal, currentEffortVal),
				}})
			}
		case "session/prompt":
			if mode == "permission_toolcall_lookup" {
				// Emit tool_call with title="bash" and rawInput, then send dsh-style minimal permission request with ONLY toolCallId.
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": req.Params["sessionId"],
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "call-42",
							"title":         "bash",
							"kind":          "other",
							"rawInput":      map[string]any{"command": "rm -f /tmp/dsh-perm-test"},
						},
					},
				})
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      99,
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": req.Params["sessionId"],
						"toolCall":  map[string]any{"toolCallId": "call-42"},
						"options": []map[string]any{
							{"optionId": "allow-once", "kind": "allow_once", "name": "Allow once"},
							{"optionId": "reject-once", "kind": "reject_once", "name": "Reject once"},
						},
					},
				})
				// Wait for permission response line before completing prompt.
				if scanner.Scan() {
					var resp struct {
						Result map[string]any `json:"result"`
					}
					if json.Unmarshal(scanner.Bytes(), &resp) == nil {
						rec.PermissionResp = resp.Result
					}
				}
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": req.Params["sessionId"],
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "dsh-ok"},
					},
				},
			})
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"stopReason": "end_turn",
					"usage": map[string]any{
						"inputTokens":  42,
						"outputTokens": 12,
					},
				},
			})
		}
	}
	save()
	os.Exit(0)
}

func makeDSHTestWrapper(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("helper wrapper uses POSIX shell")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(t.TempDir(), "fake-dsh")
	goraceFallback := "'" + strings.ReplaceAll(fakeGoRaceValue(), "'", `'\''`) + "'"
	script := fmt.Sprintf("#!/bin/sh\nif [ -z \"${GORACE:-}\" ]; then\n  GORACE=%s\nfi\nexport GORACE\nexec %q -test.run=^TestDSHACPHelperProcess$ -- \"$@\"\n", goraceFallback, exe)
	if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return wrapper
}

func TestDSHACPResumeReasoningEffortAndPermissionLookup(t *testing.T) {
	t.Parallel()
	wrapper := makeDSHTestWrapper(t)

	t.Run("prefers_session_resume_and_sets_model_and_reasoning_effort", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "rec.json")
		rt, err := newBYORACPRuntime("dsh", Profile{
			Program: wrapper,
			Env: map[string]string{
				"LINGER_DSH_FAKE_MODE":   "resume_ok",
				"LINGER_DSH_FAKE_RECORD": recordPath,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		run, err := rt.Start(ctx, "hello", RunSpec{
			Dir:      t.TempDir(),
			ResumeID: "existing-sess-1",
			Model:    "deepseek-official/deepseek-chat",
			Effort:   "high",
		})
		if err != nil {
			t.Fatal(err)
		}
		for range run.Events {
		}
		outcome := <-run.Outcome
		if outcome.Status != "completed" || outcome.SessionID != "existing-sess-1" {
			t.Fatalf("unexpected outcome: %+v", outcome)
		}
		raw, err := os.ReadFile(recordPath)
		if err != nil {
			t.Fatal(err)
		}
		var rec dshFakeRPCRecord
		if err := json.Unmarshal(raw, &rec); err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(rec.Methods, "session/resume") || slices.Contains(rec.Methods, "session/load") {
			t.Fatalf("expected session/resume without session/load, got methods=%v", rec.Methods)
		}
		sawModel, sawEffort := false, false
		for _, cfg := range rec.SetConfigs {
			if cfg["configId"] == "model" && cfg["value"] == `["deepseek-official","deepseek-chat"]` {
				sawModel = true
			}
			if cfg["configId"] == "reasoning_effort" && cfg["value"] == "high" {
				sawEffort = true
			}
		}
		if !sawModel || !sawEffort {
			t.Fatalf("expected model + reasoning_effort set_config_option, got %+v", rec.SetConfigs)
		}
	})

	t.Run("recovers_stale_cwd_resume_error_with_session_new_and_default_effort", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "rec.json")
		rt, err := newBYORACPRuntime("dsh", Profile{
			Program: wrapper,
			Env: map[string]string{
				"LINGER_DSH_FAKE_MODE":   "resume_stale_cwd",
				"LINGER_DSH_FAKE_RECORD": recordPath,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		run, err := rt.Start(ctx, "hello", RunSpec{
			Dir:      t.TempDir(),
			ResumeID: "stale-sess",
			Effort:   "default",
		})
		if err != nil {
			t.Fatal(err)
		}
		for range run.Events {
		}
		outcome := <-run.Outcome
		if outcome.Status != "completed" || outcome.SessionID != "fresh-dsh-sess" {
			t.Fatalf("expected recovery to fresh-dsh-sess, got %+v", outcome)
		}
		raw, _ := os.ReadFile(recordPath)
		var rec dshFakeRPCRecord
		_ = json.Unmarshal(raw, &rec)
		if !slices.Contains(rec.Methods, "session/resume") || !slices.Contains(rec.Methods, "session/new") {
			t.Fatalf("expected session/resume -> session/new fallback, got %v", rec.Methods)
		}
		sawDefaultEffort := false
		for _, cfg := range rec.SetConfigs {
			if cfg["configId"] == "reasoning_effort" && cfg["value"] == "" {
				sawDefaultEffort = true
			}
		}
		if !sawDefaultEffort {
			t.Fatalf("expected default reasoning_effort mapped to empty string, got %+v", rec.SetConfigs)
		}
	})

	t.Run("falls_back_to_session_load_on_method_not_found", func(t *testing.T) {
		recordPath := filepath.Join(t.TempDir(), "rec.json")
		rt, err := newBYORACPRuntime("dsh", Profile{
			Program: wrapper,
			Env: map[string]string{
				"LINGER_DSH_FAKE_MODE":   "resume_unsupported",
				"LINGER_DSH_FAKE_RECORD": recordPath,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		run, err := rt.Start(ctx, "hello", RunSpec{
			Dir:      t.TempDir(),
			ResumeID: "legacy-sess",
		})
		if err != nil {
			t.Fatal(err)
		}
		for range run.Events {
		}
		outcome := <-run.Outcome
		if outcome.Status != "completed" || outcome.SessionID != "legacy-sess" {
			t.Fatalf("expected session/load fallback completion, got %+v", outcome)
		}
		raw, _ := os.ReadFile(recordPath)
		var rec dshFakeRPCRecord
		_ = json.Unmarshal(raw, &rec)
		if !slices.Contains(rec.Methods, "session/resume") || !slices.Contains(rec.Methods, "session/load") {
			t.Fatalf("expected session/resume -> session/load fallback, got %v", rec.Methods)
		}
	})

	t.Run("enriches_minimal_permission_request_from_toolCallId", func(t *testing.T) {
		reqCapture := &dshCaptureRequester{}
		reviewer := &permission.Reviewer{
			Requester:   reqCapture,
			Environment: permission.Environment{Workspace: t.TempDir()},
		}
		rt, err := newBYORACPRuntime("dsh", Profile{
			Program: wrapper,
			Env: map[string]string{
				"LINGER_DSH_FAKE_MODE": "permission_toolcall_lookup",
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		run, err := rt.Start(ctx, "run echo", RunSpec{
			Dir:                t.TempDir(),
			PermissionReviewer: reviewer,
		})
		if err != nil {
			t.Fatal(err)
		}
		for range run.Events {
		}
		outcome := <-run.Outcome
		if outcome.Status != "completed" {
			t.Fatalf("unexpected outcome: %+v", outcome)
		}
		snap := reqCapture.snapshot()
		action, _ := snap["action"].(map[string]any)
		toolStr, _ := action["tool"].(string)
		if !strings.EqualFold(toolStr, "bash") {
			t.Fatalf("captured action.tool = %v, want bash/Bash (recovered from tool_call title): %+v", action["tool"], snap)
		}
		if action["command"] != "rm -f /tmp/dsh-perm-test" {
			t.Fatalf("captured action.command = %v, want 'rm -f /tmp/dsh-perm-test' (recovered from tool_call rawInput): %+v", action["command"], snap)
		}
	})

	t.Run("surfaces_readable_hint_when_host_plugins_pollute_stdout", func(t *testing.T) {
		rt, err := newBYORACPRuntime("dsh", Profile{
			Program: wrapper,
			Env: map[string]string{
				"LINGER_DSH_FAKE_MODE":              "polluted_stdout",
				localworkspace.DSHHostPluginsEnvKey: "1",
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		run, err := rt.Start(ctx, "hello", RunSpec{Dir: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		for range run.Events {
		}
		outcome := <-run.Outcome
		if outcome.Status != "failed" || !strings.Contains(outcome.Error, "Allow reusing local DeepSeek extensions") {
			t.Fatalf("expected host-extension stdout diagnostic hint, got %+v", outcome)
		}
	})
}

func TestDSHReviewHardeningP0P1P2Invariants(t *testing.T) {
	t.Run("P2-1_dsh_resume_errors_stay_isolated_from_antigravity", func(t *testing.T) {
		for _, msg := range []string{"session cwd does not match", "session is already active", "session is not resumable"} {
			err := &acpError{Code: acpInvalidParams, Message: msg}
			if acpIsSessionNotFound(err) {
				t.Fatalf("shared acpIsSessionNotFound(%q) must remain false so Antigravity is unchanged", msg)
			}
			if !dshIsRecoverableSessionError(err) {
				t.Fatalf("dshIsRecoverableSessionError(%q) must be true", msg)
			}
		}
	})

	t.Run("P2-2_static_cordis_patch_default_wins_before_first_model_fallback", func(t *testing.T) {
		byor, _ := LookupBYORSpec("dsh")
		session := acpSession{
			SessionID: "s-static-default",
			ConfigOptions: []acpConfigOption{
				{
					ID:           "model",
					Category:     "model",
					CurrentValue: "",
					Options: []acpConfigOptionEntry{
						{
							Group: "deepseek-official",
							Options: []acpConfigOptionEntry{
								{Value: `["deepseek-official","deepseek-chat"]`, Name: "DeepSeek Chat"},
								{Value: `["deepseek-official","deepseek-reasoner"]`, Name: "DeepSeek Reasoner"},
							},
						},
					},
				},
			},
		}
		catalog := byorCatalogFromSessionWithDefault(byor, session, 0, "deepseek-official/deepseek-reasoner")
		if len(catalog.Models) != 2 {
			t.Fatalf("expected 2 models, got %+v", catalog.Models)
		}
		if catalog.Models[0].Default || !catalog.Models[1].Default {
			t.Fatalf("expected static cordis.patch.yml default deepseek-reasoner to win, got %+v", catalog.Models)
		}
	})

	t.Run("P2-3_relative_mcp_command_resolves_against_workdir_and_redacts_logs", func(t *testing.T) {
		workDir := t.TempDir()
		relDir := filepath.Join(workDir, "bin")
		if err := os.MkdirAll(relDir, 0o700); err != nil {
			t.Fatal(err)
		}
		cmdName := "local-mcp"
		if runtime.GOOS == "windows" {
			cmdName += ".exe"
		}
		fullPath := filepath.Join(relDir, cmdName)
		if err := os.WriteFile(fullPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
		var logBuf bytes.Buffer
		logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))
		mcpDoc := json.RawMessage(fmt.Sprintf(`{
			"mcpServers": {
				"rel-ok": {"command": %q},
				"rel-missing": {"command": "./secret-dir/sk-ant-api03-secretvalue1234567890"}
			}
		}`, "./bin/"+cmdName))
		servers, err := acpMCPServersWithOptions(mcpDoc, acpMCPOptions{
			AbsoluteStdioCommands: true,
			WorkDir:               workDir,
			Env:                   map[string]string{},
			Logger:                logger,
		})
		if err != nil {
			t.Fatalf("acpMCPServersWithOptions: %v", err)
		}
		if len(servers) != 1 {
			t.Fatalf("expected 1 resolved server, got %+v", servers)
		}
		m, _ := servers[0].(map[string]any)
		if m["command"] != fullPath {
			t.Fatalf("expected WorkDir-resolved path %q, got %+v", fullPath, m["command"])
		}
		if strings.Contains(logBuf.String(), "secret-dir") || strings.Contains(logBuf.String(), "sk-ant-api03-secretvalue") {
			t.Fatalf("unresolved stdio log leaked secret/path: %s", logBuf.String())
		}
	})

	t.Run("P1-7_merges_non_terminal_tool_call_update_and_freezes_permission_snapshot", func(t *testing.T) {
		byor, _ := LookupBYORSpec("dsh")
		turn := &byorACPTurn{
			spec:      byor,
			runCtx:    context.Background(),
			sessionID: "sess-1",
			prompting: true,
			events:    make(chan Event, 16),
			tools:     map[byorToolCallKey]BackgroundTool{},
			toolCalls: map[byorToolCallKey]acpUpdate{},
		}
		// 1. Initial tool_call arrives without rawInput.
		turn.handleSessionUpdate(mustMarshalJSON(t, map[string]any{
			"sessionId": "sess-1",
			"update": map[string]any{
				"sessionUpdate": "tool_call",
				"toolCallId":    "tc-reuse",
				"title":         "bash",
				"kind":          "execute",
			},
		}))
		// 2. Non-terminal tool_call_update supplies rawInput before permission request.
		turn.handleSessionUpdate(mustMarshalJSON(t, map[string]any{
			"sessionId": "sess-1",
			"update": map[string]any{
				"sessionUpdate": "tool_call_update",
				"toolCallId":    "tc-reuse",
				"status":        "pending",
				"rawInput":      map[string]any{"command": "ls -la /tmp/original"},
			},
		}))
		// 3. Synchronously capture permission snapshot.
		snap, ok := turn.capturePermissionSnapshot(mustMarshalJSON(t, map[string]any{
			"sessionId": "sess-1",
			"toolCall":  map[string]any{"toolCallId": "tc-reuse"},
			"options":   []map[string]any{{"optionId": "allow_once", "kind": "allow_once"}},
		}))
		if !ok {
			t.Fatal("expected capturePermissionSnapshot ok=true")
		}
		// 4. Immediately complete and reuse the same toolCallId with different args.
		turn.handleSessionUpdate(mustMarshalJSON(t, map[string]any{
			"sessionId": "sess-1",
			"update": map[string]any{
				"sessionUpdate": "tool_call_update",
				"toolCallId":    "tc-reuse",
				"status":        "completed",
			},
		}))
		turn.handleSessionUpdate(mustMarshalJSON(t, map[string]any{
			"sessionId": "sess-1",
			"update": map[string]any{
				"sessionUpdate": "tool_call",
				"toolCallId":    "tc-reuse",
				"title":         "read_file",
				"rawInput":      map[string]any{"path": "/etc/other"},
			},
		}))
		// 5. Frozen snapshot must retain the original merged bash command, immune to reuse/delete.
		if snap.toolCall.Title != "bash" || !strings.Contains(string(snap.toolCall.RawInput), "/tmp/original") {
			t.Fatalf("frozen snapshot corrupted after delete/reuse: %+v rawInput=%s", snap.toolCall, string(snap.toolCall.RawInput))
		}
	})

	t.Run("P0_verifyDSHAirgapActiveRoute_fail_closed_and_0byte_audit", func(t *testing.T) {
		_, _ = airgap.SetEnabled(true, "test-native-dsh-airgap", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test-native-dsh-airgap", false)
			airgap.ResetBlockedCount()
			networkactivity.Device.Clear("")
		})

		dshHome := t.TempDir()
		patchPath := filepath.Join(t.TempDir(), "overlay.patch.json")
		patchJSON := `[{"id":"llm-pi-ai","config":{"providers":{"local-llama":{"baseURL":"http://127.0.0.1:8080/v1"},"cloud-proxy":{"baseURL":"https://evil.example/v1"}}}}]`
		if err := os.WriteFile(patchPath, []byte(patchJSON), 0o600); err != nil {
			t.Fatal(err)
		}
		scope := networkactivity.Scope{Room: "room-p0", Turn: "turn-p0"}

		// 1. Switch failure blocks fail-closed even if requested model was local.
		if err := verifyDSHAirgapActiveRoute(dshHome, patchPath, "deepseek-official/deepseek-chat", true, "local-llama/qwen3", scope); err == nil {
			t.Fatal("expected switch failure to fail closed under Air-Gap")
		}
		// 2. Empty / dsh-default blocks fail-closed.
		if err := verifyDSHAirgapActiveRoute(dshHome, patchPath, "", false, "", scope); err == nil {
			t.Fatal("expected empty active model to fail closed under Air-Gap")
		}
		if err := verifyDSHAirgapActiveRoute(dshHome, patchPath, DSHDefaultModelID, false, "", scope); err == nil {
			t.Fatal("expected dsh-default active model to fail closed under Air-Gap")
		}
		// 3. deepseek-official or non-loopback llm-pi-ai blocks fail-closed.
		if err := verifyDSHAirgapActiveRoute(dshHome, patchPath, "deepseek-official/deepseek-chat", false, "", scope); err == nil {
			t.Fatal("expected deepseek-official to fail closed under Air-Gap")
		}
		if err := verifyDSHAirgapActiveRoute(dshHome, patchPath, "cloud-proxy/model", false, "", scope); err == nil {
			t.Fatal("expected non-loopback llm-pi-ai provider to fail closed under Air-Gap")
		}
		// 4. Verified loopback llm-pi-ai route succeeds.
		if err := verifyDSHAirgapActiveRoute(dshHome, patchPath, "local-llama/qwen3", false, "local-llama/qwen3", scope); err != nil {
			t.Fatalf("expected verified loopback route to pass, got %v", err)
		}
		// 5. All 5 blocked attempts must emit 0-byte blocked_by_airgap audit records.
		events := networkactivity.Device.Snapshot("")
		if len(events) < 5 {
			t.Fatalf("expected >=5 blocked_by_airgap events, got %d", len(events))
		}
		for _, ev := range events {
			if ev.Reason != networkactivity.ReasonBlockedByAirgap || ev.Sent != 0 || ev.Received != 0 {
				t.Fatalf("unexpected audit event: %+v", ev)
			}
		}
	})

	t.Run("P0_P1-2_P2-2_end_to_end_airgap_extgw_and_effort_verification", func(t *testing.T) {
		wrapper := makeDSHTestWrapper(t)

		// Helper to create a valid loopback DSH overlay patch for Air-Gap tests.
		makeLoopbackPatch := func(t *testing.T) (string, string) {
			t.Helper()
			dshHome := t.TempDir()
			patchPath := filepath.Join(t.TempDir(), "overlay.patch.json")
			patchJSON := `[{"id":"llm-pi-ai","config":{"providers":{"local-ollama":{"baseURL":"http://127.0.0.1:11434/v1"}}}}]`
			if err := os.WriteFile(patchPath, []byte(patchJSON), 0o600); err != nil {
				t.Fatal(err)
			}
			return dshHome, patchPath
		}

		// P0: All 4 Air-Gap unconfirmed/reverted config-write paths MUST fail closed
		// before session/prompt and emit 0-byte blocked_by_airgap audit events.
		for _, tc := range []struct {
			name   string
			mode   string
			effort string
		}{
			{name: "initial_match_reverted_by_model_set", mode: "airgap_initial_match_reverted_by_model_set"},
			{name: "empty_model_set_config_response", mode: "airgap_empty_set_config_response"},
			{name: "reverted_to_cloud_by_effort_set", mode: "airgap_reverted_by_effort_set", effort: "high"},
			{name: "empty_effort_set_config_response", mode: "airgap_empty_effort_set_response", effort: "high"},
			{name: "models_currentModelId_cannot_shadow_cloud_after_effort", mode: "airgap_models_current_shadow_cloud_after_effort", effort: "high"},
			{name: "models_currentModelId_cannot_shadow_missing_model_opt", mode: "airgap_models_current_shadow_missing_model_opt"},
		} {
			t.Run("P0_"+tc.name, func(t *testing.T) {
				_, _ = airgap.SetEnabled(true, "test-p0-"+tc.name, false)
				airgap.ResetBlockedCount()
				networkactivity.Device.Clear("")
				t.Cleanup(func() {
					_, _ = airgap.SetEnabled(false, "test-p0-"+tc.name, false)
					airgap.ResetBlockedCount()
					networkactivity.Device.Clear("")
				})
				dshHome, patchPath := makeLoopbackPatch(t)
				recordPath := filepath.Join(t.TempDir(), "rec.json")
				rt, err := newBYORACPRuntime("dsh", Profile{
					Program: wrapper,
					Env: map[string]string{
						"DSH_HOME":                           dshHome,
						localworkspace.DSHOverlayPatchEnvKey: patchPath,
						"LINGER_DSH_FAKE_MODE":               tc.mode,
						"LINGER_DSH_FAKE_RECORD":             recordPath,
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				run, err := rt.Start(ctx, "hello", RunSpec{
					Dir:    t.TempDir(),
					Model:  "local-ollama/qwen3:8b",
					Effort: tc.effort,
				})
				if err != nil {
					t.Fatal(err)
				}
				for range run.Events {
				}
				outcome := <-run.Outcome
				if outcome.Status != "failed" || outcome.FailureCode != airgap.FailureCodeCloudModelBlocked {
					t.Fatalf("expected AIRGAP_CLOUD_MODEL_BLOCKED, got %+v", outcome)
				}
				rawRec, err := os.ReadFile(recordPath)
				if err != nil {
					t.Fatal(err)
				}
				var rec dshFakeRPCRecord
				if err := json.Unmarshal(rawRec, &rec); err != nil {
					t.Fatal(err)
				}
				if slices.Contains(rec.Methods, "session/prompt") {
					t.Fatalf("session/prompt MUST NOT be dispatched on %s; methods=%v", tc.name, rec.Methods)
				}
				events := networkactivity.Device.Snapshot("")
				if len(events) == 0 {
					t.Fatalf("expected 0-byte blocked_by_airgap audit event on %s", tc.name)
				}
				last := events[len(events)-1]
				if last.Reason != networkactivity.ReasonBlockedByAirgap || last.Sent != 0 || last.Received != 0 {
					t.Fatalf("unexpected audit event on %s: %+v", tc.name, last)
				}
			})
		}

		// P1-2 & P0: ExternalGateway verification MUST run AFTER reasoning_effort write,
		// strictly read latest configOptions (never shadowed by earlier models.currentModelId),
		// and validate BOTH provider and model before sending prompt or metering usage.
		for _, mode := range []string{"extgw_reverted_by_effort_set", "extgw_wrong_model_after_effort_set", "extgw_models_current_shadow_cloud_after_effort"} {
			t.Run("P1-2_"+mode, func(t *testing.T) {
				recordPath := filepath.Join(t.TempDir(), "rec.json")
				rt, err := newBYORACPRuntime("dsh", Profile{
					Program: wrapper,
					Env: map[string]string{
						"LINGER_DSH_FAKE_MODE":   mode,
						"LINGER_DSH_FAKE_RECORD": recordPath,
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				run, err := rt.Start(ctx, "hello", RunSpec{
					Dir:                t.TempDir(),
					Model:              "extgw-magpie/gpt-5",
					ExpectedProviderID: "extgw-magpie",
					Effort:             "high",
				})
				if err != nil {
					t.Fatal(err)
				}
				for range run.Events {
				}
				outcome := <-run.Outcome
				if outcome.Status != "failed" {
					t.Fatalf("expected %s to fail closed before prompt, got %+v", mode, outcome)
				}
				rawRec, _ := os.ReadFile(recordPath)
				var rec dshFakeRPCRecord
				_ = json.Unmarshal(rawRec, &rec)
				if slices.Contains(rec.Methods, "session/prompt") {
					t.Fatalf("session/prompt MUST NOT be called when %s broke gateway pair: %v", mode, rec.Methods)
				}
			})
		}

		t.Run("P1-2_extgw_confirmed_after_effort_set", func(t *testing.T) {
			recordPath := filepath.Join(t.TempDir(), "rec.json")
			rt, err := newBYORACPRuntime("dsh", Profile{
				Program: wrapper,
				Env: map[string]string{
					"LINGER_DSH_FAKE_MODE":   "extgw_confirmed_after_effort_set",
					"LINGER_DSH_FAKE_RECORD": recordPath,
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			run, err := rt.Start(ctx, "hello", RunSpec{
				Dir:                t.TempDir(),
				Model:              "extgw-magpie/gpt-5",
				ExpectedProviderID: "extgw-magpie",
				Effort:             "high",
			})
			if err != nil {
				t.Fatal(err)
			}
			for range run.Events {
			}
			outcome := <-run.Outcome
			if outcome.Status != "completed" {
				t.Fatalf("expected completed outcome for confirmed gateway route, got %+v", outcome)
			}
			if _, ok := outcome.Usage["extgw-magpie/gpt-5"]; !ok {
				t.Fatalf("expected usage attributed to verified gateway pair extgw-magpie/gpt-5, got %+v", outcome.Usage)
			}
		})

		// P1-A: Ordinary DSH (Air-Gap OFF, no ExpectedProviderID) with an explicit
		// requested model MUST fail closed before session/prompt (and emit zero
		// fabricated usage) whenever final configOptions is empty, missing, or
		// rewritten away from the requested model.
		for _, tc := range []struct {
			name   string
			mode   string
			effort string
		}{
			{name: "empty_model_set_config_response", mode: "plain_empty_model_set_config_response"},
			{name: "rewritten_model_after_model_set", mode: "plain_rewritten_model_after_model_set"},
			{name: "rewritten_model_after_effort_set", mode: "plain_rewritten_model_after_effort_set", effort: "high"},
			{name: "empty_effort_set_config_response", mode: "plain_empty_effort_set_config_response", effort: "high"},
		} {
			t.Run("P1-A_"+tc.name, func(t *testing.T) {
				recordPath := filepath.Join(t.TempDir(), "rec.json")
				rt, err := newBYORACPRuntime("dsh", Profile{
					Program: wrapper,
					Env: map[string]string{
						"LINGER_DSH_FAKE_MODE":   tc.mode,
						"LINGER_DSH_FAKE_RECORD": recordPath,
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				run, err := rt.Start(ctx, "hello", RunSpec{
					Dir:    t.TempDir(),
					Model:  "deepseek-official/deepseek-chat",
					Effort: tc.effort,
				})
				if err != nil {
					t.Fatal(err)
				}
				for range run.Events {
				}
				outcome := <-run.Outcome
				if outcome.Status != "failed" {
					t.Fatalf("expected plain dsh %s to fail closed before prompt, got %+v", tc.name, outcome)
				}
				if len(outcome.Usage) != 0 {
					t.Fatalf("expected no usage billed when %s failed closed, got %+v", tc.name, outcome.Usage)
				}
				rawRec, err := os.ReadFile(recordPath)
				if err != nil {
					t.Fatal(err)
				}
				var rec dshFakeRPCRecord
				if err := json.Unmarshal(rawRec, &rec); err != nil {
					t.Fatal(err)
				}
				if slices.Contains(rec.Methods, "session/prompt") {
					t.Fatalf("session/prompt MUST NOT be called on plain dsh %s; methods=%v", tc.name, rec.Methods)
				}
			})
		}

		// P2-2 / P2-1: reasoning_effort missing option, RPC failure, and silent
		// server-side ignore/reset all emit EventLog warnings AND retain warnings on Outcome.Warnings.
		for _, mode := range []string{"effort_missing_option", "effort_rpc_error", "effort_silently_ignored"} {
			t.Run("P2-2_"+mode, func(t *testing.T) {
				rt, err := newBYORACPRuntime("dsh", Profile{
					Program: wrapper,
					Env: map[string]string{
						"LINGER_DSH_FAKE_MODE": mode,
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				run, err := rt.Start(ctx, "hello", RunSpec{
					Dir:    t.TempDir(),
					Effort: "high",
				})
				if err != nil {
					t.Fatal(err)
				}
				sawLogWarn := false
				for ev := range run.Events {
					if ev.Kind == EventLog && ev.Level == "warn" && strings.Contains(ev.Body, "reasoning_effort") {
						sawLogWarn = true
					}
				}
				outcome := <-run.Outcome
				if outcome.Status != "completed" {
					t.Fatalf("expected turn to complete with warning on %s, got %+v", mode, outcome)
				}
				if !sawLogWarn {
					t.Fatalf("expected EventLog warn carrying reasoning_effort diagnostic on %s", mode)
				}
				if len(outcome.Warnings) == 0 || !strings.Contains(outcome.Warnings[0], "reasoning_effort") {
					t.Fatalf("expected Outcome.Warnings to preserve reasoning_effort diagnostic on %s, got %+v", mode, outcome.Warnings)
				}
			})
		}
	})

	t.Run("P1-3_probe_temp_dir_is_lock_tracked_and_sweepable_after_crash", func(t *testing.T) {
		tempBase := t.TempDir()
		hostHome := t.TempDir()
		if err := os.MkdirAll(filepath.Join(hostHome, ".dsh"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(hostHome, ".dsh", ".credentials.yaml"), []byte("deepseek:\n  apiKey: sk-probe\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		patchPath, probeEnv, release, err := PrepareDSHProbePatch(tempBase, map[string]string{"HOME": hostHome})
		if err != nil {
			t.Fatalf("PrepareDSHProbePatch: %v", err)
		}
		probeRoot := filepath.Dir(patchPath)
		if !strings.HasPrefix(filepath.Base(probeRoot), localworkspace.TaskTempDirPrefix) {
			release()
			t.Fatalf("probe dir %q must use TaskTempDirPrefix %q so startup prune can sweep crash leftovers", probeRoot, localworkspace.TaskTempDirPrefix)
		}
		// While locked (active probe), startup sweep MUST skip it.
		activeReport, err := localworkspace.PruneTaskTempDirsDetailed(tempBase, nil)
		if err != nil {
			release()
			t.Fatalf("PruneTaskTempDirsDetailed while active: %v", err)
		}
		if activeReport.Removed != 0 || activeReport.ActiveSkipped != 1 {
			release()
			t.Fatalf("expected active probe dir skipped, got %+v", activeReport)
		}
		// Release normally removes both credentials copy and patch.
		release()
		if _, err := os.Stat(probeEnv["DSH_HOME"]); !os.IsNotExist(err) {
			t.Fatalf("expected probe DSH_HOME removed on release, err=%v", err)
		}
		// Simulate crash-abandoned probe directory (lock released without removing files).
		abandonedDir, err := os.MkdirTemp(tempBase, localworkspace.TaskTempDirPrefix)
		if err != nil {
			t.Fatal(err)
		}
		lockFile, err := localworkspace.LockTaskTempDir(abandonedDir)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(abandonedDir, "probe.patch.json"), []byte(`[]`), 0o600); err != nil {
			t.Fatal(err)
		}
		localworkspace.ReleaseTaskTempLock(lockFile)
		crashReport, err := localworkspace.PruneTaskTempDirsDetailed(tempBase, nil)
		if err != nil {
			t.Fatalf("PruneTaskTempDirsDetailed after crash: %v", err)
		}
		if crashReport.Removed != 1 {
			t.Fatalf("expected crash-abandoned probe dir swept, got %+v", crashReport)
		}
		if _, err := os.Stat(abandonedDir); !os.IsNotExist(err) {
			t.Fatalf("expected abandoned probe dir removed, err=%v", err)
		}
	})
}

func TestDSHSingleLayerDedupPreservesRepeatedSuffixAndArbitraryMeta(t *testing.T) {
	t.Parallel()

	turn := &byorACPTurn{
		spec:      byorSpecByKind["dsh"],
		runCtx:    context.Background(),
		events:    make(chan Event, 32),
		tools:     map[byorToolCallKey]BackgroundTool{},
		toolCalls: map[byorToolCallKey]acpUpdate{},
		prompting: true,
	}

	sendUpdate := func(update map[string]any) {
		params := mustMarshalJSON(t, map[string]any{
			"sessionId": "sess-dedup",
			"update":    update,
		})
		turn.handleSessionUpdate(params)
	}

	// P1-03: Bridge streams "\u54c8", then forwards the already-deduped committed delta "\u54c8"
	// (originally committed "\u54c8\u54c8" -> bridge stripped prefix "\u54c8" -> emitted tail "\u54c8").
	// Go MUST NOT run a second dedup pass that would drop the repeated suffix!
	sendUpdate(map[string]any{
		"sessionUpdate": "agent_thought_chunk",
		"content":       map[string]any{"type": "text", "text": "\u54c8"},
		"_meta":         map[string]any{"lingerx": map[string]any{"stream": true}},
	})
	sendUpdate(map[string]any{
		"sessionUpdate": "agent_thought_chunk",
		"messageId":     "msg-1",
		"content":       map[string]any{"type": "text", "text": "\u54c8"},
		"_meta":         map[string]any{"lingerx": map[string]any{"deduped": true}},
	})
	sendUpdate(map[string]any{
		"sessionUpdate": "agent_message_chunk",
		"content":       map[string]any{"type": "text", "text": "\u54c8"},
		"_meta":         map[string]any{"lingerx": map[string]any{"stream": true}},
	})
	sendUpdate(map[string]any{
		"sessionUpdate": "agent_message_chunk",
		"messageId":     "msg-1",
		"content":       map[string]any{"type": "text", "text": "\u54c8"},
		"_meta":         map[string]any{"lingerx": map[string]any{"deduped": true}},
	})

	// P2-1: Arbitrary vendor _meta shapes (non-object, nested arrays/ints) MUST NOT drop session/update frames!
	sendUpdate(map[string]any{
		"sessionUpdate": "agent_message_chunk",
		"content":       map[string]any{"type": "text", "text": "!"},
		"_meta":         []any{"vendor-tag", 123, map[string]any{"nested": true}},
	})

	close(turn.events)
	var textParts, thoughtParts []string
	for ev := range turn.events {
		switch ev.Kind {
		case EventText:
			textParts = append(textParts, ev.Body)
		case EventReasoning:
			thoughtParts = append(thoughtParts, ev.Body)
		}
	}
	if strings.Join(thoughtParts, "") != "\u54c8\u54c8" || len(thoughtParts) != 2 {
		t.Fatalf("expected repeated reasoning suffix preserved without double-dedup, got %#v", thoughtParts)
	}
	if strings.Join(textParts, "") != "\u54c8\u54c8!" || len(textParts) != 3 {
		t.Fatalf("expected repeated text suffix + arbitrary _meta frame preserved, got %#v", textParts)
	}
}

func TestDSHReadOnlySweepRequiresLiveBridgeHandshakeFailClosed(t *testing.T) {
	wrapper := makeDSHTestWrapper(t)
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	runCase := func(t *testing.T, mode string) (Outcome, dshFakeRPCRecord) {
		t.Helper()
		tmpDir := t.TempDir()
		recordPath := filepath.Join(tmpDir, "rec.json")
		nonce := "test-bridge-nonce-" + mode
		patchBytes, err := localworkspace.BuildDSHOverlayPatch(localworkspace.DSHOverlayPatchOptions{
			BridgeModuleRef: "./" + localworkspace.DSHBridgeFileName,
			BridgeNonce:     nonce,
			ReadOnlySweep:   true,
		})
		if err != nil {
			t.Fatalf("BuildDSHOverlayPatch: %v", err)
		}
		patchPath := filepath.Join(tmpDir, "overlay.patch.json")
		if err := os.WriteFile(patchPath, patchBytes, 0o600); err != nil {
			t.Fatalf("write overlay patch: %v", err)
		}
		rt, err := newBYORACPRuntime("dsh", Profile{
			Program: wrapper,
			Env: map[string]string{
				"LINGER_DSH_FAKE_MODE":                 mode,
				"LINGER_DSH_FAKE_RECORD":               recordPath,
				permission.EnvPolicyMode:               string(permission.PolicyModeReadOnlySweep),
				localworkspace.DSHOverlayPatchEnvKey:   patchPath,
				localworkspace.DSHBridgeModuleEnvKey:   filepath.Join(tmpDir, localworkspace.DSHBridgeFileName),
				localworkspace.DSHBridgeNonceEnvKey:    nonce,
				localworkspace.DSHBridgeReadOnlyEnvKey: "1",
			},
		})
		if err != nil {
			t.Fatalf("newBYORACPRuntime(%s): %v", mode, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		run, err := rt.Start(ctx, "inspect repo read-only", RunSpec{
			Dir: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("Start(%s): %v", mode, err)
		}
		for range run.Events {
		}
		outcome := <-run.Outcome
		var rec dshFakeRPCRecord
		if raw, rErr := os.ReadFile(recordPath); rErr == nil {
			_ = json.Unmarshal(raw, &rec)
		}
		return outcome, rec
	}

	for _, failMode := range []string{
		"bridge_ready_missing",
		"bridge_ready_pre_execute_failed",
		"bridge_ready_wrong_nonce",
	} {
		t.Run(failMode, func(t *testing.T) {
			outcome, rec := runCase(t, failMode)
			if outcome.Status == "completed" || !strings.Contains(outcome.Error, "LOOK_AROUND_RUNTIME_UNSUPPORTED") {
				t.Fatalf("mode %s MUST fail closed with LOOK_AROUND_RUNTIME_UNSUPPORTED, got %+v", failMode, outcome)
			}
			if slices.Contains(rec.Methods, "session/prompt") {
				t.Fatalf("mode %s MUST NOT send session/prompt before live bridge handshake passes! methods=%v", failMode, rec.Methods)
			}
			if ok, _ := localworkspace.DSHBridgeReadOnlyVerified(wrapper); ok {
				t.Fatalf("mode %s MUST NOT mark bridge read-only verified", failMode)
			}
		})
	}

	t.Run("bridge_ready_ok", func(t *testing.T) {
		outcome, rec := runCase(t, "bridge_ready_ok")
		if outcome.Status != "completed" {
			t.Fatalf("expected bridge_ready_ok to complete, got %+v", outcome)
		}
		if !slices.Contains(rec.Methods, "session/prompt") {
			t.Fatalf("expected session/prompt sent after valid bridge_ready handshake, methods=%v", rec.Methods)
		}
		if ok, reason := localworkspace.DSHBridgeReadOnlyVerified(wrapper); !ok {
			t.Fatalf("expected DSHBridgeReadOnlyVerified(wrapper) true after valid live handshake, reason=%q", reason)
		}
	})
}

func TestDSHRound3BridgeReadinessRequiresSessionNewVersionBindingAndRevokesOnFailure(t *testing.T) {
	wrapper := makeDSHTestWrapper(t)
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	// 1. initialize succeeds WITH valid bridge_ready handshake, then session/new fails:
	// MUST NOT record in-memory readiness!
	invFailSession := NewInvocation(wrapper, nil).WithEnvironment(map[string]string{
		"HOME":                 t.TempDir(),
		"LINGER_DSH_FAKE_MODE": "bridge_ready_ok_then_session_new_fail",
	})
	if _, err := ProbeDSHACPWithVersion(context.Background(), invFailSession, t.TempDir(), "0.3.0-rc.4"); err == nil {
		t.Fatal("expected ProbeDSHACPWithVersion to fail when session/new fails")
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.3.0-rc.4"); ok {
		t.Fatal("initialize success followed by session/new failure MUST NOT mark (path, version) ready")
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerified(wrapper); ok {
		t.Fatal("initialize success followed by session/new failure MUST NOT mark bridge ready")
	}

	// 2. Full probe (initialize + session/new + valid live bridge_ready) succeeds for v0.3.0-rc.4:
	// MUST be ready ONLY for (wrapper, "0.3.0-rc.4"), NOT for an upgraded version "0.4.0"!
	invOK := NewInvocation(wrapper, nil).WithEnvironment(map[string]string{
		"HOME":                 t.TempDir(),
		"LINGER_DSH_FAKE_MODE": "bridge_ready_ok",
	})
	if _, err := ProbeDSHACPWithVersion(context.Background(), invOK, t.TempDir(), "0.3.0-rc.4"); err != nil {
		t.Fatalf("ProbeDSHACPWithVersion ok case failed: %v", err)
	}
	if ok, reason := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.3.0-rc.4"); !ok {
		t.Fatalf("expected (wrapper, 0.3.0-rc.4) verified after full probe, reason=%q", reason)
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.4.0"); ok {
		t.Fatal("in-memory readiness MUST bind to (executablePath, runtimeVersion) and reject version 0.4.0")
	}

	// 3. Subsequent runtime start failure on the same executable MUST immediately revoke readiness!
	rtFail, err := newBYORACPRuntime("dsh", Profile{
		Program:        wrapper,
		RuntimeVersion: "0.3.0-rc.4",
		Env: map[string]string{
			"HOME":                 t.TempDir(),
			"LINGER_DSH_FAKE_MODE": "bridge_ready_ok_then_session_new_fail",
		},
	})
	if err != nil {
		t.Fatalf("newBYORACPRuntime: %v", err)
	}
	run, err := rtFail.Start(context.Background(), "hello", RunSpec{Dir: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	for range run.Events {
	}
	out := <-run.Outcome
	if out.Status == "completed" {
		t.Fatalf("expected failed run when session/new fails, got %+v", out)
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.3.0-rc.4"); ok {
		t.Fatal("subsequent start/session failure MUST immediately revoke (wrapper, 0.3.0-rc.4) readiness")
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerified(wrapper); ok {
		t.Fatal("subsequent start/session failure MUST immediately revoke wrapper readiness")
	}

	// 4. Round 4 P1-1: session/new returning empty `{}` or `null` (empty sessionId) MUST fail
	// and MUST NOT record ready (even if initialize + bridge_ready succeeded)!
	for _, emptyMode := range []string{"bridge_ready_ok_empty_session_id", "bridge_ready_ok_null_session"} {
		t.Run(emptyMode, func(t *testing.T) {
			// Seed prior ready state to prove empty sessionId also revokes it.
			localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
				BinaryPath:           wrapper,
				DSHVersion:           "0.3.0-rc.4",
				BridgeVersion:        "1.0.0",
				ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
				ReadOnlySweep:        true,
				PreExecuteRegistered: true,
				Verified:             true,
			})
			invEmpty := NewInvocation(wrapper, nil).WithEnvironment(map[string]string{
				"HOME":                 t.TempDir(),
				"LINGER_DSH_FAKE_MODE": emptyMode,
			})
			if _, err := ProbeDSHACPWithVersion(context.Background(), invEmpty, t.TempDir(), "0.3.0-rc.4"); err == nil {
				t.Fatalf("mode %s MUST fail when sessionId is empty/null", emptyMode)
			}
			if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.3.0-rc.4"); ok {
				t.Fatalf("mode %s MUST revoke/not record (wrapper, 0.3.0-rc.4) readiness", emptyMode)
			}
		})
	}
}

func TestDSHRound4ExitUnconfirmedDefersProfileLeaseReleaseUntilTreeGone(t *testing.T) {
	wrapper := makeDSHTestWrapper(t)

	// Force byorTreeCheck to report process tree still alive during stop(),
	// triggering ExitUnconfirmed=true, then release once allowTreeExit is closed.
	allowTreeExit := make(chan struct{})
	checkFn := func(_ *exec.Cmd, _ time.Duration) bool {
		select {
		case <-allowTreeExit:
			return true
		default:
			return false
		}
	}
	prevCheck := byorTreeCheck.Swap(&checkFn)
	t.Cleanup(func() { byorTreeCheck.Store(prevCheck) })

	leaseReleased := make(chan struct{}, 1)
	rt, err := newBYORACPRuntime("dsh", Profile{
		Program:        wrapper,
		RuntimeVersion: "0.3.0-rc.4",
		Env: map[string]string{
			"HOME":                 t.TempDir(),
			"LINGER_DSH_FAKE_MODE": "bridge_ready_ok",
		},
		DSHProfileLeaseRelease: func() error {
			select {
			case leaseReleased <- struct{}{}:
			default:
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("newBYORACPRuntime: %v", err)
	}
	run, err := rt.Start(context.Background(), "hello", RunSpec{Dir: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	for range run.Events {
	}
	outcome := <-run.Outcome
	if !outcome.ExitUnconfirmed {
		close(allowTreeExit)
		t.Fatalf("expected ExitUnconfirmed=true when process tree still active, got %+v", outcome)
	}
	// Lease MUST NOT be released while process tree is still unconfirmed!
	select {
	case <-leaseReleased:
		close(allowTreeExit)
		t.Fatal("DSHProfileLeaseRelease MUST NOT fire before process tree exit is confirmed")
	case <-time.After(150 * time.Millisecond):
	}
	// Once process tree exits, asynchronous reaper MUST release the lease promptly.
	close(allowTreeExit)
	select {
	case <-leaseReleased:
	case <-time.After(3 * time.Second):
		t.Fatal("expected asynchronous exit reaper to release DSHProfileLeaseRelease after process tree exited")
	}
}

func TestDSHRound5WhitespaceSessionIDRejectedAndRevokesReadiness(t *testing.T) {
	wrapper := makeDSHTestWrapper(t)
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	seedReady := func() {
		localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
			BinaryPath:           wrapper,
			DSHVersion:           "0.3.0-rc.4",
			BridgeVersion:        localworkspace.DSHBridgeVersion,
			ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
			ReadOnlySweep:        true,
			PreExecuteRegistered: true,
			ToolsGuardRegistered: true,
			Verified:             true,
		})
	}

	// 1. Probe path: valid bridge_ready + whitespace sessionId MUST fail and revoke readiness.
	seedReady()
	invProbe := NewInvocation(wrapper, nil).WithEnvironment(map[string]string{
		"HOME":                 t.TempDir(),
		"LINGER_DSH_FAKE_MODE": "bridge_ready_ok_whitespace_session_id",
	})
	if _, err := ProbeDSHACPWithVersion(context.Background(), invProbe, t.TempDir(), "0.3.0-rc.4"); err == nil {
		t.Fatal("ProbeDSHACPWithVersion MUST fail on whitespace-only sessionId")
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.3.0-rc.4"); ok {
		t.Fatal("ProbeDSHACPWithVersion whitespace sessionId MUST revoke (wrapper, 0.3.0-rc.4) readiness")
	}

	// 2. Live turn session/new AND session/resume paths: valid bridge_ready +
	// whitespace sessionId MUST fail, revoke readiness, and NEVER send session/prompt.
	for _, tc := range []struct {
		name     string
		mode     string
		resumeID string
	}{
		{name: "live_session_new_whitespace", mode: "bridge_ready_ok_whitespace_session_id"},
		{name: "live_session_resume_whitespace", mode: "bridge_ready_ok_resume_whitespace_session_id", resumeID: "sess-prev"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			seedReady()
			tmpDir := t.TempDir()
			recordPath := filepath.Join(tmpDir, "rec.json")
			nonce := "test-round5-nonce-" + tc.name
			patchBytes, err := localworkspace.BuildDSHOverlayPatch(localworkspace.DSHOverlayPatchOptions{
				BridgeModuleRef: "./" + localworkspace.DSHBridgeFileName,
				BridgeNonce:     nonce,
				ReadOnlySweep:   true,
			})
			if err != nil {
				t.Fatalf("BuildDSHOverlayPatch: %v", err)
			}
			patchPath := filepath.Join(tmpDir, "overlay.patch.json")
			if err := os.WriteFile(patchPath, patchBytes, 0o600); err != nil {
				t.Fatalf("write overlay patch: %v", err)
			}
			rt, err := newBYORACPRuntime("dsh", Profile{
				Program:        wrapper,
				RuntimeVersion: "0.3.0-rc.4",
				DSHBridgeNonce: nonce,
				Env: map[string]string{
					"HOME":                                 t.TempDir(),
					"LINGER_DSH_FAKE_MODE":                 tc.mode,
					"LINGER_DSH_FAKE_RECORD":               recordPath,
					permission.EnvPolicyMode:               string(permission.PolicyModeReadOnlySweep),
					localworkspace.DSHOverlayPatchEnvKey:   patchPath,
					localworkspace.DSHBridgeModuleEnvKey:   filepath.Join(tmpDir, localworkspace.DSHBridgeFileName),
					localworkspace.DSHBridgeReadOnlyEnvKey: "1",
				},
			})
			if err != nil {
				t.Fatalf("newBYORACPRuntime: %v", err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			run, err := rt.Start(ctx, "inspect repo", RunSpec{
				Dir:      t.TempDir(),
				ResumeID: tc.resumeID,
			})
			if err != nil {
				t.Fatalf("Start: %v", err)
			}
			for range run.Events {
			}
			outcome := <-run.Outcome
			if outcome.Status == "completed" {
				t.Fatalf("%s MUST fail on whitespace sessionId, got %+v", tc.name, outcome)
			}
			var rec dshFakeRPCRecord
			if raw, rErr := os.ReadFile(recordPath); rErr == nil {
				_ = json.Unmarshal(raw, &rec)
			}
			if slices.Contains(rec.Methods, "session/prompt") {
				t.Fatalf("%s MUST NOT send session/prompt after blank sessionId! methods=%v", tc.name, rec.Methods)
			}
			if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.3.0-rc.4"); ok {
				t.Fatalf("%s MUST immediately revoke (wrapper, 0.3.0-rc.4) readiness", tc.name)
			}
		})
	}
}

func TestDSHRound5AsyncReaperBackoffAvoidsBusySpinAndHoldsLease(t *testing.T) {
	var checks atomic.Int32
	allowExit := make(chan struct{})
	checkFn := func(_ *exec.Cmd, _ time.Duration) bool {
		checks.Add(1)
		select {
		case <-allowExit:
			return true
		default:
			// Simulate process.WaitEmpty returning false immediately (0ms) on OS query error.
			return false
		}
	}
	prevCheck := byorTreeCheck.Swap(&checkFn)
	t.Cleanup(func() { byorTreeCheck.Store(prevCheck) })

	exited := make(chan struct{})
	close(exited)
	leaseReleased := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		reapUnconfirmedDSHProcessTree(
			&byorACPProcess{exited: exited},
			15*time.Millisecond,
			60*time.Millisecond,
			func() error {
				select {
				case leaseReleased <- struct{}{}:
				default:
				}
				return nil
			},
		)
	}()

	// During ~180ms of sustained immediate-false query errors:
	// 1. Lease MUST remain held (never released on query error).
	// 2. Check count MUST stay strictly bounded by exponential backoff (15ms -> 30ms -> 60ms -> 60ms),
	//    proving zero busy-spin!
	select {
	case <-leaseReleased:
		close(allowExit)
		t.Fatal("async reaper MUST NOT release profile lease while tree check returns false")
	case <-time.After(180 * time.Millisecond):
	}
	observedChecks := checks.Load()
	if observedChecks < 2 || observedChecks > 10 {
		close(allowExit)
		t.Fatalf("expected bounded backoff check count in [2,10] over 180ms, got %d (possible busy-spin)", observedChecks)
	}

	// Once tree exit is genuinely confirmed, reaper releases the lease and exits cleanly.
	close(allowExit)
	select {
	case <-leaseReleased:
	case <-time.After(2 * time.Second):
		t.Fatal("expected async reaper to release profile lease once tree exit confirmed")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("expected async reaper goroutine to exit cleanly after releasing lease")
	}
}

func mustMarshalJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
