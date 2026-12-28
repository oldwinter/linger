//go:build windows

package sandbox

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const disableMaxPrivilege = 0x1

var (
	modAdvapi32               = windows.NewLazySystemDLL("advapi32.dll")
	procCreateRestrictedToken = modAdvapi32.NewProc("CreateRestrictedToken")
	windowsProbeOnce          sync.Once
	windowsProbeCaps          Capabilities
)

// Probe reports Windows sandbox capability (protected read-only DACL sealing,
// writable ancestor parent-pinning, and Job Object process supervision, plus
// probing CreateRestrictedToken availability). Restricted child tokens are not
// yet wired into child spawns, so same-SID file owners retain implicit
// WRITE_DAC on NTFS objects (tracked in
// https://github.com/oldwinter/linger/issues/3012).
func Probe() Capabilities {
	windowsProbeOnce.Do(func() {
		reason := ""
		if token, err := CreateRestrictedChildToken(); err == nil {
			_ = token.Close()
		} else {
			reason = fmt.Sprintf("restricted token unavailable (%v); enforcing protected read-only DACLs and Job Objects", err)
		}
		windowsProbeCaps = Capabilities{
			Available:         true,
			Backend:           BackendWindowsACLJob,
			SupportsWrapCmd:   false,
			SupportsApplySelf: false,
			DegradedReason:    reason,
		}
	})
	return windowsProbeCaps
}

// CreateRestrictedChildToken creates a restricted primary token derived from
// the current process token with DISABLE_MAX_PRIVILEGE stripped. It is
// currently used for capability probing; wiring restricted-token / AppContainer
// / distinct-SID child spawning to close the same-SID owner WRITE_DAC boundary
// is tracked in https://github.com/oldwinter/linger/issues/3012.
func CreateRestrictedChildToken() (windows.Token, error) {
	if err := procCreateRestrictedToken.Find(); err != nil {
		return 0, err
	}
	var current windows.Token
	if err := windows.OpenProcessToken(
		windows.CurrentProcess(),
		windows.TOKEN_DUPLICATE|windows.TOKEN_QUERY|windows.TOKEN_ASSIGN_PRIMARY,
		&current,
	); err != nil {
		return 0, fmt.Errorf("open current process token: %w", err)
	}
	defer func() { _ = current.Close() }()

	var restricted windows.Token
	r1, _, callErr := procCreateRestrictedToken.Call(
		uintptr(current),
		uintptr(disableMaxPrivilege),
		0, 0,
		0, 0,
		0, 0,
		uintptr(unsafe.Pointer(&restricted)), //nolint:gosec // Win32 CreateRestrictedToken receives output handle pointer
	)
	if r1 == 0 {
		if callErr != nil && !errors.Is(callErr, syscall.Errno(0)) {
			return 0, fmt.Errorf("CreateRestrictedToken: %w", callErr)
		}
		return 0, errors.New("CreateRestrictedToken failed")
	}
	return restricted, nil
}

// WrapCommand returns ErrSandboxUnavailable on Windows because confinement is
// applied via Apply (protected read-only DACLs, writable ancestor
// parent-pinning, and Job Object supervision; same-SID owner WRITE_DAC
// boundary and restricted-token child wiring are tracked in
// https://github.com/oldwinter/linger/issues/3012).
func WrapCommand(_ context.Context, policy Policy, _ string, _ ...string) (*exec.Cmd, error) {
	if err := policy.Validate(); err != nil {
		return nil, err
	}
	return nil, fmt.Errorf("%w: use Apply on windows", ErrSandboxUnavailable)
}

// ApplyCurrentProcess is unsupported on Windows; callers use Apply.
func ApplyCurrentProcess(policy Policy) error {
	if err := policy.Validate(); err != nil {
		return err
	}
	return ErrApplySelfUnsupported
}

// ExecSandboxed is unsupported on Windows; callers use Apply.
func ExecSandboxed(policy Policy, _ string, _ []string, _ []string) error {
	if err := policy.Validate(); err != nil {
		return err
	}
	return fmt.Errorf("%w: use Apply on windows", ErrSandboxUnavailable)
}

type windowsSealCandidate struct {
	path     string
	normPath string
	isDir    bool
	depth    int
}

func applyPlatform(_ *exec.Cmd, policy Policy, opts ApplyOptions) (Applied, error) {
	// Recover any stale ACL leases from an earlier crashed process (retryable
	// until clean), and drain any pending restores left by transient errors.
	if recErr := ensureWindowsACLJournalRecovered(); recErr != nil {
		windowsSandboxLogger(opts.Logger).Warn("process.sandbox.windows_journal_recovery_failed", "error", recErr)
	}
	if retryErr := RetryPendingUnlocks(); retryErr != nil {
		windowsSandboxLogger(opts.Logger).Warn("process.sandbox.windows_pending_unlock_retry_failed", "error", retryErr)
	}

	seen := make(map[windowsSealKey]struct{}, len(policy.ReadOnlyPaths))
	candidates := make([]windowsSealCandidate, 0, len(policy.ReadOnlyPaths))
	existingReadOnlyPaths := make([]string, 0, len(policy.ReadOnlyPaths))
	addCandidate := func(target string) error {
		clean, err := canonicalCleanWindowsPath(target)
		if err != nil {
			return fmt.Errorf("normalize %s: %w", target, err)
		}
		info, statErr := lstatWindowsSealFn(clean)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				return nil
			}
			return fmt.Errorf("inspect %s: %w", clean, statErr)
		}
		// Reject unsafe ancestor junctions/symlinks and inspect target reparse tag.
		// Never skip on ERROR_ACCESS_DENIED here: skipping before FileAttributeTagInfo
		// and descendant traversal could hide a reparse point or writable child behind
		// an unreadable directory (reachable via SeChangeNotifyPrivilege).
		key, skip, inspectErr := inspectPinnedCandidate(clean)
		if inspectErr != nil {
			if errors.Is(inspectErr, os.ErrNotExist) {
				return nil
			}
			return fmt.Errorf("inspect %s: %w", clean, inspectErr)
		}
		if skip {
			return nil
		}
		existingReadOnlyPaths = append(existingReadOnlyPaths, clean)
		if _, dup := seen[key]; dup {
			return nil
		}
		seen[key] = struct{}{}
		normPath := normalizeWindowsSealPath(clean)
		candidates = append(candidates, windowsSealCandidate{
			path:     clean,
			normPath: normPath,
			isDir:    info.IsDir(),
			depth:    windowsPathDepth(normPath),
		})
		if info.IsDir() {
			descendants, walkErr := collectProtectedDescendants(clean)
			if walkErr != nil {
				return fmt.Errorf("scan protected descendants of %s: %w", clean, walkErr)
			}
			for _, desc := range descendants {
				if _, dup := seen[desc.key]; dup {
					continue
				}
				seen[desc.key] = struct{}{}
				candidates = append(candidates, windowsSealCandidate{
					path:     desc.path,
					normPath: desc.normPath,
					isDir:    desc.isDir,
					depth:    windowsPathDepth(desc.normPath),
				})
			}
		}
		return nil
	}

	for _, raw := range policy.ReadOnlyPaths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if err := addCandidate(trimmed); err != nil {
			return degradedWindowsApplied(err)
		}
	}

	parentPinTargets, err := collectWindowsParentPinTargets(policy.WritablePaths, existingReadOnlyPaths, seen)
	if err != nil {
		return degradedWindowsApplied(err)
	}

	// Order deepest-first on normalized paths (without \\?\ prefix skew) so
	// children snapshot their original DACLs before any parent directory is
	// sealed, and Cleanup unlocks shallowest-first (parents before children).
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].depth != candidates[j].depth {
			return candidates[i].depth > candidates[j].depth
		}
		if len(candidates[i].normPath) != len(candidates[j].normPath) {
			return len(candidates[i].normPath) > len(candidates[j].normPath)
		}
		return candidates[i].normPath < candidates[j].normPath
	})

	rollbackAndDegrade := func(acquired []windowsSealLease, failure error) (Applied, error) {
		// Fail closed: roll back every acquired lease shallowest-first
		// without stopping on individual unlock errors, and aggregate all errors.
		errs := make([]error, 0, 1+len(acquired))
		errs = append(errs, failure)
		for i := len(acquired) - 1; i >= 0; i-- {
			if uerr := releaseWindowsSealLeaseFn(acquired[i]); uerr != nil {
				errs = append(errs, fmt.Errorf("rollback %s: %w", acquired[i].path, uerr))
			}
		}
		return degradedWindowsApplied(errors.Join(errs...))
	}

	// Phase 1: seal all existing ReadOnlyPaths targets (deepest-first) with
	// protected read-only DACLs (SE_DACL_PROTECTED) so subsequent parent-pin
	// SetSecurityInfo auto-inheritance stops at every sealed child.
	leases := make([]windowsSealLease, 0, len(candidates)+len(parentPinTargets))
	for _, candidate := range candidates {
		lease, skipped, err := sealReadOnlyPathLeaseFn(candidate.path)
		if err != nil {
			if isTargetAccessDenied(err) &&
				isAlreadyNonWritable(win32SealPath(candidate.path), candidate.isDir) {
				continue
			}
			return rollbackAndDegrade(leases, fmt.Errorf("seal %s: %w", candidate.path, err))
		}
		if !skipped {
			leases = append(leases, lease)
		}
	}

	// Phase 2: pin writable ancestor directories (deepest-first) with split
	// this-folder (no FILE_DELETE_CHILD/DELETE/WRITE_DAC/WRITE_OWNER) +
	// inherit-only (OICIIO) DACLs so a restricted child cannot unlink, rename,
	// or directory-swap sealed targets while sibling writes stay working.
	for _, parentPath := range parentPinTargets {
		lease, skipped, err := sealParentPinPathLeaseFn(parentPath)
		if err != nil {
			if isTargetAccessDenied(err) &&
				isAlreadyParentPinned(win32SealPath(parentPath)) {
				continue
			}
			return rollbackAndDegrade(leases, fmt.Errorf("pin parent %s: %w", parentPath, err))
		}
		if !skipped {
			leases = append(leases, lease)
		}
	}

	var cleanupMu sync.Mutex
	pending := append([]windowsSealLease(nil), leases...)
	cleanup := func() {
		cleanupMu.Lock()
		toRelease := pending
		pending = nil
		cleanupMu.Unlock()
		if len(toRelease) == 0 {
			if retryErr := RetryPendingUnlocks(); retryErr != nil {
				windowsSandboxLogger(opts.Logger).Warn("process.sandbox.windows_pending_unlock_retry_failed", "error", retryErr)
			}
			return
		}
		// Unlock every acquired lease shallowest-first; never let one failure
		// skip remaining leases. Each lease is consumed at most once so a
		// second Cleanup call can never decrement a concurrent operation's seal;
		// transient restore failures are tracked in pendingRestore for retry.
		var cleanupErrs []error
		for i := len(toRelease) - 1; i >= 0; i-- {
			lease := toRelease[i]
			if err := releaseWindowsSealLeaseFn(lease); err != nil {
				cleanupErrs = append(cleanupErrs, fmt.Errorf("unlock %s: %w", lease.path, err))
			}
		}
		if len(cleanupErrs) > 0 {
			windowsSandboxLogger(opts.Logger).Warn("process.sandbox.windows_unlock_failed", "error", errors.Join(cleanupErrs...))
		}
	}
	return Applied{
		Enforced: true,
		Backend:  BackendWindowsACLJob,
		Cleanup:  cleanup,
	}, nil
}

func windowsSandboxLogger(logger *slog.Logger) *slog.Logger {
	if logger != nil {
		return logger
	}
	return slog.Default()
}

func degradedWindowsApplied(reason error) (Applied, error) {
	return Applied{
		Enforced:       false,
		Backend:        BackendNone,
		FallbackReason: reason.Error(),
	}, nil
}

func runHelperPlatform(_ Policy, _ string, _ []string) int {
	return 2
}
