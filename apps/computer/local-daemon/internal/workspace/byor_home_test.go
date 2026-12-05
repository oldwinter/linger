package workspace

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrepareBYORRuntimeHomeIsolatesAllFourRuntimesAndBlocksAmbientMCP(t *testing.T) {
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
