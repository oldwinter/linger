// Package sandbox provides OS-level filesystem sandboxing primitives for local
// Runtime subprocesses (Seatbelt on macOS, Landlock LSM / Bubblewrap on Linux,
// with explicit capability probing and graceful degradation reporting).
package sandbox

import (
	"errors"
	"fmt"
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
)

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
	if runtime.GOOS == "darwin" {
		relPaths = append(relPaths, filepath.Join("Library", "Keychains"))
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
