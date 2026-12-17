// Package serviceinstall manages user-level OS service supervision for the
// Linger Computer Daemon across macOS LaunchAgents, Linux systemd user units,
// and Windows Task Scheduler manifests.
package serviceinstall

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// PlatformDarwin identifies macOS LaunchAgent supervision.
	PlatformDarwin = "darwin"
	// PlatformLinux identifies Linux systemd user service supervision.
	PlatformLinux = "linux"
	// PlatformWindows identifies Windows Task Scheduler manifest support.
	PlatformWindows = "windows"

	// DefaultDarwinLabel is the default LaunchAgent label on macOS.
	DefaultDarwinLabel = "com.lingerx.computer-daemon"
	// DefaultLinuxLabel is the default systemd user service name on Linux.
	DefaultLinuxLabel = "linger-computer"
	// DefaultWindowsLabel is the default scheduled task name on Windows.
	DefaultWindowsLabel = "LingerComputerDaemon"

	// DefaultThrottleInterval is the restart backoff delay in seconds.
	DefaultThrottleInterval = 5
	// DefaultStartLimitBurst is the maximum restart attempts within the burst window.
	DefaultStartLimitBurst = 5
	// DefaultStartLimitIntervalSec is the restart burst window in seconds.
	DefaultStartLimitIntervalSec = 60
)

var (
	// ErrInvalidLabel reports a malformed or unsafe service label.
	ErrInvalidLabel = errors.New("invalid service label")
	// ErrInvalidPath reports a relative, empty, or unsafe filesystem path.
	ErrInvalidPath = errors.New("invalid service path")
	// ErrAlreadyInstalled reports that a service definition already exists and --force was not set.
	ErrAlreadyInstalled = errors.New("service is already installed")
	// ErrNotInstalled reports that no service definition exists for the target label.
	ErrNotInstalled = errors.New("service is not installed")
	// ErrUnsupportedPlatform reports that live OS supervision is not supported on the target platform.
	ErrUnsupportedPlatform = errors.New("automatic service supervision is not supported on this platform")
)

// CommandResult captures stdout, stderr, and exit status from an OS supervisor command.
type CommandResult struct {
	Stdout   string
	Stderr   string
	ExitCode int
}

// Runner executes OS service management commands such as launchctl, systemctl,
// and loginctl. Tests inject a fake Runner so unit tests never interact with
// host supervision daemons.
type Runner interface {
	Run(ctx context.Context, name string, args ...string) (CommandResult, error)
}

// ExecRunner executes commands against the local operating system via os/exec.
type ExecRunner struct{}

// Run executes name with args under ctx and captures stdout, stderr, and exit code.
func (ExecRunner) Run(ctx context.Context, name string, args ...string) (CommandResult, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	process.HideWindow(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	result := CommandResult{
		Stdout: stdout.String(),
		Stderr: stderr.String(),
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			result.ExitCode = exitErr.ExitCode()
		} else {
			result.ExitCode = -1
		}
		return result, err
	}
	return result, nil
}

// Options configures install, uninstall, status, restart, and render operations.
type Options struct {
	// Platform overrides the target OS ("darwin", "linux", "windows").
	// When empty, it defaults to the current host platform.
	Platform string
	// Label overrides the OS service identifier. It is strictly validated.
	Label string
	// HomeDir is the user's home directory used to locate LaunchAgents or systemd user dirs.
	HomeDir string
	// BinaryPath is the absolute path to the linger-computer-daemon executable.
	BinaryPath string
	// ConfigPath is the absolute path to the Computer config.json file.
	ConfigPath string
	// StateDir is the absolute path to the daemon state directory.
	StateDir string
	// LogDir optionally overrides the directory where daemon stdout/stderr logs are written.
	// When empty, StateDir is used.
	LogDir string
	// Environment holds caller environment variables; only non-secret operational
	// variables (PATH, HOME, XDG_*) are ever copied into generated manifests.
	Environment map[string]string
	// UID overrides the numeric user ID used in launchctl gui/<uid> targets on macOS.
	UID string
	// Username overrides the account name queried via loginctl on Linux.
	Username string
	// KeepAwake wraps the macOS LaunchAgent command with /usr/bin/caffeinate -i -s.
	KeepAwake bool
	// Force overwrites and reloads an already installed service manifest.
	Force bool
	// DryRun renders and validates the manifest without writing files or invoking OS supervisors.
	DryRun bool
	// Runner executes OS supervisor commands. Defaults to ExecRunner when nil.
	Runner Runner
	// SkipBinaryCheck skips verifying that BinaryPath exists on disk (used for pure rendering).
	SkipBinaryCheck bool
}

// InstallResult describes the outcome of Install.
type InstallResult struct {
	Platform       string   `json:"platform"`
	Label          string   `json:"label"`
	UnitPath       string   `json:"unit_path"`
	BinaryPath     string   `json:"binary_path"`
	ConfigPath     string   `json:"config_path"`
	StateDir       string   `json:"state_dir"`
	LogPath        string   `json:"log_path"`
	DryRun         bool     `json:"dry_run"`
	Installed      bool     `json:"installed"`
	AlreadyExisted bool     `json:"already_existed"`
	KeepAwake      bool     `json:"keep_awake,omitempty"`
	RestartPolicy  string   `json:"restart_policy"`
	LingerStatus   string   `json:"linger_status,omitempty"`
	LingerEnabled  *bool    `json:"linger_enabled,omitempty"`
	Hints          []string `json:"hints,omitempty"`
	Manifest       string   `json:"manifest,omitempty"`
}

// UninstallResult describes the outcome of Uninstall.
type UninstallResult struct {
	Platform     string `json:"platform"`
	Label        string `json:"label"`
	UnitPath     string `json:"unit_path"`
	WasInstalled bool   `json:"was_installed"`
	Removed      bool   `json:"removed"`
}

// StatusResult describes the observed installation and runtime status of the OS service.
type StatusResult struct {
	Platform      string   `json:"platform"`
	Supported     bool     `json:"supported"`
	Label         string   `json:"label"`
	UnitPath      string   `json:"unit_path"`
	Installed     bool     `json:"installed"`
	Loaded        bool     `json:"loaded"`
	Active        bool     `json:"active"`
	Enabled       bool     `json:"enabled"`
	State         string   `json:"state"`
	PID           int      `json:"pid,omitempty"`
	BinaryPath    string   `json:"binary_path,omitempty"`
	BinaryExists  bool     `json:"binary_exists"`
	KeepAwake     bool     `json:"keep_awake,omitempty"`
	RestartPolicy string   `json:"restart_policy,omitempty"`
	LingerStatus  string   `json:"linger_status,omitempty"`
	LingerEnabled *bool    `json:"linger_enabled,omitempty"`
	Hints         []string `json:"hints,omitempty"`
}

// RestartResult describes the outcome of Restart.
type RestartResult struct {
	Platform  string `json:"platform"`
	Label     string `json:"label"`
	UnitPath  string `json:"unit_path"`
	Restarted bool   `json:"restarted"`
}

// DefaultLabel returns the platform's default service identifier.
func DefaultLabel(platform string) string {
	switch resolvePlatform(platform) {
	case PlatformDarwin:
		return DefaultDarwinLabel
	case PlatformLinux:
		return DefaultLinuxLabel
	case PlatformWindows:
		return DefaultWindowsLabel
	default:
		return DefaultLinuxLabel
	}
}

// UnitPath resolves the target manifest file path for opts after validating
// the platform, home directory, and label.
func UnitPath(opts Options) (string, string, error) {
	platform := resolvePlatform(opts.Platform)
	label, err := resolveLabel(platform, opts.Label)
	if err != nil {
		return "", "", err
	}
	homeDir, err := resolveHomeDir(platform, opts.HomeDir, opts.Environment)
	if err != nil {
		return "", "", err
	}
	switch platform {
	case PlatformDarwin:
		return label, joinForPlatform(platform, homeDir, "Library", "LaunchAgents", label+".plist"), nil
	case PlatformLinux:
		configBase := joinForPlatform(platform, homeDir, ".config")
		if xdg := strings.TrimSpace(envLookup(opts.Environment, "XDG_CONFIG_HOME")); xdg != "" {
			if err := ValidatePath("XDG_CONFIG_HOME", xdg, platform); err == nil {
				configBase = cleanForPlatform(platform, xdg)
			}
		}
		return label, joinForPlatform(platform, configBase, "systemd", "user", label+".service"), nil
	case PlatformWindows:
		localAppData := strings.TrimSpace(envLookup(opts.Environment, "LOCALAPPDATA"))
		if localAppData != "" && ValidatePath("LOCALAPPDATA", localAppData, platform) == nil {
			localAppData = cleanForPlatform(platform, localAppData)
		} else {
			localAppData = joinForPlatform(platform, homeDir, "AppData", "Local")
		}
		return label, joinForPlatform(platform, localAppData, "Linger", "Computer", "service", label+".xml"), nil
	default:
		return label, "", fmt.Errorf("%w: %s", ErrUnsupportedPlatform, platform)
	}
}

// Render validates opts and returns the rendered OS service manifest without
// touching disk or running external commands.
func Render(opts Options) (InstallResult, error) {
	opts.DryRun = true
	opts.SkipBinaryCheck = true
	return Install(context.Background(), opts)
}

// Install validates opts, renders the platform manifest, and unless DryRun is
// set, atomically writes the unit file and activates it with the OS supervisor.
func Install(ctx context.Context, opts Options) (InstallResult, error) {
	platform := resolvePlatform(opts.Platform)
	switch platform {
	case PlatformDarwin:
		return installDarwin(ctx, opts)
	case PlatformLinux:
		return installLinux(ctx, opts)
	case PlatformWindows:
		return installWindows(ctx, opts)
	default:
		return InstallResult{Platform: platform}, fmt.Errorf("%w: %s", ErrUnsupportedPlatform, platform)
	}
}

// Uninstall stops, unloads/disables, and removes the OS service definition.
// It is idempotent when the service has already been removed.
func Uninstall(ctx context.Context, opts Options) (UninstallResult, error) {
	platform := resolvePlatform(opts.Platform)
	switch platform {
	case PlatformDarwin:
		return uninstallDarwin(ctx, opts)
	case PlatformLinux:
		return uninstallLinux(ctx, opts)
	case PlatformWindows:
		return uninstallWindows(ctx, opts)
	default:
		return UninstallResult{Platform: platform}, fmt.Errorf("%w: %s", ErrUnsupportedPlatform, platform)
	}
}

// Status reports the installation state, configured binary health, active status,
// PID, restart policy, and headless readiness for the configured OS service.
func Status(ctx context.Context, opts Options) (StatusResult, error) {
	platform := resolvePlatform(opts.Platform)
	switch platform {
	case PlatformDarwin:
		return statusDarwin(ctx, opts)
	case PlatformLinux:
		return statusLinux(ctx, opts)
	case PlatformWindows:
		return statusWindows(ctx, opts)
	default:
		return StatusResult{
			Platform:  platform,
			Supported: false,
			State:     "unsupported",
			Hints:     []string{"Automatic always-on service management is supported on macOS (LaunchAgent) and Linux (systemd user unit)."},
		}, nil
	}
}

// Restart gracefully restarts the installed OS-managed daemon service.
func Restart(ctx context.Context, opts Options) (RestartResult, error) {
	platform := resolvePlatform(opts.Platform)
	switch platform {
	case PlatformDarwin:
		return restartDarwin(ctx, opts)
	case PlatformLinux:
		return restartLinux(ctx, opts)
	case PlatformWindows:
		return restartWindows(ctx, opts)
	default:
		return RestartResult{Platform: platform}, fmt.Errorf("%w: %s", ErrUnsupportedPlatform, platform)
	}
}

// UnitFileExists reports whether the unit or plist file for opts exists on disk.
func UnitFileExists(opts Options) (bool, string, error) {
	_, unitPath, err := UnitPath(opts)
	if err != nil {
		return false, "", err
	}
	if unitPath == "" {
		return false, "", nil
	}
	_, statErr := os.Lstat(unitPath)
	if statErr == nil {
		return true, unitPath, nil
	}
	if errors.Is(statErr, os.ErrNotExist) {
		return false, unitPath, nil
	}
	return false, unitPath, statErr
}

func resolvePlatform(platform string) string {
	trimmed := strings.ToLower(strings.TrimSpace(platform))
	if trimmed == "" {
		return defaultPlatform()
	}
	return trimmed
}

func runnerOrDefault(runner Runner) Runner {
	if runner != nil {
		return runner
	}
	return ExecRunner{}
}

func resolveInstallPaths(platform string, opts Options) (label, homeDir, unitPath, binaryPath, configPath, stateDir, logPath string, err error) {
	label, unitPath, err = UnitPath(opts)
	if err != nil {
		return "", "", "", "", "", "", "", err
	}
	homeDir, err = resolveHomeDir(platform, opts.HomeDir, opts.Environment)
	if err != nil {
		return "", "", "", "", "", "", "", err
	}
	if err := ValidatePath("binary_path", opts.BinaryPath, platform); err != nil {
		return "", "", "", "", "", "", "", err
	}
	if err := ValidatePath("config_path", opts.ConfigPath, platform); err != nil {
		return "", "", "", "", "", "", "", err
	}
	if err := ValidatePath("state_dir", opts.StateDir, platform); err != nil {
		return "", "", "", "", "", "", "", err
	}
	binaryPath = cleanForPlatform(platform, opts.BinaryPath)
	configPath = cleanForPlatform(platform, opts.ConfigPath)
	stateDir = cleanForPlatform(platform, opts.StateDir)

	logDir := strings.TrimSpace(opts.LogDir)
	if logDir == "" {
		logDir = stateDir
	} else {
		if err := ValidatePath("log_dir", logDir, platform); err != nil {
			return "", "", "", "", "", "", "", err
		}
		logDir = cleanForPlatform(platform, logDir)
	}
	logPath = joinForPlatform(platform, logDir, "daemon.log")

	if !opts.SkipBinaryCheck {
		if err := verifyBinaryOnDisk(binaryPath); err != nil {
			return "", "", "", "", "", "", "", err
		}
	}
	return label, homeDir, unitPath, binaryPath, configPath, stateDir, logPath, nil
}

func verifyBinaryOnDisk(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("%w: daemon binary %q is not accessible: %w", ErrInvalidPath, path, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: daemon binary %q must be a regular file", ErrInvalidPath, path)
	}
	if !isExecutableFile(info) {
		return fmt.Errorf("%w: daemon binary %q is not executable", ErrInvalidPath, path)
	}
	return nil
}

func binaryExistsOnDisk(path string) bool {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || containsControlChar(trimmed) || !filepath.IsAbs(trimmed) {
		return false
	}
	clean := filepath.Clean(trimmed)
	dir, base := filepath.Dir(clean), filepath.Base(clean)
	if base == "" || base == "." || base == ".." {
		return false
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false
	}
	defer root.Close()
	info, err := root.Lstat(base)
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		resolved, err := filepath.EvalSymlinks(clean)
		if err != nil || !filepath.IsAbs(resolved) {
			return false
		}
		targetRoot, err := os.OpenRoot(filepath.Dir(resolved))
		if err != nil {
			return false
		}
		defer targetRoot.Close()
		info, err = targetRoot.Stat(filepath.Base(resolved))
		if err != nil {
			return false
		}
	}
	return info.Mode().IsRegular() && isExecutableFile(info)
}

func resolveHomeDir(platform, explicit string, env map[string]string) (string, error) {
	home := strings.TrimSpace(explicit)
	if home == "" {
		home = strings.TrimSpace(envLookup(env, "HOME"))
	}
	if home == "" && platform == PlatformWindows {
		home = strings.TrimSpace(envLookup(env, "USERPROFILE"))
	}
	if home == "" {
		detected, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("%w: unable to determine home directory: %w", ErrInvalidPath, err)
		}
		home = detected
	}
	if err := ValidatePath("home_dir", home, platform); err != nil {
		return "", err
	}
	return cleanForPlatform(platform, home), nil
}

func formatCommandError(action, command string, res CommandResult, err error) error {
	detail := strings.TrimSpace(res.Stderr)
	if detail == "" {
		detail = strings.TrimSpace(res.Stdout)
	}
	if detail == "" && err != nil {
		detail = err.Error()
	}
	if detail == "" {
		detail = fmt.Sprintf("exit code %d", res.ExitCode)
	}
	return fmt.Errorf("%s failed (%s): %s", action, command, detail)
}

func ensureStateDirIfLive(dryRun bool, stateDir, logPath string) error {
	if dryRun {
		return nil
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return fmt.Errorf("create state directory %q: %w", stateDir, err)
	}
	logDir := filepath.Dir(logPath)
	if logDir != stateDir {
		if err := os.MkdirAll(logDir, 0o700); err != nil {
			return fmt.Errorf("create log directory %q: %w", logDir, err)
		}
	}
	return nil
}
