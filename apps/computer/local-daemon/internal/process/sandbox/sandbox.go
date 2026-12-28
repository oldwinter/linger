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
	// BackendWindowsACLJob uses Windows protected read-only DACLs, writable
	// ancestor parent-pinning, and Job Object ownership. CreateRestrictedToken
	// is probed for capability reporting but restricted-token / AppContainer /
	// distinct-SID child spawning is not yet wired, so same-SID file owners
	// retain implicit WRITE_DAC on NTFS objects (tracked in
	// https://github.com/oldwinter/linger/issues/3012).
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
	// ReadOnlySweep restricts filesystem writes to WritablePaths (normally
	// OperationTemp) and any private installationID data grant on macOS.
	ReadOnlySweep bool
	// ReadOnlyPaths are directories or files the child may read (and execute)
	// but must never modify, unlink, rename, or chmod (e.g., CODEX_HOME,
	// CLAUDE_CONFIG_DIR, Antigravity hooks dir, .teamhub/cli).
	ReadOnlyPaths []string
	// SealedFilesInWritableDirs are regular non-symlink files inside writable
	// directories (such as Claude settings.json and settings.local.json) that
	// must be sealed read-only without stripping sibling write/create rights
	// from their enclosing directories. On Linux, Apply layers outer Bubblewrap
	// ancestor --bind mountpoint pins and per-file --ro-bind mounts over inner
	// Landlock LSM (with Landlock excluding these paths so parent directories
	// keep writeDir | readDir), degrading with a structured warning to
	// Landlock-only when bwrap is unavailable.
	SealedFilesInWritableDirs []string
	// ReadablePaths are additional read-only paths needed by the process
	// (for example the workspace root in read_only_sweep mode).
	ReadablePaths []string
	// WritablePaths are directories the child may read and write (e.g.,
	// OperationTemp, and in default mode Workspace / isolated RuntimeHome).
	WritablePaths []string
	// DeniedPaths are host credential files or directories completely blocked
	// from both read and write access (e.g., ~/.ssh, ~/.aws, ~/.gnupg,
	// desktop-bridge.token).
	DeniedPaths []string
	// DeniedUnixSockets are Unix domain socket paths (such as the Desktop <->
	// Daemon desktop-bridge.sock) that sandboxed child processes must never
	// connect to, bind, read, or write.
	DeniedUnixSockets []string
	// Only a daemon-created, operation-private Codex sweep file can opt in.
	// Never deserialize a grant from a helper invocation.
	installationID *sweepInstallationID
	// AllowNetworkOutbound preserves the existing Runtime capability to reach
	// model endpoints and local proxies. Unix socket paths remain denied below.
	AllowNetworkOutbound bool
}

const (
	desktopBridgeSocketFileName      = "desktop-bridge.sock"
	desktopBridgeTokenFileName       = "desktop-bridge.token"
	legacyAntigravityAccountsDirName = "antigravity-accounts"
)

// DesktopBridgeDeniedPaths returns the filesystem paths and Unix domain socket
// paths that must be blocked in a sandbox Policy so Runtime subprocesses
// cannot read desktop-bridge.token, connect to desktop-bridge.sock, or access
// a residual legacy <stateDir>/antigravity-accounts credential directory on
// upgraded hosts.
func DesktopBridgeDeniedPaths(stateDir, socketPath string) (deniedPaths []string, deniedUnixSockets []string) {
	addUnique := func(dst *[]string, raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") || !filepath.IsAbs(trimmed) {
			return
		}
		clean := filepath.Clean(trimmed)
		if clean == filepath.Dir(clean) {
			return
		}
		if !slices.Contains(*dst, clean) {
			*dst = append(*dst, clean)
		}
	}

	if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(socketPath)), `\\.\pipe\`) {
		if cleanSock, ok := sanitizeSensitiveBaseDir(socketPath); ok {
			addUnique(&deniedUnixSockets, cleanSock)
			addUnique(&deniedPaths, cleanSock)
			sockDir := filepath.Dir(cleanSock)
			addUnique(&deniedPaths, filepath.Join(sockDir, desktopBridgeTokenFileName))
			base := filepath.Base(sockDir)
			if strings.HasPrefix(base, "lx-db-") || strings.HasPrefix(base, ".lx-db-") {
				addUnique(&deniedPaths, sockDir)
			}
		}
	}

	if cleanState, ok := sanitizeSensitiveBaseDir(stateDir); ok {
		colocatedSock := filepath.Join(cleanState, desktopBridgeSocketFileName)
		addUnique(&deniedUnixSockets, colocatedSock)
		addUnique(&deniedPaths, colocatedSock)
		addUnique(&deniedPaths, filepath.Join(cleanState, desktopBridgeTokenFileName))
		addUnique(&deniedPaths, filepath.Join(cleanState, legacyAntigravityAccountsDirName))
	}

	return deniedPaths, deniedUnixSockets
}

// WithDesktopBridgeIsolation returns a copy of Policy with Desktop control
// bridge socket/token paths and the legacy <stateDir>/antigravity-accounts
// directory added to DeniedPaths and DeniedUnixSockets.
func (p Policy) WithDesktopBridgeIsolation(stateDir, socketPath string) Policy {
	bridgeDeniedPaths, bridgeDeniedSockets := DesktopBridgeDeniedPaths(stateDir, socketPath)
	out := p
	out.DeniedPaths = slices.Clone(p.DeniedPaths)
	out.DeniedUnixSockets = slices.Clone(p.DeniedUnixSockets)
	for _, path := range bridgeDeniedPaths {
		if !slices.Contains(out.DeniedPaths, path) {
			out.DeniedPaths = append(out.DeniedPaths, path)
		}
	}
	for _, sock := range bridgeDeniedSockets {
		if !slices.Contains(out.DeniedUnixSockets, sock) {
			out.DeniedUnixSockets = append(out.DeniedUnixSockets, sock)
		}
	}
	return out
}

// DefaultSensitivePaths returns the standard host credential directories and
// files under hostHome that Runtime subprocesses must never read or write,
// including ~/.config/magpie and (when set and validated) $XDG_CONFIG_HOME/magpie
// so sandboxed runtimes cannot read upstream provider keys in providers.json or
// tamper with settings.json.
//
// Platform limitation disclosure: on Windows, BackendWindowsACLJob enforces
// protected read-only DACLs on ReadOnlyPaths, writable ancestor parent-pinning,
// and Job Object ownership (restricted child tokens are probed rather than
// wired to child spawns yet), so it does not enforce kernel-level read denial
// on arbitrary DeniedPaths owned by the current user SID or block same-SID
// owner WRITE_DAC self-unsealing (unlike macOS Seatbelt and Linux
// Landlock/bubblewrap; tracked in
// https://github.com/oldwinter/linger/issues/3012).
func DefaultSensitivePaths(hostHome string) []string {
	return DefaultSensitivePathsWithEnv(hostHome, nil)
}

// DefaultSensitivePathsWithEnv behaves like DefaultSensitivePaths and resolves
// XDG_CONFIG_HOME from env when present (falling back to os.Getenv when env is
// nil or does not define XDG_CONFIG_HOME). Any XDG_CONFIG_HOME value that is
// relative, contains control chars or ".." traversal segments, or points to the
// filesystem root is ignored.
func DefaultSensitivePathsWithEnv(hostHome string, env map[string]string) []string {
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
		".git-credentials",
		".codex",
		filepath.Join(".config", "magpie"),
		filepath.Join(".config", "git", "credentials"),
		filepath.Join(".config", "gh", "hosts.yml"),
		filepath.Join("Library", "Keychains"),
	}
	out := make([]string, 0, len(relPaths)+1)
	for _, rel := range relPaths {
		out = append(out, filepath.Join(cleanHome, rel))
	}
	rawXDG := ""
	foundXDG := false
	if env != nil {
		if val, ok := env["XDG_CONFIG_HOME"]; ok {
			rawXDG = val
			foundXDG = true
		} else {
			for k, v := range env {
				if strings.EqualFold(k, "XDG_CONFIG_HOME") {
					rawXDG = v
					foundXDG = true
					break
				}
			}
		}
	}
	if !foundXDG {
		rawXDG = os.Getenv("XDG_CONFIG_HOME")
	}
	if xdgDir, ok := sanitizeSensitiveBaseDir(rawXDG); ok {
		for _, rel := range []string{
			"magpie",
			filepath.Join("git", "credentials"),
			filepath.Join("gh", "hosts.yml"),
		} {
			candidate := filepath.Join(xdgDir, rel)
			if !slices.Contains(out, candidate) {
				out = append(out, candidate)
			}
		}
	}
	return out
}

func sanitizeSensitiveBaseDir(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") || !filepath.IsAbs(trimmed) {
		return "", false
	}
	for _, seg := range strings.Split(filepath.ToSlash(trimmed), "/") {
		if seg == ".." {
			return "", false
		}
	}
	cleaned := filepath.Clean(trimmed)
	if cleaned == filepath.Dir(cleaned) {
		return "", false
	}
	return cleaned, true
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
		ReadOnlySweep:        false,
		ReadOnlyPaths:        slices.Clone(managedReadOnlyDirs),
		WritablePaths:        writable,
		DeniedPaths:          DefaultSensitivePaths(hostHome),
		AllowNetworkOutbound: true,
	}
}

// ReadOnlySweepPolicy constructs a strict read_only_sweep sandbox Policy where
// only operationTemp is writable by default. The workspace and managed
// config/hook directories are read-only, and host credentials are denied.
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
		ReadOnlySweep:        true,
		ReadOnlyPaths:        readOnly,
		WritablePaths:        writable,
		DeniedPaths:          DefaultSensitivePaths(hostHome),
		AllowNetworkOutbound: true,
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
	if err := checkList("sealed_files_in_writable_dirs", p.SealedFilesInWritableDirs); err != nil {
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
	if err := checkList("denied_unix_sockets", p.DeniedUnixSockets); err != nil {
		return err
	}
	if p.installationID != nil {
		return p.installationID.validate(p)
	}
	return nil
}
