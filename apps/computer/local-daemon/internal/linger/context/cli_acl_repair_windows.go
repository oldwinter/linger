//go:build windows

package lingercontext

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"golang.org/x/sys/windows"
)

const (
	winACLFileAllAccess   = uint32(0x001f01ff)
	winACLDirInheritFlags = uint8(windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE)
	winACLShareReadWrite  = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE
	winACLMaxDirChildren  = 128

	winACLScopeContextViewCLI    = "context_view_cli"
	winACLScopeRuntimeHomeConfig = "runtime_home_config"
)

var (
	// Independent per-root startup scan budgets so a large context-views tree
	// cannot starve runtime-homes repair.
	winACLContextViewScanBudget = 2048
	winACLRuntimeHomeScanBudget = 2048

	// Test seam; never mutated in production.
	getRepairFileInfoByHandleFn = windows.GetFileInformationByHandle
)

func windowsFileIdentityFromInfo(info windows.ByHandleFileInformation) sandbox.WindowsFileIdentity {
	return sandbox.WindowsFileIdentity{
		VolumeSerialNumber: info.VolumeSerialNumber,
		FileIndexHigh:      info.FileIndexHigh,
		FileIndexLow:       info.FileIndexLow,
	}
}

// RepairLegacyManagedWindowsACLs scans daemon-managed private directories under
// stateDirectory on Windows (context-views/*/workspace/.teamhub/cli and
// runtime-homes/*/*/.linger-config) with independent per-root budgets and
// repairs non-inheritable protected DACLs and inaccessible regular child files.
// User workspace grants and Desktop-owned checksummed bundles under
// store/runtime/teamhub-cli/<sha> (managed by apps/desktop/src/main/runtime-staging.ts)
// are outside daemon ownership and are never inspected or modified.
func RepairLegacyManagedWindowsACLs(stateDirectory string) {
	trimmed := strings.TrimSpace(stateDirectory)
	if trimmed == "" {
		return
	}
	cleanState := filepath.Clean(trimmed)
	repairManagedContextViewCLIDirs(filepath.Join(cleanState, "context-views"), winACLContextViewScanBudget)
	repairManagedRuntimeHomeConfigDirs(filepath.Join(cleanState, "runtime-homes"), winACLRuntimeHomeScanBudget)
}

func readDirBounded(dir string, limit int) ([]os.DirEntry, error) {
	return readDirBoundedVerified(dir, nil, limit)
}

func readDirBoundedPinned(dir string, expectedID sandbox.WindowsFileIdentity, limit int) ([]os.DirEntry, error) {
	return readDirBoundedVerified(dir, &expectedID, limit)
}

func readDirBoundedVerified(dir string, expectedID *sandbox.WindowsFileIdentity, limit int) ([]os.DirEntry, error) {
	if limit <= 0 {
		return nil, nil
	}
	absDir, err := localAbsoluteWindowsPath(dir)
	if err != nil {
		return nil, err
	}
	name, err := windows.UTF16PtrFromString(win32ExtendedRepairPath(absDir))
	if err != nil {
		return nil, err
	}
	shareMode := uint32(windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE)
	if expectedID != nil {
		shareMode = winACLShareReadWrite
	}
	const openFlags = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	handle, err := windows.CreateFile(
		name,
		windows.FILE_GENERIC_READ,
		shareMode,
		nil,
		windows.OPEN_EXISTING,
		openFlags,
		0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: dir, Err: err}
	}
	var info windows.ByHandleFileInformation
	if err := getRepairFileInfoByHandleFn(handle, &info); err != nil {
		_ = windows.CloseHandle(handle)
		return nil, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		_ = windows.CloseHandle(handle)
		return nil, errors.New("managed private directory is unsafe")
	}
	if expectedID != nil {
		actualID := windowsFileIdentityFromInfo(info)
		if !expectedID.Valid() || !actualID.Valid() || actualID != *expectedID {
			_ = windows.CloseHandle(handle)
			return nil, errors.New("managed private directory identity changed during enumeration")
		}
	}
	f := os.NewFile(uintptr(handle), dir)
	defer f.Close()
	entries, err := f.ReadDir(limit)
	if errors.Is(err, io.EOF) {
		return entries, nil
	}
	return entries, err
}

func managedChildFileKind(scope, childName string) string {
	if scope == winACLScopeRuntimeHomeConfig {
		return "runtime_config_file"
	}
	switch strings.ToLower(childName) {
	case "config.json":
		return "cli_config"
	case "run.json":
		return "cli_run"
	case "token":
		return "cli_token"
	default:
		return "managed_file"
	}
}

func repairManagedContextViewCLIDirs(contextViewsRoot string, budget int) {
	if budget <= 0 {
		return
	}
	entries, err := readDirBounded(contextViewsRoot, budget)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if budget <= 0 {
			return
		}
		budget--
		if entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || !entry.IsDir() {
			continue
		}
		cliDir := filepath.Join(contextViewsRoot, entry.Name(), "workspace", ".teamhub", "cli")
		_, _ = repairLegacyPrivateDir(cliDir, winACLScopeContextViewCLI, false)
	}
}

func repairManagedRuntimeHomeConfigDirs(runtimeHomesRoot string, budget int) {
	if budget <= 0 {
		return
	}
	providers, err := readDirBounded(runtimeHomesRoot, budget)
	if err != nil {
		return
	}
	for _, providerEntry := range providers {
		if budget <= 0 {
			return
		}
		budget--
		if providerEntry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || !providerEntry.IsDir() {
			continue
		}
		if budget <= 0 {
			return
		}
		providerDir := filepath.Join(runtimeHomesRoot, providerEntry.Name())
		homes, err := readDirBounded(providerDir, budget)
		if err != nil {
			continue
		}
		for _, homeEntry := range homes {
			if budget <= 0 {
				return
			}
			budget--
			if homeEntry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || !homeEntry.IsDir() {
				continue
			}
			cfgDir := filepath.Join(providerDir, homeEntry.Name(), ".linger-config")
			_, _ = repairLegacyPrivateDir(cfgDir, winACLScopeRuntimeHomeConfig, false)
		}
	}
}

// repairLegacyCLIDirectory inspects workspace/.teamhub/cli on Windows and heals
// damaged owner-owned DACLs while preserving strict protected owner+SYSTEM
// isolation. When unreadableOnly is true, regular child files are repaired only
// if the current user cannot read them, avoiding interference with active
// read-only sandbox seals.
func repairLegacyCLIDirectory(workspace string, unreadableOnly bool) (bool, error) {
	trimmed := strings.TrimSpace(workspace)
	if trimmed == "" {
		return false, nil
	}
	cliDir := filepath.Join(filepath.Clean(trimmed), ".teamhub", "cli")
	return repairLegacyPrivateDir(cliDir, winACLScopeContextViewCLI, unreadableOnly)
}

func repairLegacyPrivateDir(dir, scope string, unreadableOnly bool) (bool, error) {
	absDir, err := localAbsoluteWindowsPath(dir)
	if err != nil {
		return false, err
	}
	if sandbox.HasActiveWindowsACLLease(absDir) {
		return false, nil
	}
	if _, statErr := os.Lstat(absDir); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return false, nil
		}
		return false, statErr
	}

	userSID, err := privatefs.CurrentSID()
	if err != nil {
		return false, err
	}
	systemSID, err := windows.CreateWellKnownSid(windows.WinLocalSystemSid)
	if err != nil {
		return false, err
	}

	ancestors, err := pinWindowsAncestors(absDir)
	if err != nil {
		return false, err
	}
	defer ancestors.Close()

	dirHandle, err := openPinnedTargetForRepair(ancestors.immediateParent(), filepath.Base(absDir))
	if err != nil {
		if isWindowsNotFound(err) {
			return false, nil
		}
		return false, err
	}
	defer windows.CloseHandle(dirHandle)

	// Re-verify every pinned ancestor handle immediately after opening
	// dirHandle so an in-place FSCTL_SET_REPARSE_POINT race cannot redirect
	// DACL repair onto another directory.
	if err := ancestors.verify(); err != nil {
		return false, err
	}

	dirID, err := verifyPinnedTargetType(dirHandle, true)
	if err != nil {
		return false, err
	}

	leaseFileIDs := make([]sandbox.WindowsFileIdentity, 0, 1+len(ancestors.handles))
	if dirID.Valid() {
		leaseFileIDs = append(leaseFileIDs, dirID)
	}
	leaseFileIDs = append(leaseFileIDs, ancestors.fileIdentities()...)

	repaired := false
	skipped, execErr := sandbox.WithWindowsACLLeaseExclusionScoped(absDir, leaseFileIDs, func(hasActiveFileID func(sandbox.WindowsFileIdentity) bool) error {
		dirSD, err := windows.GetSecurityInfo(
			dirHandle,
			windows.SE_FILE_OBJECT,
			windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
		)
		if err != nil {
			return err
		}
		if !isOwnedByCurrentUser(dirSD, userSID) {
			return errors.New("managed private directory is not owned by the current user")
		}

		dirState, err := inspectDirDACL(dirSD, userSID, systemSID)
		if err != nil {
			return err
		}
		if dirState.hasBlockingDeny {
			return nil
		}

		dirProtectedPrivate := dirState.isStrictProtectedPrivateOICI

		// Repair a protected directory whose DACL lost propagating (OI)(CI)
		// inheritance or has a NULL/empty DACL, or (in full mode) lacks owner
		// read/write/delete rights.
		dirNeedsRepair := dirState.nullDACL ||
			dirState.emptyDACL ||
			(dirState.protected && !dirState.hasOwnerOICIRead) ||
			(!unreadableOnly && !dirState.hasOwnerFullControl)

		if dirNeedsRepair {
			if err := applyProtectedPrivateDirDACL(dirHandle, userSID); err != nil {
				return err
			}
			dirProtectedPrivate = true
			repaired = true
			reason := "missing_oici_inheritance"
			if dirState.nullDACL {
				reason = "null_dacl"
			} else if dirState.emptyDACL {
				reason = "empty_dacl"
			} else if !dirState.hasOwnerFullControl {
				reason = "missing_owner_full_control"
			}
			slog.Warn("linger.context.windows_acl_repaired",
				"scope", scope,
				"kind", "directory",
				"reason", reason,
			)
		}

		repairChild := func(childName string) error {
			childRepaired, childErr := repairLegacyPrivateChild(
				dirHandle,
				scope,
				childName,
				userSID,
				&dirProtectedPrivate,
				unreadableOnly,
				hasActiveFileID,
			)
			repaired = repaired || childRepaired
			return childErr
		}

		// Resolve must be able to reach the CLI files even when unrelated
		// entries exhaust the bounded directory scan.
		var namedFiles []string
		if scope == winACLScopeContextViewCLI {
			namedFiles = []string{"config.json", "run.json", "token"}
			for _, name := range namedFiles {
				if err := repairChild(name); err != nil {
					return err
				}
			}
		}

		entries, readErr := readDirBoundedPinned(absDir, dirID, winACLMaxDirChildren)
		if readErr != nil {
			return readErr
		}
		for _, entry := range entries {
			if entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || entry.IsDir() || slices.Contains(namedFiles, strings.ToLower(entry.Name())) {
				continue
			}
			if err := repairChild(entry.Name()); err != nil {
				return err
			}
		}

		return nil
	})
	if skipped {
		return false, nil
	}
	return repaired, execErr
}

func repairLegacyPrivateChild(
	dirHandle windows.Handle,
	scope, childName string,
	userSID *windows.SID,
	dirProtectedPrivate *bool,
	unreadableOnly bool,
	hasActiveFileID func(sandbox.WindowsFileIdentity) bool,
) (bool, error) {
	childHandle, err := openPinnedChildForRepair(dirHandle, childName)
	if err != nil {
		if isWindowsNotFound(err) || errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return false, nil
		}
		return false, err
	}
	defer windows.CloseHandle(childHandle)

	childID, err := verifyPinnedTargetType(childHandle, false)
	if err != nil {
		// Never mutate reparse points, directories, or hard-linked files.
		return false, nil
	}
	if hasActiveFileID != nil && childID.Valid() && hasActiveFileID(childID) {
		return false, nil
	}

	sd, err := windows.GetSecurityInfo(
		childHandle,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return false, err
	}
	if !isOwnedByCurrentUser(sd, userSID) {
		return false, nil
	}

	state, err := inspectChildFileDACL(sd, userSID)
	if err != nil || state.hasBlockingDeny {
		return false, err
	}

	needsRepair := state.nullDACL || state.emptyDACL || !state.hasOwnerRead
	reason := "unreadable_file_dacl"
	if state.nullDACL {
		reason = "null_dacl"
	} else if state.emptyDACL {
		reason = "empty_dacl"
	}
	if !needsRepair && !unreadableOnly && !state.hasOwnerWriteDelete {
		needsRepair = true
		reason = "readonly_file_dacl"
	}
	if !needsRepair {
		return false, nil
	}

	// Keep future inheritance (including a sandbox seal/unlock) private.
	if !*dirProtectedPrivate {
		if err := applyProtectedPrivateDirDACL(dirHandle, userSID); err != nil {
			return false, err
		}
		*dirProtectedPrivate = true
		slog.Warn("linger.context.windows_acl_repaired",
			"scope", scope,
			"kind", "directory",
			"reason", "protect_parent_before_child_inherit",
		)
	}

	if err := applyPrivateChildDACL(childHandle, userSID); err != nil {
		return false, err
	}
	slog.Warn("linger.context.windows_acl_repaired",
		"scope", scope,
		"kind", "file",
		"file_kind", managedChildFileKind(scope, childName),
		"reason", reason,
	)
	return true, nil
}

type dirDACLState struct {
	protected                    bool
	nullDACL                     bool
	emptyDACL                    bool
	hasBlockingDeny              bool
	hasOwnerOICIRead             bool
	hasOwnerFullControl          bool
	isStrictProtectedPrivateOICI bool
}

func inspectDirDACL(sd *windows.SECURITY_DESCRIPTOR, userSID, systemSID *windows.SID) (dirDACLState, error) {
	if sd == nil {
		return dirDACLState{}, errors.New("security descriptor unavailable")
	}
	control, _, err := sd.Control()
	if err != nil {
		return dirDACLState{}, err
	}
	protected := control&windows.SE_DACL_PROTECTED != 0
	dacl, _, err := sd.DACL()
	if err != nil {
		if errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
			return dirDACLState{
				protected: protected,
				nullDACL:  true,
			}, nil
		}
		return dirDACLState{}, err
	}
	state := dirDACLState{
		protected: protected,
		nullDACL:  dacl == nil,
		emptyDACL: dacl != nil && dacl.AceCount == 0,
	}
	if state.nullDACL || state.emptyDACL {
		return state, nil
	}

	var ownerEffective uint32
	strictEligible := state.protected && dacl.AceCount == 2
	strictHasUser := false
	strictHasSystem := false

	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return dirDACLState{}, err
		}
		if blocksDACLRepair(ace.Header.AceType) {
			strictEligible = false
			state.hasBlockingDeny = true
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores SID inline at SidStart
		flags := ace.Header.AceFlags
		mask := expandGenericFileRights(uint32(ace.Mask))
		if windows.EqualSid(sid, userSID) {
			if flags&windows.INHERIT_ONLY_ACE == 0 {
				ownerEffective |= mask
			}
			if flags&winACLDirInheritFlags == winACLDirInheritFlags &&
				flags&windows.NO_PROPAGATE_INHERIT_ACE == 0 &&
				mask&windows.FILE_GENERIC_READ == windows.FILE_GENERIC_READ {
				state.hasOwnerOICIRead = true
			}
			if flags == winACLDirInheritFlags && mask&winACLFileAllAccess == winACLFileAllAccess {
				strictHasUser = true
			} else {
				strictEligible = false
			}
		} else if windows.EqualSid(sid, systemSID) {
			if flags == winACLDirInheritFlags && mask&winACLFileAllAccess == winACLFileAllAccess {
				strictHasSystem = true
			} else {
				strictEligible = false
			}
		} else {
			strictEligible = false
		}
	}

	const (
		winACLFileAddFile     = uint32(0x0002) // FILE_ADD_FILE / FILE_WRITE_DATA
		winACLFileDeleteChild = uint32(0x0040) // FILE_DELETE_CHILD
		requiredDirRights     = windows.FILE_LIST_DIRECTORY | winACLFileAddFile | winACLFileDeleteChild | windows.DELETE
	)
	state.hasOwnerFullControl = ownerEffective&requiredDirRights == requiredDirRights
	state.isStrictProtectedPrivateOICI = strictEligible && strictHasUser && strictHasSystem
	return state, nil
}

type childFileDACLState struct {
	nullDACL            bool
	emptyDACL           bool
	hasBlockingDeny     bool
	hasOwnerRead        bool
	hasOwnerWriteDelete bool
}

func inspectChildFileDACL(sd *windows.SECURITY_DESCRIPTOR, userSID *windows.SID) (childFileDACLState, error) {
	if sd == nil {
		return childFileDACLState{}, errors.New("security descriptor unavailable")
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		if errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
			return childFileDACLState{nullDACL: true}, nil
		}
		return childFileDACLState{}, err
	}
	if dacl == nil {
		return childFileDACLState{nullDACL: true}, nil
	}
	if dacl.AceCount == 0 {
		return childFileDACLState{emptyDACL: true}, nil
	}
	var ownerEffective uint32
	var state childFileDACLState
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return childFileDACLState{}, err
		}
		if blocksDACLRepair(ace.Header.AceType) {
			state.hasBlockingDeny = true
			continue
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores SID inline at SidStart
		if windows.EqualSid(sid, userSID) {
			ownerEffective |= expandGenericFileRights(uint32(ace.Mask))
		}
	}
	const requiredWriteDelete = windows.FILE_READ_DATA | windows.FILE_WRITE_DATA | windows.FILE_WRITE_ATTRIBUTES | windows.DELETE
	state.hasOwnerRead = ownerEffective&windows.FILE_READ_DATA == windows.FILE_READ_DATA
	state.hasOwnerWriteDelete = ownerEffective&requiredWriteDelete == requiredWriteDelete
	return state, nil
}

// Fail closed on any ACCESS_DENIED_ACE_TYPE (explicit or inherited, regardless
// of SID or flags) and on any non-ACCESS_ALLOWED_ACE_TYPE (such as callback,
// conditional, or object ACEs: 0x06, 0x0A, 0x0C) so repair never strips
// security restrictions it cannot model.
func blocksDACLRepair(aceType uint8) bool {
	return aceType != windows.ACCESS_ALLOWED_ACE_TYPE
}

// SetSecurityInfo would propagate to unverified descendants, including
// hardlinks. SetKernelObjectSecurity changes only the pinned object.
func applyProtectedPrivateDirDACL(handle windows.Handle, userSID *windows.SID) error {
	sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf("D:P(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)", userSID))
	if err != nil {
		return err
	}
	return windows.SetKernelObjectSecurity(handle, windows.DACL_SECURITY_INFORMATION, sd)
}

func applyPrivateChildDACL(handle windows.Handle, userSID *windows.SID) error {
	// Materialize the parent's two grants as inherited ACEs so a later
	// read-only directory seal can replace them without leaving write access.
	sd, err := windows.SecurityDescriptorFromString(fmt.Sprintf("D:AI(A;ID;FA;;;%s)(A;ID;FA;;;SY)", userSID))
	if err != nil {
		return err
	}
	return windows.SetKernelObjectSecurity(handle, windows.DACL_SECURITY_INFORMATION, sd)
}

func localAbsoluteWindowsPath(raw string) (string, error) {
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(abs, `\\`) {
		return "", errors.New("Windows ACL repair requires a local filesystem path")
	}
	// Reject alternate data streams (any ':' after the drive specifier).
	if len(abs) >= 2 && abs[1] == ':' {
		if strings.ContainsRune(abs[2:], ':') {
			return "", errors.New("Windows ACL repair rejects alternate data streams")
		}
	} else if strings.ContainsRune(abs, ':') {
		return "", errors.New("Windows ACL repair rejects alternate data streams")
	}
	return abs, nil
}

func win32ExtendedRepairPath(cleanAbs string) string {
	if len(cleanAbs) < 248 || strings.HasPrefix(cleanAbs, `\\?\`) {
		return cleanAbs
	}
	return `\\?\` + cleanAbs
}

type pinnedWindowsAncestors struct {
	handles []windows.Handle
	ids     []sandbox.WindowsFileIdentity
}

func (p *pinnedWindowsAncestors) Close() {
	if p == nil {
		return
	}
	for i := len(p.handles) - 1; i >= 0; i-- {
		if p.handles[i] != 0 && p.handles[i] != windows.InvalidHandle {
			_ = windows.CloseHandle(p.handles[i])
		}
	}
	p.handles = nil
	p.ids = nil
}

func (p *pinnedWindowsAncestors) immediateParent() windows.Handle {
	if p == nil || len(p.handles) == 0 {
		return 0
	}
	return p.handles[len(p.handles)-1]
}

// verify re-checks every retained ancestor handle via GetFileInformationByHandle
// to rule out in-place FSCTL_SET_REPARSE_POINT conversion raced after initial
// pinning, and refreshes the verified NTFS File-IDs.
func (p *pinnedWindowsAncestors) verify() error {
	if p == nil || len(p.handles) == 0 {
		return errors.New("managed private path has no pinned ancestors")
	}
	ids := make([]sandbox.WindowsFileIdentity, 0, len(p.handles))
	for _, handle := range p.handles {
		var info windows.ByHandleFileInformation
		if err := getRepairFileInfoByHandleFn(handle, &info); err != nil {
			return err
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			return errors.New("managed private path has unsafe ancestor")
		}
		if id := windowsFileIdentityFromInfo(info); id.Valid() {
			ids = append(ids, id)
		}
	}
	p.ids = ids
	return nil
}

func (p *pinnedWindowsAncestors) fileIdentities() []sandbox.WindowsFileIdentity {
	if p == nil || len(p.ids) == 0 {
		return nil
	}
	return append([]sandbox.WindowsFileIdentity(nil), p.ids...)
}

// pinWindowsAncestors opens every ancestor directory without FILE_SHARE_DELETE,
// rejects reparse points, and retains the open ancestor handles so callers can
// open the target relative to its immediate parent and re-verify every ancestor
// handle after opening the target.
func pinWindowsAncestors(absTarget string) (*pinnedWindowsAncestors, error) {
	parent := filepath.Dir(absTarget)
	if parent == absTarget {
		return nil, errors.New("managed private path cannot be a volume root")
	}
	var ancestors []string
	for {
		ancestors = append(ancestors, parent)
		next := filepath.Dir(parent)
		if next == parent {
			break
		}
		parent = next
	}
	pinned := &pinnedWindowsAncestors{
		handles: make([]windows.Handle, 0, len(ancestors)),
		ids:     make([]sandbox.WindowsFileIdentity, 0, len(ancestors)),
	}
	const flags = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	for i := len(ancestors) - 1; i >= 0; i-- {
		name, err := windows.UTF16PtrFromString(win32ExtendedRepairPath(ancestors[i]))
		if err != nil {
			pinned.Close()
			return nil, err
		}
		handle, err := openPinnedAncestorHandle(name, flags)
		if err != nil {
			pinned.Close()
			return nil, err
		}
		pinned.handles = append(pinned.handles, handle)
		var info windows.ByHandleFileInformation
		if err := getRepairFileInfoByHandleFn(handle, &info); err != nil {
			pinned.Close()
			return nil, err
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			pinned.Close()
			return nil, errors.New("managed private path has unsafe ancestor")
		}
		if id := windowsFileIdentityFromInfo(info); id.Valid() {
			pinned.ids = append(pinned.ids, id)
		}
	}
	return pinned, nil
}

func openPinnedAncestorHandle(name *uint16, flags uint32) (windows.Handle, error) {
	handle, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES|windows.FILE_LIST_DIRECTORY, winACLShareReadWrite, nil, windows.OPEN_EXISTING, flags, 0)
	if err == nil || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return handle, err
	}
	handle, err = windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES|windows.FILE_TRAVERSE, winACLShareReadWrite, nil, windows.OPEN_EXISTING, flags, 0)
	if err == nil || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return handle, err
	}
	return windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES, winACLShareReadWrite, nil, windows.OPEN_EXISTING, flags, 0)
}

func normalizeNTStatusError(err error) error {
	if err == nil {
		return nil
	}
	var status windows.NTStatus
	if errors.As(err, &status) {
		return status.Errno()
	}
	return err
}

func buildRepairObjectAttributes(root windows.Handle, objectName *windows.NTUnicodeString) *windows.OBJECT_ATTRIBUTES {
	return &windows.OBJECT_ATTRIBUTES{
		Length:        uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: root,
		ObjectName:    objectName,
		Attributes:    windows.OBJ_CASE_INSENSITIVE,
	}
}

// openPinnedTargetForRepair opens targetName strictly relative to the already
// pinned immediate parent directory handle via NtCreateFile requesting exact
// FILE_READ_ATTRIBUTES|READ_CONTROL|WRITE_DAC without SYNCHRONIZE (which
// kernel32.CreateFile implicitly adds and which NTFS denies on owner-owned
// 0-ACE objects). OBJ_CASE_INSENSITIVE preserves standard Windows matching,
// and FILE_OPEN_REPARSE_POINT ensures symlinks and junctions are never
// traversed.
func openPinnedTargetForRepair(parentHandle windows.Handle, targetName string) (windows.Handle, error) {
	if parentHandle == 0 || parentHandle == windows.InvalidHandle {
		return 0, errors.New("missing pinned parent handle for managed target")
	}
	return openPinnedChildForRepair(parentHandle, targetName)
}

// openPinnedChildForRepair opens a single child entry relative to the already
// pinned parent directory handle using NtCreateFile with OBJ_CASE_INSENSITIVE,
// FILE_OPEN_REPARSE_POINT, and exact FILE_READ_ATTRIBUTES|READ_CONTROL|WRITE_DAC
// (no SYNCHRONIZE).
func openPinnedChildForRepair(dirHandle windows.Handle, childName string) (windows.Handle, error) {
	if childName == "" || childName == "." || childName == ".." || strings.ContainsAny(childName, `\/:`) {
		return 0, errors.New("invalid managed child filename")
	}
	ntName, err := windows.NewNTUnicodeString(childName)
	if err != nil {
		return 0, err
	}
	oa := buildRepairObjectAttributes(dirHandle, ntName)
	handle, err := ntOpenPinnedForRepair(oa)
	runtime.KeepAlive(ntName)
	return handle, err
}

func ntOpenPinnedForRepair(oa *windows.OBJECT_ATTRIBUTES) (windows.Handle, error) {
	var handle windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	err := windows.NtCreateFile(
		&handle,
		windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL|windows.WRITE_DAC,
		oa,
		&iosb,
		nil,
		0,
		winACLShareReadWrite,
		windows.FILE_OPEN,
		windows.FILE_OPEN_REPARSE_POINT,
		0,
		0,
	)
	if err != nil {
		return 0, normalizeNTStatusError(err)
	}
	return handle, nil
}

func verifyPinnedTargetType(handle windows.Handle, wantDir bool) (sandbox.WindowsFileIdentity, error) {
	var info windows.ByHandleFileInformation
	if err := getRepairFileInfoByHandleFn(handle, &info); err != nil {
		return sandbox.WindowsFileIdentity{}, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return sandbox.WindowsFileIdentity{}, errors.New("managed private target is a reparse point")
	}
	isDir := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if isDir != wantDir {
		return sandbox.WindowsFileIdentity{}, errors.New("managed private target type mismatch")
	}
	if !isDir && info.NumberOfLinks != 1 {
		return sandbox.WindowsFileIdentity{}, errors.New("managed private target has unexpected link count")
	}
	return windowsFileIdentityFromInfo(info), nil
}

func isOwnedByCurrentUser(sd *windows.SECURITY_DESCRIPTOR, userSID *windows.SID) bool {
	if sd == nil || userSID == nil {
		return false
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return false
	}
	return isManagedWindowsOwner(owner, userSID, currentUserIsAdministrator)
}

func isManagedWindowsOwner(owner, userSID *windows.SID, isAdministrator func() bool) bool {
	return windows.EqualSid(owner, userSID) ||
		owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) && isAdministrator()
}

func currentUserIsAdministrator() bool {
	administrators, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return false
	}
	if member, err := windows.Token(0).IsMember(administrators); err == nil && member {
		return true
	}
	linked, err := windows.GetCurrentProcessToken().GetLinkedToken()
	if err != nil {
		return false
	}
	defer linked.Close()
	member, err := linked.IsMember(administrators)
	return err == nil && member
}

func expandGenericFileRights(mask uint32) uint32 {
	if mask&windows.GENERIC_ALL != 0 {
		mask |= winACLFileAllAccess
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
	return mask
}

func isWindowsNotFound(err error) bool {
	return errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
}
