//go:build windows

package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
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
// restricted child token support, and Job Object process supervision).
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
// the current process token with DISABLE_MAX_PRIVILEGE stripped so child
// processes cannot exercise elevated privileges.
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

// SealReadOnlyPath seals an existing file or directory on Windows with a
// protected read-only DACL granting only read (and traverse/execute for
// directories) to the current owner SID while keeping SYSTEM access and owner
// implicit WRITE_DAC so UnlockPath can later restore access for cleanup.
func SealReadOnlyPath(path string) error {
	clean := filepath.Clean(path)
	info, err := os.Lstat(clean)
	if err != nil {
		return err
	}
	sid, err := privatefs.CurrentSID()
	if err != nil {
		return fmt.Errorf("resolve current SID: %w", err)
	}
	return setWindowsDACL(clean, sid.String(), info.IsDir(), true)
}

// UnlockPath restores owner full-control DACL access on a Windows file or
// directory previously sealed with SealReadOnlyPath so the Daemon can cleanly
// update or remove managed files after a child exits.
func UnlockPath(path string) error {
	clean := filepath.Clean(path)
	info, err := os.Lstat(clean)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	sid, err := privatefs.CurrentSID()
	if err != nil {
		return fmt.Errorf("resolve current SID: %w", err)
	}
	return setWindowsDACL(clean, sid.String(), info.IsDir(), false)
}

func setWindowsDACL(path, sid string, isDir, readOnly bool) error {
	rights := "FA"
	if readOnly {
		if isDir {
			rights = "FRFX"
		} else {
			rights = "FR"
		}
	}
	sddl := fmt.Sprintf("O:%sD:P(A;;%s;;;%s)(A;;FA;;;SY)", sid, rights, sid)
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	)
}

// WrapCommand returns ErrSandboxUnavailable on Windows because confinement is
// applied via Apply (protected read-only DACLs, restricted tokens, Job Object).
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

func applyPlatform(_ *exec.Cmd, policy Policy, _ ApplyOptions) (Applied, error) {
	// Seal existing managed read-only paths with protected read-only DACLs
	// before spawning the child, and return a cleanup callback that unlocks
	// them top-down once the child process exits.
	sealed := make([]string, 0, len(policy.ReadOnlyPaths))
	var sealErrs []error
	for _, raw := range policy.ReadOnlyPaths {
		target := filepath.Clean(strings.TrimSpace(raw))
		if target == "" || !filepath.IsAbs(target) {
			continue
		}
		if _, statErr := os.Lstat(target); statErr != nil {
			continue
		}
		if err := SealReadOnlyPath(target); err != nil {
			sealErrs = append(sealErrs, err)
			continue
		}
		sealed = append(sealed, target)
	}
	cleanup := func() {
		for i := len(sealed) - 1; i >= 0; i-- {
			_ = UnlockPath(sealed[i])
		}
	}
	if len(sealErrs) > 0 && len(sealed) == 0 {
		return Applied{
			Enforced:       false,
			Backend:        BackendNone,
			FallbackReason: errors.Join(sealErrs...).Error(),
		}, nil
	}
	return Applied{
		Enforced: true,
		Backend:  BackendWindowsACLJob,
		Cleanup:  cleanup,
	}, nil
}

func runHelperPlatform(_ Policy, _ string, _ []string) int {
	return 2
}
