// Package sandbox provides OS-level filesystem sandboxing primitives for local
// Runtime subprocesses (Seatbelt on macOS, Landlock LSM / Bubblewrap on Linux,
// with explicit capability probing and graceful degradation reporting).
package sandbox

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
)

// Backend names the active OS sandbox enforcement engine.
type Backend string

const (
	// BackendNone indicates no OS-level process sandbox is active.
	BackendNone Backend = "none"
	// BackendSeatbelt uses macOS sandbox-exec with a generated SBPL profile.
	BackendSeatbelt Backend = "seatbelt"
	// BackendLandlock uses Linux kernel Landlock LSM syscalls (no root required).
	BackendLandlock Backend = "landlock"
	// BackendBubblewrap uses Linux bwrap mount namespaces when available.
	BackendBubblewrap Backend = "bubblewrap"
	// BackendWindowsACLJob uses Windows protected read-only DACLs, restricted
	// child tokens, and Job Object ownership.
	BackendWindowsACLJob Backend = "windows-dacl-job"
)

// ApplyOptions configures how Apply wraps a child exec.Cmd for OS sandboxing.
type ApplyOptions struct {
	// HelperExecutable is the Daemon binary path invoked as the Linux Landlock
	// re-exec helper (`linger-computer-daemon sandbox-exec`).
	HelperExecutable string
	// HelperLeadingArgs are subcommand arguments inserted before `--policy-json`
	// (typically `[]string{"sandbox-exec"}`).
	HelperLeadingArgs []string
	// RequireEnforcement causes Apply to return ErrSandboxUnavailable instead of
	// degrading gracefully when the host lacks OS sandbox enforcement.
	RequireEnforcement bool
	// Logger receives structured fallback telemetry when enforcement degrades.
	Logger *slog.Logger
}

// Applied describes the outcome of Apply on a child exec.Cmd.
type Applied struct {
	Enforced       bool
	Backend        Backend
	FallbackReason string
	// Cleanup releases host-side sandbox resources (such as temporary Windows
	// read-only DACL seals) once the child process exits.
	Cleanup func()
}

// Apply wraps cmd in-place with the active OS-level sandbox enforcing policy.
// When the host lacks a usable sandbox backend, Apply degrades safely (logging
// structured fallback telemetry) unless opts.RequireEnforcement is set.
func Apply(cmd *exec.Cmd, policy Policy, opts ApplyOptions) (Applied, error) {
	if cmd == nil {
		return Applied{}, errors.New("sandbox command is nil")
	}
	if err := policy.Validate(); err != nil {
		return Applied{}, err
	}
	applied, err := applyPlatform(cmd, policy, opts)
	if err != nil {
		return Applied{}, err
	}
	if !applied.Enforced {
		if opts.Logger != nil {
			opts.Logger.Warn("process.sandbox.fallback",
				"os", runtime.GOOS,
				"read_only_sweep", policy.ReadOnlySweep,
				"reason", applied.FallbackReason,
			)
		}
		if opts.RequireEnforcement {
			return Applied{}, fmt.Errorf("%w: %s", ErrSandboxUnavailable, applied.FallbackReason)
		}
	}
	return applied, nil
}

// RunHelper executes the `linger-computer-daemon sandbox-exec` re-exec helper
// on Linux (`--policy-json <base64-json> -- <target> [args...]`), enforcing the
// decoded Landlock policy before replacing the process image with <target>.
func RunHelper(args []string) int {
	var encoded string
	var target string
	var targetArgs []string
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--policy-json":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "sandbox-exec: missing --policy-json value")
				return 2
			}
			i++
			encoded = args[i]
		case "--":
			if i+1 >= len(args) {
				fmt.Fprintln(os.Stderr, "sandbox-exec: missing target command after --")
				return 2
			}
			target = args[i+1]
			targetArgs = args[i+2:]
			i = len(args)
		default:
			fmt.Fprintf(os.Stderr, "sandbox-exec: unknown argument %q\n", args[i])
			return 2
		}
	}
	if encoded == "" || target == "" {
		fmt.Fprintln(os.Stderr, "sandbox-exec: --policy-json and -- <target> are required")
		return 2
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		fmt.Fprintf(os.Stderr, "sandbox-exec: decode policy: %v\n", err)
		return 2
	}
	var policy Policy
	if err := json.Unmarshal(raw, &policy); err != nil {
		fmt.Fprintf(os.Stderr, "sandbox-exec: parse policy: %v\n", err)
		return 2
	}
	if err := policy.Validate(); err != nil {
		fmt.Fprintf(os.Stderr, "sandbox-exec: invalid policy: %v\n", err)
		return 2
	}
	return runHelperPlatform(policy, target, targetArgs)
}

var (
	// ErrSandboxUnavailable indicates the host OS or environment cannot activate
	// an OS-level sandbox (for example an unsupported OS or nested restriction).
	ErrSandboxUnavailable = errors.New("OS process sandbox is unavailable")
	// ErrApplySelfUnsupported indicates ApplyCurrentProcess is not supported on
	// this platform (callers should use WrapCommand instead).
	ErrApplySelfUnsupported = errors.New("in-process sandbox restriction is not supported on this platform")
)

// Capabilities describes what OS-level sandboxing the current host supports.
type Capabilities struct {
	Available         bool
	Backend           Backend
	LandlockABI       int
	SupportsWrapCmd   bool
	SupportsApplySelf bool
	DegradedReason    string
}

// Policy defines filesystem boundaries enforced on a sandboxed child process.
type Policy struct {
	// ReadOnlySweep restricts all filesystem writes globally to WritablePaths
	// (typically only OperationTemp), leaving Workspace and managed config read-only.
	ReadOnlySweep bool
	// ReadOnlyPaths are directories or files the child may read (and execute)
	// but must never modify, unlink, rename, or chmod (e.g., CODEX_HOME,
	// CLAUDE_CONFIG_DIR, Antigravity hooks dir, .teamhub/cli).
	ReadOnlyPaths []string
	// ReadablePaths are additional read-only paths needed by the process
	// (for example the workspace root in read_only_sweep mode).
	ReadablePaths []string
	// WritablePaths are directories the child may read and write (e.g.,
	// OperationTemp, and in default mode Workspace / isolated RuntimeHome).
	WritablePaths []string
	// DeniedPaths are host credential files or directories completely blocked
	// from both read and write access (e.g., ~/.ssh, ~/.aws, ~/.gnupg).
	DeniedPaths []string
}

// DefaultSensitivePaths returns the standard host credential directories and
// files under hostHome that Runtime subprocesses must never read or write.
// On macOS, ~/Library/Keychains is intentionally excluded because native macOS
// runtimes and CLIs (Antigravity, Claude Code, GitHub CLI, and
// Security.framework TLS trust checks) authenticate via Apple Keychain; denying
// ~/Library/Keychains at the OS sandbox layer breaks sign-in for non-prestarted
// Runs and background Tasks.
func DefaultSensitivePaths(hostHome string) []string {
	trimmed := strings.TrimSpace(hostHome)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return nil
	}
	cleanHome := filepath.Clean(trimmed)
	relPaths := []string{
		".ssh",
		".aws",
		".gnupg",
		".kube",
		".docker",
		".netrc",
	}
	out := make([]string, 0, len(relPaths))
	for _, rel := range relPaths {
		out = append(out, filepath.Join(cleanHome, rel))
	}
	return out
}

// StandardPolicy constructs a default-mode sandbox Policy protecting host
// sensitive credential paths and managed read-only config/hook directories
// while permitting workspace and operation-temp writes.
func StandardPolicy(hostHome, workspaceDir, operationTemp string, managedReadOnlyDirs ...string) Policy {
	var writable []string
	if strings.TrimSpace(workspaceDir) != "" {
		writable = append(writable, workspaceDir)
	}
	if strings.TrimSpace(operationTemp) != "" {
		writable = append(writable, operationTemp)
	}
	return Policy{
		ReadOnlySweep: false,
		ReadOnlyPaths: slices.Clone(managedReadOnlyDirs),
		WritablePaths: writable,
		DeniedPaths:   DefaultSensitivePaths(hostHome),
	}
}

// ReadOnlySweepPolicy constructs a strict read_only_sweep sandbox Policy where
// writes are permitted only inside operationTemp, workspaceDir and managed
// config/hook directories are read-only, and host credential paths are denied.
func ReadOnlySweepPolicy(hostHome, workspaceDir, operationTemp string, managedReadOnlyDirs ...string) Policy {
	readOnly := make([]string, 0, len(managedReadOnlyDirs)+1)
	if strings.TrimSpace(workspaceDir) != "" {
		readOnly = append(readOnly, workspaceDir)
	}
	readOnly = append(readOnly, managedReadOnlyDirs...)
	var writable []string
	if strings.TrimSpace(operationTemp) != "" {
		writable = append(writable, operationTemp)
	}
	return Policy{
		ReadOnlySweep: true,
		ReadOnlyPaths: readOnly,
		WritablePaths: writable,
		DeniedPaths:   DefaultSensitivePaths(hostHome),
	}
}

// Validate checks that every path in Policy is absolute and contains no NUL or
// newline characters that could corrupt OS policy serialization.
func (p Policy) Validate() error {
	checkList := func(label string, paths []string) error {
		for _, raw := range paths {
			if strings.TrimSpace(raw) == "" {
				return fmt.Errorf("sandbox %s contains an empty path", label)
			}
			if strings.ContainsAny(raw, "\x00\r\n") {
				return fmt.Errorf("sandbox %s path %q contains invalid control characters", label, raw)
			}
			if !filepath.IsAbs(raw) {
				return fmt.Errorf("sandbox %s path %q must be absolute", label, raw)
			}
		}
		return nil
	}
	if err := checkList("read_only_paths", p.ReadOnlyPaths); err != nil {
		return err
	}
	if err := checkList("readable_paths", p.ReadablePaths); err != nil {
		return err
	}
	if err := checkList("writable_paths", p.WritablePaths); err != nil {
		return err
	}
	if err := checkList("denied_paths", p.DeniedPaths); err != nil {
		return err
	}
	return nil
}
