package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const runtimeProbeSchema = "linger.daemon.runtime-probe/v1"

var resolveProbeBundled = defaultProbeBundled
var resolveProbeToolsNodePath = defaultProbeToolsNodePath

func defaultProbeInstallation() *localtools.Installation {
	executable, err := os.Executable()
	if err != nil {
		return nil
	}
	if resolved, err := filepath.EvalSymlinks(executable); err == nil {
		executable = resolved
	}
	installation, err := localtools.Installed(executable)
	if err != nil {
		return nil
	}
	return installation
}

func defaultProbeBundled() (map[string]string, string) {
	installation := defaultProbeInstallation()
	if installation == nil {
		return nil, ""
	}
	return bundledRuntimePaths(installation), installation.PiVersion
}

func defaultProbeToolsNodePath() string {
	if installation := defaultProbeInstallation(); installation != nil {
		return installation.NodePath
	}
	return ""
}

type runtimeProbeReport struct {
	Schema                      string              `json:"schema"`
	Runtimes                    []runtimeProbeEntry `json:"runtimes"`
	StrippedDeadLoopbackProxies []string            `json:"stripped_dead_loopback_proxies,omitempty"`
}

type runtimeProbeEntry struct {
	Type            string                    `json:"type"`
	Status          string                    `json:"status"`
	Installed       bool                      `json:"installed"`
	Authenticated   bool                      `json:"authenticated"`
	Version         string                    `json:"version,omitempty"`
	RequiredVersion string                    `json:"required_version,omitempty"`
	Executable      string                    `json:"executable,omitempty"`
	ModelsCount     int                       `json:"models_count,omitempty"`
	Models          []string                  `json:"models,omitempty"`
	Error           *provider.DiagnosticError `json:"error,omitempty"`
}

type repeatedStringFlag []string

func (f *repeatedStringFlag) String() string { return strings.Join(*f, ",") }

func (f *repeatedStringFlag) Set(value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return errors.New("runtime must not be empty")
	}
	*f = append(*f, trimmed)
	return nil
}

// runProbeRuntimes runs a stateless, single-shot Runtime discovery and
// authentication check using the exact same shared discovery options and
// provider.Discover pipeline as the resident daemon and linger-computer CLI,
// so desktop setup and the installer never drift from runtime behavior.
func runProbeRuntimes(ctx context.Context, args []string, environment map[string]string, output io.Writer) error {
	flags := flag.NewFlagSet("probe-runtimes", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var asJSON bool
	var includeBundled bool
	var requireModels bool
	var runtimes repeatedStringFlag
	var codexPath, claudePath, piPath, antigravityPath, geminiPath, cursorPath, opencodePath, hermesPath, dshPath, harnessRoot string
	var timeoutMs int
	flags.BoolVar(&asJSON, "json", true, "emit JSON output")
	flags.BoolVar(&includeBundled, "include-bundled", false, "include bundled runtimes such as Pi when absent from PATH")
	flags.BoolVar(&requireModels, "require-models", false, "probe full model catalogs and fail if any probed runtime returns zero selectable models")
	flags.Var(&runtimes, "runtime", "runtime type to probe (repeatable)")
	flags.StringVar(&codexPath, "codex-path", "", "explicit codex executable path")
	flags.StringVar(&claudePath, "claude-path", "", "explicit claude executable path")
	flags.StringVar(&piPath, "pi-path", "", "explicit pi executable path")
	flags.StringVar(&antigravityPath, "antigravity-path", "", "explicit antigravity executable path")
	flags.StringVar(&geminiPath, "gemini-path", "", "explicit gemini executable path")
	flags.StringVar(&cursorPath, "cursor-path", "", "explicit cursor executable path")
	flags.StringVar(&opencodePath, "opencode-path", "", "explicit opencode executable path")
	flags.StringVar(&hermesPath, "hermes-path", "", "explicit hermes executable path")
	flags.StringVar(&dshPath, "dsh-path", "", "explicit DeepSeek Harness (dsh) executable path")
	flags.StringVar(&harnessRoot, "harness-root", "", "managed harness root directory scanned after user PATH")
	flags.IntVar(&timeoutMs, "timeout-ms", 0, "per-stage probe timeout in milliseconds")
	if err := flags.Parse(args); err != nil {
		return fmt.Errorf("invalid probe-runtimes arguments: %w", err)
	}
	if flags.NArg() != 0 {
		return errors.New("probe-runtimes does not accept positional arguments")
	}
	if !asJSON {
		return errors.New("probe-runtimes only supports --json output")
	}
	if timeoutMs < 0 {
		return errors.New("timeout-ms must not be negative")
	}
	selected := []string(runtimes)
	if len(selected) == 0 {
		selected = []string{"codex", "claude", "pi"}
	}

	var bundledPaths map[string]string
	var bundledPiVersion string
	if includeBundled {
		bundledPaths, bundledPiVersion = resolveProbeBundled()
	}

	var managedPaths map[string]string
	if trimmedHarness := strings.TrimSpace(harnessRoot); trimmedHarness != "" {
		if !filepath.IsAbs(trimmedHarness) {
			return errors.New("probe-runtimes: --harness-root must be absolute")
		}
		managedPaths = localmodels.ResolveHarnessPaths(trimmedHarness, bundledPiVersion)
	}

	toolsNodePath := ""
	if slices.Contains(selected, "pi") {
		toolsNodePath = resolveProbeToolsNodePath()
	}

	options, err := computerconfig.RuntimeDiscoveryOptions(computerconfig.RuntimeDiscoveryRequest{
		ConfiguredPaths: map[string]string{
			"codex":       codexPath,
			"claude":      claudePath,
			"pi":          piPath,
			"antigravity": antigravityPath,
			"gemini":      geminiPath,
			"cursor":      cursorPath,
			"opencode":    opencodePath,
			"hermes":      hermesPath,
			"dsh":         dshPath,
		},
		ManagedPaths:         managedPaths,
		BundledPaths:         bundledPaths,
		Environment:          environment,
		Runtimes:             selected,
		SkipModelCatalog:     !requireModels,
		Timeout:              time.Duration(timeoutMs) * time.Millisecond,
		RequireAbsolutePaths: true,
		ToolsNodePath:        toolsNodePath,
	})
	if err != nil {
		return fmt.Errorf("probe-runtimes: %w", err)
	}

	// Mirror the resident daemon's runtime proxy path: strip dead loopback
	// proxies from the runtime environment and merge healthy
	// LINGER_RUNTIME_*_PROXY overrides (stripping any closed loopback relay).
	strippedDeadProxies := computerconfig.StripDeadLoopbackProxyFromEnvWithReport(ctx, options.Environment)
	proxyOverrides, strippedRuntimeProxies := computerconfig.ResolveHealthyRuntimeProxyEnvironmentWithReport(ctx, environment)
	for name, proxy := range proxyOverrides {
		setEnvFold(options.Environment, name, proxy)
	}
	for _, hostPort := range strippedRuntimeProxies {
		if !slices.Contains(strippedDeadProxies, hostPort) {
			strippedDeadProxies = append(strippedDeadProxies, hostPort)
		}
	}
	slices.Sort(strippedDeadProxies)

	discovered, err := provider.Discover(ctx, options)
	if err != nil {
		return err
	}

	report := runtimeProbeReport{
		Schema:                      runtimeProbeSchema,
		Runtimes:                    make([]runtimeProbeEntry, 0, len(discovered.Diagnostics)),
		StrippedDeadLoopbackProxies: strippedDeadProxies,
	}
	var missingModels []string
	for _, diagnostic := range discovered.Diagnostics {
		executable := diagnostic.EntryPath
		if executable == "" {
			executable = diagnostic.ExecutablePath
		}
		entry := runtimeProbeEntry{
			Type:            diagnostic.Type,
			Status:          diagnostic.Status,
			Installed:       diagnostic.Status != "not_installed",
			Authenticated:   diagnostic.Status == "ready",
			Version:         sanitizeProbeVersion(diagnostic.Version),
			RequiredVersion: native.MinimumVersions[diagnostic.Type],
			Executable:      executable,
			Error:           diagnostic.Error,
		}
		if requireModels {
			entry.ModelsCount = len(diagnostic.Models)
			if len(diagnostic.Models) > 0 {
				entry.Models = make([]string, 0, len(diagnostic.Models))
				for _, model := range diagnostic.Models {
					entry.Models = append(entry.Models, model.ID)
				}
			}
			if diagnostic.Status != "ready" || len(diagnostic.Models) == 0 {
				missingModels = append(missingModels, fmt.Sprintf("%s(status=%s,models=%d)", diagnostic.Type, diagnostic.Status, len(diagnostic.Models)))
			}
		}
		report.Runtimes = append(report.Runtimes, entry)
	}
	encoded, err := json.Marshal(report)
	if err != nil {
		return err
	}
	if _, err := output.Write(append(encoded, '\n')); err != nil {
		return err
	}
	if len(missingModels) > 0 {
		return fmt.Errorf("probe-runtimes --require-models failed: %s", strings.Join(missingModels, ", "))
	}
	return nil
}

func sanitizeProbeVersion(raw string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(raw), "\n")
	line, _, _ = strings.Cut(line, "\r")
	redacted := strings.TrimSpace(redact.Text(strings.TrimSpace(line)))
	runes := []rune(redacted)
	if len(runes) > 120 {
		return string(runes[:120])
	}
	return redacted
}
