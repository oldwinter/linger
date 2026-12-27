//go:build windows

package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const (
	disableMaxPrivilege = 0x1

	// Win32 file/directory access mask bits not exported by x/sys/windows.
	fileDeleteChild     = uint32(0x00000040)
	fileAllAccess       = uint32(0x001F01FF)
	fileAddFile         = uint32(windows.FILE_WRITE_DATA)
	fileAddSubdirectory = uint32(windows.FILE_APPEND_DATA)

	windowsReadExecuteMask = uint32(windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE)

	windowsWriteAccessMask = uint32(
		windows.FILE_WRITE_DATA |
			windows.FILE_APPEND_DATA |
			windows.FILE_WRITE_EA |
			windows.FILE_WRITE_ATTRIBUTES |
			fileDeleteChild |
			windows.DELETE |
			windows.WRITE_DAC |
			windows.WRITE_OWNER,
	)
)

type windowsSealedState struct {
	refCount     int
	origSDDL     string
	wasProtected bool
}

var (
	modAdvapi32               = windows.NewLazySystemDLL("advapi32.dll")
	procCreateRestrictedToken = modAdvapi32.NewProc("CreateRestrictedToken")
	windowsProbeOnce          sync.Once
	windowsProbeCaps          Capabilities

	windowsSealMu    sync.Mutex
	windowsSealState = make(map[string]*windowsSealedState)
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
// protected read-and-execute DACL while preserving non-write ACEs (such as
// Users or sandbox group read/execute grants) and snapshotting the original
// DACL and inheritance state so UnlockPath can restore it without permanent
// ACL damage. Concurrent seals on the same path are reference-counted.
func SealReadOnlyPath(path string) error {
	clean, apiPath, info, skip, err := inspectWindowsSealTarget(path)
	if err != nil || skip {
		return err
	}
	sid, err := privatefs.CurrentSID()
	if err != nil {
		return fmt.Errorf("resolve current SID: %w", err)
	}
	key := normalizeWindowsSealKey(clean)

	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()

	if state, ok := windowsSealState[key]; ok && state.refCount > 0 {
		state.refCount++
		return nil
	}

	origSDDL, wasProtected, sealedSDDL, err := snapshotAndBuildReadOnlySDDL(apiPath, sid, info.IsDir())
	if err != nil {
		return err
	}
	if err := applyWindowsSDDL(apiPath, sealedSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
		return err
	}
	windowsSealState[key] = &windowsSealedState{
		refCount:     1,
		origSDDL:     origSDDL,
		wasProtected: wasProtected,
	}
	return nil
}

// UnlockPath releases one seal reference on a Windows file or directory
// previously sealed with SealReadOnlyPath. When the final reference drops, it
// restores the original DACL and inheritance protection state; if no snapshot
// is held (for example after a prior process crash), it restores owner full
// control so the Daemon can cleanly update or remove managed files.
func UnlockPath(path string) error {
	clean := filepath.Clean(path)
	info, err := os.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			windowsSealMu.Lock()
			delete(windowsSealState, normalizeWindowsSealKey(clean))
			windowsSealMu.Unlock()
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0 {
		return nil
	}
	apiPath := win32SealPath(clean)
	key := normalizeWindowsSealKey(clean)

	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()

	if state, ok := windowsSealState[key]; ok {
		if state.refCount > 1 {
			state.refCount--
			return nil
		}
		restoreErr := restoreWindowsDACL(apiPath, state.origSDDL, state.wasProtected)
		delete(windowsSealState, key)
		return restoreErr
	}

	sid, err := privatefs.CurrentSID()
	if err != nil {
		return fmt.Errorf("resolve current SID: %w", err)
	}
	return setWindowsFullControlFallback(apiPath, sid.String(), info.IsDir())
}

func inspectWindowsSealTarget(path string) (clean, apiPath string, info os.FileInfo, skip bool, err error) {
	clean = filepath.Clean(path)
	info, err = os.Lstat(clean)
	if err != nil {
		return "", "", nil, false, err
	}
	// Do not mutate reparse points (symlinks, junctions, MSIX App Execution Aliases).
	if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0 {
		return clean, "", info, true, nil
	}
	return clean, win32SealPath(clean), info, false, nil
}

func normalizeWindowsSealKey(clean string) string {
	return strings.ToLower(filepath.Clean(clean))
}

func win32SealPath(clean string) string {
	if len(clean) < 248 || strings.HasPrefix(clean, `\\`) {
		return clean
	}
	return `\\?\` + clean
}

func snapshotAndBuildReadOnlySDDL(apiPath string, currentSID *windows.SID, isDir bool) (origSDDL string, wasProtected bool, sealedSDDL string, err error) {
	origSD, err := windows.GetNamedSecurityInfo(
		apiPath,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return "", false, "", err
	}
	control, _, err := origSD.Control()
	if err != nil {
		return "", false, "", err
	}
	wasProtected = control&windows.SE_DACL_PROTECTED != 0
	origDACL, _, err := origSD.DACL()
	if err != nil {
		return "", false, "", err
	}
	if wasProtected {
		origSDDL = origSD.String()
	} else if explicitSDDL, ok := buildUnprotectedRestoreSDDL(origDACL, isDir); ok {
		origSDDL = explicitSDDL
	} else {
		origSDDL = origSD.String()
	}
	sealedSDDL = buildReadOnlySealedSDDL(origDACL, currentSID, isDir)
	return origSDDL, wasProtected, sealedSDDL, nil
}

func buildUnprotectedRestoreSDDL(dacl *windows.ACL, isDir bool) (string, bool) {
	if dacl == nil {
		return "D:", true
	}
	var b strings.Builder
	b.WriteString("D:")
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return "", false
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			continue
		}
		aceType, ok := sddlAceType(ace.Header.AceType)
		if !ok {
			return "", false
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores the SID inline starting at SidStart
		flags := formatSDDLAceFlags(ace.Header.AceFlags, isDir, false)
		fmt.Fprintf(&b, "(%s;%s;0x%08x;;;%s)", aceType, flags, uint32(ace.Mask), aceSID.String())
	}
	return b.String(), true
}

func buildReadOnlySealedSDDL(origDACL *windows.ACL, currentSID *windows.SID, isDir bool) string {
	dirFlags := ""
	if isDir {
		dirFlags = "OICI"
	}
	fallback := fmt.Sprintf("D:P(A;%s;0x%08x;;;%s)(A;%s;FA;;;SY)", dirFlags, windowsReadExecuteMask, currentSID.String(), dirFlags)
	if origDACL == nil {
		return fallback
	}

	var denyACEs []string
	var allowACEs []string
	sawCurrentUser := false
	sawCurrentUserOICI := false
	sawSystem := false
	sawSystemOICI := false

	for i := uint32(0); i < uint32(origDACL.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(origDACL, i, &ace); err != nil {
			return fallback
		}
		if !isDir && ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		aceType, ok := sddlAceType(ace.Header.AceType)
		if !ok {
			return fallback
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores the SID inline starting at SidStart
		flags := formatSDDLAceFlags(ace.Header.AceFlags, isDir, true)
		hasOICI := ace.Header.AceFlags&windows.OBJECT_INHERIT_ACE != 0 && ace.Header.AceFlags&windows.CONTAINER_INHERIT_ACE != 0
		isInheritOnly := ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0

		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			denyACEs = append(denyACEs, fmt.Sprintf("(%s;%s;0x%08x;;;%s)", aceType, flags, uint32(ace.Mask), aceSID.String()))
			continue
		}

		mask := uint32(ace.Mask)
		if aceSID.IsWellKnown(windows.WinLocalSystemSid) {
			if !isInheritOnly {
				mask = expandFileGenericRights(mask) | fileAllAccess
				sawSystem = true
				if hasOICI {
					sawSystemOICI = true
				}
			}
			allowACEs = append(allowACEs, fmt.Sprintf("(A;%s;0x%08x;;;%s)", flags, mask, aceSID.String()))
			continue
		}

		mask = stripWindowsWriteRights(mask)
		if windows.EqualSid(aceSID, currentSID) && !isInheritOnly {
			mask |= windowsReadExecuteMask
			sawCurrentUser = true
			if hasOICI {
				sawCurrentUserOICI = true
			}
		}
		if mask == 0 {
			continue
		}
		allowACEs = append(allowACEs, fmt.Sprintf("(A;%s;0x%08x;;;%s)", flags, mask, aceSID.String()))
	}

	if !sawCurrentUser || (isDir && !sawCurrentUserOICI) {
		allowACEs = append(allowACEs, fmt.Sprintf("(A;%s;0x%08x;;;%s)", dirFlags, windowsReadExecuteMask, currentSID.String()))
	}
	if !sawSystem || (isDir && !sawSystemOICI) {
		allowACEs = append(allowACEs, fmt.Sprintf("(A;%s;FA;;;SY)", dirFlags))
	}

	var b strings.Builder
	b.WriteString("D:P")
	for _, entry := range denyACEs {
		b.WriteString(entry)
	}
	for _, entry := range allowACEs {
		b.WriteString(entry)
	}
	return b.String()
}

func sddlAceType(aceType uint8) (string, bool) {
	switch aceType {
	case windows.ACCESS_ALLOWED_ACE_TYPE:
		return "A", true
	case windows.ACCESS_DENIED_ACE_TYPE:
		return "D", true
	default:
		return "", false
	}
}

func formatSDDLAceFlags(aceFlags uint8, isDir, stripInherited bool) string {
	if !isDir {
		return ""
	}
	var b strings.Builder
	if aceFlags&windows.OBJECT_INHERIT_ACE != 0 {
		b.WriteString("OI")
	}
	if aceFlags&windows.CONTAINER_INHERIT_ACE != 0 {
		b.WriteString("CI")
	}
	if aceFlags&windows.NO_PROPAGATE_INHERIT_ACE != 0 {
		b.WriteString("NP")
	}
	if aceFlags&windows.INHERIT_ONLY_ACE != 0 {
		b.WriteString("IO")
	}
	if !stripInherited && aceFlags&windows.INHERITED_ACE != 0 {
		b.WriteString("ID")
	}
	return b.String()
}

func expandFileGenericRights(mask uint32) uint32 {
	if mask&windows.GENERIC_ALL != 0 {
		mask |= fileAllAccess
	}
	if mask&windows.GENERIC_READ != 0 {
		mask |= windows.FILE_GENERIC_READ
	}
	if mask&windows.GENERIC_WRITE != 0 {
		mask |= windows.FILE_GENERIC_WRITE
	}
	if mask&windows.GENERIC_EXECUTE != 0 {
		mask |= windows.FILE_GENERIC_EXECUTE
	}
	mask &^= windows.GENERIC_ALL | windows.GENERIC_READ | windows.GENERIC_WRITE | windows.GENERIC_EXECUTE
	return mask
}

func stripWindowsWriteRights(mask uint32) uint32 {
	expanded := expandFileGenericRights(mask)
	return expanded &^ windowsWriteAccessMask
}

func restoreWindowsDACL(apiPath, origSDDL string, wasProtected bool) error {
	var flag windows.SECURITY_INFORMATION = windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	if wasProtected {
		flag = windows.PROTECTED_DACL_SECURITY_INFORMATION
	}
	return applyWindowsSDDL(apiPath, origSDDL, flag)
}

func setWindowsFullControlFallback(apiPath, sid string, isDir bool) error {
	flags := ""
	if isDir {
		flags = "OICI"
	}
	sddl := fmt.Sprintf("O:%sD:P(A;%s;FA;;;%s)(A;%s;FA;;;SY)", sid, flags, sid, flags)
	return applyWindowsSDDL(apiPath, sddl, windows.PROTECTED_DACL_SECURITY_INFORMATION)
}

func applyWindowsSDDL(apiPath, sddl string, protectFlag windows.SECURITY_INFORMATION) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if dacl == nil {
		return errors.New("security descriptor has no DACL")
	}
	return windows.SetNamedSecurityInfo(
		apiPath,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|protectFlag,
		nil,
		nil,
		dacl,
		nil,
	)
}

func isAlreadyNonWritable(apiPath string, isDir bool) bool {
	name, err := windows.UTF16PtrFromString(apiPath)
	if err != nil {
		return false
	}
	flags := uint32(windows.FILE_FLAG_OPEN_REPARSE_POINT)
	probes := []uint32{
		windows.FILE_WRITE_DATA,
		windows.FILE_APPEND_DATA,
		windows.FILE_WRITE_EA,
		windows.FILE_WRITE_ATTRIBUTES,
		windows.DELETE,
		windows.WRITE_DAC,
		windows.WRITE_OWNER,
	}
	if isDir {
		flags |= windows.FILE_FLAG_BACKUP_SEMANTICS
		probes = []uint32{
			fileAddFile,
			fileAddSubdirectory,
			fileDeleteChild,
			windows.FILE_WRITE_EA,
			windows.FILE_WRITE_ATTRIBUTES,
			windows.DELETE,
			windows.WRITE_DAC,
			windows.WRITE_OWNER,
		}
	}
	for _, access := range probes {
		handle, err := windows.CreateFile(
			name,
			access,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
			nil,
			windows.OPEN_EXISTING,
			flags,
			0,
		)
		if err == nil {
			_ = windows.CloseHandle(handle)
			return false
		}
		if !errors.Is(err, windows.ERROR_ACCESS_DENIED) && !errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD) {
			return false
		}
	}
	return true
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
	// Deduplicate and order targets deepest-first so children snapshot their
	// original DACLs before any parent directory is sealed, and Cleanup unlocks
	// shallowest-first (parents before children) so unprotected children
	// re-inherit from an already-restored parent.
	seen := make(map[string]struct{}, len(policy.ReadOnlyPaths))
	type sealCandidate struct {
		path  string
		isDir bool
		depth int
	}
	candidates := make([]sealCandidate, 0, len(policy.ReadOnlyPaths))
	for _, raw := range policy.ReadOnlyPaths {
		target := filepath.Clean(strings.TrimSpace(raw))
		if target == "" || !filepath.IsAbs(target) {
			continue
		}
		key := normalizeWindowsSealKey(target)
		if _, dup := seen[key]; dup {
			continue
		}
		info, statErr := os.Lstat(target)
		if statErr != nil {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0 {
			continue
		}
		seen[key] = struct{}{}
		candidates = append(candidates, sealCandidate{
			path:  target,
			isDir: info.IsDir(),
			depth: strings.Count(target, string(os.PathSeparator)),
		})
	}
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].depth != candidates[j].depth {
			return candidates[i].depth > candidates[j].depth
		}
		if len(candidates[i].path) != len(candidates[j].path) {
			return len(candidates[i].path) > len(candidates[j].path)
		}
		return candidates[i].path < candidates[j].path
	})

	sealed := make([]string, 0, len(candidates))
	alreadyEnforced := 0
	var sealErrs []error
	for _, candidate := range candidates {
		if err := SealReadOnlyPath(candidate.path); err != nil {
			if (errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PRIVILEGE_NOT_HELD)) &&
				isAlreadyNonWritable(win32SealPath(candidate.path), candidate.isDir) {
				alreadyEnforced++
				continue
			}
			sealErrs = append(sealErrs, err)
			continue
		}
		sealed = append(sealed, candidate.path)
	}
	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			for i := len(sealed) - 1; i >= 0; i-- {
				_ = UnlockPath(sealed[i])
			}
		})
	}
	if len(sealErrs) > 0 && len(sealed) == 0 && alreadyEnforced == 0 {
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
