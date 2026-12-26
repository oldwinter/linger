package provider

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// GitGatewayBinding holds an ephemeral per-Operation capability-scoped loopback
// Git & GitHub gateway lease minted on the host Daemon. Real host credentials
// never enter child_env.
type GitGatewayBinding struct {
	GitBaseURL       string
	APIBaseURL       string
	CapabilityToken  string
	ReadOnlySweep    bool
	AllowedRepos     []string
	GlobalConfigPath string
	AuthHeaderPath   string
	LeaseDir         string
	Release          func()
}

// applyGitGatewayEnvironment injects git config and GitHub API loopback
// overrides into child_env without touching host ~/.gitconfig or exposing any
// real GitHub token. Harmless existing GIT_CONFIG_COUNT entries are preserved.
func applyGitGatewayEnvironment(env map[string]string, binding *GitGatewayBinding) {
	if env == nil || binding == nil {
		return
	}
	preservedConfig := preservedGitConfigEntries(env)
	// Clear ambient credential and config injection before validating the
	// binding. This also covers malformed/expired bindings on early return.
	deleteCaseInsensitiveKeys(env,
		"GITHUB_TOKEN", "GH_TOKEN", "GITHUB_API_URL", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
		"LINGER_GIT_GATEWAY_AUTH_HEADER_FILE",
		"GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
		"GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS")
	deleteIndexedGitConfigEnvironment(env)
	gitBase := strings.TrimRight(strings.TrimSpace(binding.GitBaseURL), "/")
	apiBase := strings.TrimRight(strings.TrimSpace(binding.APIBaseURL), "/")
	capToken := strings.TrimSpace(binding.CapabilityToken)
	if gitBase == "" || capToken == "" {
		env["GIT_CONFIG_GLOBAL"] = os.DevNull
		env["GIT_CONFIG_NOSYSTEM"] = "1"
		env["GIT_CONFIG_COUNT"] = "0"
		return
	}

	// Preserve harmless caller config entries, but never carry ambient Git
	// config that can expose host credentials or read another config file.
	// Never let host real tokens or interactive/SSH credential hooks remain in
	// child_env when routing through the scoped loopback gateway.
	deleteCaseInsensitiveKeys(
		env,
		"GITHUB_TOKEN",
		"GH_TOKEN",
		"GITHUB_API_URL",
		"GH_ENTERPRISE_TOKEN",
		"GITHUB_ENTERPRISE_TOKEN",
		"GIT_ASKPASS",
		"SSH_ASKPASS",
		"GIT_SSH_COMMAND",
		"GIT_SSH",
		"GIT_SSH_VARIANT",
		"GIT_PROXY_COMMAND",
		"SSH_AUTH_SOCK",
		"GIT_CONFIG_COUNT",
		"GIT_CONFIG_PARAMETERS",
		"GIT_CONFIG",
		"GIT_CONFIG_GLOBAL",
		"GIT_CONFIG_SYSTEM",
		"GIT_CONFIG_NOSYSTEM",
		"LINGER_GIT_GATEWAY_AUTH_HEADER_FILE",
	)
	deleteIndexedGitConfigEnvironment(env)
	env["GIT_TERMINAL_PROMPT"] = "0"

	entries := []struct{ key, value string }{
		// Clearing credential.helper prevents git-credential-osxkeychain from
		// failing with errSecNotAvailable (-60005) inside macOS Seatbelt.
		{key: "credential.helper", value: ""},
		// Disable thin-pack REF_DELTA compression against omitted base commits
		// so git-receive-pack carries full commit headers for deterministic
		// fast-forward ancestry inspection.
		{key: "pack.depth", value: "0"},
		{key: fmt.Sprintf("url.%s/.insteadOf", gitBase), value: "https://github.com/"},
		{key: fmt.Sprintf("http.%s/.extraHeader", gitBase), value: "Authorization: Bearer " + capToken},
		{key: "protocol.ext.allow", value: "never"},
	}

	for i, item := range append(preservedConfig, entries...) {
		env[fmt.Sprintf("GIT_CONFIG_KEY_%d", i)] = item.key
		env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", i)] = item.value
	}
	env["GIT_CONFIG_COUNT"] = strconv.Itoa(len(preservedConfig) + len(entries))
	globalConfig := strings.TrimSpace(binding.GlobalConfigPath)
	if globalConfig == "" {
		globalConfig = os.DevNull
	}
	env["GIT_CONFIG_GLOBAL"] = globalConfig
	env["GIT_CONFIG_NOSYSTEM"] = "1"

	if apiBase != "" {
		env["GITHUB_API_URL"] = apiBase
	}
	if authHeader := strings.TrimSpace(binding.AuthHeaderPath); authHeader != "" {
		env["LINGER_GIT_GATEWAY_AUTH_HEADER_FILE"] = authHeader
	}
	appendLoopbackNoProxy(env, "NO_PROXY")
	appendLoopbackNoProxy(env, "no_proxy")
}

func appendLoopbackNoProxy(env map[string]string, key string) {
	current := strings.TrimSpace(env[key])
	if _, present := env[key]; !present {
		current = strings.TrimSpace(lookupEnvCaseInsensitive(env, key))
	}
	parts := make([]string, 0, 4)
	if current != "" {
		parts = append(parts, current)
	}
	for _, loopback := range []string{"127.0.0.1", "localhost", "::1"} {
		found := false
		for _, existing := range strings.Split(current, ",") {
			if strings.EqualFold(strings.TrimSpace(existing), loopback) {
				found = true
				break
			}
		}
		if !found {
			parts = append(parts, loopback)
		}
	}
	env[key] = strings.Join(parts, ",")
}

const maxPreservedGitConfigEntries = 1024

func preservedGitConfigEntries(env map[string]string) []struct{ key, value string } {
	rawCount := strings.TrimSpace(lookupEnvCaseInsensitive(env, "GIT_CONFIG_COUNT"))
	count, err := strconv.Atoi(rawCount)
	if err != nil || count < 0 || count > maxPreservedGitConfigEntries {
		return nil
	}
	entries := make([]struct{ key, value string }, 0, count)
	for index := 0; index < count; index++ {
		key := strings.TrimSpace(lookupEnvCaseInsensitive(env, fmt.Sprintf("GIT_CONFIG_KEY_%d", index)))
		if key == "" || sensitiveGitConfigKey(key) {
			continue
		}
		entries = append(entries, struct{ key, value string }{
			key:   key,
			value: lookupEnvCaseInsensitive(env, fmt.Sprintf("GIT_CONFIG_VALUE_%d", index)),
		})
	}
	return entries
}

func sensitiveGitConfigKey(key string) bool {
	normalized := strings.ToLower(strings.TrimSpace(key))
	if strings.HasPrefix(normalized, "http.") || strings.HasPrefix(normalized, "credential.") || strings.HasPrefix(normalized, "include.") || strings.HasPrefix(normalized, "includeif.") {
		return true
	}
	if strings.HasPrefix(normalized, "remote.") &&
		(strings.HasSuffix(normalized, ".url") || strings.HasSuffix(normalized, ".pushurl") || strings.HasSuffix(normalized, ".proxy")) {
		return true
	}
	if strings.HasPrefix(normalized, "url.") &&
		(strings.HasSuffix(normalized, ".insteadof") || strings.HasSuffix(normalized, ".pushinsteadof")) {
		return true
	}
	if normalized == "core.sshcommand" || normalized == "core.gitproxy" {
		return true
	}
	return strings.HasPrefix(normalized, "submodule.") && strings.HasSuffix(normalized, ".url")
}

func deleteIndexedGitConfigEnvironment(env map[string]string) {
	for key := range env {
		upper := strings.ToUpper(key)
		if strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
			delete(env, key)
		}
	}
}

func operationUsesRunSandbox(kind string) bool {
	return kind == "run.start" || kind == operationProviderPrepareKind || kind == operationMCPPrepareKind
}

func buildOperationSandboxPolicy(
	spec OperationSpec,
	readOnlySweep bool,
	hostHome, runtimeHomePath, operationTempPath, sandboxHelper, stateDir, desktopBridgeSocket string,
	logger *slog.Logger,
) (*sandbox.Policy, sandbox.ApplyOptions) {
	// Provider and MCP prepares park resident processes that run.start adopts,
	// so they must build the identical OS sandbox policy to preserve confinement
	// parity and prevent prewarming from masking sandbox regressions.
	if !operationUsesRunSandbox(spec.OperationKind) {
		return nil, sandbox.ApplyOptions{}
	}
	readOnlyPaths := appendManagedRuntimeToolReadOnlyPaths(appendContextWorkspaceReadOnlyPaths(nil, spec, readOnlySweep), spec)
	if runtimeHomePath != "" && filepath.IsAbs(runtimeHomePath) {
		switch spec.Provider {
		case "codex", "claude", "antigravity":
			if readOnlySweep {
				readOnlyPaths = append(readOnlyPaths, runtimeHomePath)
			} else if spec.Provider == "codex" {
				for _, rel := range []string{"config.toml", "hooks.json", "rules", ".linger-config"} {
					if candidate := filepath.Join(runtimeHomePath, rel); pathExists(candidate) {
						readOnlyPaths = append(readOnlyPaths, candidate)
					}
				}
			} else if spec.Provider == "claude" {
				if settings := filepath.Join(runtimeHomePath, "settings.json"); pathExists(settings) {
					readOnlyPaths = append(readOnlyPaths, settings)
				}
			}
		case "pi":
			if readOnlySweep {
				readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, runtimeHomePath)
			}
		case "gemini", "cursor", "opencode", "hermes", "dsh":
			readOnlyPaths = append(readOnlyPaths, localworkspace.BYORManagedReadOnlyPaths(spec.Provider, runtimeHomePath)...)
		}
	}
	var writablePaths []string
	if operationTempPath != "" && filepath.IsAbs(operationTempPath) {
		writablePaths = append(writablePaths, operationTempPath)
	}
	if !readOnlySweep {
		if spec.WorkingDirectory != "" && filepath.IsAbs(spec.WorkingDirectory) {
			writablePaths = append(writablePaths, spec.WorkingDirectory)
		}
		writablePaths = appendWorktreeWritablePaths(writablePaths, spec)
		if runtimeHomePath != "" && filepath.IsAbs(runtimeHomePath) {
			writablePaths = append(writablePaths, runtimeHomePath)
		}
	}
	if spec.Provider == "pi" {
		if piAgentDir, ok := cleanAbsoluteSandboxCandidate(lookupEnvCaseInsensitive(spec.Environment, "PI_CODING_AGENT_DIR")); ok {
			if readOnlySweep || (spec.ExternalGateway != nil && strings.TrimSpace(spec.ExternalGateway.OpenAIBaseURL) != "") {
				readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, piAgentDir)
			} else {
				// Pi acquires *.lock directories inside PI_CODING_AGENT_DIR
				// (auth.json.lock, settings.json.lock, trust.json.lock) even
				// when reading credentials or settings.
				writablePaths = appendUniqueSandboxPath(writablePaths, piAgentDir)
				readOnlyPaths = appendDarwinPiConfigReadOnlyPaths(readOnlyPaths, piAgentDir, false)
			}
		}
	}
	var helperArgs []string
	if sandboxHelper != "" {
		helperArgs = []string{"sandbox-exec"}
	}
	deniedPaths := sandbox.DefaultSensitivePathsWithEnv(hostHome, spec.Environment)
	if spec.GitGateway != nil {
		// Gateway operations must not read host git config files. Credentials
		// remain denied by DefaultSensitivePathsWithEnv for every operation,
		// while these config files are denied only when the isolated gateway
		// config is active so ordinary sandboxed Git remains usable.
		for _, path := range gatewayHostGitConfigPaths(hostHome, spec.Environment) {
			deniedPaths = appendUniqueSandboxPath(deniedPaths, path)
		}
		configPath := strings.TrimSpace(spec.GitGateway.GlobalConfigPath)
		if configPath != "" && filepath.IsAbs(configPath) {
			writablePaths = appendUniqueSandboxPath(writablePaths, filepath.Dir(configPath))
		}
		authPath := strings.TrimSpace(spec.GitGateway.AuthHeaderPath)
		if authPath != "" && filepath.IsAbs(authPath) {
			readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, authPath)
		}
	}
	basePolicy := sandbox.Policy{
		ReadOnlySweep: readOnlySweep, ReadOnlyPaths: readOnlyPaths,
		ReadablePaths: appendContextReadablePaths(spec), WritablePaths: writablePaths,
		DeniedPaths: deniedPaths, AllowNetworkOutbound: true,
	}.WithDesktopBridgeIsolation(stateDir, desktopBridgeSocket)
	policy := &basePolicy
	opts := sandbox.ApplyOptions{
		HelperExecutable:  sandboxHelper,
		HelperLeadingArgs: helperArgs,
		// macOS Seatbelt is fail-closed. Linux retains fallback only without its optional helper.
		RequireEnforcement: runtime.GOOS == "darwin" || sandboxHelper != "",
		Logger:             logger,
	}
	return policy, opts
}

func gatewayHostGitConfigPaths(hostHome string, env map[string]string) []string {
	if strings.TrimSpace(hostHome) == "" || !filepath.IsAbs(hostHome) {
		return nil
	}
	paths := []string{
		filepath.Join(hostHome, ".gitconfig"),
		filepath.Join(hostHome, ".config", "git", "config"),
	}
	if raw := strings.TrimSpace(lookupEnvCaseInsensitive(env, "XDG_CONFIG_HOME")); raw != "" && filepath.IsAbs(raw) {
		cleaned := filepath.Clean(raw)
		valid := cleaned != filepath.Dir(cleaned) && !strings.ContainsAny(cleaned, "\x00\r\n")
		for _, segment := range strings.Split(filepath.ToSlash(cleaned), "/") {
			if segment == ".." {
				valid = false
				break
			}
		}
		if valid {
			paths = append(paths, filepath.Join(cleaned, "git", "config"))
		}
	}
	// System Git config files can carry credential helpers or include
	// directives from outside the operation's isolated lease config.
	if runtime.GOOS != "windows" {
		paths = append(paths, "/etc/gitconfig")
	}
	if runtime.GOOS == "darwin" {
		paths = append(paths,
			"/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
			"/usr/local/etc/gitconfig",
			"/opt/homebrew/etc/gitconfig",
		)
	}
	return paths
}
