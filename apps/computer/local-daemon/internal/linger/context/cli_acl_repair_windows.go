//go:build windows

package lingercontext

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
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
)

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
	if limit <= 0 {
		return nil, nil
	}
	f, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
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
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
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
		if providerEntry.Type()&os.ModeSymlink != 0 || !providerEntry.IsDir() {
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
			if homeEntry.Type()&os.ModeSymlink != 0 || !homeEntry.IsDir() {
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

	closeAncestors, err := pinWindowsAncestors(absDir)
	if err != nil {
		return false, err
	}
	defer closeAncestors()

	dirHandle, err := openPinnedTargetForRepair(absDir)
	if err != nil {
		if isWindowsNotFound(err) {
			return false, nil
		}
		return false, err
	}
	defer windows.CloseHandle(dirHandle)

	if err := verifyPinnedTargetType(dirHandle, true); err != nil {
		return false, err
	}

	repaired := false
	skipped, execErr := sandbox.WithWindowsACLLeaseExclusion(absDir, func() error {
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
		// inheritance or has an empty DACL, or (in full mode) lacks owner
		// read/write/delete rights.
		dirNeedsRepair := dirState.emptyDACL ||
			(dirState.protected && !dirState.hasOwnerOICIRead) ||
			(!unreadableOnly && !dirState.hasOwnerFullControl)

		if dirNeedsRepair {
			if err := applyProtectedPrivateDirDACL(dirHandle, userSID); err != nil {
				return err
			}
			dirProtectedPrivate = true
			repaired = true
			reason := "missing_oici_inheritance"
			if dirState.emptyDACL {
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

		entries, readErr := readDirBounded(absDir, winACLMaxDirChildren)
		if readErr != nil {
			return readErr
		}
		for _, entry := range entries {
			if entry.Type()&os.ModeSymlink != 0 || entry.IsDir() || slices.Contains(namedFiles, strings.ToLower(entry.Name())) {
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
) (bool, error) {
	childHandle, err := openPinnedChildForRepair(dirHandle, childName)
	if err != nil {
		if isWindowsNotFound(err) || errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return false, nil
		}
		return false, err
	}
	defer windows.CloseHandle(childHandle)

	if err := verifyPinnedTargetType(childHandle, false); err != nil {
		// Never mutate reparse points, directories, or hard-linked files.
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

	needsRepair := state.emptyDACL || !state.hasOwnerRead
	reason := "empty_dacl"
	if !state.emptyDACL && !state.hasOwnerRead {
		reason = "unreadable_file_dacl"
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
	dacl, _, err := sd.DACL()
	if err != nil {
		return dirDACLState{}, err
	}
	state := dirDACLState{
		protected: control&windows.SE_DACL_PROTECTED != 0,
		emptyDACL: dacl == nil || dacl.AceCount == 0,
	}
	if state.emptyDACL {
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
		sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores SID inline at SidStart
		flags := ace.Header.AceFlags
		mask := expandGenericFileRights(uint32(ace.Mask))

		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			strictEligible = false
			if blocksDACLRepair(ace, userSID) {
				state.hasBlockingDeny = true
			}
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			strictEligible = false
			continue
		}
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
		return childFileDACLState{}, err
	}
	if dacl == nil || dacl.AceCount == 0 {
		return childFileDACLState{emptyDACL: true}, nil
	}
	var ownerEffective uint32
	var state childFileDACLState
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return childFileDACLState{}, err
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			if blocksDACLRepair(ace, userSID) {
				state.hasBlockingDeny = true
			}
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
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

// Preserve every explicit deny, including group and inherit-only ACEs,
// as well as inherited denies that apply directly to the owner.
func blocksDACLRepair(ace *windows.ACCESS_ALLOWED_ACE, userSID *windows.SID) bool {
	flags := ace.Header.AceFlags
	if flags&windows.INHERITED_ACE == 0 {
		return true
	}
	sid := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores SID inline at SidStart
	return flags&windows.INHERIT_ONLY_ACE == 0 && windows.EqualSid(sid, userSID)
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

// pinWindowsAncestors opens every ancestor directory without FILE_SHARE_DELETE
// and rejects reparse points so no ancestor can be swapped while inspecting or
// mutating target DACLs.
func pinWindowsAncestors(absTarget string) (func(), error) {
	parent := filepath.Dir(absTarget)
	var ancestors []string
	for {
		ancestors = append(ancestors, parent)
		next := filepath.Dir(parent)
		if next == parent {
			break
		}
		parent = next
	}
	handles := make([]windows.Handle, 0, len(ancestors))
	closeAll := func() {
		for i := len(handles) - 1; i >= 0; i-- {
			_ = windows.CloseHandle(handles[i])
		}
	}
	const flags = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	for i := len(ancestors) - 1; i >= 0; i-- {
		name, err := windows.UTF16PtrFromString(win32ExtendedRepairPath(ancestors[i]))
		if err != nil {
			closeAll()
			return nil, err
		}
		handle, err := openPinnedAncestorHandle(name, flags)
		if err != nil {
			closeAll()
			return nil, err
		}
		handles = append(handles, handle)
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
			closeAll()
			return nil, err
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			closeAll()
			return nil, errors.New("managed private path has unsafe ancestor")
		}
	}
	return closeAll, nil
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

// openPinnedTargetForRepair opens an absolute local target via NtCreateFile
// requesting exact FILE_READ_ATTRIBUTES|READ_CONTROL|WRITE_DAC without
// SYNCHRONIZE (which kernel32.CreateFile implicitly adds and which NTFS denies
// on owner-owned 0-ACE objects). FILE_OPEN_REPARSE_POINT ensures symlinks and
// junctions are never traversed.
func openPinnedTargetForRepair(absTarget string) (windows.Handle, error) {
	ntPath, err := windows.NewNTUnicodeString(`\??\` + absTarget)
	if err != nil {
		return 0, err
	}
	oa := &windows.OBJECT_ATTRIBUTES{
		Length:     uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		ObjectName: ntPath,
	}
	return ntOpenPinnedForRepair(oa)
}

// openPinnedChildForRepair opens a single child entry relative to the already
// pinned parent directory handle using NtCreateFile with FILE_OPEN_REPARSE_POINT
// and exact FILE_READ_ATTRIBUTES|READ_CONTROL|WRITE_DAC (no SYNCHRONIZE).
func openPinnedChildForRepair(dirHandle windows.Handle, childName string) (windows.Handle, error) {
	if childName == "" || childName == "." || childName == ".." || strings.ContainsAny(childName, `\/:`) {
		return 0, errors.New("invalid managed child filename")
	}
	ntName, err := windows.NewNTUnicodeString(childName)
	if err != nil {
		return 0, err
	}
	oa := &windows.OBJECT_ATTRIBUTES{
		Length:        uint32(unsafe.Sizeof(windows.OBJECT_ATTRIBUTES{})),
		RootDirectory: dirHandle,
		ObjectName:    ntName,
	}
	return ntOpenPinnedForRepair(oa)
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

func verifyPinnedTargetType(handle windows.Handle, wantDir bool) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("managed private target is a reparse point")
	}
	isDir := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if isDir != wantDir {
		return errors.New("managed private target type mismatch")
	}
	if !isDir && info.NumberOfLinks != 1 {
		return errors.New("managed private target has unexpected link count")
	}
	return nil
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
