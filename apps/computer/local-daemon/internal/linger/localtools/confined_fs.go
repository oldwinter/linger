package localtools

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

const maxInlineSnapshotBytes int64 = 8 * 1024 * 1024

var (
	errConfinedNotRegular      = errors.New("confined target is not a regular file")
	errConfinedSymlink         = errors.New("confined target is a symbolic link")
	errConfinedHardLink        = errors.New("confined target must have a single link")
	errConfinedIdentityChanged = errors.New("confined target identity changed")
	errConfinedFileTooLarge    = errors.New("confined target exceeds size limit")
)

func hasRawPathTraversalOrNul(raw string) bool {
	if strings.ContainsRune(raw, 0) {
		return true
	}
	for _, seg := range strings.FieldsFunc(raw, func(r rune) bool {
		return r == '/' || r == '\\'
	}) {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isSafeConfinedSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." || strings.ContainsAny(seg, `/\`) {
		return false
	}
	for _, r := range seg {
		if r == 0 || unicode.IsControl(r) {
			return false
		}
	}
	return filepath.Base(seg) == seg
}

// browserOutputRelSegments validates that output lies strictly at
// <workspace>/.linger/browser-output/<sessionID> and returns the three
// workspace-relative directory segments.
func browserOutputRelSegments(workspace, output string) ([]string, error) {
	if workspace == "" || output == "" ||
		!filepath.IsAbs(workspace) || !filepath.IsAbs(output) ||
		hasRawPathTraversalOrNul(workspace) || hasRawPathTraversalOrNul(output) {
		return nil, errors.New("browser output path is invalid")
	}
	cleanWorkspace := filepath.Clean(workspace)
	cleanOutput := filepath.Clean(output)
	rel, err := filepath.Rel(cleanWorkspace, cleanOutput)
	if err != nil || rel == "." || rel == ".." ||
		strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return nil, errors.New("browser output path is outside workspace")
	}
	segs := strings.Split(filepath.ToSlash(rel), "/")
	if len(segs) != 3 || segs[0] != ".linger" || segs[1] != "browser-output" || !isSafeConfinedSegment(segs[2]) {
		return nil, errors.New("browser output path has unexpected layout")
	}
	return segs, nil
}

// parseBrowserOutputLink verifies that rawLink names a single file directly
// inside <workspace>/.linger/browser-output/<sessionID> matching output and
// ending with requiredSuffix.
func parseBrowserOutputLink(workspace, output, rawLink, requiredSuffix string) ([]string, string, error) {
	relDirs, err := browserOutputRelSegments(workspace, output)
	if err != nil {
		return nil, "", err
	}
	if rawLink == "" || hasRawPathTraversalOrNul(rawLink) ||
		filepath.IsAbs(rawLink) || strings.HasPrefix(rawLink, "/") ||
		strings.HasPrefix(rawLink, `\`) || filepath.VolumeName(rawLink) != "" {
		return nil, "", errors.New("browser output link path is invalid")
	}
	normalized := strings.TrimPrefix(strings.ReplaceAll(rawLink, `\`, "/"), "./")
	parts := strings.Split(normalized, "/")
	if len(parts) != 4 || parts[0] != relDirs[0] || parts[1] != relDirs[1] || parts[2] != relDirs[2] {
		return nil, "", errors.New("browser output link does not match active output directory")
	}
	leaf := parts[3]
	if !isSafeConfinedSegment(leaf) {
		return nil, "", errors.New("browser output link leaf is invalid")
	}
	if requiredSuffix != "" && !strings.HasSuffix(leaf, requiredSuffix) {
		return nil, "", errors.New("browser output link has unexpected extension")
	}
	return relDirs, leaf, nil
}

// openWorkspaceRoot anchors an os.Root at workspace. Only workspace itself is
// canonicalized so system temp symlinks above workspace (such as /var ->
// /private/var on macOS) remain supported while every component inside
// workspace is checked without following symlinks.
func openWorkspaceRoot(workspace string) (*os.Root, error) {
	if workspace == "" || !filepath.IsAbs(workspace) || hasRawPathTraversalOrNul(workspace) {
		return nil, errors.New("workspace root path is invalid")
	}
	canon, err := filepath.EvalSymlinks(filepath.Clean(workspace))
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(canon)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, errors.New("workspace root is not a real directory")
	}
	return os.OpenRoot(canon)
}

func stepConfinedDir(parent *os.Root, seg string, create bool, perm fs.FileMode) (*os.Root, error) {
	if parent == nil || !isSafeConfinedSegment(seg) {
		return nil, errors.New("confined directory segment is invalid")
	}
	created := false
	info, err := parent.Lstat(seg)
	if errors.Is(err, fs.ErrNotExist) {
		if !create {
			return nil, err
		}
		if mkErr := parent.Mkdir(seg, perm); mkErr != nil {
			if !errors.Is(mkErr, fs.ErrExist) {
				return nil, mkErr
			}
		} else {
			created = true
		}
		info, err = parent.Lstat(seg)
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errConfinedSymlink
	}
	if !info.IsDir() {
		return nil, errors.New("confined directory component is not a directory")
	}
	child, err := parent.OpenRoot(seg)
	if err != nil {
		return nil, err
	}
	openedInfo, err := child.Stat(".")
	if err != nil {
		_ = child.Close()
		return nil, err
	}
	if !openedInfo.IsDir() || !os.SameFile(info, openedInfo) {
		_ = child.Close()
		return nil, errConfinedIdentityChanged
	}
	afterInfo, err := parent.Lstat(seg)
	if err != nil || afterInfo.Mode()&os.ModeSymlink != 0 || !afterInfo.IsDir() || !os.SameFile(afterInfo, openedInfo) {
		_ = child.Close()
		return nil, errConfinedIdentityChanged
	}
	if create && perm != 0 {
		if err := tightenConfinedDirPerm(child, openedInfo, perm, created); err != nil {
			_ = child.Close()
			return nil, err
		}
	}
	return child, nil
}

func openConfinedWorkspaceDir(workspace string, relSegments []string) (*os.Root, error) {
	if len(relSegments) == 0 {
		return nil, errors.New("confined workspace relative path is empty")
	}
	cur, err := openWorkspaceRoot(workspace)
	if err != nil {
		return nil, err
	}
	for _, seg := range relSegments {
		next, stepErr := stepConfinedDir(cur, seg, false, 0)
		_ = cur.Close()
		if stepErr != nil {
			return nil, stepErr
		}
		cur = next
	}
	return cur, nil
}

// ensureConfinedWorkspaceDir creates and enforces permissions on relSegments
// strictly inside workspaceRoot, failing closed on any intermediate or leaf
// symlink or non-directory component.
func ensureConfinedWorkspaceDir(workspaceRoot string, relSegments []string, perm fs.FileMode) error {
	if len(relSegments) == 0 {
		return errors.New("confined workspace relative path is empty")
	}
	cur, err := openWorkspaceRoot(workspaceRoot)
	if err != nil {
		return err
	}
	for _, seg := range relSegments {
		next, stepErr := stepConfinedDir(cur, seg, true, perm)
		_ = cur.Close()
		if stepErr != nil {
			return stepErr
		}
		cur = next
	}
	return cur.Close()
}

func ensureConfinedBrowserOutputDir(workspace, output string) error {
	relDirs, err := browserOutputRelSegments(workspace, output)
	if err != nil {
		return err
	}
	return ensureConfinedWorkspaceDir(workspace, relDirs, 0o700)
}

func openConfinedSingleLinkFileInDir(dirRoot *os.Root, leaf string) (*os.File, fs.FileInfo, error) {
	if dirRoot == nil || !isSafeConfinedSegment(leaf) {
		return nil, nil, errors.New("confined file leaf is invalid")
	}
	lstatBefore, err := dirRoot.Lstat(leaf)
	if err != nil {
		return nil, nil, err
	}
	if lstatBefore.Mode()&os.ModeSymlink != 0 {
		return nil, nil, errConfinedSymlink
	}
	if !lstatBefore.Mode().IsRegular() {
		return nil, nil, errConfinedNotRegular
	}
	file, err := openConfinedRegularReadOnly(dirRoot, leaf)
	if err != nil {
		return nil, nil, err
	}
	info, err := validateSingleLinkRegularFile(file)
	if err != nil {
		_ = file.Close()
		return nil, nil, err
	}
	if !os.SameFile(lstatBefore, info) {
		_ = file.Close()
		return nil, nil, errConfinedIdentityChanged
	}
	lstatAfter, err := dirRoot.Lstat(leaf)
	if err != nil || lstatAfter.Mode()&os.ModeSymlink != 0 || !lstatAfter.Mode().IsRegular() || !os.SameFile(lstatAfter, info) {
		_ = file.Close()
		return nil, nil, errConfinedIdentityChanged
	}
	return file, info, nil
}

// openConfinedSingleLinkFile opens relPath strictly inside baseRoot without
// following symlinks at any component, rejecting non-regular files (such as
// FIFOs) without blocking and refusing hard-linked files (nlink != 1).
func openConfinedSingleLinkFile(baseRoot *os.Root, relPath string) (*os.File, fs.FileInfo, error) {
	if baseRoot == nil || relPath == "" || hasRawPathTraversalOrNul(relPath) || filepath.IsAbs(relPath) {
		return nil, nil, errors.New("confined file path is invalid")
	}
	segs := strings.Split(filepath.ToSlash(relPath), "/")
	if len(segs) == 0 {
		return nil, nil, errors.New("confined file path is empty")
	}
	for _, seg := range segs {
		if !isSafeConfinedSegment(seg) {
			return nil, nil, errors.New("confined file path contains invalid segment")
		}
	}
	dirRoot := baseRoot
	ownedRoot := false
	defer func() {
		if ownedRoot && dirRoot != nil {
			_ = dirRoot.Close()
		}
	}()
	for _, seg := range segs[:len(segs)-1] {
		next, err := stepConfinedDir(dirRoot, seg, false, 0)
		if ownedRoot {
			_ = dirRoot.Close()
		}
		if err != nil {
			dirRoot = nil
			return nil, nil, err
		}
		dirRoot = next
		ownedRoot = true
	}
	return openConfinedSingleLinkFileInDir(dirRoot, segs[len(segs)-1])
}

func readAndRemoveConfinedBrowserOutputFile(workspace, output, rawLink, requiredSuffix string, maxBytes int64) ([]byte, error) {
	relDirs, leaf, err := parseBrowserOutputLink(workspace, output, rawLink, requiredSuffix)
	if err != nil {
		return nil, err
	}
	dirRoot, err := openConfinedWorkspaceDir(workspace, relDirs)
	if err != nil {
		return nil, err
	}
	defer dirRoot.Close()

	file, info, err := openConfinedSingleLinkFileInDir(dirRoot, leaf)
	if err != nil {
		return nil, err
	}
	defer func() {
		if file != nil {
			_ = file.Close()
		}
	}()

	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, errConfinedFileTooLarge
	}
	var reader io.Reader = file
	if maxBytes > 0 {
		reader = io.LimitReader(file, maxBytes+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, errConfinedFileTooLarge
	}

	lstatAfter, lstatErr := dirRoot.Lstat(leaf)
	closeErr := file.Close()
	file = nil
	if closeErr != nil {
		return nil, closeErr
	}
	if lstatErr == nil && lstatAfter.Mode()&os.ModeSymlink == 0 && lstatAfter.Mode().IsRegular() && os.SameFile(lstatAfter, info) {
		_ = dirRoot.Remove(leaf)
	}
	return data, nil
}

func removeConfinedBrowserOutputFile(workspace, output, rawLink, requiredSuffix string) error {
	relDirs, leaf, err := parseBrowserOutputLink(workspace, output, rawLink, requiredSuffix)
	if err != nil {
		return err
	}
	dirRoot, err := openConfinedWorkspaceDir(workspace, relDirs)
	if err != nil {
		return err
	}
	defer dirRoot.Close()

	file, info, err := openConfinedSingleLinkFileInDir(dirRoot, leaf)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}

	lstatAfter, err := dirRoot.Lstat(leaf)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if lstatAfter.Mode()&os.ModeSymlink != 0 || !lstatAfter.Mode().IsRegular() || !os.SameFile(lstatAfter, info) {
		return errConfinedIdentityChanged
	}
	if err := dirRoot.Remove(leaf); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}
