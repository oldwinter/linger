package provider

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestExternalGatewayHarnessInjectionIsolationAndSandboxXDG(t *testing.T) {
	proxyA := "http://127.0.0.1:54321/p/" + strings.Repeat("aa", 32)
	proxyB := "http://127.0.0.1:54321/p/" + strings.Repeat("bb", 32)
	const realMagpiePort = "3425"

	t.Run("claude strips host oauth and injects proxy URL without real port", func(t *testing.T) {
		env := map[string]string{
			"ANTHROPIC_AUTH_TOKEN":    "host-oauth-secret",
			"CLAUDE_CODE_OAUTH_TOKEN": "host-cc-oauth",
			"ANTHROPIC_BASE_URL":      "https://api.anthropic.com",
		}
		got := applyClaudeExternalGatewayEnv(env, &ExternalGatewayBinding{
			AnthropicBaseURL: proxyA,
			AttributionKey:   "magpie-lingerx-bot-a",
		})
		if got["ANTHROPIC_BASE_URL"] != proxyA || got["ANTHROPIC_API_KEY"] != "magpie-lingerx-bot-a" {
			t.Fatalf("unexpected claude env: %+v", got)
		}
		if _, leaked := got["ANTHROPIC_AUTH_TOKEN"]; leaked {
			t.Fatal("ANTHROPIC_AUTH_TOKEN leaked into claude child env")
		}
		if _, leaked := got["CLAUDE_CODE_OAUTH_TOKEN"]; leaked {
			t.Fatal("CLAUDE_CODE_OAUTH_TOKEN leaked into claude child env")
		}
		if strings.Contains(got["ANTHROPIC_BASE_URL"], realMagpiePort) {
			t.Fatal("real magpie port leaked into claude env")
		}
	})

	t.Run("codex injects isolated model_provider args and removes host openai keys", func(t *testing.T) {
		env, args := applyCodexExternalGatewayConfig(
			map[string]string{"OPENAI_API_KEY": "sk-host", "OPENAI_BASE_URL": "https://api.openai.com/v1"},
			[]string{"--config", `sandbox_mode="workspace-write"`},
			&ExternalGatewayBinding{
				CodexProviderKey: "extgw_magpie",
				OpenAIBaseURL:    proxyA + "/v1",
				AttributionKey:   "magpie-lingerx-bot-a",
			},
		)
		if env["LINGER_GATEWAY_API_KEY"] != "magpie-lingerx-bot-a" {
			t.Fatalf("missing LINGER_GATEWAY_API_KEY: %+v", env)
		}
		if _, leaked := env["OPENAI_API_KEY"]; leaked {
			t.Fatal("OPENAI_API_KEY leaked")
		}
		joined := strings.Join(args, " ")
		for _, want := range []string{
			`model_provider="extgw_magpie"`,
			`model_providers.extgw_magpie.wire_api="responses"`,
			`model_providers.extgw_magpie.env_key="LINGER_GATEWAY_API_KEY"`,
			proxyA + "/v1",
		} {
			if !strings.Contains(joined, want) {
				t.Fatalf("codex args missing %q: %s", want, joined)
			}
		}
	})

	t.Run("pi concurrent multi-bot isolated overlays do not mutate shared pi-home", func(t *testing.T) {
		sharedDir := t.TempDir()
		orig := `{"providers":{"localmodels-lib-omlx/qwen":{"baseUrl":"http://127.0.0.1:8000/v1","api":"openai-completions","apiKey":"local","models":[{"id":"qwen"}]},"localmodels-byok":{"baseUrl":"https://api.example.com/v1","api":"openai-completions","apiKey":"k","models":[{"id":"m"}]},"extgw-magpie":{"baseUrl":"http://127.0.0.1:54321/v1","api":"openai-completions","apiKey":"magpie-lingerx-proxy","models":[{"id":"anthropic/claude-sonnet-4-5"}]}}}`
		if err := os.WriteFile(filepath.Join(sharedDir, "models.json"), []byte(orig), 0o600); err != nil {
			t.Fatal(err)
		}
		dirA := filepath.Join(t.TempDir(), "bot-a")
		dirB := filepath.Join(t.TempDir(), "bot-b")
		if err := localworkspace.PreparePiExternalGatewayOverlay(dirA, sharedDir, "extgw-magpie", proxyA+"/v1", "magpie-lingerx-proxy"); err != nil {
			t.Fatalf("overlay A: %v", err)
		}
		if err := localworkspace.PreparePiExternalGatewayOverlay(dirB, sharedDir, "extgw-magpie", proxyB+"/v1", "magpie-lingerx-proxy"); err != nil {
			t.Fatalf("overlay B: %v", err)
		}
		for label, tc := range map[string]struct{ dir, wantURL string }{
			"A": {dirA, proxyA + "/v1"},
			"B": {dirB, proxyB + "/v1"},
		} {
			raw, err := os.ReadFile(filepath.Join(tc.dir, "models.json"))
			if err != nil {
				t.Fatalf("read %s: %v", label, err)
			}
			var doc struct {
				Providers map[string]struct {
					BaseURL string `json:"baseUrl"`
				} `json:"providers"`
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				t.Fatal(err)
			}
			if doc.Providers["extgw-magpie"].BaseURL != tc.wantURL {
				t.Fatalf("%s baseUrl = %q, want %q", label, doc.Providers["extgw-magpie"].BaseURL, tc.wantURL)
			}
			if doc.Providers["localmodels-lib-omlx/qwen"].BaseURL != "http://127.0.0.1:8000/v1" {
				t.Fatalf("%s dropped direct oMLX provider", label)
			}
			if doc.Providers["localmodels-byok"].BaseURL != "https://api.example.com/v1" {
				t.Fatalf("%s dropped BYOK provider", label)
			}
		}
		// Shared pi-home remains untouched.
		sharedAfter, _ := os.ReadFile(filepath.Join(sharedDir, "models.json"))
		if string(sharedAfter) != orig {
			t.Fatal("shared pi-home/models.json was mutated by overlay creation")
		}
	})

	t.Run("opencode merges provider preserving lockdown and injects key after scrub", func(t *testing.T) {
		root := t.TempDir()
		hostHome := t.TempDir()
		home, overrides, err := localworkspace.PrepareBYORRuntimeHomeWithOptions(
			context.Background(),
			root,
			map[string]string{"HOME": hostHome},
			localworkspace.RuntimeHomeIdentity{
				TenantID: "t1", OwnerActorID: "u1", AgentID: "a1", ScopeID: "s1", ProviderType: "opencode",
			},
			localworkspace.BYORHomeOptions{
				OpenCodeGateway: &localworkspace.BYOROpenCodeGatewayConfig{
					ProviderID: "extgw-magpie",
					BaseURL:    proxyA + "/v1",
					APIKeyEnv:  "LINGER_GATEWAY_API_KEY",
				},
			},
		)
		if err != nil {
			t.Fatalf("PrepareBYORRuntimeHomeWithOptions: %v", err)
		}
		defer func() { _ = home.Close() }()

		var cfg map[string]any
		if err := json.Unmarshal([]byte(overrides["OPENCODE_CONFIG_CONTENT"]), &cfg); err != nil {
			t.Fatalf("parse OPENCODE_CONFIG_CONTENT: %v", err)
		}
		if cfg["autoshare"] != false {
			t.Fatalf("lost autoshare lockdown: %+v", cfg)
		}
		providers, _ := cfg["provider"].(map[string]any)
		entry, _ := providers["extgw-magpie"].(map[string]any)
		opts, _ := entry["options"].(map[string]any)
		if opts["baseURL"] != proxyA+"/v1" || opts["apiKey"] != "{env:LINGER_GATEWAY_API_KEY}" {
			t.Fatalf("unexpected opencode gateway config: %+v", opts)
		}

		// Simulate exact executor.go ordering: scrub BEFORE injecting gateway key.
		env := map[string]string{
			"OPENAI_API_KEY":    "sk-unrelated",
			"ANTHROPIC_API_KEY": "sk-ant-unrelated",
			"AWS_SECRET_KEY":    "aws-unrelated",
			"OPENCODE_API_KEY":  "oc-host-key",
		}
		env = scrubBYORUnrelatedSecrets("opencode", env)
		env = applyBYORExternalGatewayEnv("opencode", env, &ExternalGatewayBinding{
			OpenAIBaseURL:  proxyA + "/v1",
			AttributionKey: "magpie-lingerx-bot-a",
		})
		if env["LINGER_GATEWAY_API_KEY"] != "magpie-lingerx-bot-a" {
			t.Fatalf("LINGER_GATEWAY_API_KEY missing: %+v", env)
		}
		for _, leaked := range []string{"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_KEY", "OPENCODE_API_KEY"} {
			if _, ok := env[leaked]; ok {
				t.Fatalf("unrelated secret %s survived scrub+inject", leaked)
			}
		}
	})

	t.Run("gemini skips oauth_creds seeding when SkipNativeOAuth is true", func(t *testing.T) {
		root := t.TempDir()
		hostHome := t.TempDir()
		gemDir := filepath.Join(hostHome, ".gemini")
		_ = os.MkdirAll(gemDir, 0o700)
		_ = os.WriteFile(filepath.Join(gemDir, "oauth_creds.json"), []byte(`{"token":"secret"}`), 0o600)
		_ = os.WriteFile(filepath.Join(gemDir, "google_accounts.json"), []byte(`{"active":"a@b.c"}`), 0o600)

		home, _, err := localworkspace.PrepareBYORRuntimeHomeWithOptions(
			context.Background(),
			root,
			map[string]string{"HOME": hostHome},
			localworkspace.RuntimeHomeIdentity{
				TenantID: "t1", OwnerActorID: "u1", AgentID: "a1", ScopeID: "s1", ProviderType: "gemini",
			},
			localworkspace.BYORHomeOptions{SkipNativeOAuth: true},
		)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = home.Close() }()
		for _, rel := range []string{
			filepath.Join("gemini", ".gemini", "oauth_creds.json"),
			filepath.Join("home", ".gemini", "google_accounts.json"),
		} {
			if _, statErr := os.Stat(filepath.Join(home.Path, rel)); !os.IsNotExist(statErr) {
				t.Fatalf("expected %s not to be seeded when SkipNativeOAuth=true", rel)
			}
		}
	})

	t.Run("direct-only runtimes hermes and cursor are never mutated", func(t *testing.T) {
		for _, rt := range []string{"hermes", "cursor"} {
			if !native.IsBYORACPRuntime(rt) {
				t.Fatalf("expected %s to be BYOR runtime", rt)
			}
			orig := map[string]string{"KEEP": "1"}
			got := applyBYORExternalGatewayEnv(rt, orig, &ExternalGatewayBinding{
				OpenAIBaseURL:  proxyA + "/v1",
				AttributionKey: "magpie-lingerx-bot-a",
			})
			if _, injected := got["LINGER_GATEWAY_API_KEY"]; injected {
				t.Fatalf("direct-only runtime %s was unexpectedly mutated", rt)
			}
		}
	})

	t.Run("sandbox DeniedPaths covers host XDG_CONFIG_HOME/magpie", func(t *testing.T) {
		hostHome := t.TempDir()
		hostXDG := t.TempDir()
		policy, _ := buildOperationSandboxPolicy(
			OperationSpec{
				OperationKind:    "run.start",
				Provider:         "opencode",
				WorkingDirectory: t.TempDir(),
				Environment:      map[string]string{"HOME": hostHome, "XDG_CONFIG_HOME": hostXDG},
			},
			false, hostHome, "", "", "", nil,
		)
		wantDefault := filepath.Join(hostHome, ".config", "magpie")
		wantXDG := filepath.Join(hostXDG, "magpie")
		if !slices.Contains(policy.DeniedPaths, wantDefault) || !slices.Contains(policy.DeniedPaths, wantXDG) {
			t.Fatalf("DeniedPaths missing magpie config dirs: %v", policy.DeniedPaths)
		}
	})
}
