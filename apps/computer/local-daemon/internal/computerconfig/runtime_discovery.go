package computerconfig

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

var allRuntimeTypes = []string{"codex", "claude", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh"}

// SelectedRuntimePath returns the executable path selected by LINGER_<TYPE>_PATH
// in the source environment.
func SelectedRuntimePath(environment map[string]string, runtimeType string) string {
	switch runtimeType {
	case "codex":
		return environment["LINGER_CODEX_PATH"]
	case "claude":
		return environment["LINGER_CLAUDE_PATH"]
	case "pi":
		return environment["LINGER_PI_PATH"]
	case "antigravity":
		return environment["LINGER_ANTIGRAVITY_PATH"]
	case "gemini":
		return environment["LINGER_GEMINI_PATH"]
	case "cursor":
		return environment["LINGER_CURSOR_PATH"]
	case "opencode":
		return environment["LINGER_OPENCODE_PATH"]
	case "hermes":
		return environment["LINGER_HERMES_PATH"]
	case "dsh":
		return environment["LINGER_DSH_PATH"]
	default:
		return ""
	}
}

// RuntimeDiscoveryRequest configures a single-shot Runtime discovery call
// shared between the local control CLI (`linger-computer`) and the daemon's
// stateless `probe-runtimes` and `runtime-setup` commands.
type RuntimeDiscoveryRequest struct {
	ConfiguredPaths  map[string]string
	ManagedPaths     map[string]string
	BundledPaths     map[string]string
	Environment      map[string]string
	Runtimes         []string
	SkipModelCatalog bool
	Timeout          time.Duration
	// TempBase holds per-probe temporary directories inside a private state
	// directory; when non-empty it must be absolute, and empty falls back to
	// the OS temporary directory.
	TempBase string
	// RequireAbsolutePaths rejects relative paths in ConfiguredPaths and ignores
	// relative LINGER_<TYPE>_PATH values.
	RequireAbsolutePaths bool
	// EnvPassthrough lists explicit non-control-plane environment variables to
	// retain alongside the minimal base allowlist.
	EnvPassthrough []string
	// ToolsNodePath is the daemon-validated isolated Node binary injected into
	// LINGER_TOOLS_NODE_PATH after allowlist filtering so staged bundled Pi runs.
	ToolsNodePath string
}

// RuntimeDiscoveryOptions resolves explicit and LINGER_<TYPE>_PATH overrides,
// validates any Runtime selection, and scrubs internal/sensitive variables via
// RuntimeEnvironment before constructing provider.DiscoveryOptions.
func RuntimeDiscoveryOptions(request RuntimeDiscoveryRequest) (provider.DiscoveryOptions, error) {
	if len(request.Runtimes) > 0 {
		if err := provider.ValidateRuntimeSelection(request.Runtimes); err != nil {
			return provider.DiscoveryOptions{}, err
		}
	}
	tempBase := strings.TrimSpace(request.TempBase)
	if tempBase != "" && !filepath.IsAbs(tempBase) {
		return provider.DiscoveryOptions{}, errors.New("TempBase must be absolute")
	}
	selected := map[string]string{}
	selectedSources := map[string]string{}
	for _, runtimeType := range allRuntimeTypes {
		fromEnv := strings.TrimSpace(SelectedRuntimePath(request.Environment, runtimeType))
		explicit := strings.TrimSpace(request.ConfiguredPaths[runtimeType])
		if explicit != "" {
			if request.RequireAbsolutePaths && !filepath.IsAbs(explicit) {
				return provider.DiscoveryOptions{}, fmt.Errorf("--%s-path must be absolute", runtimeType)
			}
			selected[runtimeType] = explicit
			if fromEnv != "" && filepath.Clean(fromEnv) == filepath.Clean(explicit) {
				selectedSources[runtimeType] = "env"
			} else {
				selectedSources[runtimeType] = "config"
			}
			continue
		}
		if fromEnv != "" {
			if !request.RequireAbsolutePaths || filepath.IsAbs(fromEnv) {
				selected[runtimeType] = fromEnv
				selectedSources[runtimeType] = "env"
			}
		}
	}
	filteredEnv := RuntimeEnvironment(request.Environment, "")
	if len(request.Runtimes) == 1 {
		filteredEnv = RuntimeEnvironmentForRuntime(request.Environment, "", request.Runtimes[0], request.EnvPassthrough)
	} else if len(request.EnvPassthrough) > 0 {
		filteredEnv = RuntimeEnvironmentForRuntime(request.Environment, "", "", request.EnvPassthrough)
	}
	if toolsNode := strings.TrimSpace(request.ToolsNodePath); toolsNode != "" && filepath.IsAbs(toolsNode) {
		filteredEnv["LINGER_TOOLS_NODE_PATH"] = toolsNode
	}
	return provider.DiscoveryOptions{
		ConfiguredPaths:       selected,
		ConfiguredPathSources: selectedSources,
		ManagedPaths:          request.ManagedPaths,
		BundledPaths:          request.BundledPaths,
		Environment:           filteredEnv,
		Runtimes:              request.Runtimes,
		SkipModelCatalog:      request.SkipModelCatalog,
		Timeout:               request.Timeout,
		TempBase:              tempBase,
	}, nil
}
