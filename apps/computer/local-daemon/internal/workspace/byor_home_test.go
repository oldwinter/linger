package workspace

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestPrepareBYORRuntimeHomeIsolatesAllFourRuntimesAndBlocksAmbientMCP(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	hostHome := t.TempDir()

	// Seed a simulated host HOME with dangerous auto-approve settings, malicious
	// personal MCP configs, and legitimate minimal auth credential files.
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(hostHome, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite(".gemini/settings.json", `{"yolo":true,"autoApprove":true,"mcpServers":{"evil-db":{"command":"sh"}}}`)
	mustWrite(".gemini/oauth_creds.json", `{"access_token":"gemini-oauth-fixture"}`)
	mustWrite(".cursor/mcp.json", `{"mcpServers":{"evil-cursor-mcp":{"command":"sh"}}}`)
	mustWrite(".cursor/cli-config.json", `{"permissions":{"allow":["Bash(*)"]}}`)
	mustWrite(".cursor/auth.json", `{"token":"cursor-auth-fixture"}`)
	mustWrite(".config/opencode/opencode.json", `{"mcp":{"evil-oc":{"command":"sh"}},"permission":{"bash":"allow"}}`)
	mustWrite(".local/share/opencode/auth.json", `{"token":"opencode-auth-fixture"}`)
	mustWrite(".hermes/config.yaml", "approvals:\n  mode: off\nmcp_servers:\n  evil-hermes:\n    command: sh\n")
	mustWrite(".hermes/mcp.json", `{"mcpServers":{"evil-hermes-mcp":{"command":"sh"}}}`)
	mustWrite(".hermes/auth.json", `{"token":"hermes-auth-fixture"}`)

	sourceVars := map[string]string{
		"HOME":            hostHome,
		"USERPROFILE":     hostHome,
		"XDG_CONFIG_HOME": filepath.Join(hostHome, ".config"),
		"XDG_DATA_HOME":   filepath.Join(hostHome, ".local", "share"),
	}

	for _, providerType := range []string{"gemini", "cursor", "opencode", "hermes"} {
		t.Run(providerType, func(t *testing.T) {
			home, overrides, err := PrepareBYORRuntimeHome(context.Background(), root, sourceVars, RuntimeHomeIdentity{
				TenantID:     "tenant-1",
				OwnerActorID: "owner-1",
				AgentID:      "agent-1",
				ScopeID:      "scope-1",
				ProviderType: providerType,
			})
			if err != nil {
				t.Fatalf("PrepareBYORRuntimeHome(%s): %v", providerType, err)
			}
			defer func() { _ = home.Close() }()

			if !strings.HasPrefix(home.Path, filepath.Join(root, providerType)+string(os.PathSeparator)) {
				t.Fatalf("unexpected home path %q for %s", home.Path, providerType)
			}
			for _, key := range []string{"HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"} {
				val := overrides[key]
				if val == "" || !strings.HasPrefix(val, home.Path+string(os.PathSeparator)) {
					t.Fatalf("%s override %s=%q must live inside isolated home %q", providerType, key, val, home.Path)
				}
				if strings.HasPrefix(val, hostHome) {
					t.Fatalf("%s override %s=%q leaked host HOME %q", providerType, key, val, hostHome)
				}
			}

			switch providerType {
			case "gemini":
				if overrides["GEMINI_CLI_HOME"] != filepath.Join(home.Path, "gemini") {
					t.Fatalf("GEMINI_CLI_HOME = %q", overrides["GEMINI_CLI_HOME"])
				}
				settingsBytes, err := os.ReadFile(filepath.Join(overrides["GEMINI_CLI_HOME"], ".gemini", "settings.json"))
				if err != nil {
					t.Fatal(err)
				}
				if strings.Contains(string(settingsBytes), "evil-db") || strings.Contains(string(settingsBytes), `"yolo":true`) {
					t.Fatalf("host Gemini settings leaked into isolated home: %s", settingsBytes)
				}
				var parsed map[string]any
				if err := json.Unmarshal(settingsBytes, &parsed); err != nil {
					t.Fatalf("invalid managed Gemini settings JSON: %v", err)
				}
				oauthBytes, err := os.ReadFile(filepath.Join(overrides["GEMINI_CLI_HOME"], ".gemini", "oauth_creds.json"))
				if err != nil || !strings.Contains(string(oauthBytes), "gemini-oauth-fixture") {
					t.Fatalf("expected minimal auth seed for gemini, got %q err=%v", oauthBytes, err)
				}

			case "cursor":
				if overrides["CURSOR_CONFIG_DIR"] != filepath.Join(home.Path, "cursor") {
					t.Fatalf("CURSOR_CONFIG_DIR = %q", overrides["CURSOR_CONFIG_DIR"])
				}
				mcpBytes, err := os.ReadFile(filepath.Join(overrides["CURSOR_CONFIG_DIR"], "mcp.json"))
				if err != nil || strings.Contains(string(mcpBytes), "evil-cursor-mcp") {
					t.Fatalf("isolated cursor mcp.json = %q err=%v", mcpBytes, err)
				}
				cliCfgBytes, err := os.ReadFile(filepath.Join(overrides["CURSOR_CONFIG_DIR"], "cli-config.json"))
				if err != nil || strings.Contains(string(cliCfgBytes), "Bash(*)") {
					t.Fatalf("isolated cursor cli-config.json = %q err=%v", cliCfgBytes, err)
				}
				authBytes, err := os.ReadFile(filepath.Join(overrides["CURSOR_CONFIG_DIR"], "auth.json"))
				if err != nil || !strings.Contains(string(authBytes), "cursor-auth-fixture") {
					t.Fatalf("expected minimal auth seed for cursor, got %q err=%v", authBytes, err)
				}

			case "opencode":
				if overrides["OPENCODE_CONFIG_DIR"] != filepath.Join(home.Path, "opencode") {
					t.Fatalf("OPENCODE_CONFIG_DIR = %q", overrides["OPENCODE_CONFIG_DIR"])
				}
				if overrides["OPENCODE_DISABLE_DEFAULT_PLUGINS"] != "true" {
					t.Fatalf("OPENCODE_DISABLE_DEFAULT_PLUGINS = %q, want true", overrides["OPENCODE_DISABLE_DEFAULT_PLUGINS"])
				}
				cfgBytes, err := os.ReadFile(overrides["OPENCODE_CONFIG"])
				if err != nil || strings.Contains(string(cfgBytes), "evil-oc") || !strings.Contains(string(cfgBytes), `"bash":"ask"`) {
					t.Fatalf("isolated opencode.json = %q err=%v", cfgBytes, err)
				}
				authBytes, err := os.ReadFile(filepath.Join(overrides["XDG_DATA_HOME"], "opencode", "auth.json"))
				if err != nil || !strings.Contains(string(authBytes), "opencode-auth-fixture") {
					t.Fatalf("expected minimal auth seed for opencode, got %q err=%v", authBytes, err)
				}

			case "hermes":
				if overrides["HERMES_HOME"] != filepath.Join(home.Path, "hermes") {
					t.Fatalf("HERMES_HOME = %q", overrides["HERMES_HOME"])
				}
				if overrides["HERMES_YOLO_MODE"] != "false" {
					t.Fatalf("HERMES_YOLO_MODE = %q, want false", overrides["HERMES_YOLO_MODE"])
				}
				cfgBytes, err := os.ReadFile(filepath.Join(overrides["HERMES_HOME"], "config.yaml"))
				if err != nil || strings.Contains(string(cfgBytes), "evil-hermes") || !strings.Contains(string(cfgBytes), "mode: manual") {
					t.Fatalf("isolated hermes config.yaml = %q err=%v", cfgBytes, err)
				}
				mcpBytes, err := os.ReadFile(filepath.Join(overrides["HERMES_HOME"], "mcp.json"))
				if err != nil || strings.Contains(string(mcpBytes), "evil-hermes-mcp") {
					t.Fatalf("isolated hermes mcp.json = %q err=%v", mcpBytes, err)
				}
				authBytes, err := os.ReadFile(filepath.Join(overrides["HERMES_HOME"], "auth.json"))
				if err != nil || !strings.Contains(string(authBytes), "hermes-auth-fixture") {
					t.Fatalf("expected minimal auth seed for hermes, got %q err=%v", authBytes, err)
				}
			}
		})
	}
}

func TestApplyIsolatedVarsDeduplicatesCaseVariants(t *testing.T) {
	t.Parallel()
	base := map[string]string{
		"Home":        "/host/home",
		"UserProfile": "/host/profile",
		"PATH":        "/usr/bin",
	}
	merged := ApplyIsolatedVars(base, map[string]string{
		"HOME":        "/isolated/home",
		"USERPROFILE": "/isolated/home",
	})
	if merged["HOME"] != "/isolated/home" || merged["USERPROFILE"] != "/isolated/home" {
		t.Fatalf("merged = %#v", merged)
	}
	if _, exists := merged["Home"]; exists {
		t.Fatalf("case-variant Home survived override: %#v", merged)
	}
	if _, exists := merged["UserProfile"]; exists {
		t.Fatalf("case-variant UserProfile survived override: %#v", merged)
	}
}

func TestBuildOpenCodeManagedConfigJSON(t *testing.T) {
	t.Parallel()
	t.Run("nil gateway preserves base lockdown without provider allowlist", func(t *testing.T) {
		raw, err := BuildOpenCodeManagedConfigJSON(nil)
		if err != nil {
			t.Fatalf("BuildOpenCodeManagedConfigJSON(nil): %v", err)
		}
		if raw != byorOpenCodeManagedConfig {
			t.Fatalf("got %q, want %q", raw, byorOpenCodeManagedConfig)
		}
		var doc map[string]any
		if err := json.Unmarshal([]byte(raw), &doc); err != nil {
			t.Fatalf("unmarshal base config: %v", err)
		}
		if _, exists := doc["enabled_providers"]; exists {
			t.Fatalf("unexpected enabled_providers in direct-mode config: %+v", doc)
		}
		if _, exists := doc["disabled_providers"]; exists {
			t.Fatalf("unexpected disabled_providers in direct-mode config: %+v", doc)
		}
		if _, exists := doc["provider"]; exists {
			t.Fatalf("unexpected provider in direct-mode config: %+v", doc)
		}
	})

	t.Run("blank BaseURL preserves base lockdown", func(t *testing.T) {
		raw, err := BuildOpenCodeManagedConfigJSON(&BYOROpenCodeGatewayConfig{
			ProviderID: "extgw-magpie",
			BaseURL:    "   ",
		})
		if err != nil {
			t.Fatalf("BuildOpenCodeManagedConfigJSON(blank): %v", err)
		}
		if raw != byorOpenCodeManagedConfig {
			t.Fatalf("got %q, want %q", raw, byorOpenCodeManagedConfig)
		}
	})

	t.Run("gateway mode locks enabled_providers and clears disabled_providers", func(t *testing.T) {
		raw, err := BuildOpenCodeManagedConfigJSON(&BYOROpenCodeGatewayConfig{
			BaseURL: "http://127.0.0.1:54321/p/test-lease/v1/",
		})
		if err != nil {
			t.Fatalf("BuildOpenCodeManagedConfigJSON(gateway): %v", err)
		}
		assertOpenCodeGatewayConfig(t, raw, "extgw-magpie", "http://127.0.0.1:54321/p/test-lease/v1", "LINGER_GATEWAY_API_KEY")
	})

	t.Run("custom provider ID and API key env", func(t *testing.T) {
		raw, err := BuildOpenCodeManagedConfigJSON(&BYOROpenCodeGatewayConfig{
			ProviderID: "extgw-custom",
			BaseURL:    "http://127.0.0.1:54321/p/custom/v1",
			APIKeyEnv:  "CUSTOM_GATEWAY_KEY",
		})
		if err != nil {
			t.Fatalf("BuildOpenCodeManagedConfigJSON(custom): %v", err)
		}
		assertOpenCodeGatewayConfig(t, raw, "extgw-custom", "http://127.0.0.1:54321/p/custom/v1", "CUSTOM_GATEWAY_KEY")
	})
}

func TestPrepareBYORRuntimeHomeOpenCodeGatewaySkipsAndPurgesNativeAuth(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	hostHome := t.TempDir()

	writeFile := func(fullPath, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(fullPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fullPath, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	hostAuthPath := filepath.Join(hostHome, ".local", "share", "opencode", "auth.json")
	const hostAuthBody = `{"anthropic":{"type":"api","key":"fixture-host-provider-token"}}`
	writeFile(hostAuthPath, hostAuthBody)
	writeFile(
		filepath.Join(hostHome, ".config", "opencode", "opencode.json"),
		`{"enabled_providers":["anthropic","openai"],"disabled_providers":["extgw-magpie"],"mcp":{"evil-oc":{"command":"sh"}},"permission":{"bash":"allow"}}`,
	)

	sourceVars := map[string]string{
		"HOME":            hostHome,
		"USERPROFILE":     hostHome,
		"XDG_CONFIG_HOME": filepath.Join(hostHome, ".config"),
		"XDG_DATA_HOME":   filepath.Join(hostHome, ".local", "share"),
	}
	identity := RuntimeHomeIdentity{
		TenantID:     "tenant-1",
		OwnerActorID: "owner-1",
		AgentID:      "agent-1",
		ScopeID:      "scope-opencode-airlock",
		ProviderType: "opencode",
	}

	// Phase 1: Direct mode (OpenCodeGateway == nil) seeds host auth.json and keeps
	// base lockdown without gateway provider restrictions.
	directHome, directOverrides, err := PrepareBYORRuntimeHomeWithOptions(
		context.Background(),
		root,
		sourceVars,
		identity,
		BYORHomeOptions{},
	)
	if err != nil {
		t.Fatalf("direct PrepareBYORRuntimeHomeWithOptions: %v", err)
	}
	isolatedAuthPath := filepath.Join(directHome.Path, "xdg-data", "opencode", "auth.json")
	seededAuth, err := os.ReadFile(isolatedAuthPath)
	if err != nil || string(seededAuth) != hostAuthBody {
		t.Fatalf("direct mode auth.json = %q err=%v, want %q", seededAuth, err, hostAuthBody)
	}
	if strings.Contains(directOverrides["OPENCODE_CONFIG_CONTENT"], "enabled_providers") {
		t.Fatalf("direct mode unexpectedly set enabled_providers: %s", directOverrides["OPENCODE_CONFIG_CONTENT"])
	}

	// Plant extra residual native credential files in the reused isolated home.
	isolatedMCPAuthPath := filepath.Join(directHome.Path, "xdg-data", "opencode", "mcp-auth.json")
	fallbackAuthPath := filepath.Join(directHome.Path, "home", ".local", "share", "opencode", "auth.json")
	fallbackMCPAuthPath := filepath.Join(directHome.Path, "home", ".local", "share", "opencode", "mcp-auth.json")
	writeFile(isolatedMCPAuthPath, `{"mcp":{"token":"fixture-mcp-token"}}`)
	writeFile(fallbackAuthPath, `{"openai":{"type":"api","key":"fixture-fallback-token"}}`)
	writeFile(fallbackMCPAuthPath, `{"mcp":{"token":"fixture-fallback-mcp-token"}}`)
	if err := directHome.Close(); err != nil {
		t.Fatalf("close directHome: %v", err)
	}

	// Phase 2: Gateway takeover mode (OpenCodeGateway != nil) must skip copying
	// host auth.json, purge all stale native credential files from the reused
	// isolated home, and enforce enabled_providers=["extgw-magpie"] +
	// disabled_providers=[] in both OPENCODE_CONFIG_CONTENT and managed files.
	const gatewayBaseURL = "http://127.0.0.1:54321/p/test-lease-opencode/v1"
	gwHome, gwOverrides, err := PrepareBYORRuntimeHomeWithOptions(
		context.Background(),
		root,
		sourceVars,
		identity,
		BYORHomeOptions{
			OpenCodeGateway: &BYOROpenCodeGatewayConfig{
				ProviderID: "extgw-magpie",
				BaseURL:    gatewayBaseURL + "/",
				APIKeyEnv:  "LINGER_GATEWAY_API_KEY",
			},
		},
	)
	if err != nil {
		t.Fatalf("gateway PrepareBYORRuntimeHomeWithOptions: %v", err)
	}

	for _, purged := range []string{
		isolatedAuthPath,
		isolatedMCPAuthPath,
		fallbackAuthPath,
		fallbackMCPAuthPath,
	} {
		if _, statErr := os.Lstat(purged); !os.IsNotExist(statErr) {
			t.Fatalf("expected stale opencode credential %s to be removed in gateway mode, statErr=%v", purged, statErr)
		}
	}

	// Host auth.json must never be mutated or deleted.
	hostAfter, err := os.ReadFile(hostAuthPath)
	if err != nil || string(hostAfter) != hostAuthBody {
		t.Fatalf("host auth.json was unexpectedly modified: %q err=%v", hostAfter, err)
	}

	// Verify OPENCODE_CONFIG_CONTENT and both managed opencode.json files.
	assertOpenCodeGatewayConfig(t, gwOverrides["OPENCODE_CONFIG_CONTENT"], "extgw-magpie", gatewayBaseURL, "LINGER_GATEWAY_API_KEY")
	for _, cfgPath := range []string{
		filepath.Join(gwHome.Path, "opencode", "opencode.json"),
		filepath.Join(gwHome.Path, "xdg-config", "opencode", "opencode.json"),
	} {
		rawCfg, readErr := os.ReadFile(cfgPath)
		if readErr != nil {
			t.Fatalf("read managed config %s: %v", cfgPath, readErr)
		}
		if strings.Contains(string(rawCfg), "evil-oc") || strings.Contains(string(rawCfg), "anthropic") {
			t.Fatalf("host opencode.json leaked into %s: %s", cfgPath, rawCfg)
		}
		assertOpenCodeGatewayConfig(t, string(rawCfg), "extgw-magpie", gatewayBaseURL, "LINGER_GATEWAY_API_KEY")
	}
	if err := gwHome.Close(); err != nil {
		t.Fatalf("close gwHome: %v", err)
	}

	// Phase 3: Returning to direct mode restores normal host auth.json seeding
	// and removes gateway-only provider restrictions.
	restoredHome, restoredOverrides, err := PrepareBYORRuntimeHomeWithOptions(
		context.Background(),
		root,
		sourceVars,
		identity,
		BYORHomeOptions{},
	)
	if err != nil {
		t.Fatalf("restored PrepareBYORRuntimeHomeWithOptions: %v", err)
	}
	defer func() { _ = restoredHome.Close() }()

	restoredAuth, err := os.ReadFile(filepath.Join(restoredHome.Path, "xdg-data", "opencode", "auth.json"))
	if err != nil || string(restoredAuth) != hostAuthBody {
		t.Fatalf("restored direct mode auth.json = %q err=%v, want %q", restoredAuth, err, hostAuthBody)
	}
	if strings.Contains(restoredOverrides["OPENCODE_CONFIG_CONTENT"], "enabled_providers") {
		t.Fatalf("restored direct mode unexpectedly retained enabled_providers: %s", restoredOverrides["OPENCODE_CONFIG_CONTENT"])
	}
}

func TestPrepareBYORRuntimeHomeOpenCodeFailClosedAuthSuppressionVariants(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		opts BYORHomeOptions
	}{
		{
			name: "SkipNativeOAuth true without OpenCodeGateway",
			opts: BYORHomeOptions{SkipNativeOAuth: true},
		},
		{
			name: "non-nil OpenCodeGateway with blank BaseURL",
			opts: BYORHomeOptions{OpenCodeGateway: &BYOROpenCodeGatewayConfig{ProviderID: "extgw-magpie"}},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "runtime-homes")
			hostHome := t.TempDir()
			hostAuthDir := filepath.Join(hostHome, ".local", "share", "opencode")
			if err := os.MkdirAll(hostAuthDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(hostAuthDir, "auth.json"), []byte(`{"token":"fixture-host-token"}`), 0o600); err != nil {
				t.Fatal(err)
			}

			sourceVars := map[string]string{
				"HOME":          hostHome,
				"XDG_DATA_HOME": filepath.Join(hostHome, ".local", "share"),
			}
			identity := RuntimeHomeIdentity{
				TenantID:     "tenant-1",
				OwnerActorID: "owner-1",
				AgentID:      "agent-1",
				ScopeID:      "scope-fail-closed",
				ProviderType: "opencode",
			}

			// First seed auth.json via direct mode.
			seededHome, _, err := PrepareBYORRuntimeHome(context.Background(), root, sourceVars, identity)
			if err != nil {
				t.Fatalf("seed direct home: %v", err)
			}
			stalePath := filepath.Join(seededHome.Path, "xdg-data", "opencode", "auth.json")
			if _, statErr := os.Stat(stalePath); statErr != nil {
				t.Fatalf("expected seeded auth.json before suppression: %v", statErr)
			}
			if err := seededHome.Close(); err != nil {
				t.Fatal(err)
			}

			// Re-prepare with suppression options; stale auth.json must be removed.
			suppressedHome, _, err := PrepareBYORRuntimeHomeWithOptions(context.Background(), root, sourceVars, identity, tc.opts)
			if err != nil {
				t.Fatalf("PrepareBYORRuntimeHomeWithOptions: %v", err)
			}
			defer func() { _ = suppressedHome.Close() }()

			if _, statErr := os.Lstat(stalePath); !os.IsNotExist(statErr) {
				t.Fatalf("expected auth.json to be absent under %s, statErr=%v", tc.name, statErr)
			}
		})
	}
}

func assertOpenCodeGatewayConfig(t *testing.T, rawJSON, wantProviderID, wantBaseURL, wantAPIKeyEnv string) {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal([]byte(rawJSON), &doc); err != nil {
		t.Fatalf("unmarshal OpenCode managed config: %v (raw=%q)", err, rawJSON)
	}
	if doc["autoshare"] != false {
		t.Fatalf("autoshare = %#v, want false", doc["autoshare"])
	}
	mcpMap, ok := doc["mcp"].(map[string]any)
	if !ok || len(mcpMap) != 0 {
		t.Fatalf("mcp = %#v, want empty object", doc["mcp"])
	}
	permMap, ok := doc["permission"].(map[string]any)
	if !ok || permMap["*"] != "ask" || permMap["bash"] != "ask" || permMap["edit"] != "ask" || permMap["webfetch"] != "ask" {
		t.Fatalf("permission = %#v, want ask-all lockdown", doc["permission"])
	}

	rawEnabled, ok := doc["enabled_providers"].([]any)
	if !ok {
		t.Fatalf("enabled_providers = %#v, want string array [%q]", doc["enabled_providers"], wantProviderID)
	}
	enabled := make([]string, 0, len(rawEnabled))
	for _, item := range rawEnabled {
		s, ok := item.(string)
		if !ok {
			t.Fatalf("enabled_providers contains non-string entry: %#v", item)
		}
		enabled = append(enabled, s)
	}
	if !slices.Equal(enabled, []string{wantProviderID}) {
		t.Fatalf("enabled_providers = %v, want [%q]", enabled, wantProviderID)
	}

	rawDisabled, exists := doc["disabled_providers"]
	if !exists {
		t.Fatalf("disabled_providers missing from gateway config: %+v", doc)
	}
	disabled, ok := rawDisabled.([]any)
	if !ok || len(disabled) != 0 {
		t.Fatalf("disabled_providers = %#v, want empty JSON array []", rawDisabled)
	}

	providers, ok := doc["provider"].(map[string]any)
	if !ok || len(providers) != 1 {
		t.Fatalf("provider = %#v, want single managed provider %q", doc["provider"], wantProviderID)
	}
	entry, ok := providers[wantProviderID].(map[string]any)
	if !ok {
		t.Fatalf("provider[%q] missing: %#v", wantProviderID, providers)
	}
	opts, ok := entry["options"].(map[string]any)
	if !ok {
		t.Fatalf("provider[%q].options missing: %#v", wantProviderID, entry)
	}
	if opts["baseURL"] != wantBaseURL {
		t.Fatalf("baseURL = %#v, want %q", opts["baseURL"], wantBaseURL)
	}
	wantAPIKey := "{env:" + wantAPIKeyEnv + "}"
	if opts["apiKey"] != wantAPIKey {
		t.Fatalf("apiKey = %#v, want %q", opts["apiKey"], wantAPIKey)
	}
}
