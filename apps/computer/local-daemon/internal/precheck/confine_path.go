package precheck

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const maxConfineSymlinkHops = 40

type confinePathEntry struct {
	exists    bool
	isReparse bool
	isSymlink bool
	isDir     bool
	linkCount int64
}

type confineFS struct {
	// rejectSymlinks fails closed on all symlinks and reparse points inside
	// grantRoot (used on Windows where NTFS junctions, mount points, and
	// symlinks must never be traversed). On Unix, symlinks are resolved and
	// strictly confined within grantRoot and verified against protected paths
	// and hardlink counts.
	rejectSymlinks       bool
	checkWindowsDotSpace bool
	evalSymlinks         func(string) (string, error)
	stat                 func(string) (os.FileInfo, error)
	inspectNoFollow      func(string) (confinePathEntry, error)
}

func (f confineFS) withDefaults() confineFS {
	def := defaultConfineFS()
	if f.evalSymlinks == nil {
		f.evalSymlinks = def.evalSymlinks
	}
	if f.stat == nil {
		f.stat = def.stat
	}
	if f.inspectNoFollow == nil {
		f.inspectNoFollow = def.inspectNoFollow
	}
	return f
}

var precheckConfineFS = defaultConfineFS

func verifyConfinedSegments(resolvedRoot, rel string) error {
	return verifyConfinedSegmentsWithFS(resolvedRoot, rel, precheckConfineFS())
}

// validateWindowsRawAndTrimmed enforces Windows-specific path segment rules
// (trailing dot/space and reserved DOS device names) on both raw and trimmed
// candidate inputs before path cleaning when running under Windows confinement.
func validateWindowsRawAndTrimmed(rawPath, trimmed string) error {
	return validateWindowsRawAndTrimmedWithFS(rawPath, trimmed, precheckConfineFS())
}

func validateWindowsRawAndTrimmedWithFS(rawPath, trimmed string, fs confineFS) error {
	if !fs.checkWindowsDotSpace {
		return nil
	}
	if err := validateWindowsPathSegments(rawPath); err != nil {
		return err
	}
	if rawPath != trimmed {
		if err := validateWindowsPathSegments(trimmed); err != nil {
			return err
		}
	}
	return nil
}

// validateWindowsPathSegments rejects any path segment that ends with an ASCII
// space or dot (excluding exact "." and "..") or matches a Windows reserved
// DOS device name. It splits on both '/' and '\' without calling filepath.Clean
// so traversal tricks such as "onlysp /../safe.txt" fail closed before cleaning.
func validateWindowsPathSegments(rawPath string) error {
	rest := rawPath
	if len(rest) >= 3 && hasWindowsDrivePrefix(rest) && (rest[2] == '/' || rest[2] == '\\') {
		rest = rest[2:]
	}
	slashed := strings.ReplaceAll(rest, `\`, "/")
	for _, seg := range strings.Split(slashed, "/") {
		if err := validateWindowsPathSegment(seg); err != nil {
			return err
		}
	}
	return nil
}

func validateWindowsPathSegment(seg string) error {
	if seg == "" || seg == "." || seg == ".." {
		return nil
	}
	if strings.TrimRight(seg, " .") != seg {
		return errors.New("trailing dot or space path segment is forbidden inside workspace grant")
	}
	if isWindowsReservedDeviceName(seg) {
		return errors.New("Windows reserved device name is forbidden inside workspace grant")
	}
	return nil
}

// isWindowsReservedDeviceName reports whether seg's base name (after stripping
// any `:stream` suffix, taking the prefix before the first '.', trimming
// trailing ASCII spaces/dots, and uppercasing ASCII) matches a Windows
// reserved DOS device name (CON, PRN, AUX, NUL, COM0-COM9, LPT0-LPT9,
// COM/LPT with Latin-1 superscripts 1/2/3, CONIN$, CONOUT$, or CLOCK$).
func isWindowsReservedDeviceName(seg string) bool {
	base := seg
	if idx := strings.IndexByte(base, ':'); idx >= 0 {
		base = base[:idx]
	}
	if idx := strings.IndexByte(base, '.'); idx >= 0 {
		base = base[:idx]
	}
	base = strings.TrimRight(base, " .")
	if len(base) < 3 || len(base) > 7 {
		return false
	}
	upper := asciiToUpper(base)
	switch upper {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "CLOCK$":
		return true
	}
	if len(upper) == 4 && (strings.HasPrefix(upper, "COM") || strings.HasPrefix(upper, "LPT")) {
		return upper[3] >= '0' && upper[3] <= '9'
	}
	if len(upper) == 5 && (strings.HasPrefix(upper, "COM") || strings.HasPrefix(upper, "LPT")) {
		switch upper[3:] {
		case "\u00b9", "\u00b2", "\u00b3":
			return true
		}
	}
	return false
}

func asciiToUpper(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' {
			if b.Len() == 0 {
				b.Grow(len(s))
				b.WriteString(s[:i])
			}
			b.WriteByte(c - ('a' - 'A'))
			continue
		}
		if b.Len() > 0 {
			b.WriteByte(c)
		}
	}
	if b.Len() == 0 {
		return s
	}
	return b.String()
}

// formatWindowsExtendedPath unconditionally converts an absolute Windows drive
// or UNC path (of any length, including < 248 characters) into a canonical
// extended-length literal NT path (`\\?\C:\...` or `\\?\UNC\server\share...`).
// It normalizes forward slashes and dot segments while preserving literal
// trailing spaces or dots in path segments, and fails closed on relative,
// drive-relative, device (`\\.\`), or malformed paths.
func formatWindowsExtendedPath(target string) (string, error) {
	if target == "" || strings.ContainsRune(target, '\x00') {
		return "", errors.New("invalid Windows confinement path")
	}
	norm := strings.ReplaceAll(target, "/", `\`)
	if strings.HasPrefix(norm, `\\?\`) {
		rest := norm[4:]
		if len(rest) >= 4 && strings.EqualFold(rest[:4], `UNC\`) {
			return formatWindowsExtendedUNCTail(rest[4:])
		}
		if len(rest) >= 3 && hasWindowsDrivePrefix(rest) && rest[2] == '\\' {
			return `\\?\` + rest[:2] + cleanWindowsPathTail(rest[2:]), nil
		}
		return "", errors.New("unsupported Windows extended path format")
	}
	if strings.HasPrefix(norm, `\\`) {
		if strings.HasPrefix(norm, `\\.\`) || norm == `\\.` || norm == `\\?` {
			return "", errors.New("Windows device namespace path is forbidden")
		}
		return formatWindowsExtendedUNCTail(norm[2:])
	}
	if len(norm) >= 3 && hasWindowsDrivePrefix(norm) && norm[2] == '\\' {
		return `\\?\` + norm[:2] + cleanWindowsPathTail(norm[2:]), nil
	}
	return "", errors.New("Windows extended path requires an absolute drive or UNC path")
}

func formatWindowsExtendedUNCTail(rest string) (string, error) {
	slashed := strings.ReplaceAll(rest, `\`, "/")
	parts := strings.SplitN(slashed, "/", 3)
	if len(parts) < 2 {
		return "", errors.New("incomplete Windows UNC path")
	}
	server, share := parts[0], parts[1]
	if server == "" || server == "." || server == ".." || strings.ContainsAny(server, ":?") {
		return "", errors.New("invalid Windows UNC server name")
	}
	if share == "" || share == "." || share == ".." || strings.ContainsAny(share, ":?") {
		return "", errors.New("invalid Windows UNC share name")
	}
	prefix := `\\?\UNC\` + server + `\` + share
	if len(parts) == 2 || parts[2] == "" {
		return prefix, nil
	}
	cleaned := path.Clean("/" + parts[2])
	if cleaned == "/" {
		return prefix, nil
	}
	return prefix + strings.ReplaceAll(cleaned, "/", `\`), nil
}

func cleanWindowsPathTail(tail string) string {
	slashed := strings.ReplaceAll(tail, `\`, "/")
	cleaned := path.Clean(slashed)
	if cleaned == "/" || cleaned == "." || cleaned == "" {
		return `\`
	}
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	return strings.ReplaceAll(cleaned, "/", `\`)
}

func trimRootPrefixForRawValidation(root, target string) (string, bool) {
	normRoot := strings.TrimRight(strings.ReplaceAll(filepath.Clean(root), `\`, "/"), "/")
	normTarget := strings.ReplaceAll(target, `\`, "/")
	if normRoot == "" {
		return "", false
	}
	if strings.EqualFold(normTarget, normRoot) {
		return "", true
	}
	if len(normTarget) > len(normRoot) && normTarget[len(normRoot)] == '/' && strings.EqualFold(normTarget[:len(normRoot)], normRoot) {
		return normTarget[len(normRoot)+1:], true
	}
	return "", false
}

// verifyConfinedSegmentsWithFS walks every path segment of rel strictly below
// resolvedRoot from top to bottom. On Windows it unconditionally rejects
// trailing dot/space segments and reserved DOS device names before any
// filesystem lookup, rejects every reparse point (NTFS directory junctions,
// mount points, symlinks, and unknown reparse tags) before any missing-tail
// fallback can run, rejects non-directory intermediate segments, and rejects
// existing non-directory files whose link count is not 1. On Unix it confines
// every symlink segment strictly inside resolvedRoot, rejects
// protected/dangling/looping symlinks and non-directory intermediates, and
// rejects hardlink files (Nlink != 1).
func verifyConfinedSegmentsWithFS(resolvedRoot, rel string, fs confineFS) error {
	if rel == "" || rel == "." {
		return nil
	}
	fs = fs.withDefaults()
	if fs.checkWindowsDotSpace {
		if err := validateWindowsPathSegments(rel); err != nil {
			return err
		}
	}
	slashed := filepath.ToSlash(rel)
	if fs.checkWindowsDotSpace {
		slashed = strings.ReplaceAll(slashed, `\`, "/")
	}
	rawParts := strings.Split(slashed, "/")
	parts := make([]string, 0, len(rawParts))
	for _, seg := range rawParts {
		if seg == "" || seg == "." {
			continue
		}
		parts = append(parts, seg)
	}
	if len(parts) == 0 {
		return nil
	}

	cur := filepath.Clean(resolvedRoot)
	hops := 0

	for i, seg := range parts {
		isLast := i == len(parts)-1
		prevDir := cur
		nextCur := filepath.Join(prevDir, seg)

		entry, err := fs.inspectNoFollow(nextCur)
		if err != nil {
			return fmt.Errorf("path segment cannot be verified inside workspace grant: %w", err)
		}

		if !entry.exists {
			// The immediate parent prevDir was already verified to be an
			// existing, real, non-reparse directory (or resolvedRoot at i == 0),
			// so a genuine not-found result marks a safe missing tail.
			return nil
		}
		if entry.isReparse {
			return errors.New("reparse point or directory junction is forbidden inside workspace grant")
		}
		if entry.isSymlink {
			if fs.rejectSymlinks {
				return errors.New("reparse point or symbolic link is forbidden inside workspace grant")
			}
			hops++
			if hops > maxConfineSymlinkHops {
				return errors.New("symlink loop is forbidden inside workspace grant")
			}
			resolvedSeg, rerr := fs.evalSymlinks(nextCur)
			if rerr != nil {
				return errors.New("dangling or unresolvable symlink cannot be resolved safely inside workspace grant")
			}
			resolvedSeg = filepath.Clean(resolvedSeg)
			segRel, relErr := filepath.Rel(resolvedRoot, resolvedSeg)
			if relErr != nil || !isWithinRel(segRel) {
				return errors.New("symlink target escapes workspace grant")
			}
			if segRel != "." && (permission.IsProtectedWorkspacePath(segRel) || hasProtectedDotEnvSegment(segRel)) {
				return errors.New("symlink target points to a protected workspace path")
			}
			targetEntry, tErr := fs.inspectNoFollow(resolvedSeg)
			if tErr != nil || !targetEntry.exists || targetEntry.isReparse || targetEntry.isSymlink {
				return errors.New("symlink target cannot be verified safely inside workspace grant")
			}
			if !isLast {
				if !targetEntry.isDir {
					return errors.New("cannot traverse non-directory path segment inside workspace grant")
				}
			} else if !targetEntry.isDir {
				if err := verifySingleLinkCount(targetEntry.linkCount); err != nil {
					return err
				}
			}
			cur = resolvedSeg
			continue
		}

		if !isLast {
			if !entry.isDir {
				return errors.New("cannot traverse non-directory path segment inside workspace grant")
			}
			cur = nextCur
			continue
		}
		if !entry.isDir {
			if err := verifySingleLinkCount(entry.linkCount); err != nil {
				return err
			}
		}
		cur = nextCur
	}
	return nil
}

func verifySingleLinkCount(linkCount int64) error {
	if linkCount > 1 {
		return fmt.Errorf("hardlink file (links=%d) is forbidden inside workspace grant", linkCount)
	}
	if linkCount != 1 {
		return errors.New("file link count cannot be verified inside workspace grant")
	}
	return nil
}

func evalSymlinksWithMissingTail(resolvedRoot, target string) (string, error) {
	return evalSymlinksWithMissingTailWithFS(resolvedRoot, target, precheckConfineFS())
}

func evalSymlinksWithMissingTailWithFS(resolvedRoot, target string, fs confineFS) (string, error) {
	fs = fs.withDefaults()
	cleanRoot := ""
	if resolvedRoot != "" {
		cleanRoot = filepath.Clean(resolvedRoot)
	}
	cleaned := filepath.Clean(target)
	if fs.checkWindowsDotSpace {
		if cleanRoot != "" {
			if rawSuffix, ok := trimRootPrefixForRawValidation(cleanRoot, target); ok && rawSuffix != "" {
				if err := validateWindowsPathSegments(rawSuffix); err != nil {
					return "", err
				}
			}
			if rel, relErr := filepath.Rel(cleanRoot, cleaned); relErr == nil && isWithinRel(rel) && rel != "." {
				if err := validateWindowsPathSegments(rel); err != nil {
					return "", err
				}
			}
		} else {
			if err := validateWindowsPathSegments(target); err != nil {
				return "", err
			}
			if cleaned != target {
				if err := validateWindowsPathSegments(cleaned); err != nil {
					return "", err
				}
			}
		}
	}
	var missing []string
	cur := cleaned
	for {
		resolved, err := fs.evalSymlinks(cur)
		if err == nil {
			cleanResolved := filepath.Clean(resolved)
			if cleanRoot == "" || cleanResolved != cleanRoot {
				entry, inspectErr := fs.inspectNoFollow(cleanResolved)
				if inspectErr != nil || !entry.exists || entry.isReparse || entry.isSymlink {
					return "", errors.New("reparse point or directory junction cannot be resolved safely")
				}
				if len(missing) > 0 && !entry.isDir {
					return "", syscall.ENOTDIR
				}
			} else if len(missing) > 0 {
				info, statErr := fs.stat(cleanResolved)
				if statErr != nil {
					return "", statErr
				}
				if !info.IsDir() {
					return "", syscall.ENOTDIR
				}
			}
			parts := make([]string, 0, len(missing)+1)
			parts = append(parts, cleanResolved)
			for i := len(missing) - 1; i >= 0; i-- {
				parts = append(parts, missing[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		if cleanRoot == "" || cur != cleanRoot {
			if entry, inspectErr := fs.inspectNoFollow(cur); inspectErr == nil && entry.exists && (entry.isReparse || entry.isSymlink) {
				return "", errors.New("dangling symlink or reparse point cannot be resolved safely")
			}
		}
		if cleanRoot != "" && cur == cleanRoot {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		if cleanRoot == "" || parent != cleanRoot {
			if entry, inspectErr := fs.inspectNoFollow(parent); inspectErr == nil && entry.exists && (entry.isReparse || (entry.isSymlink && fs.rejectSymlinks)) {
				return "", errors.New("reparse point or directory junction ancestor cannot be resolved safely")
			}
		}
		base := filepath.Base(cur)
		if fs.checkWindowsDotSpace {
			if err := validateWindowsPathSegment(base); err != nil {
				return "", err
			}
		}
		missing = append(missing, base)
		cur = parent
	}
}
