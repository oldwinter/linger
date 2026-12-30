package localvault

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

const (
	maxAppendHeadingRunes = 200
	maxAppendInboxRetries = 4
)

type pathLockEntry struct {
	mu   sync.Mutex
	refs int
}

type pathLockTable struct {
	mu    sync.Mutex
	locks map[string]*pathLockEntry
}

func (t *pathLockTable) lock(key string) func() {
	t.mu.Lock()
	if t.locks == nil {
		t.locks = make(map[string]*pathLockEntry)
	}
	entry, ok := t.locks[key]
	if !ok {
		entry = &pathLockEntry{}
		t.locks[key] = entry
	}
	entry.refs++
	t.mu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		t.mu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(t.locks, key)
		}
		t.mu.Unlock()
	}
}

var inboxWriteLocks pathLockTable

func resolveCanonicalVaultRoot(rootReal string) (string, error) {
	cleaned := filepath.Clean(rootReal)
	resolved, err := filepath.EvalSymlinks(cleaned)
	if err != nil {
		return "", newVaultError(ErrCodeInvalidPath, describeSafeFSError(err, "Cannot resolve vault root"), http.StatusInternalServerError)
	}
	if finalPath, finalErr := resolveFinalMountRootPath(cleaned); finalErr == nil && finalPath != "" {
		resolved = finalPath
	}
	return filepath.Clean(resolved), nil
}

func normalizeInboxPathForOS(p, goos string) string {
	switch goos {
	case "darwin":
		// APFS and HFS+ equate canonically equivalent Unicode spellings (NFC vs NFD)
		// and default macOS volumes apply Unicode case folding. Normalize to NFD
		// before and after full Unicode case folding so precomposed, decomposed,
		// and case-folded variants always hash to the same canonical key.
		return norm.NFD.String(cases.Fold().String(norm.NFD.String(p)))
	case "windows":
		return strings.ToLower(p)
	default:
		return p
	}
}

func sameRelPathForOS(left, right, goos string) bool {
	return normalizeInboxPathForOS(left, goos) == normalizeInboxPathForOS(right, goos)
}

func hasRelPathPrefixForOS(rel, prefix, goos string) bool {
	return strings.HasPrefix(normalizeInboxPathForOS(rel, goos), normalizeInboxPathForOS(prefix, goos))
}

func sameHostPathForOS(left, right, goos string) bool {
	if goos != "darwin" {
		return sameHostPathFold(left, right, goos == "windows")
	}
	return normalizeInboxPathForOS(filepath.Clean(left), goos) == normalizeInboxPathForOS(filepath.Clean(right), goos)
}

func relativePathWithinRootForOS(root, target, goos string) (string, bool) {
	if goos != "darwin" {
		return relativePathWithinRootFold(root, target, goos == "windows")
	}
	cleanRoot := filepath.Clean(root)
	cleanTarget := filepath.Clean(target)
	rootVol := filepath.VolumeName(cleanRoot)
	targetVol := filepath.VolumeName(cleanTarget)
	if !strings.EqualFold(rootVol, targetVol) {
		return "", false
	}
	if filepath.IsAbs(cleanRoot) != filepath.IsAbs(cleanTarget) {
		return "", false
	}
	rootSegs := splitHostPathSegments(strings.TrimPrefix(cleanRoot, rootVol))
	targetSegs := splitHostPathSegments(strings.TrimPrefix(cleanTarget, targetVol))
	if len(targetSegs) <= len(rootSegs) {
		return "", false
	}
	for i := range rootSegs {
		if normalizeInboxPathForOS(rootSegs[i], goos) != normalizeInboxPathForOS(targetSegs[i], goos) {
			return "", false
		}
	}
	return strings.Join(targetSegs[len(rootSegs):], "/"), true
}

// verifyInboxPathPrefixesAndResolveLockKey verifies every existing intermediate
// directory prefix (including the writable inbox root itself) and existing leaf
// target under canonicalRoot via Lstat and EvalSymlinks, rejecting symlinks,
// non-directory prefixes, hidden/ignored directories, and alias redirects.
// It returns a canonical realpath mutex key so no two path spellings can alias
// the same underlying file under different lock keys.
func verifyInboxPathPrefixesAndResolveLockKey(canonicalRoot, normSub, finalRelPath string) (string, error) {
	return verifyInboxPathPrefixesAndResolveLockKeyForOS(canonicalRoot, normSub, finalRelPath, runtime.GOOS)
}

func verifyInboxPathPrefixesAndResolveLockKeyForOS(canonicalRoot, normSub, finalRelPath, goos string) (string, error) {
	cleanFinal := path.Clean(finalRelPath)
	segs := strings.Split(cleanFinal, "/")
	if len(segs) < 2 {
		return "", newVaultError(ErrCodeInvalidPath, "Inbox target path is invalid.", http.StatusBadRequest)
	}
	for i, seg := range segs {
		isDirSeg := i < len(segs)-1
		if seg == "" || seg == "." || seg == ".." {
			return "", newVaultError(ErrCodeInvalidPath, "Path traversal and empty segments are not allowed.", http.StatusBadRequest)
		}
		if (isDirSeg && IsIgnoredDirName(seg)) || isSensitiveVaultPath(seg) {
			return "", newVaultError(ErrCodeSensitivePath, "Hidden or ignored vault paths are not writable.", http.StatusForbidden)
		}
	}

	cur := canonicalRoot
	deepestExisting := canonicalRoot
	deepestIdx := -1
	for i, seg := range segs {
		isDirSeg := i < len(segs)-1
		cur = filepath.Join(cur, seg)
		info, err := os.Lstat(cur)
		if errors.Is(err, os.ErrNotExist) {
			break
		}
		if err != nil {
			return "", newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Cannot inspect inbox path"), http.StatusForbidden)
		}
		if isMountEntryLinkOrReparse(cur, info) {
			if isDirSeg {
				return "", newVaultError(ErrCodeSymlinkEscape, "Refusing to traverse symlink or reparse directory inside inbox.", http.StatusForbidden)
			}
			return "", newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink, reparse point, or non-regular file.", http.StatusForbidden)
		}
		if isDirSeg {
			if !info.IsDir() {
				return "", newVaultError(ErrCodeInvalidPath, "Inbox path prefix must be a directory.", http.StatusBadRequest)
			}
		} else if !info.Mode().IsRegular() {
			return "", newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink or non-regular file.", http.StatusForbidden)
		}
		deepestExisting = cur
		deepestIdx = i
	}

	resolvedDeepest, err := filepath.EvalSymlinks(deepestExisting)
	if err != nil {
		return "", newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Cannot verify canonical inbox path"), http.StatusForbidden)
	}
	resolvedDeepest = filepath.Clean(resolvedDeepest)
	if deepestIdx >= 0 {
		canonRel, ok := relativePathWithinRootForOS(canonicalRoot, resolvedDeepest, goos)
		if !ok {
			return "", newVaultError(ErrCodeSymlinkEscape, "Resolved inbox path escapes mounted vault root.", http.StatusForbidden)
		}
		canonSegs := strings.Split(canonRel, "/")
		for i, seg := range canonSegs {
			isCanonDirSeg := i < len(canonSegs)-1 || deepestIdx < len(segs)-1
			if (isCanonDirSeg && IsIgnoredDirName(seg)) || isSensitiveVaultPath(seg) {
				return "", newVaultError(ErrCodeSymlinkEscape, "Resolved inbox path traverses a hidden or sensitive directory.", http.StatusForbidden)
			}
		}
		expectedRel := strings.Join(segs[:deepestIdx+1], "/")
		if !sameRelPathForOS(canonRel, expectedRel, goos) {
			return "", newVaultError(ErrCodeSymlinkEscape, "Resolved inbox path traverses a symlink or directory alias.", http.StatusForbidden)
		}
	} else if !sameHostPathForOS(resolvedDeepest, canonicalRoot, goos) {
		return "", newVaultError(ErrCodeSymlinkEscape, "Resolved vault root mismatch.", http.StatusForbidden)
	}

	canonicalTarget := resolvedDeepest
	for _, seg := range segs[deepestIdx+1:] {
		canonicalTarget = filepath.Join(canonicalTarget, seg)
	}
	canonicalTarget = filepath.Clean(canonicalTarget)

	completeRel, ok := relativePathWithinRootForOS(canonicalRoot, canonicalTarget, goos)
	if !ok {
		return "", newVaultError(ErrCodeSymlinkEscape, "Resolved inbox path escapes mounted vault root.", http.StatusForbidden)
	}
	completeSegs := strings.Split(completeRel, "/")
	for i, seg := range completeSegs {
		isCompleteDirSeg := i < len(completeSegs)-1
		if (isCompleteDirSeg && IsIgnoredDirName(seg)) || isSensitiveVaultPath(seg) {
			return "", newVaultError(ErrCodeSymlinkEscape, "Resolved inbox path traverses a hidden or sensitive directory.", http.StatusForbidden)
		}
	}
	if !sameRelPathForOS(completeRel, cleanFinal, goos) {
		return "", newVaultError(ErrCodeSymlinkEscape, "Resolved inbox path traverses a symlink or directory alias.", http.StatusForbidden)
	}
	if normSub != "" {
		subPrefix := strings.Trim(path.Clean(normSub), "/") + "/"
		if !hasRelPathPrefixForOS(completeRel, subPrefix, goos) {
			return "", newVaultError(ErrCodeSymlinkEscape, "Resolved inbox path escapes authorized writable inbox subpath.", http.StatusForbidden)
		}
	}

	return normalizeInboxPathForOS(canonicalTarget, goos), nil
}

// openRealDirStepByStep walks each component of relDir under base, creating
// missing real directories one component at a time and rejecting any symlink,
// non-directory, or hidden/ignored component before opening a child os.Root.
func openRealDirStepByStep(base *os.Root, relDir string) (*os.Root, error) {
	cleanDir := path.Clean(relDir)
	if cleanDir == "." || cleanDir == "" {
		return nil, newVaultError(ErrCodeInvalidPath, "Inbox target directory is empty.", http.StatusBadRequest)
	}
	cur := base
	owned := false
	closeCur := func() {
		if owned && cur != nil {
			_ = cur.Close()
		}
	}
	for _, seg := range strings.Split(cleanDir, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." || IsIgnoredDirName(seg) || isSensitiveVaultPath(seg) {
			closeCur()
			return nil, newVaultError(ErrCodeSensitivePath, "Hidden or ignored vault directory is not writable.", http.StatusForbidden)
		}
		info, err := cur.Lstat(seg)
		if errors.Is(err, os.ErrNotExist) {
			if mkErr := cur.Mkdir(seg, 0o755); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				closeCur()
				return nil, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(mkErr, "Cannot create directory inside inbox"), http.StatusForbidden)
			}
			info, err = cur.Lstat(seg)
		}
		if err != nil {
			closeCur()
			return nil, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Cannot inspect directory inside inbox"), http.StatusForbidden)
		}
		if isFileInfoLinkOrReparse(info) {
			closeCur()
			return nil, newVaultError(ErrCodeSymlinkEscape, "Refusing to traverse symlink or reparse directory inside inbox.", http.StatusForbidden)
		}
		if !info.IsDir() {
			closeCur()
			return nil, newVaultError(ErrCodeInvalidPath, "Inbox path prefix must be a directory.", http.StatusBadRequest)
		}
		next, err := cur.OpenRoot(seg)
		if err != nil {
			closeCur()
			return nil, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(err, "Cannot open directory inside inbox"), http.StatusForbidden)
		}
		closeCur()
		cur = next
		owned = true
	}
	if !owned {
		return nil, newVaultError(ErrCodeInvalidPath, "Inbox target directory is empty.", http.StatusBadRequest)
	}
	return cur, nil
}

// SafeAppendInboxFile writes or appends Markdown content strictly inside
// <rootReal>/<writableSubpath>/ using a verified opened os.Root handle.
// Standalone callers may pass a POSIX vault-root alias for canonical lock-key
// deduplication (still enforcing policy checks, rejecting Windows reparse/junction
// roots, and pinning the opened directory handle identity with allowRootSymlink=false
// under the write lock); mounted Service.AppendInbox enforces allowRootSymlink=false
// and mount-time root identity end to end.
func SafeAppendInboxFile(
	rootReal, writableSubpath, rawRelPath, content, mode, heading string, exclude ...string,
) (finalRelPath string, bytesWritten int, created bool, err error) {
	return safeAppendInboxFileVerified(
		rootReal,
		rootDirIdentity{},
		&MountValidationOptions{},
		true,
		writableSubpath,
		rawRelPath,
		content,
		mode,
		heading,
		exclude...,
	)
}

func safeAppendInboxFileVerified(
	rootReal string,
	expectedID rootDirIdentity,
	policyOpt *MountValidationOptions,
	allowRootSymlink bool,
	writableSubpath, rawRelPath, content, mode, heading string,
	exclude ...string,
) (finalRelPath string, bytesWritten int, created bool, err error) {
	if writableSubpath == "" {
		return "", 0, false, newVaultError(ErrCodeReadOnly, "This vault does not have an authorized writable inbox directory.", http.StatusForbidden)
	}
	if mode == "" {
		mode = "append"
	}
	if mode != "append" && mode != "create_only" {
		return "", 0, false, newVaultError(ErrCodeInvalidInput, "mode must be append or create_only.", http.StatusBadRequest)
	}
	if len(content) == 0 {
		return "", 0, false, newVaultError(ErrCodeInvalidInput, "content must not be empty.", http.StatusBadRequest)
	}
	if len(content) > MaxAppendBytes || !utf8.ValidString(content) || strings.ContainsRune(content, 0) {
		return "", 0, false, newVaultError(ErrCodeInvalidInput, "content must be valid UTF-8 within 256 KiB.", http.StatusBadRequest)
	}
	trimmedHeading := strings.TrimSpace(heading)
	if trimmedHeading != "" {
		if len([]rune(trimmedHeading)) > maxAppendHeadingRunes || hasControlChars(trimmedHeading) || !utf8.ValidString(trimmedHeading) {
			return "", 0, false, newVaultError(ErrCodeInvalidInput, "heading must be single-line UTF-8 within 200 characters.", http.StatusBadRequest)
		}
	}

	if policyOpt == nil {
		defaultOpt := MountValidationOptions{}
		policyOpt = &defaultOpt
	}
	expectedCanon := ""
	if expectedID.valid {
		expectedCanon = filepath.Clean(rootReal)
	}
	preRoot, canonicalRoot, verifiedID, err := openVerifiedVaultRoot(rootReal, rootVerifyConfig{
		expectedCanonical: expectedCanon,
		expectedID:        expectedID,
		policyOpt:         policyOpt,
		allowRootSymlink:  allowRootSymlink,
	})
	if err != nil {
		return "", 0, false, err
	}
	_ = preRoot.Close()

	normSub, err := ValidateWritableSubpath(canonicalRoot, writableSubpath)
	if err != nil {
		return "", 0, false, err
	}
	relTarget := rawRelPath
	// Strip a redundant leading "<writableSubpath>/" prefix if caller included it.
	if strings.HasPrefix(relTarget, normSub+"/") {
		relTarget = strings.TrimPrefix(relTarget, normSub+"/")
	}
	normTarget, err := ValidateRelativePath(relTarget)
	if err != nil {
		var ve *VaultError
		if errors.As(err, &ve) && ve.Code == ErrCodeInvalidPath {
			return "", 0, false, newVaultError(ErrCodeWriteOutsideInbox, "Target path must stay strictly inside the authorized writable inbox subpath.", http.StatusForbidden)
		}
		return "", 0, false, err
	}
	if !IsMarkdownFile(path.Base(normTarget)) {
		return "", 0, false, newVaultError(ErrCodeInvalidPath, "Inbox writes only support .md or .markdown files.", http.StatusBadRequest)
	}

	finalRelPath = path.Join(normSub, normTarget)
	// Check the vault-relative destination before creating directories or files.
	if excluded(finalRelPath, exclude) {
		return "", 0, false, excludedPathError()
	}
	lockKey, err := verifyInboxPathPrefixesAndResolveLockKey(canonicalRoot, normSub, finalRelPath)
	if err != nil {
		return "", 0, false, err
	}
	unlock := inboxWriteLocks.lock(lockKey)
	defer unlock()

	return safeAppendInboxUnlockedVerified(canonicalRoot, verifiedID, policyOpt, normSub, normTarget, finalRelPath, content, mode, trimmedHeading)
}

func safeAppendInboxUnlocked(
	rootReal, normSub, normTarget, finalRelPath, content, mode, trimmedHeading string,
) (string, int, bool, error) {
	return safeAppendInboxUnlockedVerified(
		rootReal,
		rootDirIdentity{},
		&MountValidationOptions{},
		normSub,
		normTarget,
		finalRelPath,
		content,
		mode,
		trimmedHeading,
	)
}

func safeAppendInboxUnlockedVerified(
	rootReal string,
	expectedID rootDirIdentity,
	policyOpt *MountValidationOptions,
	normSub, normTarget, finalRelPath, content, mode, trimmedHeading string,
) (string, int, bool, error) {
	if policyOpt == nil {
		defaultOpt := MountValidationOptions{}
		policyOpt = &defaultOpt
	}
	expectedCanon := ""
	if expectedID.valid {
		expectedCanon = filepath.Clean(rootReal)
	}
	root, canonicalRoot, _, err := openVerifiedVaultRoot(rootReal, rootVerifyConfig{
		expectedCanonical: expectedCanon,
		expectedID:        expectedID,
		policyOpt:         policyOpt,
		allowRootSymlink:  false,
	})
	if err != nil {
		return "", 0, false, err
	}
	defer root.Close()

	// Re-verify all intermediate directory prefixes and existing leaf target after acquiring the lock.
	if _, err := verifyInboxPathPrefixesAndResolveLockKey(canonicalRoot, normSub, finalRelPath); err != nil {
		return "", 0, false, err
	}

	targetDirRoot, err := openRealDirStepByStep(root, path.Dir(finalRelPath))
	if err != nil {
		return "", 0, false, err
	}
	defer targetDirRoot.Close()

	// Re-verify canonical path after creating any missing real subdirectories.
	if _, err := verifyInboxPathPrefixesAndResolveLockKey(canonicalRoot, normSub, finalRelPath); err != nil {
		return "", 0, false, err
	}

	targetBase := path.Base(normTarget)
	for attempt := 0; attempt < maxAppendInboxRetries; attempt++ {
		// Verify target is not an existing symlink or non-regular file.
		existingInfo, lerr := targetDirRoot.Lstat(targetBase)
		exists := lerr == nil
		if lerr != nil && !errors.Is(lerr, os.ErrNotExist) {
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(lerr, "Cannot inspect target file"), http.StatusForbidden)
		}
		if exists {
			if isFileInfoLinkOrReparse(existingInfo) || !existingInfo.Mode().IsRegular() {
				return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink, reparse point, or non-regular file.", http.StatusForbidden)
			}
			chkFile, chkErr := targetDirRoot.Open(targetBase)
			if chkErr != nil {
				if errors.Is(chkErr, os.ErrNotExist) {
					continue
				}
				return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(chkErr, "Cannot inspect target file"), http.StatusForbidden)
			}
			chkInfo, chkStatErr := chkFile.Stat()
			chkSingle := chkStatErr == nil && chkInfo.Mode().IsRegular() && singleLinkFile(chkFile)
			_ = chkFile.Close()
			if !chkSingle {
				return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink, hardlink, or non-regular file.", http.StatusForbidden)
			}
			if mode == "create_only" {
				return "", 0, false, newVaultError(ErrCodeFileAlreadyExists, fmt.Sprintf("Inbox note already exists: %s", finalRelPath), http.StatusConflict)
			}
		}

		if !exists {
			var nextBody string
			if trimmedHeading != "" {
				nextBody = fmt.Sprintf("## %s\n\n%s", trimmedHeading, content)
			} else {
				nextBody = content
			}
			if !strings.HasSuffix(nextBody, "\n") {
				nextBody += "\n"
			}
			f, ferr := targetDirRoot.OpenFile(targetBase, os.O_CREATE|os.O_EXCL|os.O_WRONLY|os.O_APPEND, 0o644)
			if ferr != nil {
				if errors.Is(ferr, os.ErrExist) {
					if mode == "create_only" {
						return "", 0, false, newVaultError(ErrCodeFileAlreadyExists, fmt.Sprintf("Inbox note already exists: %s", finalRelPath), http.StatusConflict)
					}
					// Target was created concurrently (e.g., by an external process);
					// re-verify it is a regular non-symlink file and fall back to append.
					continue
				}
				return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(ferr, "Failed to create inbox note"), http.StatusInternalServerError)
			}
			n, werr := f.WriteString(nextBody)
			cerr := f.Close()
			if werr != nil || cerr != nil {
				return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(errors.Join(werr, cerr), "Failed to write inbox note"), http.StatusInternalServerError)
			}
			return finalRelPath, n, true, nil
		}

		// Existing file append inside targetDirRoot.
		rf, rerr := targetDirRoot.Open(targetBase)
		if rerr != nil {
			if errors.Is(rerr, os.ErrNotExist) {
				continue
			}
			if linfo, lchk := targetDirRoot.Lstat(targetBase); lchk == nil && (isFileInfoLinkOrReparse(linfo) || !linfo.Mode().IsRegular()) {
				return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink, reparse point, or non-regular file.", http.StatusForbidden)
			}
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(rerr, "Failed to read existing inbox note"), http.StatusInternalServerError)
		}
		rinfo, serr := rf.Stat()
		if serr != nil || !rinfo.Mode().IsRegular() || !singleLinkFile(rf) {
			_ = rf.Close()
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink, hardlink, or non-regular file.", http.StatusForbidden)
		}
		if rinfo.Size() > MaxNoteFileBytes {
			_ = rf.Close()
			return "", 0, false, newVaultError(ErrCodeFileTooLarge, "Appending would exceed maximum note size.", http.StatusRequestEntityTooLarge)
		}
		prevBytes, rerr := io.ReadAll(io.LimitReader(rf, MaxNoteFileBytes))
		_ = rf.Close()
		if rerr != nil {
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(rerr, "Failed to read existing inbox note"), http.StatusInternalServerError)
		}
		if int64(len(prevBytes)+len(content)+len(trimmedHeading)+64) > MaxNoteFileBytes {
			return "", 0, false, newVaultError(ErrCodeFileTooLarge, "Appending would exceed maximum note size.", http.StatusRequestEntityTooLarge)
		}
		prev := string(prevBytes)
		var addition strings.Builder
		if prev != "" && !strings.HasSuffix(prev, "\n") {
			addition.WriteString("\n")
		}
		if prev != "" {
			addition.WriteString("\n")
		}
		if trimmedHeading != "" {
			addition.WriteString("## ")
			addition.WriteString(trimmedHeading)
			addition.WriteString("\n\n")
		}
		addition.WriteString(content)
		if !strings.HasSuffix(content, "\n") {
			addition.WriteString("\n")
		}
		chunk := addition.String()

		linfo, lchk := targetDirRoot.Lstat(targetBase)
		if lchk != nil {
			if errors.Is(lchk, os.ErrNotExist) {
				continue
			}
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, describeSafeFSError(lchk, "Cannot inspect target file"), http.StatusForbidden)
		}
		if isFileInfoLinkOrReparse(linfo) || !linfo.Mode().IsRegular() {
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink, reparse point, or non-regular file.", http.StatusForbidden)
		}

		wf, werr := targetDirRoot.OpenFile(targetBase, os.O_RDWR|os.O_APPEND, 0o644)
		if werr != nil {
			if errors.Is(werr, os.ErrNotExist) {
				continue
			}
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(werr, "Failed to open inbox note for append"), http.StatusInternalServerError)
		}
		winfo, wserr := wf.Stat()
		if wserr != nil || !winfo.Mode().IsRegular() || !singleLinkFile(wf) {
			_ = wf.Close()
			return "", 0, false, newVaultError(ErrCodeSymlinkEscape, "Refusing to write to a symlink, hardlink, or non-regular file.", http.StatusForbidden)
		}
		if winfo.Size()+int64(len(chunk)) > MaxNoteFileBytes {
			_ = wf.Close()
			return "", 0, false, newVaultError(ErrCodeFileTooLarge, "Appending would exceed maximum note size.", http.StatusRequestEntityTooLarge)
		}
		n, werr := wf.WriteString(chunk)
		cerr := wf.Close()
		if werr != nil || cerr != nil {
			return "", 0, false, newVaultError(ErrCodeInvalidPath, describeSafeFSError(errors.Join(werr, cerr), "Failed to append inbox note"), http.StatusInternalServerError)
		}
		return finalRelPath, n, false, nil
	}

	return "", 0, false, newVaultError(ErrCodeInternal, "Inbox note changed concurrently while appending; please retry.", http.StatusInternalServerError)
}
