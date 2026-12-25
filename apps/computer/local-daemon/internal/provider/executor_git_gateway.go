package provider

import (
	"fmt"
	"log/slog"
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
	GitBaseURL      string
	APIBaseURL      string
	CapabilityToken string
	ReadOnlySweep   bool
	AllowedRepos    []string
	Release         func()
}

// applyGitGatewayEnvironment injects git config and GitHub API loopback
// overrides into child_env without touching host ~/.gitconfig or exposing any
// real GitHub token. Existing GIT_CONFIG_COUNT entries are preserved.
func applyGitGatewayEnvironment(env map[string]string, binding *GitGatewayBinding) {
	if env == nil || binding == nil {
		return
	}
	gitBase := strings.TrimRight(strings.TrimSpace(binding.GitBaseURL), "/")
	apiBase := strings.TrimRight(strings.TrimSpace(binding.APIBaseURL), "/")
	capToken := strings.TrimSpace(binding.CapabilityToken)
	if gitBase == "" || capToken == "" {
		return
	}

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
	)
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

	baseCount := 0
	if rawCount := strings.TrimSpace(lookupEnvCaseInsensitive(env, "GIT_CONFIG_COUNT")); rawCount != "" {
		if parsed, err := strconv.Atoi(rawCount); err == nil && parsed > 0 {
			baseCount = parsed
		}
	}
	deleteCaseInsensitiveKeys(env, "GIT_CONFIG_COUNT")
	for i, item := range entries {
		idx := baseCount + i
		env[fmt.Sprintf("GIT_CONFIG_KEY_%d", idx)] = item.key
		env[fmt.Sprintf("GIT_CONFIG_VALUE_%d", idx)] = item.value
	}
	env["GIT_CONFIG_COUNT"] = strconv.Itoa(baseCount + len(entries))

	if apiBase != "" {
		env["GITHUB_API_URL"] = apiBase
		env["GH_TOKEN"] = capToken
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
	basePolicy := sandbox.Policy{
		ReadOnlySweep: readOnlySweep, ReadOnlyPaths: readOnlyPaths,
		ReadablePaths: appendContextReadablePaths(spec), WritablePaths: writablePaths,
		DeniedPaths: sandbox.DefaultSensitivePathsWithEnv(hostHome, spec.Environment), AllowNetworkOutbound: true,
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
