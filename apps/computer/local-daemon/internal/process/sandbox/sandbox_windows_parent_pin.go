//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

const (
	// Strict whitelist for this-folder rights on a pinned writable ancestor
	// directory (0x001201BF for FA): preserves read, execute/traverse, file
	// and subdirectory creation, and metadata writes while stripping
	// FILE_DELETE_CHILD, DELETE, WRITE_DAC, and WRITE_OWNER.
	windowsParentPinDirMask uint32 = windowsReadExecuteMask |
		fileAddFile |
		fileAddSubdirectory |
		windows.FILE_WRITE_EA |
		windows.FILE_WRITE_ATTRIBUTES
)

var currentWindowsUserSIDFn = privatefs.CurrentSID

type windowsDACLSnapshot struct {
	origSDDL      string
	wasProtected  bool
	readOnlySDDL  string
	parentPinSDDL string
}

// stripWindowsParentPinRights strictly whitelists non-destructive directory
// rights on a pinned parent folder, removing FILE_DELETE_CHILD, DELETE,
// WRITE_DAC, WRITE_OWNER, MAXIMUM_ALLOWED, ACCESS_SYSTEM_SECURITY, and
// reserved bits without escalating narrower rights (for example FR stays FR).
func stripWindowsParentPinRights(mask uint32) uint32 {
	return expandFileGenericRights(mask) & windowsParentPinDirMask
}

// snapshotWindowsDACLFromHandle captures the pre-seal security descriptor and
// builds the attenuated read-only SDDL (plus the split parent-pin SDDL for
// directories) from the untouched original DACL on handle. For unprotected
// directories (!SE_DACL_PROTECTED), origSDDL records only explicit pre-lease
// ACEs (never transient ancestor-inherited read-only ACEs), so final restore
// with UNPROTECTED_DACL_SECURITY_INFORMATION cleanly re-inherits the restored
// ancestor DACL.
func snapshotWindowsDACLFromHandle(handle windows.Handle, isDir bool) (windowsDACLSnapshot, error) {
	origSD, err := windows.GetSecurityInfo(
		handle,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return windowsDACLSnapshot{}, err
	}
	if origSD == nil {
		return windowsDACLSnapshot{}, errNilWindowsSD
	}
	control, _, err := origSD.Control()
	if err != nil {
		return windowsDACLSnapshot{}, err
	}
	wasProtected := control&windows.SE_DACL_PROTECTED != 0
	origDACL, _, err := origSD.DACL()
	if err != nil {
		return windowsDACLSnapshot{}, err
	}
	if origDACL == nil {
		return windowsDACLSnapshot{}, errNilWindowsDACL
	}
	if origDACL.AceCount == 0 {
		return windowsDACLSnapshot{}, errEmptyDenyAllDACL
	}

	var origSDDL string
	if wasProtected {
		origSDDL = extractWindowsSDDLDACLSection(origSD.String())
		if !strings.HasPrefix(origSDDL, "D:") {
			return windowsDACLSnapshot{}, errors.New("protected windows security descriptor serialized without DACL")
		}
	} else {
		origSDDL, err = buildUnprotectedRestoreSDDL(origDACL, isDir)
		if err != nil {
			return windowsDACLSnapshot{}, fmt.Errorf("snapshot unprotected DACL: %w", err)
		}
	}

	preserveCallerWriteDAC, err := shouldPreserveCallerWriteDAC(origSD, origDACL)
	if err != nil {
		return windowsDACLSnapshot{}, fmt.Errorf("check windows owner: %w", err)
	}

	readOnlySDDL, err := buildReadOnlySealedSDDL(origDACL, isDir, preserveCallerWriteDAC)
	if err != nil {
		return windowsDACLSnapshot{}, fmt.Errorf("build read-only DACL: %w", err)
	}

	var parentPinSDDL string
	if isDir {
		parentPinSDDL, err = buildParentPinSealedSDDL(origDACL, preserveCallerWriteDAC)
		if err != nil {
			return windowsDACLSnapshot{}, fmt.Errorf("build parent-pin DACL: %w", err)
		}
	}

	return windowsDACLSnapshot{
		origSDDL:      origSDDL,
		wasProtected:  wasProtected,
		readOnlySDDL:  readOnlySDDL,
		parentPinSDDL: parentPinSDDL,
	}, nil
}

// buildParentPinSealedSDDL splits every non-SYSTEM allow ACE on a directory
// into a this-folder-only ACE stripped of FILE_DELETE_CHILD, DELETE,
// WRITE_DAC, and WRITE_OWNER (keeping FILE_ADD_FILE and FILE_ADD_SUBDIRECTORY
// for sibling creation) plus an inherit-only (IO) ACE carrying the original
// inheritable flags and mask so sibling files and subdirectories inherit full
// rights including DELETE. When preserveCallerWriteDAC is true (because the
// caller will not receive NTFS implicit Owner WRITE_DAC), any applicable
// (non-inherit-only) allow ACE matching the current user SID whose pre-seal
// expanded access mask already included WRITE_DAC retains WRITE_DAC only,
// while FILE_DELETE_CHILD, DELETE, and WRITE_OWNER remain stripped. It always
// guarantees the current user explicit this-folder (0x001201BF, or 0x001601BF
// when pre-existing caller WRITE_DAC is preserved) + inherit-only (OICIIO
// 0x001F01FF) ACEs rather than freezing a transient ancestor-inherited
// read-only ACE from an overlapping ReadOnlySweep. Existing DENY ACEs, SYSTEM
// ACEs, and relative ACE ordering are preserved verbatim, and invalid or
// unsupported DACLs fail closed.
func buildParentPinSealedSDDL(origDACL *windows.ACL, preserveCallerWriteDAC bool) (string, error) {
	if origDACL == nil {
		return "", errNilWindowsDACL
	}
	if origDACL.AceCount == 0 {
		return "", errEmptyDenyAllDACL
	}
	currentUserSID, err := currentWindowsUserSIDFn()
	if err != nil {
		return "", fmt.Errorf("resolve current user SID: %w", err)
	}
	if currentUserSID == nil {
		return "", errors.New("current user SID is nil")
	}
	currentUserSIDStr := currentUserSID.String()

	aces := make([]string, 0, origDACL.AceCount*2+2)
	origAllowCount := 0
	hasUserThisFolder := false
	userThisFolderHasWriteDAC := false
	hasUserInheritOnly := false
	explicitInsertIdx := -1

	for i := uint32(0); i < uint32(origDACL.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(origDACL, i, &ace); err != nil {
			return "", fmt.Errorf("read ACE %d: %w", i, err)
		}
		aceType, ok := sddlAceType(ace.Header.AceType)
		if !ok {
			return "", fmt.Errorf("unsupported Windows ACE type %d", ace.Header.AceType)
		}
		isInherited := ace.Header.AceFlags&windows.INHERITED_ACE != 0
		if isInherited && explicitInsertIdx < 0 {
			explicitInsertIdx = len(aces)
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores the SID inline starting at SidStart

		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			flags := formatSDDLAceFlags(ace.Header.AceFlags, true, true)
			aces = append(aces, fmt.Sprintf("(%s;%s;0x%08x;;;%s)", aceType, flags, uint32(ace.Mask), aceSID.String()))
			continue
		}

		origAllowCount++
		rawMask := uint32(ace.Mask)
		if aceSID.IsWellKnown(windows.WinLocalSystemSid) {
			mask := expandFileGenericRights(rawMask)
			if mask == 0 {
				continue
			}
			flags := formatSDDLAceFlags(ace.Header.AceFlags, true, true)
			aces = append(aces, fmt.Sprintf("(A;%s;0x%08x;;;%s)", flags, mask, aceSID.String()))
			continue
		}

		isCurrentUser := aceSID.Equals(currentUserSID)
		expandedMask := expandFileGenericRights(rawMask)
		retainCallerWriteDAC := preserveCallerWriteDAC &&
			isCurrentUser &&
			ace.Header.AceFlags&windows.INHERIT_ONLY_ACE == 0 &&
			expandedMask&windows.WRITE_DAC != 0

		// Never freeze a transient ancestor-inherited read-only ACE (e.g. from
		// an overlapping ReadOnlySweep on an ancestor) for the current user:
		// upgrade it directly to the writable ParentPin split ACEs.
		if isCurrentUser && isInherited && (expandedMask&windowsParentPinDirMask != windowsParentPinDirMask || expandedMask&fileAllAccess != fileAllAccess) {
			if !hasUserThisFolder {
				thisMask := windowsParentPinDirMask
				if retainCallerWriteDAC {
					thisMask |= windows.WRITE_DAC
					userThisFolderHasWriteDAC = true
				}
				aces = append(aces, fmt.Sprintf("(A;;0x%08x;;;%s)", thisMask, currentUserSIDStr))
				hasUserThisFolder = true
			} else if retainCallerWriteDAC && !userThisFolderHasWriteDAC {
				aces = append(aces, fmt.Sprintf("(A;;0x%08x;;;%s)", windows.WRITE_DAC, currentUserSIDStr))
				userThisFolderHasWriteDAC = true
			}
			if !hasUserInheritOnly {
				aces = append(aces, fmt.Sprintf("(A;OICIIO;0x%08x;;;%s)", fileAllAccess, currentUserSIDStr))
				hasUserInheritOnly = true
			}
			continue
		}

		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE == 0 {
			thisMask := stripWindowsParentPinRights(rawMask)
			if retainCallerWriteDAC {
				thisMask |= windows.WRITE_DAC
			}
			if thisMask != 0 {
				aces = append(aces, fmt.Sprintf("(A;;0x%08x;;;%s)", thisMask, aceSID.String()))
				if isCurrentUser {
					if thisMask&windowsParentPinDirMask == windowsParentPinDirMask {
						hasUserThisFolder = true
					}
					if thisMask&windows.WRITE_DAC != 0 {
						userThisFolderHasWriteDAC = true
					}
				}
			}
		}

		if ace.Header.AceFlags&(windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE) != 0 && rawMask != 0 {
			inheritFlags := (ace.Header.AceFlags & (windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE | windows.NO_PROPAGATE_INHERIT_ACE)) | windows.INHERIT_ONLY_ACE
			flags := formatSDDLAceFlags(inheritFlags, true, true)
			aces = append(aces, fmt.Sprintf("(A;%s;0x%08x;;;%s)", flags, rawMask, aceSID.String()))
			if isCurrentUser &&
				inheritFlags&(windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE) == (windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE) &&
				inheritFlags&windows.NO_PROPAGATE_INHERIT_ACE == 0 &&
				expandedMask&fileAllAccess == fileAllAccess {
				hasUserInheritOnly = true
			}
		}
	}

	if origAllowCount == 0 {
		return "", errNoAllowACEs
	}

	var missingUserACEs []string
	if !hasUserThisFolder {
		missingUserACEs = append(missingUserACEs, fmt.Sprintf("(A;;0x%08x;;;%s)", windowsParentPinDirMask, currentUserSIDStr))
	}
	if !hasUserInheritOnly {
		missingUserACEs = append(missingUserACEs, fmt.Sprintf("(A;OICIIO;0x%08x;;;%s)", fileAllAccess, currentUserSIDStr))
	}
	if len(missingUserACEs) > 0 {
		if explicitInsertIdx < 0 || explicitInsertIdx > len(aces) {
			aces = append(aces, missingUserACEs...)
		} else {
			tail := append([]string(nil), aces[explicitInsertIdx:]...)
			aces = append(aces[:explicitInsertIdx], missingUserACEs...)
			aces = append(aces, tail...)
		}
	}

	var b strings.Builder
	b.WriteString("D:P")
	for _, entry := range aces {
		b.WriteString(entry)
	}
	return b.String(), nil
}

// openPinnedParentDirHandle opens a non-inheritable directory handle without
// FILE_SHARE_DELETE using FILE_LIST_DIRECTORY (falling back to FILE_TRAVERSE)
// so NTFS IoCheckShareAccess blocks renaming or deleting the pinned directory
// (including the outermost WritablePaths root such as <runtimeHome>) and every
// ancestor above it without modifying host directory DACLs outside WritablePaths.
func openPinnedParentDirHandle(cleanPath string, expectedID windowsFileIdentity, checkID bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(win32SealPath(cleanPath))
	if err != nil {
		return 0, err
	}
	const (
		shareMode = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE
		flags     = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	)
	handle, err := windows.CreateFile(name, windows.FILE_LIST_DIRECTORY, shareMode, nil, windows.OPEN_EXISTING, flags, 0)
	if err != nil && errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		handle, err = windows.CreateFile(name, windows.FILE_TRAVERSE, shareMode, nil, windows.OPEN_EXISTING, flags, 0)
	}
	if err != nil {
		return 0, err
	}
	if err := verifyPinnedAncestorHandle(handle, cleanPath); err != nil {
		_ = windows.CloseHandle(handle)
		return 0, err
	}
	id, validID, isDir, err := fileIdentityFromHandle(handle)
	if err != nil {
		_ = windows.CloseHandle(handle)
		return 0, err
	}
	if !isDir || (checkID && (!validID || id != expectedID)) {
		_ = windows.CloseHandle(handle)
		return 0, errSealIdentityMismatch
	}
	return handle, nil
}

// isAlreadyParentPinned probes a directory fail-closed for every right that a
// parent-pin DACL strips (FILE_DELETE_CHILD, DELETE, WRITE_DAC, WRITE_OWNER),
// returning true only if every probe returns ERROR_ACCESS_DENIED or
// ERROR_PRIVILEGE_NOT_HELD.
func isAlreadyParentPinned(apiPath string) bool {
	name, err := windows.UTF16PtrFromString(apiPath)
	if err != nil {
		return false
	}
	const flags uint32 = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	probes := []uint32{
		fileDeleteChild,
		windows.DELETE,
		windows.WRITE_DAC,
		windows.WRITE_OWNER,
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

// expandWindowsLongPathAlias converts 8.3 short path components (such as
// C:\Users\RUNNER~1\... on Windows runners) into their long directory entry
// names without following symlinks or directory junctions.
func expandWindowsLongPathAlias(clean string) string {
	src, err := windows.UTF16PtrFromString(win32SealPath(clean))
	if err != nil {
		return ""
	}
	buf := make([]uint16, len(clean)+64)
	n, err := windows.GetLongPathName(src, &buf[0], uint32(len(buf)))
	if err != nil || n == 0 {
		return ""
	}
	if int(n) >= len(buf) {
		buf = make([]uint16, n+1)
		n, err = windows.GetLongPathName(src, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 || int(n) >= len(buf) {
			return ""
		}
	}
	longPath, err := canonicalCleanWindowsPath(windows.UTF16ToString(buf[:n]))
	if err != nil || strings.EqualFold(longPath, clean) {
		return ""
	}
	return longPath
}

func collectWindowsParentPinTargets(
	writablePaths []string,
	existingReadOnlyPaths []string,
	alreadyReadOnlyKeys map[windowsSealKey]struct{},
) ([]string, error) {
	if len(writablePaths) == 0 || len(existingReadOnlyPaths) == 0 {
		return nil, nil
	}
	cleanWritable := make([]string, 0, len(writablePaths)*2)
	for _, raw := range writablePaths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		clean, err := canonicalCleanWindowsPath(trimmed)
		if err != nil {
			return nil, fmt.Errorf("normalize writable path %s: %w", trimmed, err)
		}
		cleanWritable = append(cleanWritable, clean)
		if longAlias := expandWindowsLongPathAlias(clean); longAlias != "" {
			cleanWritable = append(cleanWritable, longAlias)
		}
	}
	expandedReadOnly := make([]string, 0, len(existingReadOnlyPaths)*2)
	for _, clean := range existingReadOnlyPaths {
		expandedReadOnly = append(expandedReadOnly, clean)
		if longAlias := expandWindowsLongPathAlias(clean); longAlias != "" {
			expandedReadOnly = append(expandedReadOnly, longAlias)
		}
	}

	ancestors := windowsPinnedParentAncestors(cleanWritable, expandedReadOnly)
	if len(ancestors) == 0 {
		return nil, nil
	}

	seenParents := make(map[windowsSealKey]struct{}, len(ancestors))
	targets := make([]string, 0, len(ancestors))
	for _, anc := range ancestors {
		info, statErr := lstatWindowsSealFn(anc)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("inspect pinned parent %s: %w", anc, statErr)
		}
		key, skip, inspectErr := inspectPinnedCandidate(anc)
		if inspectErr != nil {
			if errors.Is(inspectErr, os.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("inspect pinned parent %s: %w", anc, inspectErr)
		}
		if skip || !info.IsDir() {
			continue
		}
		if _, isRO := alreadyReadOnlyKeys[key]; isRO {
			continue
		}
		if _, dup := seenParents[key]; dup {
			continue
		}
		seenParents[key] = struct{}{}
		targets = append(targets, anc)
	}
	return targets, nil
}
