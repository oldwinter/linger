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

var ambientDangerousGitEnvKeys = []string{
	"GITHUB_TOKEN",
	"GH_TOKEN",
	"GITHUB_API_URL",
	"GH_ENTERPRISE_TOKEN",
	"GITHUB_ENTERPRISE_TOKEN",
	"LINGER_GIT_GATEWAY_AUTH_HEADER_FILE",
	"GIT_CONFIG",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_SYSTEM",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_PARAMETERS",
	"GIT_ASKPASS",
	"SSH_ASKPASS",
	"SSH_ASKPASS_REQUIRE",
	"SSH_AUTH_SOCK",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_SSH_VARIANT",
	"GIT_PROXY_COMMAND",
	"GIT_EXTERNAL_DIFF",
	"GIT_PAGER",
	"GIT_EDITOR",
	"GIT_SEQUENCE_EDITOR",
	"GIT_EXEC_PATH",
	"GIT_TEMPLATE_DIR",
	"GIT_ALLOW_PROTOCOL",
	"GIT_PROTOCOL_FROM_USER",
	"GIT_SSL_NO_VERIFY",
	"GIT_SSL_CERT",
	"GIT_SSL_KEY",
	"GIT_SSL_CAINFO",
	"GIT_SSL_CAPATH",
}

// applyGitGatewayEnvironment injects git config and GitHub API loopback
// overrides into child_env without touching host ~/.gitconfig or exposing any
// real GitHub token. Harmless existing GIT_CONFIG_COUNT entries are preserved.
func applyGitGatewayEnvironment(env map[string]string, binding *GitGatewayBinding) {
	if env == nil || binding == nil {
		return
	}
	preservedConfig := preservedGitConfigEntries(env)
	// Clear ambient credential, execution hook, and config injection variables
	// before validating the binding so malformed/expired bindings also leave a
	// neutral, sanitized Git environment.
	deleteCaseInsensitiveKeys(env, ambientDangerousGitEnvKeys...)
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

func parseGitConfigKey(key string) (section, subsection, variable string, ok bool) {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", "", "", false
	}
	firstDot := strings.IndexByte(trimmed, '.')
	lastDot := strings.LastIndexByte(trimmed, '.')
	if firstDot <= 0 || lastDot >= len(trimmed)-1 {
		return "", "", "", false
	}
	rawSection := trimmed[:firstDot]
	rawVariable := trimmed[lastDot+1:]
	if !isValidGitConfigSection(rawSection) || !isValidGitConfigVariable(rawVariable) {
		return "", "", "", false
	}
	section = strings.ToLower(rawSection)
	variable = strings.ToLower(rawVariable)
	if firstDot != lastDot {
		subsection = trimmed[firstDot+1 : lastDot]
	}
	return section, subsection, variable, true
}

func isValidGitConfigSection(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' {
			return false
		}
	}
	return true
}

func isValidGitConfigVariable(s string) bool {
	if s == "" {
		return false
	}
	first := s[0]
	if !((first >= 'a' && first <= 'z') || (first >= 'A' && first <= 'Z')) {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' {
			return false
		}
	}
	return true
}

func sensitiveGitConfigKey(key string) bool {
	section, subsection, variable, ok := parseGitConfigKey(key)
	if !ok {
		return true
	}
	switch section {
	case "http", "credential", "include", "includeif", "alias", "protocol",
		"filter", "difftool", "mergetool", "sendemail", "browser", "man",
		"fsck", "gpg", "uploadpack", "receive", "extensions", "safe",
		"hook", "trailer", "imap", "ssh", "pager", "guitool":
		return true
	case "init":
		return variable == "templatedir"
	case "transfer", "fetch":
		return strings.HasPrefix(variable, "fsck") || strings.EqualFold(subsection, "fsck")
	case "core":
		switch variable {
		case "askpass", "fsmonitor", "fsmonitorhookversion", "hookspath",
			"sshcommand", "pager", "editor", "gitproxy",
			"alternaterefscommand", "unsetenvvars":
			return true
		}
	case "diff":
		switch variable {
		case "external", "command", "textconv", "cachetextconv", "tool", "guitool":
			return true
		}
	case "merge":
		switch variable {
		case "driver", "tool", "guitool":
			return true
		}
	case "remote":
		switch variable {
		case "url", "pushurl", "proxy", "vcs", "uploadpack", "receivepack",
			"promisor", "partialclonefilter":
			return true
		}
	case "url":
		switch variable {
		case "insteadof", "pushinsteadof":
			return true
		}
	case "submodule":
		switch variable {
		case "url", "update":
			return true
		}
	case "web":
		return variable == "browser"
	case "sequence":
		return variable == "editor"
	case "interactive":
		return variable == "difffilter"
	case "help":
		return variable == "browser" || variable == "autocorrect"
	}
	return false
}

func deleteIndexedGitConfigEnvironment(env map[string]string) {
	for key := range env {
		upper := strings.ToUpper(key)
		if strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
			delete(env, key)
		}
	}
}

var claudeSettingsPrepareGOOS = func() string { return runtime.GOOS }

func operationUsesRunSandbox(kind string) bool {
	return kind == "run.start" || kind == operationProviderPrepareKind || kind == operationMCPPrepareKind
}

func buildOperationSandboxPolicy(
	spec OperationSpec,
	readOnlySweep bool,
	hostHome, runtimeHomePath, operationTempPath, sandboxHelper, stateDir, desktopBridgeSocket string,
	logger *slog.Logger,
) (*sandbox.Policy, sandbox.ApplyOptions, error) {
	// Provider and MCP prepares park resident processes that run.start adopts,
	// so they must build the identical OS sandbox policy to preserve confinement
	// parity and prevent prewarming from masking sandbox regressions.
	if !operationUsesRunSandbox(spec.OperationKind) {
		return nil, sandbox.ApplyOptions{}, nil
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
			}
		case "pi":
			if readOnlySweep {
				readOnlyPaths = appendUniqueSandboxPath(readOnlyPaths, runtimeHomePath)
			}
		case "gemini", "cursor", "opencode", "hermes", "dsh":
			readOnlyPaths = append(readOnlyPaths, localworkspace.BYORManagedReadOnlyPaths(spec.Provider, runtimeHomePath)...)
		}
	}
	var sealedFilesInWritableDirs []string
	if spec.Provider == "claude" {
		// On darwin (Seatbelt) and windows (NTFS DACL after pre-materializing
		// absent managed <runtimeHome> files as "{}\n"; same-SID owner
		// WRITE_DAC boundary tracked in https://github.com/oldwinter/linger/issues/3012),
		// seal Claude settings in ReadOnlyPaths. On linux, pre-materialize
		// absent managed <runtimeHome> files and route paths to
		// SealedFilesInWritableDirs so outer bwrap seals them while inner
		// Landlock keeps <runtimeHome> and .claude/ writable for sibling files.
		if !readOnlySweep {
			if err := ensureManagedClaudeSettingsFilesForOS(claudeSettingsPrepareGOOS(), runtimeHomePath); err != nil {
				if logger != nil {
					logger.Warn("process.sandbox.claude_settings_prematerialize_failed", "error", err)
				}
				return nil, sandbox.ApplyOptions{}, fmt.Errorf("prepare managed Claude settings: %w", err)
			}
			readOnlyPaths, sealedFilesInWritableDirs = appendClaudeSettingsSealPaths(
				readOnlyPaths, sealedFilesInWritableDirs, runtime.GOOS, runtimeHomePath, spec.Environment,
			)
		} else {
			// runtimeHomePath is already read-only in sweep mode; still seal any
			// explicit CLAUDE_CONFIG_DIR override configured in the environment.
			readOnlyPaths, sealedFilesInWritableDirs = appendClaudeSettingsSealPaths(
				readOnlyPaths, sealedFilesInWritableDirs, runtime.GOOS, "", spec.Environment,
			)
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
		SealedFilesInWritableDirs: sealedFilesInWritableDirs,
		ReadablePaths:             appendContextReadablePaths(spec), WritablePaths: writablePaths,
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
	return policy, opts, nil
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
