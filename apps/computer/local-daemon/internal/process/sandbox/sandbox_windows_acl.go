//go:build windows

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	// Win32 file/directory access mask bits not exported by x/sys/windows.
	fileDeleteChild     uint32 = 0x00000040
	fileAllAccess       uint32 = 0x001F01FF
	fileAddFile         uint32 = windows.FILE_WRITE_DATA
	fileAddSubdirectory uint32 = windows.FILE_APPEND_DATA

	// Strict whitelist for read+execute rights on attenuated allow ACEs.
	windowsReadExecuteMask uint32 = windows.FILE_GENERIC_READ | windows.FILE_GENERIC_EXECUTE

	// Win32 reparse tag bit 29 (IsReparseTagNameSurrogate) identifies path-
	// redirecting reparse points such as symlinks (0xA000000C) and NTFS
	// mount points / directory junctions (0xA0000003). MSIX App Execution
	// Aliases use IO_REPARSE_TAG_APPEXECLINK (0x8000001B). Non-surrogate tags
	// such as OneDrive Cloud Files (0x9000001A) and WOF (0x80000017) are real
	// data files/directories and must NOT be skipped.
	reparseTagNameSurrogateBit uint32 = 0x20000000
	ioReparseTagAppExecLink    uint32 = 0x8000001B
)

var (
	errNilWindowsSD               = errors.New("windows security descriptor is nil")
	errNilWindowsDACL             = errors.New("windows DACL is nil; refusing to overwrite security descriptor")
	errEmptyDenyAllDACL           = errors.New("windows DACL has zero ACEs (deny-all); refusing to grant access")
	errNoAllowACEs                = errors.New("windows DACL has no allow ACEs; refusing to grant access")
	errSealIdentityMismatch       = errors.New("windows file identity changed since seal; refusing to overwrite ACL")
	errUnsafeAncestorReparsePoint = errors.New("ancestor directory is a reparse point; refusing to follow redirection")
	errUnsafeTargetReparsePoint   = errors.New("target is a name-surrogate reparse point; refusing to follow redirection")
)

type fileAttributeTagInfo struct {
	FileAttributes uint32
	ReparseTag     uint32
}

type windowsFileIdentity struct {
	volumeSerial  uint32
	fileIndexHigh uint32
	fileIndexLow  uint32
}

// windowsSealKey identifies an NTFS file or directory across path aliases
// (8.3 short names, \\?\ prefixes, case/separator variants, and hard links)
// using its volume serial number and 64-bit file index.
type windowsSealKey struct {
	fileID       windowsFileIdentity
	hasFileID    bool
	fallbackPath string
}

type pinnedWindowsTarget struct {
	handle          windows.Handle
	cleanPath       string
	apiPath         string
	isDir           bool
	fileID          windowsFileIdentity
	hasFileID       bool
	isNameSurrogate bool
	isAppExecLink   bool
	release         func()
}

func (p *pinnedWindowsTarget) Close() {
	if p == nil {
		return
	}
	if p.handle != 0 && p.handle != windows.InvalidHandle {
		_ = windows.CloseHandle(p.handle)
		p.handle = 0
	}
	if p.release != nil {
		p.release()
		p.release = nil
	}
}

func isValidWindowsFileIdentity(id windowsFileIdentity) bool {
	return id.volumeSerial != 0 && (id.fileIndexHigh != 0 || id.fileIndexLow != 0)
}

func isNameSurrogateReparseTag(reparseTag uint32) bool {
	return reparseTag&reparseTagNameSurrogateBit != 0
}

func isAppExecLinkReparseTag(reparseTag uint32) bool {
	return reparseTag == ioReparseTagAppExecLink
}

func isTargetAccessDenied(err error) bool {
	if errors.Is(err, errUnsafeAncestorReparsePoint) || errors.Is(err, errUnsafeTargetReparsePoint) {
		return false
	}
	var pathErr *os.PathError
	if !errors.As(err, &pathErr) || pathErr.Op != "open target" {
		return false
	}
	return errors.Is(pathErr.Err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(pathErr.Err, windows.ERROR_PRIVILEGE_NOT_HELD)
}

func stripWin32DevicePrefix(path string) string {
	path = strings.ReplaceAll(path, "/", `\`)
	if len(path) >= 8 && strings.EqualFold(path[:8], `\\?\UNC\`) {
		return `\\` + path[8:]
	}
	if strings.HasPrefix(path, `\\?\`) {
		return path[4:]
	}
	return path
}

func canonicalCleanWindowsPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("empty path")
	}
	stripped := stripWin32DevicePrefix(trimmed)
	abs, err := filepath.Abs(stripped)
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

func normalizeWindowsSealPath(raw string) string {
	if clean, err := canonicalCleanWindowsPath(raw); err == nil {
		return strings.ToLower(clean)
	}
	return strings.ToLower(filepath.Clean(stripWin32DevicePrefix(strings.TrimSpace(raw))))
}

func win32SealPath(raw string) string {
	clean, err := canonicalCleanWindowsPath(raw)
	if err != nil {
		clean = filepath.Clean(stripWin32DevicePrefix(strings.TrimSpace(raw)))
	}
	if len(clean) < 248 {
		return clean
	}
	if strings.HasPrefix(clean, `\\`) {
		return `\\?\UNC\` + strings.TrimPrefix(clean, `\\`)
	}
	return `\\?\` + clean
}

func windowsPathDepth(normPath string) int {
	trimmed := strings.TrimRight(normPath, `\`)
	return strings.Count(trimmed, `\`)
}

func isStrictWindowsAncestor(ancestorNorm, childNorm string) bool {
	if ancestorNorm == "" || childNorm == "" || ancestorNorm == childNorm {
		return false
	}
	if strings.HasSuffix(ancestorNorm, `\`) {
		return strings.HasPrefix(childNorm, ancestorNorm)
	}
	return strings.HasPrefix(childNorm, ancestorNorm+`\`)
}

func makeWindowsSealKey(clean string, fileID windowsFileIdentity, hasFileID bool) windowsSealKey {
	if hasFileID && isValidWindowsFileIdentity(fileID) {
		return windowsSealKey{fileID: fileID, hasFileID: true}
	}
	return windowsSealKey{fallbackPath: normalizeWindowsSealPath(clean)}
}

// pinWindowsParents opens every ancestor directory of cleanPath from root down
// without FILE_SHARE_DELETE, rejects any ancestor carrying a name-surrogate
// or AppExecLink reparse point (including mklink /J junctions and directory
// symlinks), and returns the immediate parent handle alongside the release
// callback so callers can re-verify the immediate parent after opening target.
func pinWindowsParents(cleanPath string) (windows.Handle, func(), error) {
	parent := filepath.Dir(cleanPath)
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
	release := func() {
		for i := len(handles) - 1; i >= 0; i-- {
			_ = windows.CloseHandle(handles[i])
		}
	}
	var immediateParent windows.Handle
	for i := len(ancestors) - 1; i >= 0; i-- {
		ancestor := ancestors[i]
		name, err := windows.UTF16PtrFromString(win32SealPath(ancestor))
		if err != nil {
			release()
			return 0, nil, err
		}
		handle, err := windows.CreateFile(
			name,
			windows.FILE_READ_ATTRIBUTES,
			windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
			nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
			0,
		)
		if err != nil {
			release()
			return 0, nil, &os.PathError{Op: "open ancestor", Path: ancestor, Err: err}
		}
		handles = append(handles, handle)

		if err := verifyPinnedAncestorHandle(handle, ancestor); err != nil {
			release()
			return 0, nil, err
		}
		if i == 0 {
			immediateParent = handle
		}
	}
	return immediateParent, release, nil
}

func verifyPinnedAncestorHandle(handle windows.Handle, ancestor string) error {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return fmt.Errorf("%w (%s)", errUnsafeAncestorReparsePoint, ancestor)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		tag, tagErr := queryHandleReparseTag(handle)
		if tagErr != nil || isNameSurrogateReparseTag(tag) || isAppExecLinkReparseTag(tag) {
			return fmt.Errorf("%w (%s)", errUnsafeAncestorReparsePoint, ancestor)
		}
	}
	return nil
}

func queryHandleReparseTag(handle windows.Handle) (uint32, error) {
	var tagInfo fileAttributeTagInfo
	err := windows.GetFileInformationByHandleEx(
		handle,
		windows.FileAttributeTagInfo,
		(*byte)(unsafe.Pointer(&tagInfo)), //nolint:gosec // Win32 GetFileInformationByHandleEx writes fixed-size FILE_ATTRIBUTE_TAG_INFO
		uint32(unsafe.Sizeof(tagInfo)),
	)
	if err != nil {
		return 0, err
	}
	return tagInfo.ReparseTag, nil
}

func fileIdentityFromHandle(handle windows.Handle) (windowsFileIdentity, bool, bool, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return windowsFileIdentity{}, false, false, err
	}
	isDir := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	id := windowsFileIdentity{
		volumeSerial:  info.VolumeSerialNumber,
		fileIndexHigh: info.FileIndexHigh,
		fileIndexLow:  info.FileIndexLow,
	}
	return id, isValidWindowsFileIdentity(id), isDir, nil
}

// openPinnedWindowsTarget pins every ancestor directory, opens cleanPath once
// with FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, inspects its
// reparse tag via FileAttributeTagInfo, and extracts its canonical NTFS file
// identity so all subsequent GetSecurityInfo/SetSecurityInfo calls act on the
// exact same kernel object handle with zero path TOCTOU.
func openPinnedWindowsTarget(rawPath string, access uint32) (*pinnedWindowsTarget, error) {
	clean, err := canonicalCleanWindowsPath(rawPath)
	if err != nil {
		return nil, err
	}
	immediateParent, releaseParents, err := pinWindowsParents(clean)
	if err != nil {
		return nil, err
	}
	apiPath := win32SealPath(clean)
	name, err := windows.UTF16PtrFromString(apiPath)
	if err != nil {
		releaseParents()
		return nil, err
	}
	handle, err := windows.CreateFile(
		name,
		access,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		releaseParents()
		return nil, &os.PathError{Op: "open target", Path: clean, Err: err}
	}

	target := &pinnedWindowsTarget{
		handle:    handle,
		cleanPath: clean,
		apiPath:   apiPath,
		release:   releaseParents,
	}

	// Re-verify the pinned immediate parent after opening target to rule out
	// any reparse-point conversion raced during CreateFile.
	if immediateParent != 0 {
		if err := verifyPinnedAncestorHandle(immediateParent, filepath.Dir(clean)); err != nil {
			target.Close()
			return nil, err
		}
	}

	var tagInfo fileAttributeTagInfo
	if err := windows.GetFileInformationByHandleEx(
		handle,
		windows.FileAttributeTagInfo,
		(*byte)(unsafe.Pointer(&tagInfo)), //nolint:gosec // Win32 GetFileInformationByHandleEx writes fixed-size FILE_ATTRIBUTE_TAG_INFO
		uint32(unsafe.Sizeof(tagInfo)),
	); err != nil {
		target.Close()
		return nil, err
	}
	if tagInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		if isNameSurrogateReparseTag(tagInfo.ReparseTag) {
			target.isNameSurrogate = true
			return target, nil
		}
		if isAppExecLinkReparseTag(tagInfo.ReparseTag) {
			target.isAppExecLink = true
			return target, nil
		}
	}

	fileID, validID, isDir, err := fileIdentityFromHandle(handle)
	if err != nil {
		target.Close()
		return nil, err
	}
	target.fileID = fileID
	target.hasFileID = validID
	target.isDir = isDir
	return target, nil
}

var (
	openPinnedWindowsTargetFn          = openPinnedWindowsTarget
	openChildHandleUnderPinnedParentFn = openChildHandleUnderPinnedParent
)

func inspectPinnedCandidate(cleanPath string) (windowsSealKey, bool, error) {
	target, err := openPinnedWindowsTargetFn(cleanPath, windows.FILE_READ_ATTRIBUTES)
	if err != nil {
		return windowsSealKey{}, false, err
	}
	defer target.Close()
	if target.isNameSurrogate {
		return windowsSealKey{}, false, fmt.Errorf("%w (%s)", errUnsafeTargetReparsePoint, target.cleanPath)
	}
	if target.isAppExecLink {
		return windowsSealKey{}, true, nil
	}
	return makeWindowsSealKey(target.cleanPath, target.fileID, target.hasFileID), false, nil
}

type protectedDescendant struct {
	key      windowsSealKey
	path     string
	normPath string
	isDir    bool
}

// collectProtectedDescendants walks dirPath with O(N) handle opens: it pins
// dirPath's ancestors once at entry and holds only the active directory handle
// per recursion level (without FILE_SHARE_DELETE), skipping name-surrogate
// reparse points and AppExecLink entries. It collects any descendant whose
// DACL is protected (SE_DACL_PROTECTED, such as privatefs files), carries an
// explicit non-SYSTEM write or non-standard ACE, or sits beneath a directory
// lacking propagating OI|CI ACEs (e.g. NO_PROPAGATE_INHERIT_ACE).
func collectProtectedDescendants(dirPath string) ([]protectedDescendant, error) {
	cleanRoot, err := canonicalCleanWindowsPath(dirPath)
	if err != nil {
		return nil, err
	}
	rootParent, releaseRootParents, err := pinWindowsParents(cleanRoot)
	if err != nil {
		return nil, err
	}
	defer releaseRootParents()

	rootHandle, rootInfo, rootSkip, err := openChildHandleUnderPinnedParentFn(cleanRoot, true, rootParent, filepath.Dir(cleanRoot), windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES)
	if err != nil {
		if isWindowsNotFoundError(err) {
			return nil, nil
		}
		return nil, err
	}
	defer func() { _ = windows.CloseHandle(rootHandle) }()
	if rootSkip || !rootInfo.isDir {
		return nil, nil
	}
	_, rootHasNP, err := inspectHandleNeedsExplicitSeal(rootHandle, true)
	if err != nil {
		return nil, err
	}

	var out []protectedDescendant
	var walk func(currentDir string, parentHandle windows.Handle, forceSealChildren bool) error
	walk = func(currentDir string, parentHandle windows.Handle, forceSealChildren bool) error {
		entries, err := os.ReadDir(currentDir)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		for _, entry := range entries {
			childPath := filepath.Join(currentDir, entry.Name())
			childHandle, childInfo, skip, openErr := openChildHandleUnderPinnedParentFn(childPath, entry.IsDir(), parentHandle, currentDir, windows.READ_CONTROL|windows.FILE_READ_ATTRIBUTES)
			if openErr != nil {
				if isWindowsNotFoundError(openErr) {
					continue
				}
				return openErr
			}
			if skip {
				_ = windows.CloseHandle(childHandle)
				continue
			}
			needsSeal, hasNoPropagateDirACE, inspectErr := inspectHandleNeedsExplicitSeal(childHandle, childInfo.isDir)
			if inspectErr != nil {
				_ = windows.CloseHandle(childHandle)
				return inspectErr
			}
			if forceSealChildren || needsSeal {
				out = append(out, protectedDescendant{
					key:      makeWindowsSealKey(childPath, childInfo.fileID, childInfo.hasFileID),
					path:     childPath,
					normPath: normalizeWindowsSealPath(childPath),
					isDir:    childInfo.isDir,
				})
			}
			if childInfo.isDir {
				walkErr := walk(childPath, childHandle, forceSealChildren || hasNoPropagateDirACE)
				_ = windows.CloseHandle(childHandle)
				if walkErr != nil {
					return walkErr
				}
			} else {
				_ = windows.CloseHandle(childHandle)
			}
		}
		return nil
	}
	if err := walk(cleanRoot, rootHandle, rootHasNP); err != nil {
		return nil, err
	}
	return out, nil
}

type childHandleInfo struct {
	fileID    windowsFileIdentity
	hasFileID bool
	isDir     bool
}

func openChildHandleUnderPinnedParent(childPath string, isDirHint bool, parentHandle windows.Handle, parentPath string, access uint32) (windows.Handle, childHandleInfo, bool, error) {
	name, err := windows.UTF16PtrFromString(win32SealPath(childPath))
	if err != nil {
		return 0, childHandleInfo{}, false, err
	}
	// Omit FILE_SHARE_DELETE on directories so the opened handle pins the
	// directory in place while its children are walked; keep FILE_SHARE_DELETE
	// on regular files to avoid ERROR_SHARING_VIOLATION on concurrent temp files.
	shareMode := uint32(windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE)
	if !isDirHint {
		shareMode |= windows.FILE_SHARE_DELETE
	}
	handle, err := windows.CreateFile(
		name,
		access,
		shareMode,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return 0, childHandleInfo{}, false, &os.PathError{Op: "open target", Path: childPath, Err: err}
	}
	if parentHandle != 0 {
		if err := verifyPinnedAncestorHandle(parentHandle, parentPath); err != nil {
			_ = windows.CloseHandle(handle)
			return 0, childHandleInfo{}, false, err
		}
	}
	var tagInfo fileAttributeTagInfo
	if err := windows.GetFileInformationByHandleEx(
		handle,
		windows.FileAttributeTagInfo,
		(*byte)(unsafe.Pointer(&tagInfo)), //nolint:gosec // Win32 GetFileInformationByHandleEx writes fixed-size FILE_ATTRIBUTE_TAG_INFO
		uint32(unsafe.Sizeof(tagInfo)),
	); err != nil {
		_ = windows.CloseHandle(handle)
		return 0, childHandleInfo{}, false, err
	}
	if tagInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		if isNameSurrogateReparseTag(tagInfo.ReparseTag) || isAppExecLinkReparseTag(tagInfo.ReparseTag) {
			return handle, childHandleInfo{}, true, nil
		}
	}
	fileID, validID, isDir, err := fileIdentityFromHandle(handle)
	if err != nil {
		_ = windows.CloseHandle(handle)
		return 0, childHandleInfo{}, false, err
	}
	if isDir && !isDirHint {
		_ = windows.CloseHandle(handle)
		return openChildHandleUnderPinnedParent(childPath, true, parentHandle, parentPath, access)
	}
	return handle, childHandleInfo{fileID: fileID, hasFileID: validID, isDir: isDir}, false, nil
}

func inspectHandleNeedsExplicitSeal(handle windows.Handle, isDir bool) (needsSeal bool, hasNoPropagateDirACE bool, err error) {
	sd, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false, false, err
	}
	if sd == nil {
		return false, false, errNilWindowsSD
	}
	control, _, err := sd.Control()
	if err != nil {
		return false, false, err
	}
	if control&windows.SE_DACL_PROTECTED != 0 {
		needsSeal = true
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return false, false, err
	}
	if dacl == nil {
		return true, false, nil
	}
	sawPropagatingOICI := false
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return false, false, err
		}
		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			// Explicit non-standard ACEs (e.g. callback/object ACEs) must not
			// be silently bypassed; mark needsSeal so buildReadOnlySealedSDDL
			// enforces fail-closed rejection.
			if ace.Header.AceFlags&windows.INHERITED_ACE == 0 {
				needsSeal = true
			}
			continue
		}
		if isDir {
			if ace.Header.AceFlags&windows.NO_PROPAGATE_INHERIT_ACE != 0 {
				hasNoPropagateDirACE = true
			}
			if ace.Header.AceFlags&(windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE) == (windows.OBJECT_INHERIT_ACE|windows.CONTAINER_INHERIT_ACE) &&
				ace.Header.AceFlags&windows.NO_PROPAGATE_INHERIT_ACE == 0 {
				sawPropagatingOICI = true
			}
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			continue
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores the SID inline starting at SidStart
		if aceSID.IsWellKnown(windows.WinLocalSystemSid) {
			continue
		}
		expanded := expandFileGenericRights(uint32(ace.Mask))
		if expanded&^windowsReadExecuteMask != 0 {
			needsSeal = true
		}
	}
	if isDir && !sawPropagatingOICI {
		hasNoPropagateDirACE = true
	}
	return needsSeal, hasNoPropagateDirACE, nil
}

func buildUnprotectedRestoreSDDL(dacl *windows.ACL, isDir bool) (string, error) {
	if dacl == nil {
		return "", errNilWindowsDACL
	}
	if dacl.AceCount == 0 {
		return "", errEmptyDenyAllDACL
	}
	var b strings.Builder
	b.WriteString("D:")
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(dacl, i, &ace); err != nil {
			return "", fmt.Errorf("read ACE %d: %w", i, err)
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			continue
		}
		aceType, ok := sddlAceType(ace.Header.AceType)
		if !ok {
			return "", fmt.Errorf("unsupported Windows ACE type %d in explicit DACL", ace.Header.AceType)
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores the SID inline starting at SidStart
		flags := formatSDDLAceFlags(ace.Header.AceFlags, isDir, false)
		fmt.Fprintf(&b, "(%s;%s;0x%08x;;;%s)", aceType, flags, uint32(ace.Mask), aceSID.String())
	}
	return b.String(), nil
}

var currentWindowsTokenOwnerIdentityFn = currentWindowsTokenOwnerIdentity

func currentWindowsTokenOwnerIdentity() (windowsTokenOwnerIdentity, error) {
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil {
		return windowsTokenOwnerIdentity{}, fmt.Errorf("query current process token user: %w", err)
	}
	if user == nil || user.User.Sid == nil {
		return windowsTokenOwnerIdentity{}, errors.New("current process token user SID is nil")
	}
	groups, err := token.GetTokenGroups()
	if err != nil {
		return windowsTokenOwnerIdentity{}, fmt.Errorf("query current process token groups: %w", err)
	}
	allGroups := groups.AllGroups()
	outGroups := make([]windowsTokenGroup, 0, len(allGroups))
	for _, g := range allGroups {
		if g.Sid == nil {
			continue
		}
		outGroups = append(outGroups, windowsTokenGroup{
			SID:        g.Sid.String(),
			Attributes: g.Attributes,
		})
	}
	return windowsTokenOwnerIdentity{
		UserSID:        user.User.Sid.String(),
		UserAttributes: user.User.Attributes,
		Groups:         outGroups,
	}, nil
}

// callerIsEffectiveWindowsOwner reports whether the current process token is
// the effective NTFS owner of origSD (matching either TokenUser or an enabled,
// non-deny-only SE_GROUP_OWNER group in TokenGroups).
func callerIsEffectiveWindowsOwner(origSD *windows.SECURITY_DESCRIPTOR) (bool, error) {
	if origSD == nil {
		return false, errNilWindowsSD
	}
	ownerSID, _, err := origSD.Owner()
	if err != nil {
		return false, fmt.Errorf("query Windows security descriptor owner: %w", err)
	}
	if ownerSID == nil {
		return false, nil
	}
	tokenID, err := currentWindowsTokenOwnerIdentityFn()
	if err != nil {
		return false, err
	}
	return isEffectiveWindowsOwnerToken(ownerSID.String(), tokenID), nil
}

// daclSuppressesImplicitOwnerWriteDAC reports whether origDACL contains a
// non-inherit-only OWNER RIGHTS (S-1-3-4) allow ACE. On Windows, an applicable
// OWNER RIGHTS ACE overrides NTFS implicit owner READ_CONTROL | WRITE_DAC with
// only the rights in that ACE, which read-only/parent-pin attenuation strips
// of WRITE_DAC.
func daclSuppressesImplicitOwnerWriteDAC(origDACL *windows.ACL) (bool, error) {
	if origDACL == nil {
		return false, errNilWindowsDACL
	}
	for i := uint32(0); i < uint32(origDACL.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(origDACL, i, &ace); err != nil {
			return false, fmt.Errorf("read ACE %d: %w", i, err)
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			continue
		}
		if ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores the SID inline starting at SidStart
		if aceSID.IsWellKnown(windows.WinCreatorOwnerRightsSid) {
			return true, nil
		}
	}
	return false, nil
}

// shouldPreserveCallerWriteDAC reports whether sealing origSD/origDACL must
// retain pre-existing WRITE_DAC on the current user's own allow ACE so
// UnlockPath and journal recovery do not lose WRITE_DAC to a foreign owner or
// an OWNER RIGHTS override.
func shouldPreserveCallerWriteDAC(origSD *windows.SECURITY_DESCRIPTOR, origDACL *windows.ACL) (bool, error) {
	effectiveOwner, err := callerIsEffectiveWindowsOwner(origSD)
	if err != nil {
		return false, err
	}
	if !effectiveOwner {
		return true, nil
	}
	return daclSuppressesImplicitOwnerWriteDAC(origDACL)
}

// buildReadOnlySealedSDDL monotonically attenuates origDACL in its exact
// original ACE order by whitelisting only read/execute rights on every
// non-SYSTEM allow ACE while preserving existing deny ACEs and inheritance
// flags. When preserveCallerWriteDAC is true (because the caller will not
// receive NTFS implicit Owner WRITE_DAC), any applicable (non-inherit-only)
// allow ACE matching the current user SID whose pre-seal expanded access mask
// already included WRITE_DAC retains WRITE_DAC only, while all content,
// metadata, delete, and WRITE_OWNER bits remain stripped. Preserving relative
// order prevents an inherited deny ACE that followed an explicit allow ACE
// from being promoted ahead of it. It never synthesizes new ALLOW ACEs or
// escalates existing rights (FR stays FR; 0-ACE deny-all DACLs fail closed).
func buildReadOnlySealedSDDL(origDACL *windows.ACL, isDir, preserveCallerWriteDAC bool) (string, error) {
	if origDACL == nil {
		return "", errNilWindowsDACL
	}
	if origDACL.AceCount == 0 {
		return "", errEmptyDenyAllDACL
	}

	var currentUserSID *windows.SID
	if preserveCallerWriteDAC {
		var err error
		currentUserSID, err = currentWindowsUserSIDFn()
		if err != nil {
			return "", fmt.Errorf("resolve current user SID: %w", err)
		}
		if currentUserSID == nil {
			return "", errors.New("current user SID is nil")
		}
	}

	aces := make([]string, 0, origDACL.AceCount)
	origAllowCount := 0

	for i := uint32(0); i < uint32(origDACL.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(origDACL, i, &ace); err != nil {
			return "", fmt.Errorf("read ACE %d: %w", i, err)
		}
		aceType, ok := sddlAceType(ace.Header.AceType)
		if !ok {
			return "", fmt.Errorf("unsupported Windows ACE type %d", ace.Header.AceType)
		}
		if !isDir && ace.Header.AceFlags&windows.INHERIT_ONLY_ACE != 0 {
			continue
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart)) //nolint:gosec // Win32 ACE stores the SID inline starting at SidStart
		flags := formatSDDLAceFlags(ace.Header.AceFlags, isDir, true)

		if ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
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
			aces = append(aces, fmt.Sprintf("(A;%s;0x%08x;;;%s)", flags, mask, aceSID.String()))
			continue
		}

		expanded := expandFileGenericRights(rawMask)
		mask := expanded & windowsReadExecuteMask
		if preserveCallerWriteDAC &&
			ace.Header.AceFlags&windows.INHERIT_ONLY_ACE == 0 &&
			aceSID.Equals(currentUserSID) &&
			expanded&windows.WRITE_DAC != 0 {
			mask |= windows.WRITE_DAC
		}
		if mask == 0 {
			continue
		}
		aces = append(aces, fmt.Sprintf("(A;%s;0x%08x;;;%s)", flags, mask, aceSID.String()))
	}

	if origAllowCount == 0 {
		return "", errNoAllowACEs
	}

	var b strings.Builder
	b.WriteString("D:P")
	for _, entry := range aces {
		b.WriteString(entry)
	}
	return b.String(), nil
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

// stripWindowsWriteRights strictly whitelists only FILE_GENERIC_READ |
// FILE_GENERIC_EXECUTE bits, eliminating write, delete, ACL-modify,
// MAXIMUM_ALLOWED, ACCESS_SYSTEM_SECURITY, and reserved bits.
func stripWindowsWriteRights(mask uint32) uint32 {
	return expandFileGenericRights(mask) & windowsReadExecuteMask
}

var applyWindowsSDDLToHandleFn = applyWindowsSDDLToHandle

func applyWindowsSDDLToHandle(handle windows.Handle, sddl string, protectFlag windows.SECURITY_INFORMATION) error {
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
	return windows.SetSecurityInfo(
		handle,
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
	var flags uint32 = windows.FILE_FLAG_OPEN_REPARSE_POINT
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
