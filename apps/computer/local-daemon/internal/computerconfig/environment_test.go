package computerconfig

import "testing"

func TestRuntimeEnvironmentAllowlistDropsSecretsAndControlPlaneVars(t *testing.T) {
	source := map[string]string{
		"PATH":                            "/usr/bin",
		"LANG":                            "en_US.UTF-8",
		"LC_ALL":                          "en_US.UTF-8",
		"TZ":                              "UTC",
		"TERM":                            "xterm-256color",
		"USER":                            "alice",
		"HOME":                            "/tmp/isolated-home",
		"TMPDIR":                          "/tmp/op-tmp",
		"SSL_CERT_FILE":                   "/etc/ssl/cert.pem",
		"HTTPS_PROXY":                     "http://127.0.0.1:8080",
		"no_proxy":                        "127.0.0.1,localhost",
		"CODEX_HOME":                      "/tmp/codex-home",
		"CLAUDE_CONFIG_DIR":               "/tmp/claude-home",
		"PI_CODING_AGENT_DIR":             "/tmp/pi-home",
		"AWS_SECRET_ACCESS_KEY":           "fake-aws-secret",
		"AWS_ACCESS_KEY_ID":               "fake-aws-id",
		"GITHUB_TOKEN":                    "fake-gh-token",
		"OPENAI_API_KEY":                  "fake-openai-key",
		"ANTHROPIC_API_KEY":               "fake-anthropic-key",
		"GEMINI_API_KEY":                  "fake-gemini-key",
		"CURSOR_API_KEY":                  "fake-cursor-key",
		"GOOGLE_APPLICATION_CREDENTIALS":  "/tmp/gcp-creds.json",
		"NPM_TOKEN":                       "fake-npm-token",
		"CODEX_AGENT_TIMEOUT":             "30m",
		"RANDOM_UNLISTED_VAR":             "should-not-leak",
		"LINGER_SERVER_URL":               "https://linger.example",
		"linger_token":                    "linger-token",
		"LINGER_LLM_API_KEY":              "linger-llm-key",
		"LINGER_GATEWAY_TOKEN":            "linger-token",
		"UNRELATED_GATEWAY_TOKEN_COPY":    "linger-token",
		"TEAMHUB_TOKEN":                   "th-token",
		"RUNNER_GATEWAY_TOKEN":            "rg-token",
		"MIRROR_SECRET":                   "mirror-secret",
		"SERVICE_TOKEN":                   "svc-token",
		"LINGER_COMPUTER_SERVICE_COMMAND": `["/bin/linger-computer","--config","/c.json"]`,
	}

	got := RuntimeEnvironment(source, "linger-token")

	for _, forbidden := range []string{
		"AWS_SECRET_ACCESS_KEY",
		"AWS_ACCESS_KEY_ID",
		"GITHUB_TOKEN",
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"GEMINI_API_KEY",
		"CURSOR_API_KEY",
		"GOOGLE_APPLICATION_CREDENTIALS",
		"NPM_TOKEN",
		"CODEX_AGENT_TIMEOUT",
		"RANDOM_UNLISTED_VAR",
		"LINGER_SERVER_URL",
		"linger_token",
		"LINGER_LLM_API_KEY",
		"LINGER_GATEWAY_TOKEN",
		"UNRELATED_GATEWAY_TOKEN_COPY",
		"TEAMHUB_TOKEN",
		"RUNNER_GATEWAY_TOKEN",
		"MIRROR_SECRET",
		"SERVICE_TOKEN",
		"LINGER_COMPUTER_SERVICE_COMMAND",
	} {
		if _, exists := got[forbidden]; exists {
			t.Fatalf("non-allowlisted or control-plane variable %q leaked into RuntimeEnvironment", forbidden)
		}
	}

	for _, kept := range []string{
		"PATH", "LANG", "LC_ALL", "TZ", "TERM", "USER", "HOME", "TMPDIR",
		"SSL_CERT_FILE", "HTTPS_PROXY", "no_proxy",
		"CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR",
	} {
		if got[kept] != source[kept] {
			t.Fatalf("allowlisted variable %q = %q, want %q", kept, got[kept], source[kept])
		}
	}
}

func TestRuntimeEnvironmentForRuntimeScopesSingleProviderKeyAndExplicitPassthrough(t *testing.T) {
	source := map[string]string{
		"PATH":                  "/usr/bin",
		"HOME":                  "/tmp/home",
		"AWS_SECRET_ACCESS_KEY": "fake-aws-secret",
		"GITHUB_TOKEN":          "fake-gh-token",
		"OPENAI_API_KEY":        "fake-openai-key",
		"ANTHROPIC_API_KEY":     "fake-anthropic-key",
		"GEMINI_API_KEY":        "fake-gemini-key",
		"GOOGLE_API_KEY":        "fake-google-key",
		"CURSOR_API_KEY":        "fake-cursor-key",
		"OPENCODE_API_KEY":      "fake-opencode-key",
		"HERMES_API_KEY":        "fake-hermes-key",
		"CUSTOM_PROXY_TOKEN":    "custom-val",
		"LINGER_SECRET":         "must-never-pass",
		"TEAMHUB_TOKEN":         "must-never-pass",
		"EXPLICIT_GW_COPY":      "gw-secret-value",
	}

	geminiEnv := RuntimeEnvironmentForRuntime(source, "gw-secret-value", "gemini", []string{"CUSTOM_PROXY_TOKEN", "LINGER_SECRET", "EXPLICIT_GW_COPY"})
	if geminiEnv["GEMINI_API_KEY"] != "fake-gemini-key" || geminiEnv["GOOGLE_API_KEY"] != "fake-google-key" {
		t.Fatalf("gemini env missing declared Gemini keys: %#v", geminiEnv)
	}
	if geminiEnv["CUSTOM_PROXY_TOKEN"] != "custom-val" {
		t.Fatalf("explicit passthrough CUSTOM_PROXY_TOKEN missing: %#v", geminiEnv)
	}
	for _, forbidden := range []string{"AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CURSOR_API_KEY", "OPENCODE_API_KEY", "HERMES_API_KEY", "LINGER_SECRET", "TEAMHUB_TOKEN", "EXPLICIT_GW_COPY"} {
		if _, exists := geminiEnv[forbidden]; exists {
			t.Fatalf("gemini env unexpectedly leaked %q", forbidden)
		}
	}

	cursorEnv := RuntimeEnvironmentForRuntime(source, "gw-secret-value", "cursor", nil)
	if cursorEnv["CURSOR_API_KEY"] != "fake-cursor-key" {
		t.Fatalf("cursor env missing CURSOR_API_KEY: %#v", cursorEnv)
	}
	for _, forbidden := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN"} {
		if _, exists := cursorEnv[forbidden]; exists {
			t.Fatalf("cursor env unexpectedly leaked %q", forbidden)
		}
	}
}

func TestValidateEnvPassthroughRejectsInvalidAndControlPlaneKeys(t *testing.T) {
	if err := ValidateEnvPassthrough([]string{"MY_CUSTOM_FLAG", "FOO_BAR_2"}); err != nil {
		t.Fatalf("unexpected error for valid passthrough keys: %v", err)
	}
	for _, bad := range []string{"", " ", "1INVALID", "BAD-NAME", "LINGER_TOKEN", "teamhub_token", "RUNNER_GATEWAY_URL", "MIRROR_KEY", "SERVICE_TOKEN"} {
		if err := ValidateEnvPassthrough([]string{bad}); err == nil {
			t.Fatalf("ValidateEnvPassthrough(%q) unexpectedly succeeded", bad)
		}
	}
}

func TestRuntimeEnvironmentRejectsUnlistedLocaleAndOrcaNames(t *testing.T) {
	env := RuntimeEnvironment(map[string]string{"LC_CTYPE": "C", "LC_MESSAGES": "C", "LC_SECRET": "x", "LC_FUTURE": "x", "ORCA_SECRET_TOKEN": "x", "GEMINI_API_KEY": "x"}, "")
	if len(env) != 2 || env["LC_CTYPE"] != "C" || env["LC_MESSAGES"] != "C" {
		t.Fatal("unexpected ambient environment passthrough")
	}
}
