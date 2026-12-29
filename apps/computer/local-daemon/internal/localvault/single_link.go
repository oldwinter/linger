package localvault

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

const (
	winFileTypeDisk         uint32 = 1          // FILE_TYPE_DISK
	winFileAttrDirectory    uint32 = 0x00000010 // FILE_ATTRIBUTE_DIRECTORY
	winFileAttrDevice       uint32 = 0x00000040 // FILE_ATTRIBUTE_DEVICE
	winFileAttrReparsePoint uint32 = 0x00000400 // FILE_ATTRIBUTE_REPARSE_POINT
)

type openFileLinkState struct {
	regular      bool
	reparsePoint bool
	linkCount    uint64
}

func toLinkCount[T ~uint16 | ~uint32 | ~uint64](n T) uint64 {
	return uint64(n)
}

func isSingleLinkFileState(state openFileLinkState, err error) bool {
	return err == nil && state.regular && !state.reparsePoint && state.linkCount == 1
}

func checkSingleLinkFile(file *os.File, inspect func(*os.File) (openFileLinkState, error)) bool {
	if file == nil || inspect == nil {
		return false
	}
	state, err := inspect(file)
	return isSingleLinkFileState(state, err)
}

func classifyWindowsHandleLinkState(fileType, fileAttributes, numberOfLinks uint32) openFileLinkState {
	reparse := fileAttributes&winFileAttrReparsePoint != 0
	regular := fileType == winFileTypeDisk &&
		!reparse &&
		fileAttributes&(winFileAttrDirectory|winFileAttrDevice) == 0
	return openFileLinkState{
		regular:      regular,
		reparsePoint: reparse,
		linkCount:    toLinkCount(numberOfLinks),
	}
}

func classifyWindowsMountAttributes(mode os.FileMode, fileAttributes uint32, attrErr error) (isLinkOrReparse, isDir bool) {
	if attrErr != nil {
		return true, false
	}
	reparse := isModeLinkOrIrregular(mode) || fileAttributes&winFileAttrReparsePoint != 0
	dir := !reparse && mode.IsDir() && fileAttributes&winFileAttrDirectory != 0
	return reparse, dir
}

func isModeLinkOrIrregular(mode os.FileMode) bool {
	return mode&(os.ModeSymlink|os.ModeIrregular) != 0
}

func isMountEntryLinkOrReparse(target string, info os.FileInfo) bool {
	if info == nil {
		return true
	}
	return isModeLinkOrIrregular(info.Mode()) || isPathReparsePoint(target, info)
}

func isFileInfoLinkOrReparse(info os.FileInfo) bool {
	if info == nil {
		return true
	}
	return isModeLinkOrIrregular(info.Mode()) || isFileInfoReparsePoint(info)
}

func hasASCIIDrivePrefix(p string) bool {
	if len(p) < 2 || p[1] != ':' {
		return false
	}
	ch := p[0]
	return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
}

func normalizeWindowsFinalPath(raw string) (string, error) {
	if raw == "" || strings.IndexByte(raw, 0) >= 0 {
		return "", errors.New("invalid Windows final path")
	}
	if rest, ok := strings.CutPrefix(raw, `\\?\UNC\`); ok {
		server, after, hasSlash := strings.Cut(rest, `\`)
		share, _, _ := strings.Cut(after, `\`)
		if hasSlash && server != "" && server != "." && server != ".." &&
			!strings.ContainsAny(server, `/?*:`) &&
			share != "" && share != "." && share != ".." &&
			!strings.ContainsAny(share, `/?*:`) &&
			!strings.Contains(after, ":") {
			return `\\` + rest, nil
		}
		return "", errors.New("unsupported Windows UNC final path")
	}
	if rest, ok := strings.CutPrefix(raw, `\\?\`); ok {
		if len(rest) >= 3 && hasASCIIDrivePrefix(rest) && rest[2] == '\\' && !strings.Contains(rest[2:], ":") {
			return rest, nil
		}
		return "", errors.New("unsupported Windows final path prefix")
	}
	if len(raw) >= 3 && hasASCIIDrivePrefix(raw) && raw[2] == '\\' && !strings.Contains(raw[2:], ":") {
		return raw, nil
	}
	return "", errors.New("unsupported Windows final path format")
}

func verifySingleLinkHandleInRoot(root *os.Root, relPath string) error {
	if root == nil {
		return errors.New("vault root is unavailable")
	}
	f, err := root.Open(relPath)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errNoteNonRegular
	}
	if !singleLinkFile(f) {
		return errNoteHardlink
	}
	return nil
}

func verifySingleLinkAtRootPath(rootReal, normRel string) error {
	root, err := os.OpenRoot(rootReal)
	if err != nil {
		return err
	}
	defer root.Close()
	return verifySingleLinkHandleInRoot(root, normRel)
}

func splitAbsoluteAncestors(cleaned string) []string {
	var rev []string
	cur := cleaned
	for {
		parent := filepath.Dir(cur)
		if parent == cur || isFilesystemRoot(parent) {
			break
		}
		rev = append(rev, parent)
		cur = parent
	}
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return rev
}

func rejectMountAncestorsLinkOrReparse(cleanedRaw string) error {
	for _, anc := range splitAbsoluteAncestors(cleanedRaw) {
		info, err := os.Lstat(anc)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return newVaultError(ErrCodeInvalidPath, "Vault directory does not exist.", http.StatusBadRequest)
			}
			return newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot inspect vault directory"), http.StatusBadRequest)
		}
		if info.Mode()&os.ModeSymlink != 0 && isAllowedMountAncestorSymlink(anc) {
			continue
		}
		if isMountEntryLinkOrReparse(anc, info) {
			return newVaultError(ErrCodeSensitivePath, "Refusing to mount a vault under a symlink, junction, or reparse ancestor directory.", http.StatusForbidden)
		}
		if !info.IsDir() {
			return newVaultError(ErrCodeInvalidPath, "Vault path must be a directory.", http.StatusBadRequest)
		}
	}
	return nil
}
