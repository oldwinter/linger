package native

import (
	"bytes"
	"encoding/json"
	"maps"
	"os"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const claudeDisableNonessentialTrafficKey = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"

// ClaudeEnvironment returns a copy of env with
// CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 set unless the caller already
// configured it, suppressing Claude Code's periodic /api/hello connectivity
// checks against local gateways without mutating env.
func ClaudeEnvironment(env map[string]string) map[string]string {
	cloned := maps.Clone(env)
	if cloned == nil {
		cloned = make(map[string]string, 1)
	}
	if !hasEnvKey(cloned, claudeDisableNonessentialTrafficKey) {
		cloned[claudeDisableNonessentialTrafficKey] = "1"
	}
	return cloned
}

// claudeInvocation returns a copy of inv whose child environment sets
// CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 unless the caller already
// configured it, without mutating inv.Env.
func claudeInvocation(inv Invocation) Invocation {
	out := inv
	out.Leading = slices.Clone(inv.Leading)
	var base []string
	if inv.Env == nil {
		base = os.Environ()
	} else {
		base = slices.Clone(inv.Env)
	}
	if !hasEnvEntry(base, claudeDisableNonessentialTrafficKey) {
		base = append(base, claudeDisableNonessentialTrafficKey+"=1")
	}
	out.Env = base
	return out
}

func hasEnvKey(env map[string]string, name string) bool {
	for key := range env {
		if strings.EqualFold(key, name) {
			return true
		}
	}
	return false
}

func hasEnvEntry(entries []string, name string) bool {
	for _, entry := range entries {
		if key, _, ok := strings.Cut(entry, "="); ok && strings.EqualFold(key, name) {
			return true
		}
	}
	return false
}

// Keys a parent Claude Code session sets about itself. A child must not
// inherit them, or it would identify as that session.
var claudeSessionKeys = []string{
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_CODE_EXECPATH",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDE_CODE_SSE_PORT",
}

// childEnvironment renders Profile.Env for a provider process. It never
// consults the Daemon's own environment, which carries Daemon secrets.
// When Air-Gapped Mode is active, proxy environment variables are stripped and
// LINGER_AIRGAP_MODE=1 + NO_PROXY=* are injected so compliant tools stay local.
func childEnvironment(env map[string]string) []string {
	airgapOn := airgap.Enabled()
	kept := make(map[string]string, len(env)+2)
	for key, value := range env {
		if claudeSessionKey(key) || strings.EqualFold(key, piWarmupEnvKey) {
			continue
		}
		if airgapOn && isProxyEnvKey(key) {
			continue
		}
		kept[key] = value
	}
	if airgapOn {
		kept[airgap.EnvVar] = "1"
		kept["NO_PROXY"] = "*"
		kept["no_proxy"] = "*"
	}
	ApplyChildResourceGuardEnv(kept)
	applyNonInteractiveGitEnv(kept)
	return renderEnvironment(kept)
}

// applyNonInteractiveGitEnv ensures managed provider operation child processes
// never block waiting on interactive git credential prompts or pagers when the
// caller has not explicitly configured them.
func applyNonInteractiveGitEnv(env map[string]string) {
	if !isManagedOperationEnv(env) {
		return
	}
	if !hasEnvKey(env, "GIT_TERMINAL_PROMPT") {
		env["GIT_TERMINAL_PROMPT"] = "0"
	}
	if !hasEnvKey(env, "GIT_PAGER") {
		env["GIT_PAGER"] = "cat"
	}
}

func isProxyEnvKey(key string) bool {
	switch strings.ToUpper(strings.TrimSpace(key)) {
	case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "LINGER_SYSTEM_HTTPS_PROXY", "LINGER_SYSTEM_HTTP_PROXY":
		return true
	default:
		return false
	}
}

func claudeSessionKey(key string) bool {
	upper := strings.ToUpper(key)
	if strings.HasPrefix(upper, "CLAUDECODE_") {
		return true
	}
	for _, reserved := range claudeSessionKeys {
		if upper == reserved {
			return true
		}
	}
	return false
}

// profileInvocation is the invocation of a provider process: the profile's
// program, optional wrapper arguments, and the filtered child environment.
func profileInvocation(program string, leading []string, env map[string]string) Invocation {
	invocation := NewInvocation(program, leading)
	invocation.Env = childEnvironment(env)
	return invocation
}

// mcpNamespace is the MCP set an Operation runs with. The Daemon owns the MCP
// namespace of every Operation, so no set means the empty set, never the
// CLI's own servers: a prepare and the Run that adopts it always match.
func mcpNamespace(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return json.RawMessage(`{"mcpServers":{}}`)
	}
	return raw
}
