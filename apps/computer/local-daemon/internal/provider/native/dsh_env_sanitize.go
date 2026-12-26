package native

import (
	"net/url"
	"strings"
)

// dshBlockedSecretEnvKeys enumerates sensitive host credential, internal token,
// agent socket, and runtime injection variables stripped from every DeepSeek
// Harness subprocess environment (including probes and extension-enabled runs).
var dshBlockedSecretEnvKeys = map[string]struct{}{
	// Cloud IAM & provider keys.
	"AWS_ACCESS_KEY_ID":              {},
	"AWS_SECRET_ACCESS_KEY":          {},
	"AWS_SESSION_TOKEN":              {},
	"AWS_SECURITY_TOKEN":             {},
	"GOOGLE_APPLICATION_CREDENTIALS": {},
	"AZURE_OPENAI_API_KEY":           {},
	"DOCKER_AUTH_CONFIG":             {},
	// Unrelated LLM / BYOR runtime keys.
	"OPENAI_API_KEY":    {},
	"ANTHROPIC_API_KEY": {},
	"GEMINI_API_KEY":    {},
	"GOOGLE_API_KEY":    {},
	"CURSOR_API_KEY":    {},
	"OPENCODE_API_KEY":  {},
	"HERMES_API_KEY":    {},
	// VCS & package registry tokens.
	"GITHUB_TOKEN":          {},
	"GH_TOKEN":              {},
	"GITLAB_TOKEN":          {},
	"NPM_TOKEN":             {},
	"NODE_AUTH_TOKEN":       {},
	"NPM_CONFIG__AUTHTOKEN": {},
	"PYPI_TOKEN":            {},
	// Internal LingerX / TeamHub tokens.
	"LINGER_TEAMHUB_TOKEN":        {},
	"LINGER_AGENT_TOKEN":          {},
	"LINGER_RUN_TOKEN":            {},
	"LINGER_RUNNER_TOKEN":         {},
	"LINGER_DESKTOP_BRIDGE_TOKEN": {},
	"TEAMHUB_AUTH_TOKEN":          {},
	"TEAMHUB_TOKEN":               {},
	"TH_RUN_TOKEN":                {},
	// Database & SaaS secrets.
	"DATABASE_URL":      {},
	"POSTGRES_PASSWORD": {},
	"REDIS_URL":         {},
	"STRIPE_SECRET_KEY": {},
	"SLACK_BOT_TOKEN":   {},
	"FEISHU_APP_SECRET": {},
	"DISCORD_BOT_TOKEN": {},
	// Host SSH / GPG agent sockets & loader / Git injection hooks.
	"SSH_AUTH_SOCK":                       {},
	"SSH_AGENT_PID":                       {},
	"GPG_AGENT_INFO":                      {},
	"LD_PRELOAD":                          {},
	"DYLD_INSERT_LIBRARIES":               {},
	"DYLD_LIBRARY_PATH":                   {},
	"NODE_OPTIONS":                        {},
	"GIT_ASKPASS":                         {},
	"GIT_SSH_COMMAND":                     {},
	"GIT_CONFIG_PARAMETERS":               {},
	"GIT_CONFIG_COUNT":                    {},
	"GIT_CONFIG":                          {},
	"GIT_CONFIG_GLOBAL":                   {},
	"GIT_CONFIG_SYSTEM":                   {},
	"GIT_CONFIG_NOSYSTEM":                 {},
	"GITHUB_API_URL":                      {},
	"LINGER_GIT_GATEWAY_AUTH_HEADER_FILE": {},
}

func isDSHBlockedSecretEnvKey(key, val string) bool {
	upper := strings.ToUpper(key)
	if _, blocked := dshBlockedSecretEnvKeys[upper]; blocked {
		return true
	}
	if strings.HasPrefix(upper, "AWS_") ||
		strings.HasPrefix(upper, "GIT_CONFIG_KEY_") ||
		strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") ||
		strings.HasPrefix(upper, "TH_RUN_") {
		return true
	}
	if upper == "HTTP_PROXY" || upper == "HTTPS_PROXY" || upper == "ALL_PROXY" {
		if parsed, err := url.Parse(strings.TrimSpace(val)); err == nil && (parsed.User != nil || strings.Contains(parsed.Host, "@")) {
			return true
		}
	}
	return false
}
