// Command linger-computer-daemon runs the resident Local Computer Daemon.
package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	lingercontrol "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdr"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localskills"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/webaccess"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/plugins"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/proactive"
	localprocess "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runtimesetup"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/selfupdate"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func main() {
	maybeDispatchLocalCLI()
	closeInheritedFDs()
	if len(os.Args) == 2 && os.Args[1] == "--acp-mcp-stdio" {
		if err := native.ServeACPMCPStdio(os.Getenv("LINGER_ACP_MCP_ENDPOINT"), os.Stdin, os.Stdout); err != nil {
			os.Exit(1)
		}
		return
	}
	// On Windows, OAuth login sets BROWSER to this executable with
	// LINGER_OAUTH_CAPTURE_FILE so CLIs invoke a native .exe without cmd.exe
	// quoting or Node EINVAL failures.
	if handled, code := runtimesetup.TryHandleBrowserCaptureHook(os.Args[1:], os.Environ()); handled {
		os.Exit(code)
	}
	// Chrome launches the registered Native Messaging executable directly with
	// chrome-extension://<id>/ in argv.
	if localtools.IsNativeMessagingInvocation(os.Args[1:]) {
		home := localtools.NativeHostHomeDir(os.Environ())
		if err := localtools.RunNativeMessagingHost(context.Background(), os.Stdin, os.Stdout, home); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	// Codex runs this before every shell command, and the managed Pi
	// extension before a bash call that may need it.
	if len(os.Args) == 2 && os.Args[1] == "shell-text-hook" {
		os.Exit(permission.ShellTextHook(os.Stdin, os.Stderr))
	}
	// Codex runs these for managed PermissionRequest and Stop hooks; they only
	// forward the hook payload to the running Daemon.
	if len(os.Args) == 3 && os.Args[1] == "permission-hook" {
		os.Exit(permission.CodexRunHook(os.Stdin, os.Stdout, os.Stderr, os.Args[2]))
	}
	if len(os.Args) == 3 && os.Args[1] == "stop-hook" {
		os.Exit(permission.CodexRunStopHook(os.Stdin, os.Stdout, os.Stderr, os.Args[2]))
	}
	// Antigravity runs this for managed PreInvocation, PreToolUse, and Stop hooks.
	if len(os.Args) == 3 && os.Args[1] == "antigravity-hook" {
		os.Exit(native.AntigravityRunHook(os.Stdin, os.Stdout, os.Args[2], computerconfig.ProcessEnvironment()))
	}
	// Linux Landlock LSM re-exec helper for OS-level child process sandboxing.
	if len(os.Args) >= 2 && os.Args[1] == "sandbox-exec" {
		os.Exit(sandbox.RunHelper(os.Args[2:]))
	}
	if code, handled, err := platformExecEntry(os.Args[1:]); handled {
		if err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)
		}
		os.Exit(code)
	}
	maybeDispatchFileOrganizer()
	if len(os.Args) == 2 && os.Args[1] == "plugin-manifest" ||
		len(os.Args) == 3 && os.Args[1] == "plugin-metadata" ||
		len(os.Args) == 4 && os.Args[1] == "plugin-install-target" {
		var data []byte
		var err error
		switch os.Args[1] {
		case "plugin-install-target":
			var digest string
			digest, err = plugins.InstallationDigest(os.Args[2], os.Args[3])
			data = []byte(digest)
		case "plugin-metadata":
			data, err = plugins.PackageMetadata(os.Args[2])
		default:
			data, err = plugins.ImportManifest(os.Stdin)
		}
		if err != nil {
			_, _ = os.Stderr.WriteString(err.Error())
			os.Exit(1)
		}
		if _, err := os.Stdout.Write(data); err != nil {
			os.Exit(1)
		}
		return
	}
	// Stateless one-shot model-source CLI used by the Desktop shell and installer.
	if len(os.Args) >= 2 && os.Args[1] == "model-source" {
		os.Exit(runModelSourceCLI(context.Background(), os.Args[2:], computerconfig.ProcessEnvironment(), os.Stdin, os.Stdout))
	}
	// Stateless localmodels lifecycle CLI used by Desktop quit and installer --stop.
	if len(os.Args) >= 2 && os.Args[1] == "localmodels" {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		code := runLocalModelsCLI(ctx, os.Args[2:], computerconfig.ProcessEnvironment(), os.Stdout)
		stop()
		os.Exit(code)
	}
	// Stateless runtime-homes inspection and LRU pruning CLI.
	if len(os.Args) >= 2 && os.Args[1] == "runtime-homes" {
		os.Exit(runRuntimeHomesCLI(os.Args[2:], computerconfig.ProcessEnvironment(), os.Stdout, os.Stderr))
	}
	// Stateless headless runtime-setup CLI shared by the Desktop shell and installer.
	if len(os.Args) >= 2 && os.Args[1] == "runtime-setup" {
		os.Exit(runRuntimeSetupCLI(context.Background(), os.Args[2:], computerconfig.ProcessEnvironment(), os.Stdin, os.Stdout))
	}
	if handoff := recoverPendingUpgrade(os.Args[1:]); handoff != nil {
		if execErr := handoff.Exec(); execErr != nil {
			_, _ = fmt.Fprintln(os.Stderr, execErr)
			os.Exit(1)
		}
	}
	err := run(os.Args[1:])
	// run has returned, so its deferred shutdown (including instance lease
	// release) has completed. Replacing the image keeps the PID and process group.
	var handoff *selfupdate.Handoff
	if errors.As(err, &handoff) {
		if execErr := handoff.Exec(); execErr != nil {
			_, _ = fmt.Fprintln(os.Stderr, execErr)
			os.Exit(1)
		}
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

type daemonArgs struct {
	configPath        string
	desktopSocket     string
	gatewayOnly       bool
	standaloneGateway bool
}

func parseDaemonArgs(args []string) (daemonArgs, error) {
	var parsed daemonArgs
	for rest := args; len(rest) > 0; {
		if rest[0] == "--gateway-only" {
			parsed.gatewayOnly = true
			rest = rest[1:]
			continue
		}
		if rest[0] == "--standalone-gateway" {
			parsed.standaloneGateway = true
			parsed.gatewayOnly = true
			rest = rest[1:]
			continue
		}
		if len(rest) < 2 {
			return daemonArgs{}, errors.New("linger-computer-daemon requires --config <path>")
		}
		flag, value := rest[0], rest[1]
		rest = rest[2:]
		switch flag {
		case "--config":
			if parsed.configPath != "" || value == "" {
				return daemonArgs{}, errors.New("linger-computer-daemon requires --config <path>")
			}
			parsed.configPath = value
		case "--desktop-socket":
			if parsed.desktopSocket != "" || value == "" {
				return daemonArgs{}, errors.New("linger-computer-daemon requires a non-empty --desktop-socket <path>")
			}
			parsed.desktopSocket = value
		default:
			return daemonArgs{}, errors.New("linger-computer-daemon requires --config <path>")
		}
	}
	if parsed.configPath == "" {
		return daemonArgs{}, errors.New("linger-computer-daemon requires --config <path>")
	}
	return parsed, nil
}

// recoverPendingUpgrade settles an unconfirmed self-update before any daemon
// initialization that could fail, so a new bundle that cannot start does not
// crash-loop under its supervisor.
func recoverPendingUpgrade(args []string) *selfupdate.Handoff {
	parsed, err := parseDaemonArgs(args)
	if err != nil {
		return nil //nolint:nilerr // invalid flags fall through to run for normal error reporting
	}
	if parsed.desktopSocket != "" {
		return nil
	}
	executable, err := os.Executable()
	if err != nil {
		return nil //nolint:nilerr // without its own path the daemon has no install layout to recover
	}
	absoluteConfig, err := filepath.Abs(parsed.configPath)
	if err != nil {
		return nil //nolint:nilerr // an unresolvable config path leaves normal startup to report it
	}
	return selfupdate.RecoverAtStartup(selfupdate.Options{
		ReleaseVersion: transport.ReleaseVersion, GOOS: runtime.GOOS, Executable: executable,
		ConfigPath: absoluteConfig, Args: os.Args, Env: os.Environ(),
	})
}

func run(args []string) (resultErr error) {
	if handled, err := platformEntry(args); handled {
		return err
	}
	if len(args) > 0 && args[0] == "probe-runtimes" {
		return runProbeRuntimes(context.Background(), args[1:], computerconfig.ProcessEnvironment(), os.Stdout)
	}
	parsed, err := parseDaemonArgs(args)
	if err != nil {
		return err
	}
	defer startDaemonGCTune()()
	environment := initDaemonAirgap(computerconfig.ProcessEnvironment())
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	serviceCommand, err := boundServiceCommand(environment["LINGER_COMPUTER_SERVICE_COMMAND"], parsed.configPath, executable)
	if err != nil {
		return err
	}
	computer, err := computerconfig.Load(parsed.configPath, environment)
	if err != nil {
		return err
	}
	standaloneGateway := computer.StandaloneGatewayOnly || parsed.standaloneGateway
	gatewayOnlyBoot := parsed.gatewayOnly || standaloneGateway
	absoluteConfig, err := filepath.Abs(parsed.configPath)
	if err != nil {
		return err
	}
	if err := privatefs.EnsureDir(computer.StateDirectory); err != nil {
		return err
	}
	if computer.Desktop != nil {
		if err := protectDesktopDirectories(parsed.configPath, computer.StateDirectory); err != nil {
			slog.Warn("desktop.protect_private_directories_failed", "error", err)
		}
	}
	// LIFO shutdown ordering for desktopBridgeServer + instanceLease:
	//   1. Quiesce() (deferred right after Start): stop status/RPC callbacks
	//      while keeping active client connection open.
	//   2. Subsystem teardown defers (registered below).
	//   3. CleanupTransportFiles() (deferred immediately after Release): close
	//      listener and delete owned socket/token files WHILE instanceLease is
	//      still held (active client connection remains open).
	//   4. instanceLease.Release(): release the OS instance lock.
	//   5. CloseConnections() (deferred before AcquireLease): close ONLY
	//      in-memory client connections with zero filesystem touches.
	var desktopBridgeServer *desktopBridge
	defer func() {
		if desktopBridgeServer != nil {
			resultErr = errors.Join(resultErr, desktopBridgeServer.CloseConnections())
		}
	}()
	instanceLease, err := lingercontrol.AcquireLease(context.Background(), computer.StateDirectory)
	if err != nil {
		return err
	}
	defer func() {
		releaseCtx, releaseCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer releaseCancel()
		resultErr = errors.Join(resultErr, instanceLease.Release(releaseCtx))
	}()
	defer func() {
		if desktopBridgeServer != nil {
			resultErr = errors.Join(resultErr, desktopBridgeServer.CleanupTransportFiles())
		}
	}()
	defer setupDaemonOrphanHygiene(computer.StateDirectory)()
	lingercontext.RepairLegacyManagedWindowsACLs(computer.StateDirectory)
	managedToolsBin, err := prepareManagedToolsEnvironment(context.Background(), environment, executable)
	if err != nil {
		return err
	}
	operationTempBase := filepath.Join(computer.StateDirectory, "operation-tmp")
	runtimeHomeRoot := filepath.Join(computer.StateDirectory, "runtime-homes")
	native.ConfigureAntigravityHookTempBase(operationTempBase)
	defer func() { _ = native.CloseAntigravitySharedHookEndpoint() }()
	baseProviderEnvironment := runtimeProviderEnvironment(environment, computer.GatewayToken, computer.CodexAuthFile)
	var localModelsBaseDir string
	if computer.LocalModels != nil {
		localModelsBaseDir = computer.LocalModels.BaseDirectory
	}
	toolInstallation, err := localtools.Installed(executable)
	if err != nil {
		return err
	}
	var bundledGitBashPath, toolsNodePath string
	if toolInstallation == nil {
		// Agents on this computer then have no browser or computer-control
		// tools; say so instead of leaving them silently missing.
		slog.Warn("computer_tools.missing: browser and computer-control tools are disabled", "expected", localtools.ToolsDirectory(executable))
	} else {
		baseProviderEnvironment, bundledGitBashPath, toolsNodePath = applyToolInstallationProviderEnv(baseProviderEnvironment, toolInstallation, runtime.GOOS)
	}
	baseProviderEnvironment = withWindowsAgentDefaults(baseProviderEnvironment, runtime.GOOS)
	var resolvedGitBashPath string
	if runtime.GOOS == "windows" {
		resolvedGitBashPath = localtools.ResolveWindowsGitBash(bundledGitBashPath, baseProviderEnvironment)
		if resolvedGitBashPath != "" {
			baseProviderEnvironment = withBundledGitBashPath(baseProviderEnvironment, resolvedGitBashPath, runtime.GOOS)
		}
	}
	localModelsStateDir := resolveLocalModelsStateDir(computer, environment)
	currentProviderEnvironment := func() map[string]string {
		return agentRuntimeEnvironment(baseProviderEnvironment, localModelsStateDir)
	}
	// Coalesce changes to Pi's model list into a full Runtime discovery.
	runtimeRefresh := make(chan struct{}, 1)
	runtimeRefreshTarget := make(chan string, 8)
	requestRuntimeRefresh := func() {
		select {
		case runtimeRefresh <- struct{}{}:
		default:
		}
	}
	var localDaemon *daemon.Daemon
	var activeDaemon atomic.Pointer[daemon.Daemon]
	var controller *controlController
	localModelsTool := configuredKit(computer)
	localModelsToolHandle, startupKitRes := resolveStartupLocalModelsToolWithChannel(localModelsTool, computer.LocalModelsUpdateChannel, environment, true, nil)
	if hasKitChannel(computer, resolveKitFeedURL(environment)) {
		bootCtx, stopBoot := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		err = prepareStartupKit(bootCtx, computer, localModelsStateDir, localModelsToolHandle)
		stopBoot()
		if err != nil {
			return err
		}
	}
	bundledLocalModelsTool := startupKitRes.BundledTool
	if bundledLocalModelsTool == nil && localModelsTool != nil {
		copied := *localModelsTool
		bundledLocalModelsTool = &copied
	}
	if selected := localModelsToolHandle.Current(); selected != nil && startupKitRes.Tool != nil && startupKitRes.Tool.ModuleDirectory == selected.ModuleDirectory {
		reconcileStartupLocalModelsConfig(absoluteConfig, localModelsTool, startupKitRes)
	} else if selected != nil || startupKitRes.Tool == nil || !startupKitRes.Tool.Installed() || localModelsToolHandle.StartupFailed() {
		// Retain a parked installation, but never use a failed startup
		// candidate as the rollback baseline.
		bundledLocalModelsTool = nil
	}
	localModelsDir := filepath.Join(computer.StateDirectory, "local-models")
	jobDir := filepath.Join(localModelsDir, "jobs")
	managedPiRoots := localmodels.NewManagedPiRootCache(localModelsStateDir)
	var activeModelSource atomic.Pointer[localmodels.ModelSource]
	withPiSettingsSync := func(fn func()) {
		activeModelSource.Load().WithPiSettingsSync(fn)
	}
	hostUnifiedBytes, hostMetalWorkingSetBytes := localmodels.DetectHostUnifiedMemory()
	idleUnloadTTL := resolveLocalModelsIdleUnloadTTL(baseProviderEnvironment, hostUnifiedBytes, runtime.GOOS)
	var localBackends []localmodels.LocalModelBackend
	var startupOMLXBackend *localmodels.OMLXBackend
	var startupOMLXMode localmodels.OMLXDiscoveryMode
	if omlxRes, omlxErr := localmodels.DiscoverOrCreateOMLXBackend(context.Background(), localmodels.OMLXDiscoveryOptions{
		Environment:      baseProviderEnvironment,
		StateDirectory:   localModelsDir,
		TotalMemoryBytes: hostUnifiedBytes,
	}); omlxErr != nil {
		slog.Warn("local_models.omlx_discovery_failed", "error", omlxErr)
	} else if omlxRes.Backend != nil {
		startupOMLXBackend = omlxRes.Backend
		startupOMLXMode = omlxRes.Mode
		localBackends = append(localBackends, omlxRes.Backend)
		slog.Info("local_models.omlx_backend_registered", "mode", omlxRes.Mode, "base_url", omlxRes.BaseURL)
	}
	omlxController := newOMLXRuntimeController(startupOMLXBackend, startupOMLXMode, baseProviderEnvironment, localModelsDir, hostUnifiedBytes)
	var warmupPrefixFn func(context.Context, localmodels.PrefixWarmupTarget) (bool, error)
	var warmupOMLXPrefixFn func(context.Context, localmodels.PrefixWarmupTarget) (bool, error)
	var onLocalModelUnloaded atomic.Pointer[func(string)]
	pinnedMinimalSkills := native.NewPinnedMinimalSkillsCacheWithPath(filepath.Join(computer.StateDirectory, "pinned-minimal-skills.json"))
	invalidatePinnedMinimalSkills := func(piModel string) {
		if strings.TrimSpace(piModel) == "" {
			pinnedMinimalSkills.InvalidateAll()
			return
		}
		pinnedMinimalSkills.Invalidate(piModel)
	}
	localModels := localmodels.New(localmodels.Options{
		ToolHandle: localModelsToolHandle, Environment: baseProviderEnvironment,
		Backends:                 localBackends,
		StateDirectory:           localModelsStateDir,
		JobDirectory:             jobDir,
		IdleUnloadTTL:            idleUnloadTTL,
		HostTotalMemoryBytes:     hostUnifiedBytes,
		HostMetalWorkingSetBytes: hostMetalWorkingSetBytes,
		ManagedPiRoots:           managedPiRoots,
		WithPiSettingsSync:       withPiSettingsSync,
		// The library publishes only from Act and Refresh, which the Daemon
		// calls once it runs.
		Publish: func(snapshot wire.LocalModelsSnapshot) { localDaemon.PublishLocalModels(snapshot) },
		BeforeModelTeardown: func() {
			activeDaemon.Load().InvalidateRoomPrefixWarmups()
		},
		RuntimeChanged: func() {
			activeDaemon.Load().InvalidateRoomPrefixWarmups()
			requestRuntimeRefresh()
		},
		CatalogChanged: requestRuntimeRefresh,
		OnModelUnloaded: func(modelID string) {
			if fn := onLocalModelUnloaded.Load(); fn != nil {
				(*fn)(modelID)
			}
		},
		WarmupPrefix: func(warmupCtx context.Context, target localmodels.PrefixWarmupTarget) (bool, error) {
			if warmupPrefixFn == nil {
				return false, nil
			}
			return warmupPrefixFn(warmupCtx, target)
		},
		WarmupOMLXPrefix: func(warmupCtx context.Context, target localmodels.PrefixWarmupTarget) (bool, error) {
			if warmupOMLXPrefixFn == nil {
				return false, nil
			}
			return warmupOMLXPrefixFn(warmupCtx, target)
		},
		OnPrefixWarmupInvalidated: invalidatePinnedMinimalSkills,
	})
	defer localModels.Close()
	localModels.StartSettling()
	var onModelSourceApplied func(context.Context) map[string][]localmodels.RuntimeModelOption
	var defaultSubscriptionRuntime func() string
	var verifySubscriptionRuntime func(context.Context, string) error
	modelSource := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: localModelsStateDir,
		ToolHandle:     localModelsToolHandle,
		Library:        localModels,
		Environment:    baseProviderEnvironment,
		JobDirectory:   jobDir,
		OnApplied: func(applyCtx context.Context) map[string][]localmodels.RuntimeModelOption {
			if onModelSourceApplied != nil {
				return onModelSourceApplied(applyCtx)
			}
			return nil
		},
		DefaultSubscriptionRuntime: func() string {
			if defaultSubscriptionRuntime != nil {
				return defaultSubscriptionRuntime()
			}
			return defaultSubscriptionRuntimeFrom(computer.PreferredRuntime, nil)
		},
		VerifySubscriptionRuntime: func(verifyCtx context.Context, runtimeName string) error {
			if verifySubscriptionRuntime != nil {
				return verifySubscriptionRuntime(verifyCtx, runtimeName)
			}
			return nil
		},
	})
	defer modelSource.Close()
	activeModelSource.Store(modelSource)
	// Upgrade legacy Bifrost-era BYOK state or bind the in-process proxy for
	// custom-path BYOK endpoints before initial Runtime discovery runs.
	modelSource.ReconcileOnStartup(context.Background())
	// The Pi catalog merge needs no Library: until one has read the library,
	// the remembered entries stand in, so the first discovery and the hello
	// already list the models a quit unloaded.
	// The owner can install the Kit after this daemon has started.
	piCatalog := localmodels.NewPiCatalog(localModelsDir)
	currentDiscoveryOptions := func() provider.DiscoveryOptions {
		configuredPaths, managedPaths, bundledPaths := daemonDiscoveryPaths(computer.RuntimePaths, localModelsStateDir, toolInstallation)
		return provider.DiscoveryOptions{
			ConfiguredPaths:       configuredPaths,
			ConfiguredPathSources: daemonConfiguredPathSources(configuredPaths, environment),
			ManagedPaths:          managedPaths,
			BundledPaths:          bundledPaths,
			PinnedVersions:        runtimesetup.SubscriptionVersions(),
			Runtimes:              computer.EnabledRuntimes,
			PreferredRuntime:      computer.PreferredRuntime,
			RuntimeHomeRoot:       filepath.Join(computer.StateDirectory, "runtime-homes"),
			TempBase:              operationTempBase,
			Environment:           currentProviderEnvironment(),
		}
	}
	terminalCache := provider.NewTerminalEnvironmentCache()
	pluginChanges := make(chan struct{}, 1)
	pluginRefresh := make(chan struct{}, 1)
	acpEnabled := computer.EnabledRuntimes == nil || slices.Contains(computer.EnabledRuntimes, "acp")
	nodeExecutable := ""
	if toolInstallation != nil {
		nodeExecutable = toolInstallation.NodePath
	}
	localPlugins := plugins.NewManager(plugins.Options{
		NodePath:       nodeExecutable,
		ComputerID:     computer.ComputerID,
		DisableACP:     !acpEnabled,
		StateDirectory: computer.StateDirectory,
		TempBase:       operationTempBase,
		Environment: func() map[string]string {
			return terminalCache.Resolve(context.Background(), currentProviderEnvironment(), false)
		},
		OnChanged: func(context.Context) {
			// Publish revocations immediately, even during an unrelated probe.
			signalPluginChange(pluginChanges)
			signalPluginChange(pluginRefresh)
		},
	})
	defer localPlugins.Close()
	shapeDiscovered := func(result provider.DiscoveryResult, snapshot plugins.Snapshot) provider.DiscoveryResult {
		result.Diagnostics = localModels.WithRemoteCapabilities(result.Diagnostics)
		effectiveEnv := currentProviderEnvironment()
		shaped := shapeDiscoveredResultWithEnv(result, localModelsStateDir, baseProviderEnvironment, effectiveEnv, piCatalog, localModels.Snapshot())
		snapshot.Preferred = computer.PreferredRuntime == "acp"
		return withPluginInventory(shaped, snapshot, acpEnabled)
	}
	discover := func(ctx context.Context, options provider.DiscoveryOptions) (provider.DiscoveryResult, error) {
		result, err := terminalCache.Discover(ctx, options)
		if err == nil {
			result = shapeDiscovered(result, localPlugins.CurrentSnapshot())
		}
		return result, err
	}
	hostEnvironment := localmodels.OverlayEnvironment(baseProviderEnvironment, localModelsStateDir)
	initialRuntimes, backfillRuntimes := startupDiscoverySplit(computer.PreferredRuntime, computer.EnabledRuntimes)
	initialOptions := currentDiscoveryOptions()
	providerEnvironment := initialOptions.Environment
	if len(backfillRuntimes) > 0 {
		initialOptions.Runtimes = initialRuntimes
	}
	antigravityLKGCache := provider.NewAntigravityLKGCache(computer.StateDirectory)
	var rawDiscovered provider.DiscoveryResult
	if standaloneGateway {
		// Standalone zero-DB gateway mode skips external agent CLI runtime
		// discovery probes at startup for instant cold boot.
		rawDiscovered = provider.DiscoveryResult{
			Installations: make(map[string]provider.RuntimeDiagnostic),
		}
	} else {
		// The monitor refreshes from what Discover found, not from the shaped
		// result, so it gets the unshaped one.
		rawDiscovered, err = terminalCache.Discover(context.Background(), initialOptions)
		if err != nil {
			return err
		}
		rawDiscovered = applyStartupAntigravityLKGCache(rawDiscovered, providerEnvironment, antigravityLKGCache)
	}
	scanCtx, stopScan := context.WithCancel(context.Background())
	defer stopScan()
	pluginsScanned := startPluginScan(scanCtx, localPlugins, pluginScanWait)
	discovered := shapeDiscovered(rawDiscovered, localPlugins.CurrentSnapshot())
	if !standaloneGateway {
		discovered.Diagnostics = provider.EnrichRuntimeDiagnostics(context.Background(), discovered.Diagnostics, provider.HealthTriggerStartup)
	}
	logRuntimeDiagnostics(discovered.Diagnostics)
	diagnostics, err := provider.DiagnosticsJSON(provider.GatewayDiagnostics(discovered.Diagnostics))
	if err != nil {
		return err
	}
	registrationStore := registration.NewMemoryStore()
	// Revisions order this Computer's Runtime observations at the Gateway;
	// starting from the clock keeps them increasing across Daemon restarts.
	runtimeObservationRevision := uint64(time.Now().UnixMilli())
	selectionChanged := make(chan struct{}, 1)
	assignmentStore := &healthAssignments{Store: assignment.NewMemoryStore(), changed: selectionChanged}
	cliCredentials, err := clicredential.Open(filepath.Join(computer.StateDirectory, "agent-cli-credentials"))
	if err != nil {
		return err
	}
	views, err := lingercontext.OpenViewStoreDeferredMaintenance(
		filepath.Join(computer.StateDirectory, "context-views.sqlite"),
		filepath.Join(computer.StateDirectory, "context-views"), nil,
	)
	if err != nil {
		return err
	}
	defer views.Close()
	if adopted, err := configureViewStoreInstanceOwnership(context.Background(), views, computer); err != nil {
		return err
	} else if adopted > 0 {
		slog.Info("runner.context_view.legacy_instance_adopted",
			"instance_id", computer.AssistantWorkspacesInstanceID,
			"adopted_count", adopted)
	}
	if err := views.UseSharedTaskStorage(
		lingercontext.LocalSharedTaskStorage(filepath.Join(computer.StateDirectory, "t")).
			WithLegacyRoot(filepath.Join(computer.StateDirectory, "task-workspaces")),
	); err != nil {
		return err
	}
	localSkills, err := localskills.Open(localskills.Options{
		PluginSkillRoot: func() string { return localPlugins.ActiveSkills().Root },
		HomeDirectory:   environment["HOME"], CodexHome: environment["CODEX_HOME"], PiAgentDir: environment["PI_CODING_AGENT_DIR"], CurrentUID: os.Getuid(),
	})
	if err != nil {
		return err
	}
	allowHeadlessVaultFallback := computer.Desktop == nil && computer.AllowHeadlessVaultPrivateFSFallback
	localVaults, credentialVault, closeVaults, err := openDaemonVaults(computer.StateDirectory, allowHeadlessVaultFallback)
	if err != nil {
		return err
	}
	defer func() { resultErr = errors.Join(resultErr, closeVaults()) }()
	managedServices, err := localprocess.NewManagedServiceRegistry(computer.StateDirectory, hostEnvironment)
	if err != nil {
		return err
	}
	initialRoots := managedPiRoots.Refresh(providerEnvironment)
	providers, runtimes := providerInstallations(discovered, providerEnvironment, localModelsStateDir, localPlugins)
	syncManagedPiCompactionThresholds(providerEnvironment, providers["pi"].ContextWindows, initialRoots, withPiSettingsSync)
	providerCatalog := lingercontext.NewProviderCatalog(providers)
	workspaceGrants := make(map[string]lingercontext.WorkspaceGrant)
	wireGrants := make([]map[string]any, 0, len(computer.WorkspaceGrants))
	for _, grant := range computer.WorkspaceGrants {
		workspaceGrants[grant.GrantID] = lingercontext.WorkspaceGrant{
			GrantID: grant.GrantID, TenantID: grant.TenantID, Path: grant.RootPath,
		}
		wireGrant := map[string]any{
			"grant_id": grant.GrantID, "tenant_id": grant.TenantID,
			"mode": grant.Mode, "scope": grant.Scope,
		}
		if grant.Label != "" {
			wireGrant["label"] = grant.Label
		}
		wireGrants = append(wireGrants, wireGrant)
	}
	encodedGrants, err := json.Marshal(wireGrants)
	if err != nil {
		return err
	}
	teamhubBin := installedTeamHubCLIBin()
	if computer.Desktop != nil && computer.Desktop.TeamHubCLIDirectory != "" {
		teamhubBin = computer.Desktop.TeamHubCLIDirectory
	}
	if managedToolsBin != "" {
		teamhubBin = managedToolsBin
	}
	teamhubCLINodePath := strings.TrimSpace(environment["LINGER_CLI_NODE_PATH"])
	if !filepath.IsAbs(teamhubCLINodePath) {
		teamhubCLINodePath = ""
	}
	windowsGitBashEnabled := func() bool {
		return localDaemon != nil && localDaemon.WindowsGitBashActive()
	}
	sharedWorktrees := daemon.NewSharedWorktreeManager(computer.StateDirectory)
	var (
		webAccessMu     sync.Mutex
		webAccessBridge *webaccess.Bridge
	)
	webAccessConfigPath := filepath.Join(computer.StateDirectory, "web-access", "config.json")
	ensureWebAccessBridge := func() error {
		webAccessMu.Lock()
		defer webAccessMu.Unlock()
		if webAccessBridge != nil {
			return nil
		}
		b, startErr := webaccess.StartBridge(webaccess.BridgeOptions{
			StateDirectory: computer.StateDirectory,
			Environment:    providerEnvironment,
			CLICredentials: cliCredentials,
		})
		if startErr != nil {
			return startErr
		}
		webAccessBridge = b
		webAccessConfigPath = b.ConfigPath()
		return nil
	}
	stopWebAccessBridge := func() error {
		webAccessMu.Lock()
		b := webAccessBridge
		webAccessBridge = nil
		webAccessMu.Unlock()
		if b == nil {
			return nil
		}
		return b.Close()
	}
	if !gatewayOnlyBoot {
		if err := ensureWebAccessBridge(); err != nil {
			return err
		}
	}
	defer func() { resultErr = errors.Join(resultErr, stopWebAccessBridge()) }()
	var toolManager *localtools.Manager
	storageManager := newDaemonStorageManager(
		computer,
		absoluteConfig,
		hostEnvironment["HOME"],
		views,
		func() *daemon.Daemon { return localDaemon },
		func() *localtools.Manager { return toolManager },
	)
	views.SetAssistantWorkspaceResolver(storageManager.ResolveOrCreateAssistantWorkspaceForNewContext)
	views.SetAssistantWorkspaceValidator(storageManager.EnsureSafeExistingVisibleWorkspace)
	resolver := lingercontext.ExecutionResolver{
		ServiceCommand:           serviceCommand,
		TeamHubCLIBin:            teamhubBin,
		TeamHubCLINodePath:       teamhubCLINodePath,
		ToolsNodePath:            toolsNodePath,
		WebAccessConfigPath:      webAccessConfigPath,
		HostEnvironmentGuide:     hostEnvironmentGuide(runtime.GOOS),
		WindowsGitBashEnabled:    windowsGitBashEnabled,
		ProviderLookup:           providerCatalog.Lookup,
		WorkspaceGrants:          workspaceGrants,
		Views:                    views,
		CLICredentials:           cliCredentials,
		Worktrees:                sharedWorktrees,
		ValidateVisibleWorkspace: storageManager.EnsureSafeExistingVisibleWorkspace,
		RegistrationLookup: func(ctx context.Context, registrationID string) (lingercontext.RegistrationBinding, bool, error) {
			items, err := registrationStore.List(ctx)
			if err != nil {
				return lingercontext.RegistrationBinding{}, false, err
			}
			for _, item := range items {
				if item.RegistrationID == registrationID {
					return lingercontext.RegistrationBinding{
						RegistrationID: item.RegistrationID, TenantID: item.Key.TenantID,
						OwnerActorID: item.Key.OwnerActorID, ProviderType: item.Key.ProviderType,
						Status: item.Status,
					}, true, nil
				}
			}
			return lingercontext.RegistrationBinding{}, false, nil
		},
	}
	var toolBinder daemon.LocalToolBinder
	var piExtension string
	var browserConnections daemon.BrowserConnections
	owners := make([]daemon.ComputerOwner, 0, len(computer.Owners))
	for _, owner := range computer.Owners {
		owners = append(owners, daemon.ComputerOwner{TenantID: owner.TenantID, OwnerActorID: owner.OwnerActorID})
	}
	if toolInstallation != nil {
		cuaPath := toolInstallation.CuaPath
		if override := os.Getenv("LINGER_COMPUTER_CUA_PATH"); override != "" {
			cuaPath = override
		}
		uiFeatures := computer.UIFeatures
		toolManager, err = localtools.New(localtools.Options{
			TakeoverPath: os.Getenv("LINGER_BROWSER_TAKEOVER_SOCKET"), TakeoverSecret: os.Getenv("LINGER_BROWSER_TAKEOVER_SECRET"),
			StateDirectory: computer.StateDirectory, Environment: hostEnvironment,
			NodePath: toolInstallation.NodePath, PlaywrightEntry: toolInstallation.PlaywrightEntry, CuaPath: cuaPath,
			ComputerID: computer.ComputerID, DisplayName: computer.DisplayName,
			NativeHostExecutable: localtools.ResolveNativeHostExecutable(executable),
			CuaEmbedded:          computer.Desktop.EmbeddedCua(), CuaSocket: computer.Desktop.CuaSocketPath(),
			UIFeatures:      &uiFeatures,
			CredentialVault: credentialVault,
		})
		if err != nil {
			return err
		}
		toolBinder, piExtension = toolManager, toolInstallation.PiExtension
		if toolManager.HasManagedBrowserTools() {
			if computer.UIFeatures.GuideV2 {
				resolver.CodexDirectGuide = localtools.CodexUIExecDirectGuide
			}
			if runtime.GOOS == "darwin" {
				resolver.ToolGuide = localtools.MacToolGuide
			} else if runtime.GOOS == "linux" {
				resolver.ToolGuide = localtools.NativeLinuxToolGuide
			} else if runtime.GOOS == "windows" {
				resolver.ToolGuide = localtools.WindowsToolGuide
			}
		} else {
			slog.Info("computer_tools.optional_pack_absent",
				"profile", toolInstallation.Profile,
				"reason", "managed browser tools are not installed; browser and UI automation tools are skipped until the optional computer-use pack is installed",
			)
		}
		if toolManager.ConnectsEverydayBrowser() {
			browserConnections = toolManager
		}
		if computer.Desktop != nil {
			toolManager.EnableOpenKitchenAutoPause(true)
		}
		defer func() { resultErr = errors.Join(resultErr, toolManager.Close()) }()
	}
	// The Desktop app connects over either a private local control bridge
	// (--desktop-socket: Unix socket on macOS/Linux or Owner-ACL Named Pipe on
	// Windows, allowing detach/reconnect across updates) or stdio.
	var desktop *desktopChannel
	permissionOptions := localtools.ComputerPermissionOptions{Platform: runtime.GOOS, Desktop: computer.Desktop != nil}
	if computer.Desktop != nil {
		if parsed.desktopSocket != "" {
			if desktopBridgeSupported() {
				desktopBridgeServer = newDesktopBridge(desktopBridgeOptions{
					SocketPath: parsed.desktopSocket,
					TokenPath:  desktopBridgeDefaultTokenPath(parsed.desktopSocket, computer.StateDirectory),
					Identity: computeDesktopIdentity(
						executable,
						resolveLingerAppVersion(environment),
						transport.ReleaseVersion,
						computer.ComputerID,
					),
				})
				permissionOptions.Linger = desktopBridgeServer
			} else {
				slog.Warn("desktop.socket_unsupported_platform", "platform", runtime.GOOS)
			}
		}
		if desktopBridgeServer == nil {
			desktop = newDesktopChannel(os.Stdout)
			permissionOptions.Linger = desktop
		}
		permissionOptions.EmbeddedCua = computer.Desktop.EmbeddedCua()
	}
	if toolManager != nil {
		permissionOptions.Cua = toolManager
	}
	rejectedModels := provider.NewRejectedModels(runtimeCredentialFiles(providerEnvironment))
	rejectedModels.SetCheckedFingerprint("antigravity", func() (string, bool) {
		return localworkspace.AntigravityAccountIdentityFingerprintChecked(currentProviderEnvironment())
	})
	inventory, err := newRuntimeInventory(
		computer,
		rejectedModels,
		runtimes,
		discovered,
		runtimeObservationRevision,
	)
	if err != nil {
		return err
	}
	inventory.onRejected = func(runtimeType string) {
		select {
		case runtimeRefreshTarget <- runtimeType:
		default:
		}
	}
	var warmupMCPServers func(context.Context) (json.RawMessage, func(), error)
	if toolManager != nil && resolver.ToolGuide != "" {
		warmupMCPServers = localtools.OpenWarmupComputerMCP
	}
	prefixWarmupRunner := &daemon.PrefixWarmupRunner{
		ContentURL: func() string {
			if localDaemon == nil {
				return ""
			}
			return localDaemon.ContentURL()
		},
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return prefixWarmupPiInstallation(providerCatalog, localModelsStateDir)
		},
		ManagedMCPExtension:  piExtension,
		ServiceCommand:       serviceCommand,
		ToolGuide:            resolver.ToolGuide,
		HostEnvironmentGuide: resolver.HostEnvironmentGuide,
		TeamHubCLI:           teamhubBin != "",
		WindowsGitBashPath:   resolvedGitBashPath,
		WindowsGitBashReport: func() *bool {
			if localDaemon == nil {
				return nil
			}
			return localDaemon.WindowsGitBashReport()
		},
		ContextViewsDir:    filepath.Join(computer.StateDirectory, "context-views"),
		DisableMicroPrefix: !computer.UIFeatures.MicroPrefix,
		PinnedSkills:       pinnedMinimalSkills,
		TempBase:           operationTempBase,
		WarmupMCPServers:   warmupMCPServers,
		WaitBeforeStep: func(waitCtx context.Context, piModel string) error {
			d := activeDaemon.Load()
			if d == nil {
				return nil
			}
			return d.WaitForLocalUnifiedMemoryIdle(waitCtx, piModel)
		},
	}
	warmupPrefixFn = prefixWarmupRunner.Warmup
	warmupOMLXPrefixFn = (&omlxPrefixWarmupRunner{
		ContentURL: func() string {
			if localDaemon == nil {
				return ""
			}
			return localDaemon.ContentURL()
		},
		PiInstallation: func() (lingercontext.ProviderInstallation, bool) {
			return prefixWarmupPiInstallation(providerCatalog, localModelsStateDir)
		},
		ManagedMCPExtension:  piExtension,
		ServiceCommand:       serviceCommand,
		ToolGuide:            resolver.ToolGuide,
		HostEnvironmentGuide: resolver.HostEnvironmentGuide,
		TeamHubCLI:           teamhubBin != "",
		WindowsGitBashPath:   resolvedGitBashPath,
		WindowsGitBashReport: func() *bool {
			if localDaemon == nil {
				return nil
			}
			return localDaemon.WindowsGitBashReport()
		},
		ContextViewsDir:      filepath.Join(computer.StateDirectory, "context-views"),
		DisableMicroPrefix:   !computer.UIFeatures.MicroPrefix,
		PinnedSkills:         pinnedMinimalSkills,
		TempBase:             operationTempBase,
		HostTotalMemoryBytes: hostUnifiedBytes,
		WarmupMCPServers:     warmupMCPServers,
	}).Warmup
	localSpeech := localmodels.NewSpeech(localmodels.SpeechOptions{
		Library:      localModels,
		Environment:  baseProviderEnvironment,
		JobDirectory: filepath.Join(computer.StateDirectory, "local-speech", "jobs"),
		Publish:      func(snapshot wire.LocalSpeechSnapshot) { localDaemon.PublishLocalSpeech(snapshot) },
	})
	defer localSpeech.Close()
	localTts := localmodels.NewTts(localmodels.TtsOptions{
		Library:      localModels,
		Environment:  baseProviderEnvironment,
		JobDirectory: filepath.Join(computer.StateDirectory, "local-tts", "jobs"),
		Publish:      func(snapshot wire.LocalTtsSnapshot) { localDaemon.PublishLocalTts(snapshot) },
	})
	defer localTts.Close()
	antigravityExecutable := &antigravityExecutableTracker{path: discovered.Installations["antigravity"].ExecutablePath}
	applyDiscovered := func(publishCtx context.Context, next provider.DiscoveryResult) error {
		if antigravityExecutable.changed(next) && localDaemon != nil {
			localDaemon.InvalidateAntigravityResidents("executable_changed")
		}
		env := currentProviderEnvironment()
		roots := managedPiRoots.Refresh(env)
		syncManagedPiCompactionThresholds(env, piDiscoveredContextWindows(next), roots, withPiSettingsSync)
		return applyRuntimeDiscovery(
			publishCtx,
			next,
			env,
			localModelsStateDir,
			providerCatalog,
			controller,
			inventory,
			localPlugins,
		)
	}
	audioSelector := localModels.RemoteAudioSelector()
	onModelSourceApplied = func(applyCtx context.Context) map[string][]localmodels.RuntimeModelOption {
		if next := localModels.RemoteAudioSelector(); next != audioSelector || next != "" {
			audioSelector = next
			// Publish both lists from the newly authorized destination.
			go func() {
				refresh, stop := context.WithTimeout(context.WithoutCancel(applyCtx), 15*time.Second)
				defer stop()
				localSpeech.Refresh(refresh)
				localTts.Refresh(refresh)
			}()
		}
		activeDaemon.Load().InvalidateRoomPrefixWarmups()
		localModels.RefreshAsync()
		var catalogs map[string][]localmodels.RuntimeModelOption
		probeStarted := time.Now()
		if next, discoverErr := discover(applyCtx, currentDiscoveryOptions()); discoverErr == nil {
			inventory.reconcileDiscovery(probeStarted, next.Diagnostics)
			if pubErr := applyDiscovered(applyCtx, next); pubErr != nil {
				slog.Warn("model_source.runtime_publish_failed", "error", pubErr)
			}
			catalogs = runtimeModelCatalogs(next.Diagnostics)
		}
		select {
		case runtimeRefresh <- struct{}{}:
		default:
		}
		return catalogs
	}
	defaultSubscriptionRuntime = func() string {
		var current []provider.RuntimeDiagnostic
		if controller != nil {
			current = controller.diagnosticsSnapshot()
		} else {
			current = discovered.Diagnostics
		}
		return defaultSubscriptionRuntimeFrom(computer.PreferredRuntime, current)
	}
	verifySubscriptionRuntime = func(verifyCtx context.Context, runtimeName string) error {
		if len(computer.EnabledRuntimes) > 0 && !slices.Contains(computer.EnabledRuntimes, runtimeName) {
			return &localmodels.ModelSourceError{
				Code:      "RUNTIME_NOT_ENABLED",
				Message:   "The selected AI runtime is not enabled on this Computer.",
				Retryable: false,
			}
		}
		probeCtx, cancelProbe := context.WithTimeout(verifyCtx, subscriptionVerifyTimeout)
		defer cancelProbe()
		options := currentDiscoveryOptions()
		options.Runtimes = []string{runtimeName}
		options.SkipModelCatalog = true
		probed, probeErr := terminalCache.Discover(probeCtx, options)
		if probeErr != nil || probeCtx.Err() != nil {
			if errors.Is(probeErr, context.DeadlineExceeded) || errors.Is(probeErr, context.Canceled) || probeCtx.Err() != nil {
				return &localmodels.ModelSourceError{
					Code:      "MODEL_SOURCE_TIMEOUT",
					Message:   "Timed out checking the selected AI runtime on this Computer.",
					Retryable: true,
				}
			}
			return &localmodels.ModelSourceError{
				Code:      "MODEL_SOURCE_FAILED",
				Message:   "Could not verify the selected AI runtime on this Computer.",
				Retryable: true,
			}
		}
		if checkErr := checkSubscriptionRuntimeDiagnostic(runtimeName, probed.Diagnostics); checkErr != nil {
			select {
			case runtimeRefresh <- struct{}{}:
			default:
			}
			return checkErr
		}
		return nil
	}
	refreshDiagnostics := func(refreshCtx context.Context) {
		probeStarted := time.Now()
		if next, discoverErr := discover(refreshCtx, currentDiscoveryOptions()); discoverErr == nil {
			inventory.reconcileDiscovery(probeStarted, next.Diagnostics)
			if pubErr := applyDiscovered(refreshCtx, next); pubErr != nil {
				slog.Warn("runtime_setup.runtime_publish_failed", "error", pubErr)
			}
		}
		select {
		case runtimeRefresh <- struct{}{}:
		default:
		}
	}
	runtimeSetup := runtimesetup.New(runtimesetup.Options{
		HarnessRoot:             provider.HarnessRoot(localModelsStateDir),
		ResolveEnvironment:      currentProviderEnvironment,
		ResolveDiscoveryOptions: currentDiscoveryOptions,
		CurrentExecutable: func(runtimeKind string) string {
			if controller == nil {
				return ""
			}
			return controller.RuntimeExecutable(runtimeKind)
		},
		CurrentStatus: func(runtimeKind string) string {
			if controller == nil {
				return ""
			}
			return controller.RuntimeStatus(runtimeKind)
		},
		RefreshDiagnostics: refreshDiagnostics,
		ProbeRuntimeReady: func(probeCtx context.Context, runtimeKind string) bool {
			opts := currentDiscoveryOptions()
			opts.Runtimes = []string{runtimeKind}
			opts.SkipModelCatalog = true
			next, discoverErr := discover(probeCtx, opts)
			if discoverErr != nil {
				return false
			}
			for _, diag := range next.Diagnostics {
				if diag.Type == runtimeKind && diag.Status == "ready" {
					return true
				}
			}
			return false
		},
	})
	defer runtimeSetup.Close()
	codexModelSessions := &provider.CodexSessions{Root: filepath.Join(computer.StateDirectory, "model-invoke", "codex-sessions")}
	// herdr and herdr-core are optional and coexist independently: without each
	// binary on the terminal PATH nothing watches it and its tool reports unavailable.
	terminalEnv := provider.TerminalEnvironment(context.Background(), environment)
	var herdrClient *herdr.Client
	var herdrPanes daemon.HerdrPanes
	if installation, ok := herdr.Locate(terminalEnv); ok {
		herdrClient = &herdr.Client{Socket: installation.Socket}
		herdrPanes = herdrClient
	}
	discoverHerdrCore := func() (*herdrcore.Client, bool) {
		installation, ok := herdrcore.Locate(terminalEnv)
		if !ok {
			return nil, false
		}
		client := installation.Client()
		client.Environment = herdrCoreProcessEnv(terminalEnv)
		return client, true
	}
	var herdrCoreClient *herdrcore.Client
	var herdrCore daemon.HerdrCoreClient
	if client, ok := discoverHerdrCore(); ok {
		herdrCoreClient = client
		herdrCore = client
	}
	dynamicEngineScraper := omlxController.DynamicEngineTelemetryScraper(localModels)
	telemetryCollector, stopTelemetry := newDaemonTelemetryCollector(localModels.Snapshot, dynamicEngineScraper, func() bool { return omlxController.CurrentBackend() != nil }, func() *daemon.Daemon { return localDaemon }, localSpeech, localTts, computer.StateDirectory, localModelsStateDir, localModelsBaseDir)
	defer stopTelemetry()
	claudeModelSessions := &provider.ClaudeSessions{Root: filepath.Join(computer.StateDirectory, "model-invoke", "claude-sessions")}
	antigravityModelSessions := &provider.AntigravitySessions{Root: filepath.Join(computer.StateDirectory, "model-invoke", "antigravity-sessions")}
	piModelSessions := &provider.PiSessions{Root: filepath.Join(computer.StateDirectory, "model-invoke", "pi-sessions")}
	antigravityHome, _ := localworkspace.AntigravitySourceHome(providerEnvironment)
	downloadSourceFile := localmodels.InstallerRegionFile(localModelsStateDir)
	legacyDownloadSourceFile := localmodels.LegacyRuntimeRegionFile(localModelsStateDir)
	var daemonWindowsGitBash *bool
	if runtime.GOOS == "windows" {
		hasGitBash := resolvedGitBashPath != ""
		daemonWindowsGitBash = &hasGitBash
	}
	desktopBridgeSocket := normalizeDesktopBridgeSocketArg(parsed.desktopSocket)
	initialDaemonMode := daemon.DaemonModeFull
	if gatewayOnlyBoot {
		initialDaemonMode = daemon.DaemonModeGatewayOnly
	}
	var controlPlane transport.ControlPlane
	if !standaloneGateway && strings.TrimSpace(computer.GatewayURL) != "" {
		controlPlane = transport.GatewayControlPlane{URL: computer.GatewayURL, BearerToken: computer.GatewayToken}
	}
	var modeChangeHook atomic.Pointer[func(string)]
	localDaemon, err = daemon.New(daemon.Options{
		InitialMode:           initialDaemonMode,
		StandaloneGatewayOnly: standaloneGateway,
		OnModeChange: func(mode string) {
			if fn := modeChangeHook.Load(); fn != nil {
				(*fn)(mode)
			}
		},
		ComputerID: computer.ComputerID, DisplayName: computer.DisplayName,
		Runtimes:                       runtimes,
		EnabledRuntimes:                computer.EnabledRuntimes,
		StartupBackfillPending:         len(backfillRuntimes) > 0 && !parsed.gatewayOnly,
		RuntimeDiagnostics:             diagnostics,
		PluginInventory:                discovered.PluginInventory,
		WorkspaceGrants:                encodedGrants,
		WorkspaceGrantRoots:            workspaceGrants,
		StateDirectory:                 computer.StateDirectory,
		RuntimeHomeRoot:                filepath.Join(computer.StateDirectory, "runtime-homes"),
		AntigravityHome:                antigravityHome,
		AntigravityAccountKeyHash:      antigravityAccountKeyHashFromDiagnostics(discovered.Diagnostics),
		RuntimeObservations:            runtimeObservations(computer, provider.GatewayDiagnostics(discovered.Diagnostics), runtimeObservationRevision),
		OnModelUnavailable:             inventory.reject,
		CaptureModelRejectionSnapshot:  inventory.captureRejectionSnapshot,
		OnModelUnavailableWithSnapshot: inventory.rejectWithSnapshot,
		OnRuntimeAuthFailure: func(runtimeType string) {
			if runtimeType == "" {
				return
			}
			select {
			case runtimeRefreshTarget <- runtimeType:
			default:
			}
		},
		ModelInvokeUnready: func(runtimeType string) bool {
			return runtimeType == "pi" && piCatalog.LibraryOnly()
		},
		ControlPlane:  controlPlane,
		IdentityStore: transport.IdentityFileStore{Path: filepath.Join(computer.StateDirectory, "daemon-identity.json")},
		Executor: provider.Executor{
			TempBase: operationTempBase, RuntimeHomeRoot: filepath.Join(computer.StateDirectory, "runtime-homes"),
			StateDirectory:        computer.StateDirectory,
			DesktopBridgeSocket:   desktopBridgeSocket,
			CodexModelSessionHome: codexModelSessions.Home(),
			PiMCPExtension:        piExtension,
			WindowsGitBashPath:    resolvedGitBashPath,
			WindowsGitBashEnabled: windowsGitBashEnabled,
			ManagedPiRoots:        managedPiRoots.Roots,
			WithPiSettingsSync:    withPiSettingsSync,
			ShellTextHook:         executable,
			SandboxHelper:         executable,
			UIFeaturesJSON:        computer.UIFeatures.EncodeJSON(),
			DisableMicroPrefix:    !computer.UIFeatures.MicroPrefix,
		}, OperationResolver: resolver,
		Ledger: daemon.NewMemoryLedger(), Registrations: registrationStore, Assignments: assignmentStore, ContextViews: views,
		LocalSkills: localSkills, LocalTools: toolBinder, LocalVaults: localVaults,
		BrowserConnections: browserConnections, Owners: owners,
		ComputerPermissions: localtools.NewComputerPermissions(permissionOptions),
		CLICredentials:      cliCredentials,
		TeamHubCLIBin:       teamhubBin,
		HerdrPanes:          herdrPanes, HerdrCore: herdrCore, Worktrees: sharedWorktrees,
		HerdrCoreDiscover: func() (daemon.HerdrCoreClient, bool) {
			client, ok := discoverHerdrCore()
			if !ok {
				return nil, false
			}
			return client, true
		},
		WindowsGitBash:           daemonWindowsGitBash,
		LocalModels:              localModels,
		LocalModelsStateDir:      localModelsStateDir,
		DefaultIdleUnloadTTL:     idleUnloadTTL,
		BasePiAgentDir:           baseNonManagedPiDir(baseProviderEnvironment, localModelsStateDir),
		DownloadSourceFile:       downloadSourceFile,
		LegacyDownloadSourceFile: legacyDownloadSourceFile,
		DownloadSourceEnv:        baseProviderEnvironment,
		AntigravityEnv:           currentProviderEnvironment,
		AntigravityCLIExecutable: func(ctx context.Context, _ map[string]string) string {
			installed, ok, err := providerCatalog.Lookup(ctx, "antigravity")
			if err != nil || !ok {
				return ""
			}
			exe := strings.TrimSpace(installed.ExecutablePath)
			if exe == "" || localworkspace.IsCustomAntigravityWrapperPath(exe, installed.ExecutableOverride) {
				return ""
			}
			return exe
		},
		OnAntigravityRefreshRequested: antigravityRefreshRequester(runtimeRefreshTarget),
		LocalSpeech:                   localSpeech, LocalTts: localTts,
		ModelSource:     modelSource,
		SystemTelemetry: telemetryCollector, TelemetryTracker: telemetryCollector.Tracker(),
		RuntimeSetup: runtimeSetup,
		Plugin:       localPlugins,
		LookupDSHRuntime: func(ctx context.Context) (string, string, map[string]string, bool, error) {
			installed, ok, err := providerCatalog.Lookup(ctx, "dsh")
			if err != nil {
				return "", "", nil, false, err
			}
			if !ok || strings.TrimSpace(installed.ExecutablePath) == "" {
				return "", "", nil, false, nil
			}
			return installed.ExecutablePath, installed.Version, installed.Environment, true, nil
		},
		UIAdvisorModel:              computer.UIAdvisorModel,
		WarmupRoomPrefix:            prefixWarmupRunner.WarmupRoomPrefix,
		ProbeRoomWarmupCapabilities: localModels.ProbeRoomWarmup,
		PinnedMinimalSkills:         pinnedMinimalSkills,
		ModelInvoker: provider.ModelInvoker{
			TempBase:            operationTempBase,
			StableWorkDir:       filepath.Join(computer.StateDirectory, "model-invoke", "work"),
			ClaudeConfigRoot:    filepath.Join(computer.StateDirectory, "model-invoke", "claude", ".claude"),
			PiMCPExtension:      piExtension,
			CodexSessions:       codexModelSessions,
			ClaudeSessions:      claudeModelSessions,
			AntigravitySessions: antigravityModelSessions,
			PiSessions:          piModelSessions,
			RuntimeHomeRoot:     filepath.Join(computer.StateDirectory, "runtime-homes"),
			Lookup:              modelRuntimeLookup(providerCatalog),
		},
	})
	if err != nil {
		return err
	}
	activeDaemon.Store(localDaemon)
	defer registerDaemonIdleMemorySweeper(localDaemon)()
	localDaemon.ReconcileAntigravityDiscoveryBeforeCatalog(discovered.Diagnostics)
	wireDaemonTelemetryIncidentSinks(telemetryCollector, localDaemon)
	if localMediaSvc := localDaemon.LocalMedia(); localMediaSvc != nil {
		localMediaSvc.SetEngineTelemetryScraper(dynamicEngineScraper)
		localMediaSvc.SetOMLXRunningProbeContext(omlxController.RunningContext)
		localMediaSvc.SetOMLXController(omlxController.Running, omlxController.Control)
	}
	handleLocalModelUnloaded := func(modelID string) {
		env := currentProviderEnvironment()
		reconcilePiProviderAfterUnload(providerCatalog, env, localModelsStateDir, modelID)
		localDaemon.InvalidateManagedPiResidents(localmodels.ManagedPiDir(localModelsStateDir), "local_model_unloaded")
	}
	onLocalModelUnloaded.Store(&handleLocalModelUnloaded)
	signalCtx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	ctx, cancel := context.WithCancel(signalCtx)
	var startupMaintenanceWG sync.WaitGroup
	defer func() {
		cancel()
		startupMaintenanceWG.Wait()
	}()
	closeCLITools := localDaemon.LocalAiControl().ConfigureCLITools(ctx, terminalCache, currentProviderEnvironment, refreshDiagnostics)
	defer closeCLITools()
	kitOptions := buildDaemonKitUpdaterOptions(
		computer,
		absoluteConfig,
		localModelsToolHandle,
		bundledLocalModelsTool,
		localModelsStateDir,
		resolveLingerAppVersion(environment),
		resolveKitFeedURL(environment),
		resolveKitAutoUpdateOverride(environment),
		baseProviderEnvironment,
		localModels,
		localSpeech,
		localTts,
	)
	if desktop != nil {
		kitOptions.PrepareBundled = desktop.prepareBundledKit
	}
	kitUpdater := localmodels.NewKitUpdater(kitOptions)
	defer kitUpdater.Close()
	localDaemon.SetLocalModelsKitUpdater(kitUpdater)
	// The Desktop app ships and updates its Daemon; an upgrade request only
	// shows as the upgrade-required Gateway state. Standalone gateway mode has
	// no TeamHub control plane to drive self-updates.
	var updates *selfupdate.Manager
	if computer.Desktop == nil && !standaloneGateway {
		var stager selfupdate.Stager = selfupdate.ScriptStager{}
		if runtime.GOOS == "windows" {
			stager = selfupdate.WindowsStager{}
		}
		updates = selfupdate.New(selfupdate.Options{
			ReleaseVersion: transport.ReleaseVersion, GOOS: runtime.GOOS, Executable: executable, ComputerID: computer.ComputerID,
			ConfigPath: absoluteConfig, Args: os.Args, Env: os.Environ(),
			Admission: localDaemon, Stager: stager, Stop: cancel,
		})
		localDaemon.SetSelfUpdater(updates)
	}
	controller = &controlController{
		healthRefresh:       make(chan struct{}, 1),
		manualHealthRefresh: make(chan struct{}, 1),
		onManualRefresh: func() {
			select {
			case runtimeRefreshTarget <- "antigravity":
			default:
			}
		},
		daemon: localDaemon, assignments: assignmentStore, diagnostics: discovered.Diagnostics,
		health:   runtimeHealthByIdentity(discovered.Diagnostics),
		services: managedServices, computerID: computer.ComputerID,
		launchNonce: os.Getenv("LINGER_DAEMON_LAUNCH_NONCE"), cancel: cancel,
		localModels: localModels, localSpeech: localSpeech, localTts: localTts,
		localModelsStateDir: localModelsStateDir,
		kitUpdater:          kitUpdater,
	}
	defer controller.releaseFastShutdown()
	controller.healthUpdated = func(diagnostics []provider.RuntimeDiagnostic) {
		if _, _, publishErr := inventory.publishHealth(ctx, diagnostics); publishErr != nil {
			slog.Warn("runtime_health.publish_failed", "error", publishErr)
		}
	}
	go controller.monitorHealth(ctx, selectionChanged)
	controller.queueHealth()
	unifiedGateway, unifiedGatewayHandler := newDaemonUnifiedGateway(
		computer.StateDirectory,
		localModels,
		omlxController.CurrentBackend,
		localModelsDir,
		localSpeech,
		localTts,
		localDaemon.LocalMedia(),
	)
	if unifiedGateway != nil {
		defer func() {
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer closeCancel()
			unifiedGateway.GracefulClose(closeCtx)
		}()
	}
	var (
		fullSubsystemsMu     sync.Mutex
		fullSubsystemsCancel context.CancelFunc
		fullSubsystemsWG     sync.WaitGroup
		monitorErrMu         sync.Mutex
		lastMonitorErr       error
	)
	herdrAwake := newHerdrCoreAwakeTracker()
	startFullSubsystemsLocked := func() {
		if fullSubsystemsCancel != nil || ctx.Err() != nil {
			return
		}
		if err := ensureWebAccessBridge(); err != nil {
			slog.Warn("web_access.resume_failed", "error", err)
		}
		subCtx, subCancel := context.WithCancel(ctx)
		fullSubsystemsCancel = subCancel
		if herdrClient != nil {
			fullSubsystemsWG.Add(1)
			go func() {
				defer fullSubsystemsWG.Done()
				_ = herdr.Watch(subCtx, herdrClient, localDaemon.PublishHerdrEvent)
			}()
		}
		fullSubsystemsWG.Add(1)
		go func() {
			defer fullSubsystemsWG.Done()
			defer herdrAwake.Reset()
			phoneAlertGate := proactive.NewPhoneAlertGate(proactive.PhoneAlertGateOptions{
				IsMuted: localDaemon.IsHerdrCoreMuted,
			})
			resolveWatchClient := func() *herdrcore.Client {
				if current := localDaemon.ResolveHerdrCoreWatchClient(); current != nil {
					return current
				}
				if discovered, ok := discoverHerdrCore(); ok {
					return discovered
				}
				return nil
			}
			initialClient := herdrCoreClient
			if initialClient == nil {
				initialClient = resolveWatchClient()
			}
			_ = herdrcore.WatchWithOptions(
				subCtx,
				initialClient,
				herdrcore.WatchOptions{
					EmitTerminalChanges: true,
					ResolveClient:       resolveWatchClient,
					OnSubscribeError: func(failed *herdrcore.Client, err error) {
						localDaemon.InvalidateHerdrCoreWatchClient(failed, err)
						herdrAwake.MarkOffline()
					},
					OnSnapshot: func(terminals []herdrcore.Terminal) {
						phoneAlertGate.ResetSnapshot(terminals)
						herdrAwake.ResetSnapshot(terminals)
					},
					OnRemoved: func(address string) {
						phoneAlertGate.Remove(address)
						herdrAwake.Remove(address)
					},
					OnTerminalUpdated: herdrAwake.Upsert,
				},
				func(emitCtx context.Context, event herdrcore.Event) error {
					allowed, reason := phoneAlertGate.Allow(event)
					if !allowed {
						event.SuppressPhonePush = true
						slog.Debug("herdrcore.phone_alert_suppressed", "address", event.Address, "kind", event.Kind, "reason", reason)
					}
					return localDaemon.PublishHerdrCoreEvent(emitCtx, event)
				},
			)
		}()
		fullSubsystemsWG.Add(1)
		go func() {
			defer fullSubsystemsWG.Done()
			localDaemon.StartHerdrCoreUXLoops(subCtx)
		}()
		refreshAllowed := func() bool {
			return runtimeRefreshAllowed(localDaemon.GatewayState())
		}
		fullSubsystemsWG.Add(1)
		go func() {
			defer fullSubsystemsWG.Done()
			select {
			case <-pluginsScanned:
				signalPluginChange(pluginChanges)
			case <-subCtx.Done():
				return
			}
			monitorPlugins(subCtx, localPlugins, pluginRefresh, pluginChanges, refreshAllowed)
		}()
		fullSubsystemsWG.Add(1)
		go func() {
			defer fullSubsystemsWG.Done()
			err := provider.MonitorRuntimeDiagnostics(subCtx, provider.RuntimeMonitorOptions{
				Initial:             rawDiscovered,
				InitialPublished:    &discovered,
				BackfillRuntimes:    backfillRuntimes,
				Discovery:           currentDiscoveryOptions(),
				ResolveDiscovery:    currentDiscoveryOptions,
				TerminalEnvironment: terminalCache,
				Shape: func(result provider.DiscoveryResult) provider.DiscoveryResult {
					return shapeDiscovered(result, localPlugins.CurrentSnapshot())
				},
				RefreshInterval:       runtimeMonitorRefreshInterval,
				FullRefreshEveryTicks: runtimeMonitorFullRefreshEveryTicks,
				ReadyRefreshInterval:  runtimeMonitorReadyRefreshInterval,
				BeforePeriodicRefresh: modelSource.RefreshAutomaticByokWindow,
				RefreshAllowed:        refreshAllowed,
				FullRefreshAllowed: func() bool {
					return localDaemon.ActiveOperationCount() == 0
				},
				RuntimeBusy: func() bool {
					return localDaemon.ActiveOperationCount() > 0
				},
				MemoryPressure: func() string { return currentDaemonMemoryPressure(localDaemon) },
				QuotaCooldown:  localDaemon.QuotaCooldown(),
				HasPendingAntigravityCredentialReconciliation: localDaemon.HasPendingAntigravityCredentialNotification,
				CatalogLKGCache:               antigravityLKGCache,
				Refresh:                       runtimeRefresh,
				Reshape:                       pluginChanges,
				RefreshRuntime:                runtimeRefreshTarget,
				CheckCredentials:              startAntigravityCredentialCheckChannel(subCtx, currentProviderEnvironment),
				OnCredentialsChanged:          antigravityCredentialsChangedHandler(localDaemon, inventory),
				OnAntigravityCredentialSwitch: antigravityCredentialSwitchHandler(localDaemon, inventory),
				AntigravityRefreshGeneration:  localDaemon.AntigravityUrgentRefreshSeq,
				OnAntigravityRefreshSettled:   localDaemon.SettleAntigravityUrgentRefresh,
				OnCatalogObserved:             inventory.reconcileOffered,
				OnChanged: func(next provider.DiscoveryResult) error {
					return applyDiscovered(subCtx, next)
				},
				OnBackfillComplete: func() {
					if err := localDaemon.CompleteStartupBackfill(subCtx); err != nil {
						slog.Warn("Runtime diagnostic backfill completion publish failed", "error", err)
					}
				},
				OnError: func(err error) {
					slog.Warn("Runtime diagnostic refresh failed", "error", err)
				},
			})
			if err != nil && !errors.Is(err, context.Canceled) {
				monitorErrMu.Lock()
				lastMonitorErr = err
				monitorErrMu.Unlock()
			}
		}()
	}
	stopFullSubsystemsLocked := func() {
		subCancel := fullSubsystemsCancel
		fullSubsystemsCancel = nil
		if subCancel != nil {
			subCancel()
		}
		fullSubsystemsWG.Wait()
		herdrAwake.Reset()
		if err := stopWebAccessBridge(); err != nil {
			slog.Warn("web_access.suspend_failed", "error", err)
		}
	}
	stopFullSubsystems := func() {
		fullSubsystemsMu.Lock()
		defer fullSubsystemsMu.Unlock()
		stopFullSubsystemsLocked()
	}
	reconcileFullSubsystems := func() {
		fullSubsystemsMu.Lock()
		defer fullSubsystemsMu.Unlock()
		if ctx.Err() != nil || localDaemon.DaemonMode() == daemon.DaemonModeGatewayOnly {
			stopFullSubsystemsLocked()
			return
		}
		startFullSubsystemsLocked()
	}
	onModeChange := func(_ string) {
		reconcileFullSubsystems()
	}
	// Install mode-change callback BEFORE exposing control.sock and
	// desktopBridge so an early SetMode transition can never be dropped or
	// overwritten by startup subsystem reconciliation.
	modeChangeHook.Store(&onModeChange)
	defer stopFullSubsystems()

	omlxLogBasePath := ""
	if localModels != nil && localModels.OMLXBackend() != nil {
		omlxLogBasePath = localModels.OMLXBackend().Config().BasePath
	}
	localModelsControlHandler := localmodels.NewLocalModelsControlHTTPHandler(localmodels.EngineLogsOptions{
		LocalModelsStateDir: localModelsStateDir,
		DaemonStateDir:      computer.StateDirectory,
		OMLXBasePath:        omlxLogBasePath,
		OnResetDefaults:     localDaemon.ResetLocalModelDefaults,
	})
	localModelsStorageHandler := localmodels.NewModelStorageHTTPHandler(localmodels.ModelStorageOptions{
		Library:    localModels,
		ConfigPath: absoluteConfig,
		PersistBaseDir: func(_ context.Context, newBaseDir string) error {
			return computerconfig.UpdateLocalModelsBaseDirectory(absoluteConfig, newBaseDir)
		},
	})
	localModelsPresetsHandler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        localModelsStateDir,
		Library:         localModels,
		BaseEnv:         environment,
		OnResetDefaults: localDaemon.ResetLocalModelDefaults,
	})
	unifiedLocalModelsHandler := localmodels.NewUnifiedLocalModelsControlHandler(localModelsControlHandler, localModelsStorageHandler, localModelsPresetsHandler)
	closeControlServer, err := startDaemonControlServer(computer.StateDirectory, controller, toolManager, localVaults, credentialVault, newDaemonResourceManager(computer.StateDirectory, localDaemon, localModels, localSpeech, localTts).HTTPHandler(), storageManager.HTTPHandler(), unifiedGatewayHandler, unifiedLocalModelsHandler)
	if err != nil {
		return err
	}
	defer closeControlServer()
	defer startDaemonStorageBackgroundTasks(ctx, storageManager)()
	if toolManager != nil {
		unregisterNativeHost, regErr := toolManager.RegisterBrowserNativeHost()
		if regErr != nil {
			slog.Warn("browser.native_host_register_failed", "error", regErr)
		} else {
			defer unregisterNativeHost()
		}
	}
	handleForegroundLease := func(req localtools.ExternalForegroundLeaseRequest) bool {
		req.Action = strings.ToLower(strings.TrimSpace(req.Action))
		switch req.Action {
		case "acquire", "renew":
			if _, err := localDaemon.AcquireExternalForegroundLease(req); err != nil {
				slog.Warn("desktop.foreground_lease_rejected", "action", req.Action, "error", err)
				return false
			}
		case "release":
			if strings.TrimSpace(req.HolderID) != "" {
				localDaemon.ReleaseExternalForegroundLease(req.HolderID)
			}
		case "release_all":
			localDaemon.ReleaseAllExternalForegroundLeases()
		}
		return true
	}
	if desktopBridgeServer != nil {
		desktopBridgeServer.onForegroundLease = func(line desktopLine) bool { return handleForegroundLease(line.foregroundLeaseRequest()) }
		desktopBridgeServer.onForegroundLeaseRelease = func(holder string) { localDaemon.ReleaseExternalForegroundLease(holder) }
	} else if desktop != nil {
		desktop.onForegroundLease = func(req localtools.ExternalForegroundLeaseRequest) { handleForegroundLease(req) }
		desktop.onForegroundLeaseReleaseAll = localDaemon.ReleaseAllExternalForegroundLeases
	}
	wireDesktopBridgeHandlers(desktopBridgeServer, desktop, localDaemon, controller)
	wireDesktopAirgapHandlers(desktopBridgeServer, desktop, controller)
	handleRuntimeProxyUpdate := func(override computerconfig.RuntimeProxyOverride) {
		if airgap.Enabled() {
			computerconfig.ClearRuntimeProxyOverride()
			return
		}
		computerconfig.SetRuntimeProxyOverride(override)
		slog.Info("desktop_bridge.runtime_proxy_updated",
			"https_proxy", computerconfig.SanitizeProxyURLForLog(override.HTTPSProxy),
			"http_proxy", computerconfig.SanitizeProxyURLForLog(override.HTTPProxy),
			"has_no_proxy", strings.TrimSpace(override.NoProxy) != "",
		)
		select {
		case runtimeRefreshTarget <- "antigravity":
		default:
		}
	}
	desktopStatusSrc := newDaemonDesktopStatusSource(localDaemon, unifiedGateway, localModels, localSpeech, localTts, herdrAwake)
	if desktopBridgeServer != nil {
		desktopBridgeServer.SetRuntimeProxyUpdateHandler(handleRuntimeProxyUpdate)
		desktopBridgeServer.onPrepareShutdown = func(stopManagedServices bool) {
			if stopManagedServices {
				controller.stopManagedServices.Store(true)
			}
		}
		if err := desktopBridgeServer.Start(ctx, desktopStatusSrc, controller.ShutdownWithReason); err != nil {
			return err
		}
		defer desktopBridgeServer.Quiesce()
	} else if desktop != nil {
		desktop.onRuntimeProxyUpdate = handleRuntimeProxyUpdate
		desktop.onPrepareShutdown = func(stopManagedServices bool) {
			if stopManagedServices {
				controller.stopManagedServices.Store(true)
			}
		}
		go desktop.readWithShutdown(os.Stdin, controller.ShutdownWithReason)
		go reportDesktopStatus(ctx, desktop.encode, desktopStatusSrc, desktopStatusInterval)
	}
	// Run non-blocking startup disk/DB maintenance AFTER desktopBridgeServer.Start()
	// so heavy pruning or SQLite VACUUM never delays Desktop Bridge socket binding
	// past Desktop's SPAWN_SOCKET_CONNECT_TIMEOUT_MS.
	startupMaintenanceWG.Add(1)
	go func() {
		defer startupMaintenanceWG.Done()
		runDeferredStartupMaintenance(ctx, operationTempBase, runtimeHomeRoot, views)
	}()
	inventory.start(ctx, localDaemon)
	localModels.StartStartupRestore(ctx, localmodels.RestoreOptions{ModelSource: modelSource})
	if localModelsToolHandle.Current() != nil {
		kitUpdater.Start(ctx)
	}
	startPeriodicRuntimeHomePrune(ctx, runtimeHomeRoot, defaultRuntimeHomePruneInterval, slog.Default())
	reconcileFullSubsystems()
	daemonErr := localDaemon.Run(ctx)
	localDaemon.Drain()
	localDaemon.WaitForOperations()
	if controller.stopManagedServices.Load() && controller.services != nil {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 3*time.Second)
		if err := controller.services.StopAll(stopCtx); err != nil {
			slog.Warn("managed_services.shutdown_stop_failed", "error", err)
		}
		stopCancel()
	}
	if controller.stopLocalModels.Load() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), localmodels.DefaultStopAllTimeout)
		stopOpts := localmodels.StopOptions{
			Timeout:        localmodels.DefaultStopAllTimeout,
			StateDirectory: localModelsStateDir,
			Speech:         localSpeech,
			Tts:            localTts,
		}
		var (
			res     localmodels.StopResult
			stopErr error
		)
		if localModels.HasInstalledTool() {
			res, stopErr = localModels.StopAll(stopCtx, stopOpts)
		} else if localModelsStateDir != "" {
			if unlock, lockErr := localmodels.AcquireOfflineLifecycleLock(stopCtx, localModelsStateDir); lockErr != nil {
				stopErr = lockErr
			} else {
				res, stopErr = localmodels.StopAllOffline(stopCtx, nil, environment, stopOpts)
				unlock()
			}
		} else {
			res = localmodels.StopResult{OK: true}
		}
		if stopErr != nil || !res.OK {
			slog.Warn("local_models.shutdown_stop_failed", "error", stopErr, "errors", res.Errors)
		}
		stopCancel()
	}
	cancel()
	stopScan()
	stopFullSubsystems()
	monitorErrMu.Lock()
	monitorErr := lastMonitorErr
	monitorErrMu.Unlock()
	if errors.Is(monitorErr, context.Canceled) {
		monitorErr = nil
	}
	var handoffErr error
	if updates != nil {
		handoffErr = updates.Handoff()
	}
	return errors.Join(daemonErr, monitorErr, handoffErr)
}

type storageManagerBackgroundLifecycle interface {
	StartHistoryReclaimAutoHygiene(ctx context.Context)
	StopHistoryReclaimAutoHygiene()
	StartDropWatcher(ctx context.Context)
	StopDropWatcher()
}

func startDaemonStorageBackgroundTasks(ctx context.Context, storageManager storageManagerBackgroundLifecycle) func() {
	if storageManager == nil {
		return func() {}
	}
	storageManager.StartHistoryReclaimAutoHygiene(ctx)
	storageManager.StartDropWatcher(ctx)
	var stopOnce sync.Once
	return func() {
		stopOnce.Do(func() {
			// Stop in LIFO order before closeControlServer, views.Close, and
			// localModels.Close so any in-flight history reclaim pass drains cleanly.
			defer storageManager.StopHistoryReclaimAutoHygiene()
			storageManager.StopDropWatcher()
		})
	}
}

func runtimeHealthByIdentity(diagnostics []provider.RuntimeDiagnostic) map[healthIdentity]provider.RuntimeHealth {
	result := make(map[healthIdentity]provider.RuntimeHealth)
	for _, diagnostic := range diagnostics {
		if diagnostic.Health != nil {
			result[diagnosticIdentity(diagnostic)] = *diagnostic.Health
		}
	}
	return result
}

func herdrCoreProcessEnv(terminalEnv map[string]string) []string {
	var extra []string
	for _, key := range []string{"HC_SOCKET", "HC_SESSION", "XDG_STATE_HOME", "XDG_CONFIG_HOME"} {
		if value := strings.TrimSpace(terminalEnv[key]); value != "" {
			extra = append(extra, key+"="+value)
		}
	}
	return extra
}

type controlController struct {
	health                          map[healthIdentity]provider.RuntimeHealth
	healthRefresh                   chan struct{}
	manualHealthRefresh             chan struct{}
	onManualRefresh                 func()
	healthUpdated                   func([]provider.RuntimeDiagnostic)
	daemon                          *daemon.Daemon
	assignments                     assignment.Store
	services                        *localprocess.ManagedServiceRegistry
	diagnostics                     []provider.RuntimeDiagnostic
	diagnosticsMu                   sync.RWMutex
	computerID                      string
	launchNonce                     string
	cancel                          context.CancelFunc
	localModels                     *localmodels.Library
	localSpeech                     *localmodels.SpeechLibrary
	localTts                        *localmodels.TtsLibrary
	localModelsStateDir             string
	kitUpdater                      *localmodels.KitUpdater
	stopLocalModels                 atomic.Bool
	stopManagedServices             atomic.Bool
	updateDrainMu                   sync.Mutex
	updateDrainEpoch                uint64
	updateInterruptCancel           context.CancelFunc
	updateInterruptFastShutdownDrop func()
	terminalFastShutdownDrop        func()
	terminalShuttingDown            bool
	// updateInterruptWaitHook is an optional test hook run inside the
	// asynchronous wait path before WaitForUpdateInterrupt completes.
	updateInterruptWaitHook func(ctx context.Context, epoch uint64)
}

func (c *controlController) Status(ctx context.Context) (map[string]any, error) {
	runners, err := c.assignments.List(ctx)
	if err != nil {
		return nil, err
	}
	activeRunners := 0
	for _, runner := range runners {
		if runner.State == "ready" {
			activeRunners++
		}
	}
	result := map[string]any{
		"pid": os.Getpid(), "computer_id": c.computerID, "state": "running", "daemon_version": transport.ReleaseVersion,
		"daemon_mode":             c.daemon.DaemonMode(),
		"standalone_gateway_only": c.daemon.StandaloneGatewayOnly(),
		"gateway_state":           c.daemon.GatewayState(),
		"reconciled":              c.daemon.Reconciled(),
		"draining":                c.daemon.IsDraining(),
		"active_runners":          activeRunners, "active_operations": c.daemon.ActiveOperationCount(),
		"active_model_invokes": c.daemon.ActiveModelInvokeCount(),
	}
	if health := c.healthSnapshot(); len(health) > 0 {
		result["runtime_health"] = health
	}
	if c.launchNonce != "" {
		result["launch_nonce"] = c.launchNonce
	}
	return result, nil
}

func (c *controlController) diagnosticsSnapshot() []provider.RuntimeDiagnostic {
	c.diagnosticsMu.RLock()
	defer c.diagnosticsMu.RUnlock()
	out := append([]provider.RuntimeDiagnostic(nil), c.diagnostics...)
	for index := range out {
		if health, ok := c.health[diagnosticIdentity(out[index])]; ok {
			snapshot := health
			out[index].Health = &snapshot
		}
	}
	return out
}

func (c *controlController) Runtimes(context.Context) (any, error) {
	diagnostics := c.diagnosticsSnapshot()
	for i := range diagnostics {
		if h := diagnostics[i].Health; h != nil {
			projected := c.daemon.ProjectRuntimeHealth(*h)
			diagnostics[i].Health = &projected
		}
	}
	return diagnostics, nil
}

func (c *controlController) RecheckRuntimeHealth(context.Context) (map[string]any, error) {
	c.diagnosticsMu.Lock()
	c.health = nil
	c.diagnosticsMu.Unlock()
	select {
	case c.manualHealthRefresh <- struct{}{}:
	default:
	}
	if c.onManualRefresh != nil {
		c.onManualRefresh()
	}
	return map[string]any{"queued": true, "outbound_messages": false}, nil
}

func (c *controlController) UpdateDiagnostics(diagnostics []provider.RuntimeDiagnostic) {
	c.diagnosticsMu.Lock()
	c.diagnostics = append([]provider.RuntimeDiagnostic(nil), diagnostics...)
	retained := make(map[healthIdentity]provider.RuntimeHealth)
	for _, d := range diagnostics {
		key := diagnosticIdentity(d)
		if d.Health != nil {
			retained[key] = *d.Health
		} else if h, ok := c.health[key]; ok {
			retained[key] = h
		}
	}
	c.health = retained
	c.diagnosticsMu.Unlock()
	c.queueHealth()
}

func (c *controlController) RuntimeStatus(runtimeKind string) string {
	c.diagnosticsMu.RLock()
	defer c.diagnosticsMu.RUnlock()
	for _, diagnostic := range c.diagnostics {
		if diagnostic.Type == runtimeKind {
			return diagnostic.Status
		}
	}
	return ""
}

func (c *controlController) RuntimeExecutable(runtimeKind string) string {
	c.diagnosticsMu.RLock()
	defer c.diagnosticsMu.RUnlock()
	for _, diagnostic := range c.diagnostics {
		if diagnostic.Type == runtimeKind {
			if diagnostic.EntryPath != "" {
				return diagnostic.EntryPath
			}
			return diagnostic.ExecutablePath
		}
	}
	return ""
}

func (c *controlController) Runners(ctx context.Context) (any, error) {
	return c.assignments.List(ctx)
}

func (c *controlController) Runner(ctx context.Context, agentID string) (any, bool, error) {
	records, err := c.assignments.List(ctx)
	if err != nil {
		return nil, false, err
	}
	for _, record := range records {
		if record.AgentID == agentID && record.State != "removed" {
			return record, true, nil
		}
	}
	return nil, false, nil
}

func (c *controlController) StopRunner(ctx context.Context, agentID string) (any, bool, error) {
	value, found, err := c.Runner(ctx, agentID)
	if err != nil || !found {
		return nil, found, err
	}
	if err := c.daemon.StopAgentRunner(ctx, agentID); err != nil {
		return nil, false, err
	}
	record := value.(assignment.Record)
	return pausedRunnerResult(record), true, nil
}

func pausedRunnerResult(record assignment.Record) map[string]any {
	return map[string]any{
		"runner_id": record.RunnerID, "tenant_id": record.TenantID,
		"agent_id": record.AgentID, "state": "paused", "runner_revision": record.RunnerRevision,
	}
}

func (c *controlController) Services(ctx context.Context) (any, error) {
	return c.services.List(ctx)
}

func (c *controlController) StartService(ctx context.Context, input lingercontrol.ServiceStart) (any, bool, error) {
	service, err := c.services.Start(ctx, localprocess.ManagedServiceStart{
		Name: input.Name, Command: input.Command, Args: append([]string(nil), input.Args...), Cwd: input.Cwd,
	})
	return service, service != nil, err
}

func (c *controlController) StopService(ctx context.Context, name string) (any, bool, error) {
	service, err := c.services.Stop(ctx, name)
	return service, service != nil, err
}

// shutdownDrainTimeout bounds how long ShutdownWithReason waits for active
// Operations to stop and have their terminal cancellations acknowledged before
// closing the Runner Gateway stream, staying below the Desktop's 4s stop grace.
const shutdownDrainTimeout = 3200 * time.Millisecond

func (c *controlController) Shutdown() {
	c.ShutdownWithReason("")
}

// StartShutdown synchronously establishes terminal shutdown ownership on the
// calling goroutine: it acquires the terminal fast-shutdown lease, marks
// terminalShuttingDown, advances the monotonic update-drain epoch, cancels any
// in-flight update-interrupt wait, and permanently closes Daemon admission and
// Layer-2 Room prefix warm-up before returning a closure that waits for
// teardown and cancels the Daemon root context.
func (c *controlController) StartShutdown(reason string) func() {
	c.updateDrainMu.Lock()
	c.terminalShuttingDown = true
	c.updateDrainEpoch++
	interruptCancel := c.updateInterruptCancel
	c.updateInterruptCancel = nil
	if c.terminalFastShutdownDrop == nil {
		c.terminalFastShutdownDrop = native.AcquireFastShutdown()
	}
	if c.daemon != nil {
		c.daemon.BeginTerminalDrain(reason)
	}
	c.updateDrainMu.Unlock()

	if interruptCancel != nil {
		interruptCancel()
	}

	return func() {
		drainCtx, drainCancel := context.WithTimeout(context.Background(), shutdownDrainTimeout)
		defer drainCancel()
		if c.daemon != nil {
			c.daemon.WaitForTerminalDrain(drainCtx)
		}
		if c.cancel != nil {
			c.cancel()
		}
	}
}

func (c *controlController) ShutdownWithReason(reason string) {
	wait := c.StartShutdown(reason)
	wait()
}

func (c *controlController) ShutdownWithOptions(opts lingercontrol.ShutdownOptions) {
	if opts.StopLocalModels {
		c.stopLocalModels.Store(true)
	}
	if opts.StopManagedServices {
		c.stopManagedServices.Store(true)
	}
	c.Shutdown()
}

func (c *controlController) ShutdownIfIdle() int {
	return c.daemon.DrainIfIdle()
}

func (c *controlController) BeginUpdateDrain(reason string) bool {
	c.updateDrainMu.Lock()
	defer c.updateDrainMu.Unlock()
	if c.terminalShuttingDown || c.daemon == nil {
		return false
	}
	if !c.daemon.IsDraining() {
		c.updateDrainEpoch++
	}
	return c.daemon.BeginUpdateDrain(reason)
}

func (c *controlController) BeginUpdateDrainSnapshot(reason string) (bool, int, int) {
	c.updateDrainMu.Lock()
	defer c.updateDrainMu.Unlock()
	if c.daemon == nil {
		return false, 0, 0
	}
	if c.terminalShuttingDown {
		return false, c.daemon.ActiveOperationCount(), c.daemon.ActiveModelInvokeCount()
	}
	if !c.daemon.IsDraining() {
		c.updateDrainEpoch++
	}
	snap := c.daemon.BeginUpdateDrainWithSnapshot(reason)
	return snap.Draining, snap.ActiveOperations, snap.ActiveModelInvokes
}

func (c *controlController) EndUpdateDrain() bool {
	c.updateDrainMu.Lock()
	c.updateDrainEpoch++
	interruptCancel := c.updateInterruptCancel
	c.updateInterruptCancel = nil
	releaseUpdateFast := c.updateInterruptFastShutdownDrop
	c.updateInterruptFastShutdownDrop = nil
	var ended bool
	if !c.terminalShuttingDown && c.daemon != nil {
		ended = c.daemon.EndUpdateDrain()
	}
	c.updateDrainMu.Unlock()

	if interruptCancel != nil {
		interruptCancel()
	}
	if releaseUpdateFast != nil {
		releaseUpdateFast()
	}
	return ended
}

// StartUpdateInterrupt synchronously transitions admission state into a
// reversible update-interrupt drain, acquires the scoped update-interrupt
// fast-shutdown lease before canceling in-flight work, and returns an
// epoch-fenced wait closure to run asynchronously. Any subsequent
// EndUpdateDrain or bridge disconnect cancels the wait context, advances the
// epoch, and releases only the update-interrupt fast-shutdown lease without
// disturbing a concurrent terminal shutdown.
func (c *controlController) StartUpdateInterrupt(reason string) func() {
	c.updateDrainMu.Lock()
	if c.terminalShuttingDown || c.daemon == nil {
		c.updateDrainMu.Unlock()
		return nil
	}
	prevCancel := c.updateInterruptCancel
	var acquiredFastShutdown func()
	if c.updateInterruptFastShutdownDrop == nil {
		acquiredFastShutdown = native.AcquireFastShutdown()
	}
	daemonEpoch, ok := c.daemon.BeginUpdateInterrupt(reason)
	if !ok {
		if acquiredFastShutdown != nil {
			acquiredFastShutdown()
		}
		c.updateDrainMu.Unlock()
		return nil
	}
	if acquiredFastShutdown != nil {
		c.updateInterruptFastShutdownDrop = acquiredFastShutdown
	}
	c.updateDrainEpoch++
	ctrlEpoch := c.updateDrainEpoch
	waitCtx, waitCancel := context.WithTimeout(context.Background(), shutdownDrainTimeout)
	c.updateInterruptCancel = waitCancel
	waitHook := c.updateInterruptWaitHook
	c.updateDrainMu.Unlock()

	if prevCancel != nil {
		prevCancel()
	}

	return func() {
		defer func() {
			waitCancel()
			c.updateDrainMu.Lock()
			if c.updateDrainEpoch == ctrlEpoch {
				c.updateInterruptCancel = nil
			}
			c.updateDrainMu.Unlock()
		}()
		if waitHook != nil {
			waitHook(waitCtx, daemonEpoch)
		}
		c.daemon.WaitForUpdateInterrupt(waitCtx, daemonEpoch)
	}
}

func (c *controlController) InterruptForUpdate(reason string) {
	if wait := c.StartUpdateInterrupt(reason); wait != nil {
		wait()
	}
}

func (c *controlController) releaseFastShutdown() {
	c.updateDrainMu.Lock()
	interruptCancel := c.updateInterruptCancel
	c.updateInterruptCancel = nil
	releaseUpdateFast := c.updateInterruptFastShutdownDrop
	c.updateInterruptFastShutdownDrop = nil
	releaseTerminalFast := c.terminalFastShutdownDrop
	c.terminalFastShutdownDrop = nil
	c.updateDrainMu.Unlock()

	if interruptCancel != nil {
		interruptCancel()
	}
	if releaseUpdateFast != nil {
		releaseUpdateFast()
	}
	if releaseTerminalFast != nil {
		releaseTerminalFast()
	}
}

func (c *controlController) SetDraining(_ context.Context, req lingercontrol.DrainRequest) (map[string]any, error) {
	if req.Draining {
		_ = c.BeginUpdateDrain(req.Reason)
	} else {
		_ = c.EndUpdateDrain()
	}
	draining, reason := c.daemon.DrainingState()
	result := map[string]any{
		"draining":             draining,
		"active_operations":    c.daemon.ActiveOperationCount(),
		"active_model_invokes": c.daemon.ActiveModelInvokeCount(),
	}
	if reason != "" {
		result["reason"] = reason
	}
	return result, nil
}

// LocalModelsStateDirectory names the localmodels state directory this
// Daemon owns, for the stateless setup CLI ownership fence.
func (c *controlController) LocalModelsStateDirectory() string {
	return c.localModelsStateDir
}

func (c *controlController) StopLocalModels(ctx context.Context, opts lingercontrol.LocalModelsStopOptions) (any, error) {
	if target := strings.TrimSpace(opts.StateDir); target != "" {
		if c.localModelsStateDir == "" || !sameCleanPath(target, c.localModelsStateDir) || !c.localModels.HasInstalledTool() {
			return nil, lingercontrol.ErrLocalModelsStateMismatch
		}
	} else if !c.localModels.HasInstalledTool() {
		return nil, lingercontrol.ErrLocalModelsStateMismatch
	}
	timeout := localmodels.DefaultStopAllTimeout
	if opts.TimeoutMs > 0 {
		timeout = time.Duration(opts.TimeoutMs) * time.Millisecond
	}
	return c.localModels.StopAll(ctx, localmodels.StopOptions{
		Timeout:         timeout,
		KeepController:  opts.KeepController,
		FoundationsRoot: strings.TrimSpace(opts.FoundationsRoot),
		StateDirectory:  c.localModelsStateDir,
		Speech:          c.localSpeech,
		Tts:             c.localTts,
	})
}

func (c *controlController) LocalModelsKitUpdateStatus(context.Context) (any, error) {
	if c.kitUpdater == nil {
		return localmodels.KitUpdateStatus{State: localmodels.KitUpdateStateDisabled}, nil
	}
	return c.kitUpdater.Status(), nil
}

func (c *controlController) LocalModelsKitUpdateAction(ctx context.Context, req lingercontrol.LocalModelsKitUpdateRequest) (any, error) {
	if c.kitUpdater == nil {
		return nil, lingercontrol.ErrLocalModelsKitUpdateDisabled
	}
	var (
		status localmodels.KitUpdateStatus
		err    error
	)
	switch req.Action {
	case "check":
		status, err = c.kitUpdater.Check(ctx, localmodels.KitCheckOptions{
			Channel:    req.Channel,
			FeedURL:    req.FeedURL,
			ForceRetry: req.ForceRetry,
		})
	case "apply":
		status, err = c.kitUpdater.Apply(ctx, localmodels.KitApplyOptions{
			Channel:    req.Channel,
			FeedURL:    req.FeedURL,
			ForceRetry: req.ForceRetry,
		})
	case "rollback":
		status, err = c.kitUpdater.Rollback(ctx)
	case "dismiss":
		return c.kitUpdater.Dismiss(), nil
	case "set_auto_update":
		if req.AutoUpdateEnabled == nil {
			return nil, errors.New("set_auto_update requires auto_update_enabled")
		}
		status, err = c.kitUpdater.SetAutoUpdateEnabled(*req.AutoUpdateEnabled)
		if errors.Is(err, localmodels.ErrKitAutoUpdateEnvForced) {
			return nil, lingercontrol.ErrLocalModelsKitUpdateDisabled
		}
	default:
		return nil, errors.New("unsupported localmodels kit update action")
	}
	if errors.Is(err, localmodels.ErrKitUpdateInProgress) {
		return nil, lingercontrol.ErrLocalModelsKitUpdateBusy
	}
	if errors.Is(err, localmodels.ErrKitUpdateDisabled) {
		return nil, lingercontrol.ErrLocalModelsKitUpdateDisabled
	}
	// Return the full structured KitUpdateStatus (including rolled_back,
	// incompatible, or failed diagnostics) so callers inspect structured fields.
	return status, nil
}

// Unversioned source-only development runs have no release channel.
func hasKitChannel(computer computerconfig.Config, feedURL string) bool {
	return computer.LocalModels != nil || computer.Desktop != nil || transport.ReleaseVersion != "dev" || feedURL != ""
}

func buildDaemonKitUpdaterOptions(
	computer computerconfig.Config,
	absoluteConfig string,
	toolHandle *localmodels.ToolHandle,
	bundledTool *localmodels.Tool,
	localModelsStateDir string,
	lingerVersion string,
	feedBaseURL string,
	autoUpdateOverride *bool,
	environment map[string]string,
	library *localmodels.Library,
	speech *localmodels.SpeechLibrary,
	tts *localmodels.TtsLibrary,
) localmodels.KitUpdaterOptions {
	// A disabled or missing executable must not discard its installation paths.
	current := toolHandle.Current()
	toolsRoot, baseDir := "", ""
	for _, tool := range []*localmodels.Tool{current, bundledTool, configuredKit(computer)} {
		if tool == nil {
			continue
		}
		if toolsRoot == "" {
			toolsRoot = localmodels.KitToolsRoot(tool)
		}
		if baseDir == "" {
			baseDir = tool.BaseDirectory
		}
	}
	// Desktop re-discovers active.json and model data from its instance home.
	installRoot, modelRoot := computer.StateDirectory, computer.StateDirectory
	if home := localmodels.LingerHomeFromStateDir(localModelsStateDir); home != "" {
		installRoot, modelRoot = home, filepath.Dir(localModelsStateDir)
	}
	if toolsRoot == "" && filepath.IsAbs(installRoot) && hasKitChannel(computer, feedBaseURL) {
		toolsRoot = filepath.Join(installRoot, "tools", "localmodels")
	}
	if baseDir == "" && filepath.IsAbs(modelRoot) {
		baseDir = filepath.Join(modelRoot, "models")
	}
	daemonVersion := ""
	if localmodels.IsValidSemver(transport.ReleaseVersion) {
		daemonVersion = transport.ReleaseVersion
	}
	lingerVersion = strings.TrimSpace(lingerVersion)
	if lingerVersion != "" && !localmodels.IsValidSemver(lingerVersion) {
		lingerVersion = ""
	}
	var updateConfig func(pythonPath, moduleDir string) error
	if absoluteConfig != "" {
		// Kit operations are serialized. Install once and keep the same directories on later swaps.
		firstInstall := computer.LocalModels == nil && current == nil
		updateConfig = func(pythonPath, moduleDir string) error {
			if firstInstall {
				if err := computerconfig.InstallLocalModelsTool(absoluteConfig, &localmodels.Tool{
					Python: pythonPath, ModuleDirectory: moduleDir, StateDirectory: localModelsStateDir, BaseDirectory: baseDir,
				}); err != nil {
					return err
				}
				firstInstall = false
				return nil
			}
			return computerconfig.UpdateLocalModelsTool(absoluteConfig, pythonPath, moduleDir)
		}
	}
	desktopManaged := computer.Desktop != nil
	return localmodels.KitUpdaterOptions{
		ToolHandle:           toolHandle,
		BundledTool:          bundledTool,
		ToolsRoot:            toolsRoot,
		StateDirectory:       localModelsStateDir,
		BaseDirectory:        baseDir,
		ComputerID:           computer.ComputerID,
		LingerVersion:        lingerVersion,
		DaemonVersion:        daemonVersion,
		Environment:          environment,
		Library:              library,
		Speech:               speech,
		Tts:                  tts,
		UpdateComputerConfig: updateConfig,
		FeedBaseURL:          strings.TrimSpace(feedBaseURL),
		UpdateChannel:        computer.LocalModelsUpdateChannel,
		// Desktop owns ongoing updates through the signed app manifest.
		// Explicit setup and recovery can still bootstrap a missing or
		// incompatible Kit through the signed installer.
		DisableAutoCheck:      desktopManaged,
		DisableAutoUpdate:     desktopManaged,
		PrepareInference:      localmodels.PrepareInferenceKit,
		AutoUpdateEnvOverride: autoUpdateOverride,
		Logger:                slog.Default(),
	}
}

func resolveKitFeedURL(environment map[string]string) string {
	return strings.TrimSpace(environment["LINGER_LOCALMODELS_KIT_FEED_URL"])
}

func resolveKitAutoUpdateOverride(environment map[string]string) *bool {
	enabled, forced := localmodels.ParseKitAutoUpdateEnv(environment)
	if !forced {
		if invalidVal := localmodels.UnrecognizedKitAutoUpdateEnv(environment); invalidVal != "" {
			slog.Warn("localmodels.kit_update.invalid_auto_update_env",
				"env", localmodels.KitAutoUpdateEnvVar,
				"value", invalidVal,
			)
		}
		return nil
	}
	return &enabled
}

func resolveLingerAppVersion(environment map[string]string) string {
	lingerVersion := strings.TrimSpace(environment["LINGER_APP_VERSION"])
	if lingerVersion != "" && !localmodels.IsValidSemver(lingerVersion) {
		slog.Warn("localmodels.active_invalid_linger_version", "value", lingerVersion)
		return ""
	}
	return lingerVersion
}

func reconcileStartupLocalModelsConfig(
	absoluteConfig string,
	configuredTool *localmodels.Tool,
	res localmodels.EffectiveKitResolution,
) {
	if res.Tool == nil {
		return
	}
	if res.RetiredStale && configuredTool != nil && absoluteConfig != "" {
		if !sameCleanPath(res.Tool.Python, configuredTool.Python) || !sameCleanPath(res.Tool.ModuleDirectory, configuredTool.ModuleDirectory) {
			if err := computerconfig.UpdateLocalModelsTool(absoluteConfig, res.Tool.Python, res.Tool.ModuleDirectory); err != nil {
				slog.Warn("localmodels.active_retire_config_revert_failed", "error", err)
			}
		}
	}
	if res.Origin == localmodels.KitOriginBundled && res.Err == nil {
		if toolsRoot := localmodels.KitToolsRoot(res.Tool); toolsRoot != "" {
			if existingBundled, existingDir, readErr := localmodels.ReadVerifiedBundledKit(toolsRoot, res.Tool); readErr == nil && existingBundled != nil {
				if _, curDir, ok := localmodels.KitDirFromTool(res.Tool); ok && !sameCleanPath(curDir, existingDir) {
					if err := localmodels.WriteBundledKitRecord(toolsRoot, res.Tool); err != nil {
						slog.Warn("localmodels.bundled_baseline_refresh_failed", "error", err)
					}
				}
			}
		}
	}
}

const (
	runtimeMonitorRefreshInterval       = 15 * time.Second
	runtimeMonitorFullRefreshEveryTicks = 4
	runtimeMonitorReadyRefreshInterval  = 15 * time.Minute
)

// pluginScanWait lets a normal start finish its plugin check before connecting.
const pluginScanWait = 5 * time.Second

// startPluginScan returns when the first plugin check ends or after wait. The
// first check of a large package reads every file, which can take minutes, so a
// slow one continues after the Computer connects. The channel closes at its end.
func startPluginScan(ctx context.Context, manager *plugins.Manager, wait time.Duration) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		manager.StartupSnapshot(ctx)
	}()
	select {
	case <-done:
	case <-time.After(wait):
	}
	return done
}
func signalPluginChange(ch chan<- struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// Discovery owns its own clock. The Runtime monitor only reads the last
// publication, so a slow tool listing cannot delay built-in diagnostics.
func monitorPlugins(ctx context.Context, manager *plugins.Manager, refresh <-chan struct{}, changed chan<- struct{}, allowed func() bool) {
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-refresh:
		case <-tick.C:
		}
		if allowed() && ctx.Err() == nil {
			before := manager.CurrentSnapshot()
			after := manager.MonitorSnapshot(ctx)
			if before.PluginInventory != after.PluginInventory || before.Status != after.Status {
				signalPluginChange(changed)
			}
		}
	}
}

// runtimeRefreshAllowed stops periodic CLI probes once the daemon is parked in
// a terminal Gateway state or intentionally slimmed in gateway-only mode.
func runtimeRefreshAllowed(gatewayState string) bool {
	switch gatewayState {
	case "upgrade-required", "authentication-failed", "identity-conflict", daemon.GatewayStateGatewayOnly:
		return false
	default:
		return true
	}
}

func applyRuntimeDiscovery(
	publishCtx context.Context,
	next provider.DiscoveryResult,
	environment map[string]string,
	localModelsStateDir string,
	providerCatalog *lingercontext.ProviderCatalog,
	controller *controlController,
	inventory *runtimeInventory,
	acpManagers ...*plugins.Manager,
) error {
	next = inventory.preserveInconclusiveIdentities(next)
	previousDiagnostics := inventory.diagnosticsSnapshot()
	trigger := runtimeHealthTrigger(previousDiagnostics, next.Diagnostics)
	if trigger == provider.HealthTriggerAutomatic {
		next.Diagnostics = retainRuntimeHealth(previousDiagnostics, next.Diagnostics)
		if runtimeHealthNeedsRefresh(previousDiagnostics, next.Diagnostics) {
			next.Diagnostics = enrichMissingRuntimeHealth(publishCtx, next.Diagnostics)
		}
	} else {
		next.Diagnostics = provider.EnrichRuntimeDiagnostics(publishCtx, next.Diagnostics, trigger)
	}
	nextProviders, nextRuntimes := providerInstallations(next, environment, localModelsStateDir, acpManagers...)
	inventory.reconcileAntigravityBeforeCatalog(next.Diagnostics)
	providerCatalog.Replace(nextProviders)
	inventory.confirmAntigravityAfterCatalog(next.Diagnostics)
	if controller != nil {
		controller.UpdateDiagnostics(next.Diagnostics)
	}
	previousDiagnostics, published, pubErr := inventory.publishIfChangedWithPrevious(publishCtx, nextRuntimes, next)
	if published && pubErr == nil {
		logChangedRuntimeDiagnostics(previousDiagnostics, next.Diagnostics)
	}
	return pubErr
}

func runtimeHealthTrigger(previous, next []provider.RuntimeDiagnostic) string {
	for _, current := range next {
		for _, old := range previous {
			if old.Type != current.Type {
				continue
			}
			if old.Status == "not_installed" && current.Status != "not_installed" {
				return provider.HealthTriggerInstall
			}
			if old.Version != "" && current.Version != "" && old.Version != current.Version {
				return provider.HealthTriggerUpgrade
			}
		}
	}
	return provider.HealthTriggerAutomatic
}

func runtimeHealthNeedsRefresh(previous, next []provider.RuntimeDiagnostic) bool {
	for _, current := range next {
		for _, old := range previous {
			if old.Type != current.Type {
				continue
			}
			if old.Status != current.Status || old.Version != current.Version || old.Protocol != current.Protocol || old.Preferred != current.Preferred || (len(old.Models) > 0) != (len(current.Models) > 0) {
				return true
			}
		}
	}
	return false
}

func retainRuntimeHealth(previous, next []provider.RuntimeDiagnostic) []provider.RuntimeDiagnostic {
	byIdentity := make(map[healthIdentity]*provider.RuntimeHealth, len(previous))
	for _, diagnostic := range previous {
		if diagnostic.Health == nil {
			continue
		}
		health := *diagnostic.Health
		key := diagnosticIdentity(diagnostic)
		byIdentity[key] = &health
	}
	retained := slices.Clone(next)
	for index := range retained {
		if health, ok := byIdentity[diagnosticIdentity(retained[index])]; ok {
			retained[index].Health = health
		}
	}
	return retained
}

func enrichMissingRuntimeHealth(ctx context.Context, diagnostics []provider.RuntimeDiagnostic) []provider.RuntimeDiagnostic {
	result := slices.Clone(diagnostics)
	for index := range result {
		if result[index].Health != nil {
			continue
		}
		enriched := provider.EnrichRuntimeDiagnostics(ctx, []provider.RuntimeDiagnostic{result[index]}, provider.HealthTriggerAutomatic)
		if len(enriched) == 1 {
			result[index].Health = enriched[0].Health
		}
	}
	return result
}

// runtimeInventory publishes the discovered Runtimes to the Gateway without
// the models their current login refused.
type runtimeInventory struct {
	mu                          sync.Mutex
	daemon                      *daemon.Daemon
	ctx                         context.Context
	computer                    computerconfig.Config
	rejected                    *provider.RejectedModels
	onRejected                  func(runtimeType string)
	runtimes                    []string
	diagnostics                 []provider.RuntimeDiagnostic
	revision                    uint64
	hasPublished                bool
	hasDirtyDaemonInventory     bool
	publishedRuntimes           []string
	publishedGateway            []byte
	publishedDiagnostics        []provider.RuntimeDiagnostic
	publishedAntigravityKeyHash string
	plugins                     *wire.PluginInventory
	publishedPlugins            *wire.PluginInventory
}

func newRuntimeInventory(computer computerconfig.Config, rejected *provider.RejectedModels, runtimes []string, initial provider.DiscoveryResult, revision uint64) (*runtimeInventory, error) {
	diagnostics := initial.Diagnostics
	inventory := &runtimeInventory{
		computer:         computer,
		rejected:         rejected,
		runtimes:         slices.Clone(runtimes),
		diagnostics:      slices.Clone(diagnostics),
		plugins:          initial.PluginInventory,
		publishedPlugins: initial.PluginInventory,
		revision:         revision,
	}
	payload, err := inventory.gatewayPayloadLocked(diagnostics)
	if err != nil {
		return nil, err
	}
	inventory.hasPublished = true
	inventory.publishedRuntimes = slices.Clone(runtimes)
	inventory.publishedGateway = payload
	inventory.publishedDiagnostics = slices.Clone(diagnostics)
	inventory.publishedAntigravityKeyHash = antigravityAccountKeyHashFromDiagnostics(diagnostics)
	return inventory, nil
}

// start binds the running Daemon and makes expired refusals selectable again
// when the login file changes or the time limit passes.
func (i *runtimeInventory) start(ctx context.Context, localDaemon *daemon.Daemon) {
	i.mu.Lock()
	i.ctx, i.daemon = ctx, localDaemon
	i.mu.Unlock()
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if i.rejected.Expire() {
					i.republish()
				}
			}
		}
	}()
}

func (i *runtimeInventory) publishHealth(ctx context.Context, diagnostics []provider.RuntimeDiagnostic) ([]provider.RuntimeDiagnostic, bool, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	merged := slices.Clone(i.diagnostics)
	changed := false
	for _, incoming := range diagnostics {
		if incoming.Health == nil {
			continue
		}
		key := diagnosticIdentity(incoming)
		for index := range merged {
			if diagnosticIdentity(merged[index]) != key {
				continue
			}
			health := *incoming.Health
			if merged[index].Health == nil || *merged[index].Health != health {
				merged[index].Health = &health
				changed = true
			}
			break
		}
	}
	if !changed {
		return nil, false, nil
	}
	previousDiagnostics := slices.Clone(i.publishedDiagnostics)
	i.diagnostics = merged
	if err := i.publishLocked(ctx, !antigravityObservationCached(merged)); err != nil {
		return nil, false, err
	}
	return previousDiagnostics, true, nil
}

func (i *runtimeInventory) diagnosticsSnapshot() []provider.RuntimeDiagnostic {
	i.mu.Lock()
	defer i.mu.Unlock()
	return slices.Clone(i.diagnostics)
}

func (i *runtimeInventory) publishIfChanged(ctx context.Context, runtimes []string, next provider.DiscoveryResult) (bool, error) {
	_, published, err := i.publishIfChangedWithPrevious(ctx, runtimes, next)
	return published, err
}

func (i *runtimeInventory) publishIfChangedWithPrevious(ctx context.Context, runtimes []string, next provider.DiscoveryResult) ([]provider.RuntimeDiagnostic, bool, error) {
	diagnostics := next.Diagnostics
	i.mu.Lock()
	defer i.mu.Unlock()
	nextGateway, err := i.gatewayPayloadLocked(diagnostics)
	if err != nil {
		return nil, false, err
	}
	clonedRuntimes := slices.Clone(runtimes)
	clonedDiagnostics := slices.Clone(diagnostics)
	if !i.hasDirtyDaemonInventory && i.hasPublished && slices.Equal(i.publishedRuntimes, clonedRuntimes) && bytes.Equal(i.publishedGateway, nextGateway) && reflect.DeepEqual(i.publishedPlugins, next.PluginInventory) {
		i.plugins = next.PluginInventory
		i.syncUnchangedGatewayAntigravityIdentityLocked(clonedRuntimes, clonedDiagnostics)
		return nil, false, nil
	}
	previousDiagnostics := slices.Clone(i.publishedDiagnostics)
	i.runtimes, i.diagnostics, i.plugins = clonedRuntimes, clonedDiagnostics, next.PluginInventory
	if err := i.publishLocked(ctx, !antigravityObservationCached(clonedDiagnostics)); err != nil {
		return nil, false, err
	}
	return previousDiagnostics, true, nil
}

func (i *runtimeInventory) visibleDiagnosticsLocked(diagnostics []provider.RuntimeDiagnostic) []provider.RuntimeDiagnostic {
	gateway := provider.GatewayDiagnostics(diagnostics)
	if i.rejected == nil {
		return gateway
	}
	return i.rejected.Filter(gateway)
}

func (i *runtimeInventory) gatewayPayloadLocked(diagnostics []provider.RuntimeDiagnostic) ([]byte, error) {
	return gatewayDiagnosticsPayload(i.visibleDiagnosticsLocked(diagnostics))
}

func gatewayDiagnosticsPayload(visible []provider.RuntimeDiagnostic) ([]byte, error) {
	normalized := make([]provider.RuntimeDiagnostic, len(visible))
	copy(normalized, visible)
	for index := range normalized {
		normalized[index].CheckedAt = time.Time{}
	}
	return provider.DiagnosticsJSON(normalized)
}

func (i *runtimeInventory) publishLocked(ctx context.Context, antigravityFresh bool) error {
	visible := i.visibleDiagnosticsLocked(i.diagnostics)
	gatewayPayload, err := gatewayDiagnosticsPayload(visible)
	if err != nil {
		return err
	}
	nextAntigravityKeyHash := antigravityAccountKeyHashFromDiagnostics(i.diagnostics)
	if i.daemon != nil {
		encoded, err := provider.DiagnosticsJSON(visible)
		if err != nil {
			return err
		}
		i.revision++
		if err := i.daemon.UpdateRuntimeInventoryWithAntigravityObservation(ctx, i.runtimes, encoded, runtimeObservations(i.computer, visible, i.revision), nextAntigravityKeyHash, antigravityFresh, i.plugins); err != nil {
			i.hasDirtyDaemonInventory = true
			return err
		}
	}
	i.hasDirtyDaemonInventory = false
	i.hasPublished = true
	i.publishedRuntimes = slices.Clone(i.runtimes)
	i.publishedGateway = gatewayPayload
	i.publishedDiagnostics = slices.Clone(i.diagnostics)
	i.publishedAntigravityKeyHash = nextAntigravityKeyHash
	i.publishedPlugins = i.plugins
	return nil
}

// runtimeCredentialFiles names the login files that identify each Runtime's
// account. A Claude login kept in the macOS keychain has no file; its
// refusals expire by time only.
func runtimeCredentialFiles(environment map[string]string) map[string]string {
	home := environment["HOME"]
	if home == "" {
		home = environment["USERPROFILE"]
	}
	codexHome := environment["CODEX_HOME"]
	if codexHome == "" && home != "" {
		codexHome = filepath.Join(home, ".codex")
	}
	claudeHome := environment["CLAUDE_CONFIG_DIR"]
	if claudeHome == "" && home != "" {
		claudeHome = filepath.Join(home, ".claude")
	}
	files := map[string]string{}
	if codexHome != "" {
		files["codex"] = filepath.Join(codexHome, "auth.json")
	}
	if claudeHome != "" {
		files["claude"] = filepath.Join(claudeHome, ".credentials.json")
	}
	if antigravityAppData := localworkspace.AntigravityUserAppDataDir(environment); antigravityAppData != "" {
		// The detailed identity fingerprint includes legacy and unified OAuth files.
		// Keep the legacy path here for the metadata fallback used before the custom probe.
		files["antigravity"] = filepath.Join(antigravityAppData, "antigravity-oauth-token")
	}
	return files
}

// A Skill or connector alone must never register a disabled ACP runtime.
func withPluginInventory(result provider.DiscoveryResult, snapshot plugins.Snapshot, acpEnabled bool) provider.DiscoveryResult {
	if acpEnabled && (len(result.Diagnostics) == 0 || snapshot.HasRuntime) {
		result = provider.MergeRuntimeDiagnostics(result.Diagnostics, []provider.RuntimeDiagnostic{snapshot.RuntimeDiagnostic})
	}
	result.PluginInventory = snapshot.PluginInventory
	return result
}

func runtimeObservations(computer computerconfig.Config, diagnostics []provider.RuntimeDiagnostic, revision uint64) []transport.RegistrationObservation {
	helloDiagnostics, _ := provider.StripRuntimeIdentityDiagnostics(diagnostics)
	result := make([]transport.RegistrationObservation, 0, len(computer.Owners)*len(helloDiagnostics))
	for _, owner := range computer.Owners {
		for _, diagnostic := range helloDiagnostics {
			status, capabilities := "unavailable", []string{}
			if diagnostic.Status == "ready" || diagnostic.Status == "authentication_required" {
				status, capabilities = "online", []string{"turn"}
			}
			encoded, _ := json.Marshal(diagnostic)
			result = append(result, transport.RegistrationObservation{
				TenantID: owner.TenantID, OwnerActorID: owner.OwnerActorID,
				ProviderType: diagnostic.Type, Status: status, Revision: revision,
				Capabilities: capabilities, RuntimeDiagnostics: encoded,
			})
		}
	}
	return result
}

func modelRuntimeLookup(providerCatalog *lingercontext.ProviderCatalog) func(context.Context, string) (provider.ModelInvokeRuntime, bool, error) {
	return func(ctx context.Context, runtimeType string) (provider.ModelInvokeRuntime, bool, error) {
		installed, ok, err := providerCatalog.Lookup(ctx, runtimeType)
		var fileAccount string
		if installed.AntigravityLoginSource == localworkspace.AntigravityStorageFileStore {
			fileAccount = installed.AccountKeyHash
		}
		return provider.ModelInvokeRuntime{
			AntigravityFileAccount: fileAccount,
			AntigravityFileRetry:   installed.AntigravityFileRetry,
			AntigravityFileLogin:   installed.AntigravityFileLogin,
			ExecutablePath:         installed.ExecutablePath, Environment: installed.Environment, Version: installed.Version,
			AntigravityFileWrapper: installed.AntigravityLoginSource.UsesFileWrapper(installed.ExecutablePath, installed.ExecutableOverride),
			DefaultModel:           installed.DefaultModel, Models: installed.Models,
		}, ok, err
	}
}

func providerInstallations(discovered provider.DiscoveryResult, environment map[string]string, localModelsStateDir string, acpManagers ...*plugins.Manager) (map[string]lingercontext.ProviderInstallation, []string) {
	var acpManager *plugins.Manager
	if len(acpManagers) > 0 {
		acpManager = acpManagers[0]
	}
	providers := make(map[string]lingercontext.ProviderInstallation, len(discovered.Installations))
	runtimes := make([]string, 0, len(discovered.Installations))
	for runtimeType, diagnostic := range discovered.Installations {
		runtimeEnvironment := maps.Clone(environment)
		if diagnostic.ExecutionPath != "" {
			if runtimeEnvironment == nil {
				runtimeEnvironment = make(map[string]string)
			}
			runtimeEnvironment["PATH"] = diagnostic.ExecutionPath
		}
		contextWindows := piContextWindows(diagnostic)
		defaultModel := ""
		for _, model := range diagnostic.Models {
			if model.IsDefault {
				defaultModel = model.ID
				break
			}
		}
		gateway := localmodels.GatewayRuntime(environment, localModelsStateDir, runtimeType)
		installation := lingercontext.ProviderInstallation{
			Type: runtimeType, ExecutablePath: diagnostic.ExecutablePath, EntryPath: diagnostic.EntryPath,
			AccountEmail: diagnostic.AccountEmail, AccountKeyHash: diagnostic.AccountKeyHash, AccountIdentityKnown: diagnostic.AccountIdentityKnown,
			AntigravityLoginSource: diagnostic.AntigravityLoginSource,
			AntigravityFileRetry:   diagnostic.AntigravityFileRetry,
			AntigravityFileLogin:   diagnostic.AntigravityFileLogin,
			ExecutableOverride:     diagnostic.ExecutableOverride, ExecutableOverrideSource: diagnostic.ExecutableOverrideSource,
			Environment: runtimeEnvironment, Version: diagnostic.Version, ContextWindows: contextWindows,
			DefaultModel: defaultModel, Models: slices.Clone(diagnostic.Models), ModelGateway: gateway,
			APILink: gateway || slices.ContainsFunc(diagnostic.Models, provider.RuntimeModel.OnAPILink),
		}
		if acpManager != nil {
			installation.PluginSkills = acpManager.ActiveSkills
		}
		if runtimeType == "acp" && acpManager != nil {
			installation.ResolveModelHarness = func(model string) (lingercontext.HarnessExecution, bool) {
				execSpec, ok := acpManager.ResolveModelExecution(model, runtimeEnvironment)
				if !ok {
					return lingercontext.HarnessExecution{}, false
				}
				return lingercontext.HarnessExecution{
					CheckPluginGrant: execSpec.CheckPluginGrant,
					PluginID:         execSpec.PluginID,
					PluginName:       execSpec.PluginName,
					ExecutablePath:   execSpec.ExecutablePath,
					EntryPath:        execSpec.EntryPath,
					LaunchArgs:       execSpec.LaunchArgs,
					Environment:      execSpec.Environment,
					RawModel:         execSpec.RawModel,
				}, true
			}
		}
		providers[runtimeType] = installation
		runtimes = append(runtimes, runtimeType)
	}
	sort.Strings(runtimes)
	return providers, runtimes
}

func piContextWindows(diagnostic provider.RuntimeDiagnostic) map[string]int {
	contextWindows := make(map[string]int, len(diagnostic.Models))
	for _, model := range diagnostic.Models {
		if model.ContextWindow > 0 {
			contextWindows[model.ID] = model.ContextWindow
		}
	}
	return contextWindows
}

func piDiscoveredContextWindows(discovered provider.DiscoveryResult) map[string]int {
	piDiagnostic, ok := discovered.Installations["pi"]
	if !ok {
		return nil
	}
	return piContextWindows(piDiagnostic)
}

func syncManagedPiCompactionThresholds(environment map[string]string, contextWindows map[string]int, roots []string, withPiSettingsSync func(func())) {
	if len(contextWindows) == 0 {
		return
	}
	sourceEnv, err := localworkspace.PiSourceEnvironment(environment)
	if err != nil {
		return
	}
	agentDir := sourceEnv["PI_CODING_AGENT_DIR"]
	if agentDir == "" {
		return
	}
	sync := func() {
		if err := native.SyncPiCompactionModelOverrides(agentDir, contextWindows, roots...); err != nil && !errors.Is(err, native.ErrUnmanagedPiAgentDir) {
			slog.Warn("pi.compaction_settings_sync_failed", "error", err)
		}
	}
	if withPiSettingsSync != nil {
		withPiSettingsSync(sync)
		return
	}
	sync()
}

func hostEnvironmentGuide(goos string) string {
	if goos == "windows" {
		return lingercontext.WindowsHostEnvironmentGuide
	}
	return ""
}

func installedTeamHubCLIBin() string {
	executable, err := os.Executable()
	if err != nil {
		return ""
	}
	return installedTeamHubCLIBinAt(executable)
}

func installedTeamHubCLIBinAt(executable string) string {
	directory := filepath.Clean(filepath.Join(filepath.Dir(executable), "..", "cli"))
	entry := "teamhub"
	if runtime.GOOS == "windows" {
		entry += ".exe"
	}
	info, err := os.Stat(filepath.Join(directory, entry))
	if err != nil || !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0) {
		return ""
	}
	return directory
}

func daemonDiscoveryPaths(configured map[string]string, stateDir string, toolInstallation *localtools.Installation) (configuredPaths, managedPaths, bundledPaths map[string]string) {
	var bundledPiVersion, bundledPiEntry string
	if toolInstallation != nil {
		bundledPiVersion = toolInstallation.PiVersion
		bundledPiEntry = toolInstallation.PiEntry
	}
	layers := provider.ResolveRuntimePaths(configured, localmodels.SavedRuntimePaths(stateDir), stateDir, bundledPiVersion, bundledPiEntry)
	return layers.Configured, layers.Managed, bundledRuntimePaths(toolInstallation)
}

// startupDiscoverySplit splits startup Runtime discovery into an immediate
// phase for the preferred Runtime and an asynchronous backfill phase for the
// remaining enabled Runtimes when more than one Runtime is in scope.
func startupDiscoverySplit(preferred string, enabled []string) (initial []string, backfill []string) {
	full := enabled
	if len(full) == 0 {
		full = provider.AllRuntimeTypes()
	}
	if preferred == "" || len(full) <= 1 || !slices.Contains(full, preferred) {
		return enabled, nil
	}
	backfill = make([]string, 0, len(full)-1)
	for _, runtimeType := range provider.AllRuntimeTypes() {
		if runtimeType != preferred && slices.Contains(full, runtimeType) {
			backfill = append(backfill, runtimeType)
		}
	}
	return []string{preferred}, backfill
}

func bundledRuntimePaths(installation *localtools.Installation) map[string]string {
	if installation == nil || installation.PiEntry == "" {
		return nil
	}
	return map[string]string{"pi": installation.PiEntry}
}

func withBundledPowerShellPath(env map[string]string, powerShellPath, goos string) map[string]string {
	return withBundledWindowsRuntimeDir(env, powerShellPath, goos)
}

func hasEnvKeyFold(env map[string]string, name string) bool {
	for key := range env {
		if strings.EqualFold(key, name) {
			return true
		}
	}
	return false
}

func setEnvDefaultFold(env map[string]string, name, value string) {
	if hasEnvKeyFold(env, name) {
		return
	}
	env[name] = value
}

func setEnvFold(env map[string]string, name, value string) {
	for key := range env {
		if strings.EqualFold(key, name) {
			delete(env, key)
		}
	}
	env[name] = value
}

func withWindowsAgentDefaults(env map[string]string, goos string) map[string]string {
	if goos != "windows" {
		return env
	}
	cloned := maps.Clone(env)
	if cloned == nil {
		cloned = make(map[string]string, len(localworkspace.WindowsAgentDefaultEnv))
	}
	for _, entry := range localworkspace.WindowsAgentDefaultEnv {
		setEnvDefaultFold(cloned, entry.Key, entry.Value)
	}
	return cloned
}

func withBundledGitBashPath(env map[string]string, gitBashPath, goos string) map[string]string {
	trimmedPath := strings.TrimSpace(gitBashPath)
	if goos != "windows" || trimmedPath == "" {
		return env
	}
	updated := withBundledWindowsRuntimeDir(env, trimmedPath, goos)
	setEnvFold(updated, "MSYS_NO_PATHCONV", "1")
	setEnvFold(updated, "MSYS2_ARG_CONV_EXCL", "*")
	setEnvDefaultFold(updated, "CLAUDE_CODE_GIT_BASH_PATH", trimmedPath)
	return updated
}

func withBundledWindowsRuntimeDir(env map[string]string, executablePath, goos string) map[string]string {
	if goos != "windows" || strings.TrimSpace(executablePath) == "" {
		return env
	}
	cloned := maps.Clone(env)
	if cloned == nil {
		cloned = make(map[string]string, 1)
	}
	var existing string
	if value, ok := cloned["PATH"]; ok {
		existing = value
		delete(cloned, "PATH")
	}
	var variantKeys []string
	for key := range cloned {
		if strings.EqualFold(key, "PATH") {
			variantKeys = append(variantKeys, key)
		}
	}
	sort.Strings(variantKeys)
	for _, key := range variantKeys {
		existing = provider.AppendWindowsSearchPath(existing, cloned[key])
		delete(cloned, key)
	}
	cloned["PATH"] = provider.AppendWindowsSearchPath(existing, filepath.Dir(executablePath))
	return cloned
}

// Each discovery or source refresh gets its own map. The shared host
// environment also starts detached jobs that can outlive Desktop's relay.
func agentRuntimeEnvironment(base map[string]string, stateDir string) map[string]string {
	env := localmodels.OverlayEnvironment(base, stateDir)
	probeCtx := context.Background()
	computerconfig.StripDeadLoopbackProxyFromEnv(probeCtx, env)
	// Some clients prefer lowercase variables even when their value is empty.
	for name, proxy := range computerconfig.ResolveHealthyRuntimeProxyEnvironment(probeCtx) {
		setEnvFold(env, name, proxy)
	}
	return env
}

func runDeferredStartupMaintenance(ctx context.Context, operationTempBase, runtimeHomeRoot string, views *lingercontext.ViewStore) {
	if ctx.Err() != nil {
		return
	}
	if removed, bytesFreed, err := localworkspace.PruneOperationTempsContext(ctx, operationTempBase, slog.Default()); err != nil {
		if !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
			slog.Warn("operation_temps.startup_prune_failed", "base", operationTempBase, "error", err)
		}
	} else if removed > 0 {
		slog.Info("pruned abandoned Operation temp directories", "removed", removed, "bytes_freed", bytesFreed)
	}
	if ctx.Err() != nil {
		return
	}
	if _, err := localworkspace.PruneRuntimeHomesContext(ctx, runtimeHomeRoot, localworkspace.DefaultRuntimeHomePruneOptions(), slog.Default()); err != nil {
		if !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
			slog.Warn("runtime_homes.startup_prune_failed", "root", runtimeHomeRoot, "error", err)
		}
	}
	if ctx.Err() != nil {
		return
	}
	views.RunStartupMaintenance(ctx)
}

func applyStartupAntigravityLKGCache(discovered provider.DiscoveryResult, env map[string]string, cache *provider.AntigravityLKGCache) provider.DiscoveryResult {
	if cache == nil {
		return discovered
	}
	idx := slices.IndexFunc(discovered.Diagnostics, func(d provider.RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	})
	if idx < 0 {
		return discovered
	}
	updated, applied := cache.ReconcileAntigravityDiagnostic(discovered.Diagnostics[idx], env, "")
	if !applied {
		return discovered
	}
	diagnostics := slices.Clone(discovered.Diagnostics)
	diagnostics[idx] = updated
	return provider.DiscoveryResult{
		Diagnostics:   diagnostics,
		Installations: provider.InstallationsFromDiagnostics(diagnostics),
	}
}

func runtimeProviderEnvironment(source map[string]string, gatewayToken, codexAuthFile string) map[string]string {
	result := computerconfig.RuntimeEnvironment(source, gatewayToken)
	if codexAuthFile != "" {
		result["CODEX_HOME"] = filepath.Dir(codexAuthFile)
	}
	return result
}

// Only the local CLI supplies this command. Keep it out of Runtime
// environment and wire payloads; expose the bound argv as developer guidance.
// The command is always [CLI, --config, <config>]. A Daemon started by a
// self-update handoff from a release whose CLI this bundle no longer ships
// gets a command naming a missing program; it binds its own bundle's CLI
// instead, so Agents never receive a command that cannot run.
func boundServiceCommand(encoded, configPath, executable string) ([]string, error) {
	if encoded == "" {
		return nil, nil
	}
	var command []string
	if len(encoded) > 32768 || json.Unmarshal([]byte(encoded), &command) != nil || len(command) < 3 {
		return nil, errors.New("invalid bound Computer service command")
	}
	absoluteConfig, err := filepath.Abs(configPath)
	if err != nil {
		return nil, err
	}
	if !filepath.IsAbs(command[0]) || command[len(command)-2] != "--config" || command[len(command)-1] != absoluteConfig {
		return nil, errors.New("Computer service command does not target this configuration")
	}
	for _, arg := range command {
		if strings.ContainsRune(arg, '\x00') {
			return nil, errors.New("invalid Computer service argument")
		}
	}
	if len(command) == 3 && regularFile(command[0]) {
		return command, nil
	}
	bundled := filepath.Join(filepath.Dir(executable), "..", "cli", "linger-computer")
	if runtime.GOOS == "windows" {
		bundled += ".exe"
	}
	if !regularFile(bundled) {
		return nil, errors.New("Computer service command names a missing program")
	}
	return []string{filepath.Clean(bundled), "--config", absoluteConfig}, nil
}

func regularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func runtimeDiagnosticLogAttrs(diagnostic provider.RuntimeDiagnostic) []any {
	attributes := appendRuntimeIdentityLogAttrs([]any{"type", diagnostic.Type, "status", diagnostic.Status, "version", diagnostic.Version,
		"executable", diagnostic.ExecutablePath, "models", len(diagnostic.Models)}, diagnostic)
	if diagnostic.Error != nil {
		attributes = append(attributes, "code", diagnostic.Error.Code, "error", redact.Text(diagnostic.Error.Message))
	}
	return attributes
}

func runtimeDiagnosticSignature(diagnostic provider.RuntimeDiagnostic) string {
	normalized := diagnostic
	normalized.CheckedAt = time.Time{}
	normalized.ExecutionPath = ""
	normalized.EntryPath = ""
	payload, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{normalized})
	if err != nil {
		return ""
	}
	// provider.RuntimeDiagnostic.ExecutablePath carries json:"-" so wire JSON
	// never leaks local binary paths, while local daemon diagnostics log it.
	// Fold ExecutablePath into the local dedup signature without changing wire JSON.
	signature, err := json.Marshal(struct {
		Diagnostic     json.RawMessage `json:"diagnostic"`
		ExecutablePath string          `json:"executable_path"`
	}{
		Diagnostic:     payload,
		ExecutablePath: diagnostic.ExecutablePath,
	})
	if err != nil {
		return ""
	}
	return string(signature)
}

// logRuntimeDiagnostics records which Runtime executables were found, so a
// Computer whose Agents cannot run shows the reason in its daemon log.
func logRuntimeDiagnostics(diagnostics []provider.RuntimeDiagnostic) {
	for _, diagnostic := range diagnostics {
		slog.Info("runtime.diagnostic", runtimeDiagnosticLogAttrs(diagnostic)...)
	}
}

// logChangedRuntimeDiagnostics logs changed Runtimes at INFO and unchanged
// sibling Runtimes at DEBUG so one flapping Runtime does not spam unchanged ones.
func logChangedRuntimeDiagnostics(previous, current []provider.RuntimeDiagnostic) {
	prevByType := make(map[string]string, len(previous))
	for _, diagnostic := range previous {
		prevByType[diagnostic.Type] = runtimeDiagnosticSignature(diagnostic)
	}
	for _, diagnostic := range current {
		sig := runtimeDiagnosticSignature(diagnostic)
		attrs := runtimeDiagnosticLogAttrs(diagnostic)
		if prevSig, ok := prevByType[diagnostic.Type]; ok && prevSig != "" && prevSig == sig {
			slog.Debug("runtime.diagnostic", attrs...)
			continue
		}
		slog.Info("runtime.diagnostic", attrs...)
	}
}

const subscriptionVerifyTimeout = 20 * time.Second

func defaultSubscriptionRuntimeFrom(preferred string, diagnostics []provider.RuntimeDiagnostic) string {
	if localmodels.IsSupportedSubscriptionRuntime(preferred) {
		for _, diagnostic := range diagnostics {
			if diagnostic.Type == preferred && diagnostic.Status == "ready" {
				return preferred
			}
		}
	}
	for _, candidate := range localmodels.SupportedSubscriptionRuntimes {
		for _, diagnostic := range diagnostics {
			if diagnostic.Type == candidate && diagnostic.Status == "ready" {
				return candidate
			}
		}
	}
	if localmodels.IsSupportedSubscriptionRuntime(preferred) {
		return preferred
	}
	return "claude"
}

func checkSubscriptionRuntimeDiagnostic(runtimeName string, diagnostics []provider.RuntimeDiagnostic) error {
	for _, diagnostic := range diagnostics {
		if diagnostic.Type != runtimeName {
			continue
		}
		if diagnostic.Status == "ready" {
			return nil
		}
		var message string
		switch diagnostic.Status {
		case "authentication_required":
			message = "The selected AI runtime requires sign-in on this Computer."
		case "not_installed":
			message = "The selected AI runtime is not installed on this Computer."
		case "incompatible":
			message = "The selected AI runtime needs an update on this Computer."
		default:
			message = "The selected AI runtime is not ready on this Computer."
		}
		return &localmodels.ModelSourceError{
			Code:      "RUNTIME_NOT_ENABLED",
			Message:   message,
			Retryable: false,
		}
	}
	return &localmodels.ModelSourceError{
		Code:      "RUNTIME_NOT_ENABLED",
		Message:   "The selected AI runtime is not enabled on this Computer.",
		Retryable: false,
	}
}

// runtimeModelCatalogs keys each Runtime's discovered models by its type, so a
// model-source switch can pick the model its Agents run next.
func runtimeModelCatalogs(diagnostics []provider.RuntimeDiagnostic) map[string][]localmodels.RuntimeModelOption {
	catalogs := make(map[string][]localmodels.RuntimeModelOption, len(diagnostics))
	for _, diagnostic := range diagnostics {
		models := make([]localmodels.RuntimeModelOption, 0, len(diagnostic.Models))
		for _, model := range diagnostic.Models {
			models = append(models, localmodels.RuntimeModelOption{
				ID: model.ID, AllowedReasoningEffort: model.AllowedReasoningEffort,
				DefaultReasoningEffort: model.DefaultReasoningEffort, IsDefault: model.IsDefault,
			})
		}
		catalogs[diagnostic.Type] = models
	}
	return catalogs
}

// shapeDiscoveredResult applies the persisted BYOK catalog overlay and local
// Pi catalog entries without mutating the input, and rebuilds Installations so
// provider lookup sees the same shaped catalog.
func shapeDiscoveredResult(result provider.DiscoveryResult, localModelsStateDir string, piCatalog *localmodels.PiCatalog, snapshot *wire.LocalModelsSnapshot) provider.DiscoveryResult {
	return shapeDiscoveredResultWithEnv(result, localModelsStateDir, nil, nil, piCatalog, snapshot)
}

func shapeDiscoveredResultWithEnv(
	result provider.DiscoveryResult,
	localModelsStateDir string,
	baseEnvironment map[string]string,
	effectiveEnvironment map[string]string,
	piCatalog *localmodels.PiCatalog,
	snapshot *wire.LocalModelsSnapshot,
) provider.DiscoveryResult {
	source := localmodels.ReadOverlay(localModelsStateDir)
	managedProbe := localmodels.GatewayRuntime(effectiveEnvironment, localModelsStateDir, "pi")
	diagnostics := piCatalog.MergeWithContext(result.Diagnostics, source, localmodels.EndpointCapabilities(localModelsStateDir), snapshot, localModelsStateDir, baseEnvironment, managedProbe)
	return provider.DiscoveryResult{
		Diagnostics:   diagnostics,
		Installations: provider.InstallationsFromDiagnostics(diagnostics),
	}
}

func baseNonManagedPiDir(baseEnvironment map[string]string, localModelsStateDir string) string {
	for key, value := range baseEnvironment {
		if !strings.EqualFold(key, "PI_CODING_AGENT_DIR") {
			continue
		}
		trimmed := strings.TrimSpace(value)
		if trimmed != "" && filepath.IsAbs(trimmed) && !localmodels.IsManagedPiDir(localModelsStateDir, trimmed) {
			return filepath.Clean(trimmed)
		}
		return ""
	}
	return ""
}

// reconcilePiProviderAfterUnload updates Pi's cached ProviderInstallation
// immediately when a local model unloads so Operations admitted before the
// asynchronous Runtime discovery completes no longer carry an unloaded
// DefaultModel while keeping PI_CODING_AGENT_DIR pinned to managed pi-home.
func reconcilePiProviderAfterUnload(providerCatalog *lingercontext.ProviderCatalog, environment map[string]string, localModelsStateDir, modelID string) {
	if providerCatalog == nil {
		return
	}
	gateway := localmodels.GatewayRuntime(environment, localModelsStateDir, "pi")
	nextPiDir := strings.TrimSpace(environment["PI_CODING_AGENT_DIR"])
	if nextPiDir == "" {
		nextPiDir = localmodels.ManagedPiDir(localModelsStateDir)
	}
	providerCatalog.Update("pi", func(install *lingercontext.ProviderInstallation) {
		if install.Environment == nil {
			install.Environment = make(map[string]string)
		}
		if nextPiDir != "" {
			setEnvFold(install.Environment, "PI_CODING_AGENT_DIR", nextPiDir)
		}
		install.ModelGateway = gateway
		if localmodels.IsLocalRuntimeModel(install.DefaultModel) &&
			(!gateway || !localmodels.ManagedPiHasModel(localModelsStateDir, install.DefaultModel)) {
			install.DefaultModel = ""
			for _, model := range install.Models {
				if model.IsDefault && !localmodels.IsLocalRuntimeModel(model.ID) &&
					(localmodels.IsByokRuntimeModel(model.ID) || localmodels.IsExternalGatewayRuntimeModel(model.ID)) {
					install.DefaultModel = model.ID
					break
				}
			}
		}
		install.APILink = gateway || slices.ContainsFunc(install.Models, provider.RuntimeModel.OnAPILink)
	})
	slog.Info("local_models.pi_route_reconciled", "model", modelID, "model_gateway", gateway, "managed_pi_dir", localmodels.IsManagedPiDir(localModelsStateDir, nextPiDir))
}

// resolveLocalModelsStateDir picks the shared state directory for model-source
// files (model-source.json, byok.json, pi-home). When the localmodels kit is
// absent (pure-BYOK installs), LINGER_LOCALMODELS_STATE keeps the Daemon on the
// same directory as the installer instead of splitting into <state>/model-source.
func resolveLocalModelsStateDir(computer computerconfig.Config, environment map[string]string) string {
	if computer.LocalModels != nil && computer.LocalModels.StateDirectory != "" {
		return computer.LocalModels.StateDirectory
	}
	if envState := strings.TrimSpace(environment["LINGER_LOCALMODELS_STATE"]); filepath.IsAbs(envState) {
		return filepath.Clean(envState)
	}
	return filepath.Join(computer.StateDirectory, "model-source")
}

// prefixWarmupPiInstallation returns Pi's installation for managed KV prefix
// warm-up with PI_CODING_AGENT_DIR pointed at Linger's managed pi-home profile.
// Local models live in pi-home/.pi/agent/models.json even when the user's active
// model source is subscription or before runtimeChanged refreshes providerCatalog.
func prefixWarmupPiInstallation(providerCatalog *lingercontext.ProviderCatalog, localModelsStateDir string) (lingercontext.ProviderInstallation, bool) {
	if providerCatalog == nil {
		return lingercontext.ProviderInstallation{}, false
	}
	install, ok, lookupErr := providerCatalog.Lookup(context.Background(), "pi")
	if lookupErr != nil || !ok || install.ExecutablePath == "" {
		return lingercontext.ProviderInstallation{}, false
	}
	if piDir := localmodels.ManagedPiDir(localModelsStateDir); piDir != "" {
		env := maps.Clone(install.Environment)
		if env == nil {
			env = make(map[string]string, 1)
		}
		env["PI_CODING_AGENT_DIR"] = piDir
		install.Environment = env
	}
	return install, true
}

// resolveStartupLocalModelsTool reconciles the configured/bundled localmodels
// tool against any verified <toolsRoot>/active.json kit. Dev checkouts
// (LINGER_LOCALMODELS_DEV_*) and non-content-addressed paths stay pinned to the
// configured tool; verified active kits supersede older bundled baselines and
// stale/incompatible active records are retired when retireStale is true.
func resolveStartupLocalModelsTool(
	cfgTool *localmodels.Tool,
	environment map[string]string,
	retireStale bool,
) (*localmodels.ToolHandle, localmodels.EffectiveKitResolution) {
	return resolveStartupLocalModelsToolWithKeys(cfgTool, environment, retireStale, nil)
}

func logSelectedLocalModelsKit(resolution localmodels.EffectiveKitResolution) {
	var version, kitDir string
	switch {
	case resolution.Origin == localmodels.KitOriginActive && resolution.Active != nil:
		version = resolution.Active.Manifest.Version
		kitDir = resolution.Active.KitDir
	case resolution.Tool != nil:
		version = resolution.Tool.VersionFromDisk()
		if _, dir, ok := localmodels.KitDirFromTool(resolution.Tool); ok {
			kitDir = dir
		} else {
			kitDir = strings.TrimSpace(resolution.Tool.ModuleDirectory)
		}
	}
	slog.Info("localmodels.kit_selected",
		"origin", string(resolution.Origin),
		"version", version,
		"reason", resolution.Reason,
		"kit_dir", kitDir,
	)
}

func resolveStartupLocalModelsToolWithKeys(
	cfgTool *localmodels.Tool,
	environment map[string]string,
	retireStale bool,
	publicKeys map[string]ed25519.PublicKey,
) (*localmodels.ToolHandle, localmodels.EffectiveKitResolution) {
	return resolveStartupLocalModelsToolWithChannel(cfgTool, "", environment, retireStale, publicKeys)
}

func resolveStartupLocalModelsToolWithChannel(
	cfgTool *localmodels.Tool,
	configuredChannel string,
	environment map[string]string,
	retireStale bool,
	publicKeys map[string]ed25519.PublicKey,
) (*localmodels.ToolHandle, localmodels.EffectiveKitResolution) {
	if cfgTool == nil {
		res := localmodels.EffectiveKitResolution{
			Origin: localmodels.KitOriginBundled,
			Reason: "tool_unconfigured",
		}
		logSelectedLocalModelsKit(res)
		return localmodels.NewToolHandle(nil), res
	}
	if localmodels.IsDevLocalModelsEnvironment(environment) {
		res := localmodels.EffectiveKitResolution{
			Tool:   cfgTool,
			Origin: localmodels.KitOriginDev,
			Reason: "dev_override",
		}
		logSelectedLocalModelsKit(res)
		return localmodels.NewToolHandleWithOrigin(cfgTool, localmodels.KitOriginDev), res
	}
	toolsRoot := localmodels.KitToolsRoot(cfgTool)
	if toolsRoot == "" {
		res := localmodels.EffectiveKitResolution{
			Tool:   cfgTool,
			Origin: localmodels.KitOriginBundled,
			Reason: "non_hashed_tool_dir",
		}
		logSelectedLocalModelsKit(res)
		return localmodels.NewToolHandleWithOrigin(cfgTool, localmodels.KitOriginBundled), res
	}
	daemonVersion := ""
	if localmodels.IsValidSemver(transport.ReleaseVersion) {
		daemonVersion = transport.ReleaseVersion
	}
	lingerVersion := resolveLingerAppVersion(environment)
	updateChannel := localmodels.ResolveConfiguredKitChannel(configuredChannel, environment)
	resolution := localmodels.ResolveEffectiveKit(toolsRoot, cfgTool, localmodels.ResolveEffectiveKitOptions{
		VerifyKitManifestOptions: localmodels.VerifyKitManifestOptions{
			PublicKeys:    publicKeys,
			LingerVersion: lingerVersion,
			DaemonVersion: daemonVersion,
		},
		UpdateChannel: updateChannel,
		RetireStale:   retireStale,
	})
	switch {
	case resolution.Origin == localmodels.KitOriginActive && resolution.Active != nil:
		slog.Info("localmodels.active_kit_selected",
			"version", resolution.Active.Manifest.Version,
			"channel", resolution.Active.Manifest.Channel,
			"sequence", resolution.Active.Manifest.Sequence,
			"source", resolution.Active.Record.EffectiveSource(),
			"kit_dir", resolution.Active.KitDir,
		)
	case resolution.RetiredStale:
		slog.Info("localmodels.active_kit_retired", "reason", resolution.Reason, "error", resolution.Err)
	case resolution.Err != nil:
		slog.Warn("localmodels.active_kit_ignored", "reason", resolution.Reason, "error", resolution.Err)
	}
	logSelectedLocalModelsKit(resolution)
	return localmodels.NewToolHandleWithOrigin(resolution.Tool, resolution.Origin), resolution
}
