package permission

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
)

const maxSweepSymlinkHops = 40

func stripWindowsPathForWildcardCheck(p string) (string, bool) {
	rest := p
	if strings.HasPrefix(rest, `\\?\`) {
		rest = rest[4:]
		if !hasValidWindowsDriveRoot(rest) {
			return "", false
		}
		return rest[2:], true
	}
	if isWindowsUNCOrDevicePath(rest) {
		return "", false
	}
	if hasValidWindowsDriveRoot(rest) {
		return rest[2:], true
	}
	return rest, true
}

func hasWindowsIllegalSweepPathChars(rest string) bool {
	for i := 0; i < len(rest); i++ {
		b := rest[i]
		if b < 0x20 {
			return true
		}
		switch b {
		case ':', '<', '>', '"', '|':
			return true
		}
	}
	return false
}

func isValidWindowsSweepWildcardPath(root, p string) bool {
	rest, ok := stripWindowsPathForWildcardCheck(p)
	if !ok || hasWindowsIllegalSweepPathChars(rest) {
		return false
	}
	inspect := rest
	if root != "" {
		if _, rootOK := stripWindowsPathForWildcardCheck(root); rootOK {
			lowerRoot := strings.ToLower(path.Clean(strings.ReplaceAll(strings.TrimPrefix(root, `\\?\`), `\`, "/")))
			lowerPath := strings.ToLower(path.Clean(strings.ReplaceAll(strings.TrimPrefix(p, `\\?\`), `\`, "/")))
			if lowerPath == lowerRoot {
				return false
			}
			prefix := lowerRoot
			if !strings.HasSuffix(prefix, "/") {
				prefix += "/"
			}
			if strings.HasPrefix(lowerPath, prefix) {
				inspect = lowerPath[len(prefix):]
			}
		}
	}
	return strings.ContainsAny(inspect, "*?")
}

func isWindowsSweepWildcardInvalidNameErr(goos, root, cur string, err error) bool {
	if goos != "windows" || !errors.Is(err, windowsErrorInvalidName) {
		return false
	}
	if !isValidWindowsSweepWildcardPath(root, cur) {
		return false
	}
	var pathErr *os.PathError
	if errors.As(err, &pathErr) && pathErr.Path != "" {
		return isValidWindowsSweepWildcardPath(root, pathErr.Path)
	}
	return isWindowsWildcardInvalidNameErr(goos, cur, err)
}

func isASCIIAlphaByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

// hasValidWindowsDriveRoot reports whether s begins with a rooted Windows
// drive prefix ("C:/" or "C:\").
func hasValidWindowsDriveRoot(s string) bool {
	return len(s) >= 3 && isASCIIAlphaByte(s[0]) && s[1] == ':' && (s[2] == '/' || s[2] == '\\')
}

// isWindowsDriveRelativePath reports whether s is a Windows drive-relative
// path such as "C:", "C:secret.txt", "D:sub/file.txt", or "C:*.txt" whose
// resolution depends on a per-drive current working directory.
func isWindowsDriveRelativePath(s string) bool {
	if len(s) < 2 || !isASCIIAlphaByte(s[0]) || s[1] != ':' {
		return false
	}
	return len(s) == 2 || (s[2] != '/' && s[2] != '\\')
}

// hasSweepNTFSADSColon reports whether s contains a ':' after an optional
// rooted Windows drive prefix ("^[A-Za-z]:[/\\]"), blocking NTFS Alternate
// Data Streams such as ".git:stream", "README.md:secret", or "a:ads:$DATA".
func hasSweepNTFSADSColon(s string) bool {
	rest := s
	if hasValidWindowsDriveRoot(s) {
		rest = s[2:]
	}
	return strings.ContainsRune(rest, ':')
}

func hasNonGlobByte(s string) bool {
	for i := range len(s) {
		switch s[i] {
		case '*', '?', '[', ']':
		default:
			return true
		}
	}
	return false
}

// isProtectedSweepWildcardSegment reports whether a glob-bearing path segment
// can target a protected workspace dot-entry (such as ".env*", ".env.*",
// ".env?", ".env[a-z]", ".git*", ".*", "[.]env*", "?env*", or "*.env") while
// keeping ordinary non-dot globs ("*", "**", "*.go", "*.ts", "src/**/*.txt",
// "sub/file?.go") allowed.
func isProtectedSweepWildcardSegment(segment string) bool {
	lower := strings.ToLower(strings.TrimSpace(segment))
	if lower == "" || !strings.ContainsAny(lower, "*?[") {
		return false
	}
	trimmed := strings.TrimRight(lower, " .")
	if idx := strings.IndexByte(trimmed, ':'); idx >= 0 {
		trimmed = strings.TrimRight(trimmed[:idx], " .")
	}
	if trimmed == "" {
		return false
	}
	if strings.Contains(trimmed, ".env") {
		return true
	}
	targetsDotPrefix := trimmed[0] == '.' ||
		trimmed[0] == '[' ||
		(trimmed[0] == '?' && hasNonGlobByte(trimmed))
	if !targetsDotPrefix {
		return false
	}
	for prot := range protectedWorkspaceSegments {
		matched, err := path.Match(trimmed, prot)
		if err != nil || matched {
			return true
		}
		// NTFS strips trailing dots, so patterns like ".git?" match ".git.".
		if trailingMatched, trailErr := path.Match(trimmed, prot+"."); trailErr != nil || trailingMatched {
			return true
		}
	}
	if matched, err := path.Match(trimmed, ".env.local"); err != nil || matched {
		return true
	}
	return false
}

func hasProtectedSweepWildcardPath(raw string) bool {
	rest := raw
	if hasValidWindowsDriveRoot(rest) {
		rest = rest[2:]
	}
	slashed := strings.ReplaceAll(rest, `\`, "/")
	for _, seg := range strings.Split(slashed, "/") {
		if isProtectedSweepWildcardSegment(seg) {
			return true
		}
	}
	return false
}

func checkSweepPathSyntaxAndWildcards(candidate, trimmed string) string {
	if isWindowsDriveRelativePath(trimmed) {
		return fmt.Sprintf("Windows drive-relative path %q is forbidden in read_only_sweep mode", candidate)
	}
	if isWindowsUNCOrDevicePath(trimmed) {
		return fmt.Sprintf("UNC or device path %q is forbidden in read_only_sweep mode", candidate)
	}
	if hasSweepNTFSADSColon(trimmed) {
		return fmt.Sprintf("NTFS alternate data stream path %q is forbidden in read_only_sweep mode", candidate)
	}
	if hasProtectedSweepWildcardPath(trimmed) {
		return fmt.Sprintf("wildcard access to protected workspace path %q is forbidden in read_only_sweep mode", candidate)
	}
	return ""
}

func isSweepReparseOrSymlinkInfo(target string, info os.FileInfo) bool {
	if info == nil {
		return false
	}
	if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return true
	}
	return isSweepPlatformReparsePoint(target, info)
}

func isSweepReparseOrSymlinkWithLstat(target string, lstat func(string) (os.FileInfo, error)) bool {
	if lstat == nil {
		lstat = os.Lstat
	}
	info, err := lstat(target)
	if err != nil || info == nil {
		return false
	}
	return isSweepReparseOrSymlinkInfo(target, info)
}

func evalSweepPath(evalSymlinks func(string) (string, error), target string) (string, error) {
	if evalSymlinks != nil {
		return evalSymlinks(target)
	}
	return filepath.EvalSymlinks(target)
}

// checkSweepWorkspaceAncestorsUsing walks every path segment of rel strictly
// below resolvedRoot so NTFS directory junctions (os.ModeIrregular /
// FILE_ATTRIBUTE_REPARSE_POINT), mount points, and escaping or dangling
// ancestor symlinks fail closed even when filepath.EvalSymlinks stops at a
// junction or returns ERROR_PATH_NOT_FOUND for children beneath it.
func checkSweepWorkspaceAncestorsUsing(
	candidate, resolvedRoot, rel, goos string,
	evalSymlinks func(string) (string, error),
	lstat func(string) (os.FileInfo, error),
) string {
	if rel == "" || rel == "." {
		return ""
	}
	if evalSymlinks == nil {
		evalSymlinks = filepath.EvalSymlinks
	}
	if lstat == nil {
		lstat = os.Lstat
	}
	parts := strings.Split(filepath.ToSlash(rel), "/")
	cur := filepath.Clean(resolvedRoot)
	hops := 0
	for i, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		info, err := lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				break
			}
			if isWindowsSweepWildcardInvalidNameErr(goos, resolvedRoot, cur, err) && !hasWindowsIllegalSweepPathChars(rel) {
				break
			}
			return fmt.Sprintf("path %q cannot be resolved safely inside workspace in read_only_sweep mode", candidate)
		}
		if info == nil {
			return fmt.Sprintf("path %q cannot be resolved safely inside workspace in read_only_sweep mode", candidate)
		}
		// Reject NTFS directory junctions, mount points, and non-symlink
		// reparse points fail-closed.
		if info.Mode()&os.ModeIrregular != 0 || (info.Mode()&os.ModeSymlink == 0 && isSweepPlatformReparsePoint(cur, info)) {
			return fmt.Sprintf("reparse point or directory junction in path %q is forbidden in read_only_sweep mode", candidate)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			hops++
			if hops > maxSweepSymlinkHops {
				return fmt.Sprintf("symlink loop in path %q is forbidden in read_only_sweep mode", candidate)
			}
			resolvedSeg, rerr := evalSymlinks(cur)
			if rerr != nil {
				return fmt.Sprintf("symlink path %q cannot be resolved safely inside workspace in read_only_sweep mode", candidate)
			}
			resolvedSeg = filepath.Clean(resolvedSeg)
			targetInfo, targetErr := lstat(resolvedSeg)
			if targetErr != nil || targetInfo == nil || isSweepReparseOrSymlinkInfo(resolvedSeg, targetInfo) {
				return fmt.Sprintf("reparse point or symlink in path %q cannot be resolved safely inside workspace in read_only_sweep mode", candidate)
			}
			segRel, relErr := filepath.Rel(resolvedRoot, resolvedSeg)
			if relErr != nil || !isSweepWithinRel(segRel) {
				return fmt.Sprintf("symlink path %q escapes workspace in read_only_sweep mode", candidate)
			}
			if isSensitiveHostPath(filepath.ToSlash(resolvedSeg)) || (segRel != "." && IsProtectedWorkspacePath(segRel)) {
				return fmt.Sprintf("symlink target for %q points to protected workspace path in read_only_sweep mode", candidate)
			}
			if !targetInfo.IsDir() && i < len(parts)-1 {
				return fmt.Sprintf("path %q cannot traverse non-directory segment in read_only_sweep mode", candidate)
			}
			cur = resolvedSeg
			continue
		}
		if !info.IsDir() && i < len(parts)-1 {
			return fmt.Sprintf("path %q cannot traverse non-directory segment in read_only_sweep mode", candidate)
		}
	}
	return ""
}

func evalSweepSymlinksWithMissingTailUsingLstat(
	root, target, goos string,
	evalSymlinks func(string) (string, error),
	lstat func(string) (os.FileInfo, error),
	stat func(string) (os.FileInfo, error),
) (string, error) {
	cleanRoot := ""
	if root != "" {
		cleanRoot = filepath.Clean(root)
	}
	if evalSymlinks == nil {
		evalSymlinks = filepath.EvalSymlinks
	}
	if lstat == nil {
		lstat = os.Lstat
	}
	if stat == nil {
		stat = os.Stat
	}
	cleaned := filepath.Clean(target)
	var missing []string
	cur := cleaned
	for {
		resolved, err := evalSymlinks(cur)
		if err == nil {
			cleanResolved := filepath.Clean(resolved)
			if (cleanRoot == "" || cleanResolved != cleanRoot) && isSweepReparseOrSymlinkWithLstat(cleanResolved, lstat) {
				return "", errors.New("reparse point or directory junction cannot be resolved safely")
			}
			if len(missing) > 0 {
				// On Windows, syscall.ENOTDIR aliases ERROR_PATH_NOT_FOUND, which
				// satisfies errors.Is(err, os.ErrNotExist). Verify that the deepest
				// existing ancestor is actually a directory before rejoining
				// missing child segments onto it.
				info, statErr := stat(cleanResolved)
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
		if !errors.Is(err, os.ErrNotExist) && !isWindowsSweepWildcardInvalidNameErr(goos, cleanRoot, cur, err) {
			return "", err
		}
		if (cleanRoot == "" || cur != cleanRoot) && isSweepReparseOrSymlinkWithLstat(cur, lstat) {
			return "", errors.New("dangling symlink or reparse point cannot be resolved safely")
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}
}

type sweepFS struct {
	evalSymlinks func(string) (string, error)
	lstat        func(string) (os.FileInfo, error)
	stat         func(string) (os.FileInfo, error)
	linkCount    func(string, os.FileInfo) (int64, error)
}

func (s sweepFS) withDefaults() sweepFS {
	if s.lstat == nil {
		s.lstat = os.Lstat
	}
	if s.stat == nil {
		s.stat = os.Stat
	}
	if s.linkCount == nil {
		s.linkCount = fileLinkCountOS
	}
	return s
}

func checkSweepFileHardlink(candidate, resolvedRoot, realPath, goos string, fs sweepFS) string {
	info, err := fs.lstat(realPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || isWindowsSweepWildcardInvalidNameErr(goos, resolvedRoot, realPath, err) {
			return ""
		}
		return fmt.Sprintf("path %q link count cannot be verified in read_only_sweep mode", candidate)
	}
	if info == nil {
		return fmt.Sprintf("path %q link count cannot be verified in read_only_sweep mode", candidate)
	}
	if isSweepReparseOrSymlinkInfo(realPath, info) {
		return fmt.Sprintf("reparse point or directory junction %q is forbidden in read_only_sweep mode", candidate)
	}
	// Directories naturally have Nlink >= 2 on Unix; enforce single-link
	// confinement strictly on existing non-directory files.
	if info.IsDir() {
		return ""
	}
	links, linkErr := fs.linkCount(realPath, info)
	if linkErr != nil {
		if errors.Is(linkErr, os.ErrNotExist) {
			return ""
		}
		return fmt.Sprintf("path %q link count cannot be verified in read_only_sweep mode", candidate)
	}
	if links > 1 {
		return fmt.Sprintf("hardlink path %q (links=%d) is forbidden in read_only_sweep mode", candidate, links)
	}
	if links != 1 {
		return fmt.Sprintf("path %q link count cannot be verified in read_only_sweep mode", candidate)
	}
	return ""
}

func confineSweepPathWithSweepFS(
	candidate, workspace, goos string,
	fs sweepFS,
) string {
	return confineSweepPathWithFS(candidate, workspace, goos, fs.evalSymlinks, fs.lstat, fs.stat, fs.linkCount)
}

func confineSweepPathWithFS(
	candidate, workspace, goos string,
	evalSymlinks func(string) (string, error),
	lstat func(string) (os.FileInfo, error),
	stat func(string) (os.FileInfo, error),
	linkCountOpt ...func(string, os.FileInfo) (int64, error),
) string {
	var linkCount func(string, os.FileInfo) (int64, error)
	if len(linkCountOpt) > 0 {
		linkCount = linkCountOpt[0]
	}
	fs := sweepFS{
		evalSymlinks: evalSymlinks,
		lstat:        lstat,
		stat:         stat,
		linkCount:    linkCount,
	}.withDefaults()

	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" {
		return ""
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return "null byte in path is forbidden in read_only_sweep mode"
	}
	if strings.HasPrefix(trimmed, "~") {
		return fmt.Sprintf("home-relative path %q is forbidden in read_only_sweep mode", candidate)
	}
	if reason := checkSweepPathSyntaxAndWildcards(candidate, trimmed); reason != "" {
		return reason
	}
	if isSweepProtectedPath(trimmed, workspace) {
		return fmt.Sprintf("access to protected workspace path %q is forbidden in read_only_sweep mode", candidate)
	}

	ws := strings.TrimSpace(workspace)
	if ws == "" {
		if LooksLikeExternalGitPath(trimmed) {
			return fmt.Sprintf("external path %q is forbidden in read_only_sweep mode", candidate)
		}
		if cwd, cwdErr := os.Getwd(); cwdErr == nil {
			if resolvedCwd, resErr := evalSweepPath(fs.evalSymlinks, cwd); resErr == nil {
				resolvedCwd = filepath.Clean(resolvedCwd)
				if reason := checkSweepWorkspaceAncestorsUsing(candidate, resolvedCwd, trimmed, goos, fs.evalSymlinks, fs.lstat); reason != "" {
					return reason
				}
			}
		}
		if realPath, err := evalSweepPath(fs.evalSymlinks, trimmed); err == nil {
			if isSweepReparseOrSymlinkWithLstat(realPath, fs.lstat) {
				return fmt.Sprintf("reparse point or directory junction %q is forbidden in read_only_sweep mode", candidate)
			}
			if isSweepProtectedPath(realPath, "") {
				return fmt.Sprintf("symlink target for %q points to protected path in read_only_sweep mode", candidate)
			}
			if reason := checkSweepFileHardlink(candidate, "", realPath, goos, fs); reason != "" {
				return reason
			}
			if cwd, cwdErr := os.Getwd(); cwdErr == nil {
				if resolvedCwd, resErr := evalSweepPath(fs.evalSymlinks, cwd); resErr == nil {
					rel, relErr := filepath.Rel(filepath.Clean(resolvedCwd), filepath.Clean(realPath))
					if relErr != nil || !isSweepWithinRel(rel) {
						return fmt.Sprintf("symlink target for %q escapes working directory in read_only_sweep mode", candidate)
					}
					if rel != "." && IsProtectedWorkspacePath(rel) {
						return fmt.Sprintf("symlink target for %q points to protected workspace path in read_only_sweep mode", candidate)
					}
				}
			}
		} else if isSweepReparseOrSymlinkWithLstat(trimmed, fs.lstat) {
			return fmt.Sprintf("dangling symlink or reparse point %q is forbidden in read_only_sweep mode", candidate)
		}
		return ""
	}

	absWS := filepath.Clean(ws)
	if !filepath.IsAbs(absWS) {
		if resolved, err := filepath.Abs(absWS); err == nil {
			absWS = filepath.Clean(resolved)
		}
	}

	var lexTarget string
	switch {
	case filepath.IsAbs(trimmed) || isWindowsDrivePath(trimmed):
		lexTarget = filepath.Clean(trimmed)
	case strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`):
		return fmt.Sprintf("path %q escapes workspace in read_only_sweep mode", candidate)
	default:
		lexTarget = filepath.Clean(filepath.Join(absWS, trimmed))
	}

	resolvedWS, wsErr := evalSweepPath(fs.evalSymlinks, absWS)
	if wsErr == nil {
		resolvedWS = filepath.Clean(resolvedWS)
	}
	rel, err := filepath.Rel(absWS, lexTarget)
	if err != nil || !isSweepWithinRel(rel) {
		// On platforms where temp/home directories traverse a root symlink
		// (e.g. macOS /var -> /private/var), an absolute path using the
		// canonical workspace prefix is still lexically inside the workspace.
		if wsErr != nil || !filepath.IsAbs(trimmed) {
			return fmt.Sprintf("path %q escapes workspace in read_only_sweep mode", candidate)
		}
		resolvedRel, resolvedErr := filepath.Rel(resolvedWS, lexTarget)
		if resolvedErr != nil || !isSweepWithinRel(resolvedRel) {
			return fmt.Sprintf("path %q escapes workspace in read_only_sweep mode", candidate)
		}
		rel = resolvedRel
	}
	if isSensitiveHostPath(filepath.ToSlash(lexTarget)) || (rel != "." && IsProtectedWorkspacePath(rel)) {
		return fmt.Sprintf("access to protected workspace path %q is forbidden in read_only_sweep mode", candidate)
	}

	// Resolve symlinks and reparse points along every ancestor segment and the
	// deepest existing prefix when the workspace exists on disk so junctions,
	// mount points, symlinks, and hardlinks escaping the workspace or targeting
	// protected dotfiles cannot bypass lexical path checks.
	if wsErr == nil {
		if reason := checkSweepWorkspaceAncestorsUsing(candidate, resolvedWS, rel, goos, fs.evalSymlinks, fs.lstat); reason != "" {
			return reason
		}
		targetForEval := lexTarget
		if !filepath.IsAbs(trimmed) && !isWindowsDrivePath(trimmed) {
			targetForEval = filepath.Clean(filepath.Join(resolvedWS, trimmed))
		}
		realPath, evalErr := evalSweepSymlinksWithMissingTailUsingLstat(resolvedWS, targetForEval, goos, fs.evalSymlinks, fs.lstat, fs.stat)
		if evalErr != nil {
			return fmt.Sprintf("path %q cannot be resolved safely inside workspace in read_only_sweep mode", candidate)
		}
		realRel, relErr := filepath.Rel(resolvedWS, realPath)
		if relErr != nil || !isSweepWithinRel(realRel) {
			return fmt.Sprintf("symlink path %q escapes workspace in read_only_sweep mode", candidate)
		}
		if isSensitiveHostPath(filepath.ToSlash(realPath)) || (realRel != "." && IsProtectedWorkspacePath(realRel)) {
			return fmt.Sprintf("symlink target for %q points to protected workspace path in read_only_sweep mode", candidate)
		}
		if reason := checkSweepFileHardlink(candidate, resolvedWS, realPath, goos, fs); reason != "" {
			return reason
		}
	}
	return ""
}
