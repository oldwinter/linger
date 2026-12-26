package native

import (
	"strings"
	"testing"
)

func TestSanitizeDSHEnvironmentStripsHostSecretCanaries(t *testing.T) {
	t.Parallel()

	canaries := map[string]string{
		"AWS_ACCESS_KEY_ID":                   "canary-aws-id",
		"AWS_SECRET_ACCESS_KEY":               "canary-aws-secret",
		"AWS_CUSTOM_PROFILE_SECRET":           "canary-aws-prefix",
		"GITHUB_TOKEN":                        "canary-gh-tok",
		"GH_TOKEN":                            "canary-gh-cli",
		"GITLAB_TOKEN":                        "canary-gl-tok",
		"OPENAI_API_KEY":                      "canary-openai",
		"ANTHROPIC_API_KEY":                   "canary-anthropic",
		"GEMINI_API_KEY":                      "canary-gemini",
		"CURSOR_API_KEY":                      "canary-cursor",
		"OPENCODE_API_KEY":                    "canary-opencode",
		"HERMES_API_KEY":                      "canary-hermes",
		"NPM_TOKEN":                           "canary-npm",
		"NODE_AUTH_TOKEN":                     "canary-node-auth",
		"PYPI_TOKEN":                          "canary-pypi",
		"LINGER_TEAMHUB_TOKEN":                "canary-th-tok",
		"LINGER_AGENT_TOKEN":                  "canary-agent-tok",
		"LINGER_RUN_TOKEN":                    "canary-run-tok",
		"LINGER_RUNNER_TOKEN":                 "canary-runner-tok",
		"LINGER_DESKTOP_BRIDGE_TOKEN":         "canary-bridge-tok",
		"TH_RUN_GRANT_SECRET":                 "canary-th-run-prefix",
		"DATABASE_URL":                        "postgres://u:canary-db@db.invalid/app",
		"STRIPE_SECRET_KEY":                   "canary-stripe",
		"SLACK_BOT_TOKEN":                     "canary-slack",
		"SSH_AUTH_SOCK":                       "/tmp/canary-ssh.sock",
		"LD_PRELOAD":                          "/tmp/canary.so",
		"DYLD_INSERT_LIBRARIES":               "/tmp/canary.dylib",
		"NODE_OPTIONS":                        "--require /tmp/canary.js",
		"GIT_ASKPASS":                         "/tmp/canary-askpass.sh",
		"GIT_SSH_COMMAND":                     "ssh -i /tmp/canary-key",
		"GIT_CONFIG_PARAMETERS":               "'credential.helper=evil'",
		"GIT_CONFIG":                          "/tmp/evil",
		"LINGER_GIT_GATEWAY_AUTH_HEADER_FILE": "/tmp/header",
		"GIT_CONFIG_KEY_0":                    "credential.helper",
		"GIT_CONFIG_VALUE_0":                  "evil",
		"HTTPS_PROXY":                         "http://user:canary-proxy-secret@proxy.invalid:8080",
		"DSH_PERMISSION_MODE":                 "danger-full-access",
		"GOOGLE_APPLICATION_CREDENTIALS":      "/tmp/canary-gcp.json",
	}

	input := map[string]string{
		"PATH":                   "/usr/bin:/bin",
		"DEEPSEEK_API_KEY":       "canary-own-dsh-key",
		"LINGER_GATEWAY_API_KEY": "canary-own-gateway-key",
		"HTTP_PROXY":             "http://proxy.corp.invalid:8080",
		"DSH_TELEMETRY_DISABLED": "0",
	}
	for k, v := range canaries {
		input[k] = v
	}

	got := SanitizeDSHEnvironment(input)

	for k, v := range canaries {
		if _, present := got[k]; present {
			t.Fatalf("SanitizeDSHEnvironment leaked blocked key %s", k)
		}
		for gk, gv := range got {
			if strings.Contains(gv, v) {
				t.Fatalf("SanitizeDSHEnvironment leaked canary value %q in %s", v, gk)
			}
		}
	}
	if got["DSH_TELEMETRY_DISABLED"] != "1" {
		t.Fatalf("DSH_TELEMETRY_DISABLED = %q, want 1", got["DSH_TELEMETRY_DISABLED"])
	}
	if got["DEEPSEEK_API_KEY"] != "canary-own-dsh-key" {
		t.Fatalf("own DEEPSEEK_API_KEY should remain available for DSH runtime sessions")
	}
	if got["LINGER_GATEWAY_API_KEY"] != "canary-own-gateway-key" {
		t.Fatalf("own LINGER_GATEWAY_API_KEY should remain available for managed gateway routing")
	}
	if got["HTTP_PROXY"] != "http://proxy.corp.invalid:8080" {
		t.Fatalf("credential-free HTTP_PROXY should be preserved, got %q", got["HTTP_PROXY"])
	}
}
