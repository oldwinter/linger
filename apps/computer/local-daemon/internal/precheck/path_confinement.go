package precheck

import (
	"errors"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func hasWindowsDrivePrefix(p string) bool {
	return len(p) >= 2 &&
		((p[0] >= 'a' && p[0] <= 'z') || (p[0] >= 'A' && p[0] <= 'Z')) &&
		p[1] == ':'
}

// rejectUnsafePathSyntax fails closed across all operating systems on
// root-relative, absolute, UNC, device, Windows drive-prefixed (both
// drive-absolute and drive-relative), and NTFS alternate data stream paths.
func rejectUnsafePathSyntax(trimmed string) error {
	if strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		return errors.New("root-relative, absolute, and UNC paths are forbidden")
	}
	if hasWindowsDrivePrefix(trimmed) || filepath.VolumeName(trimmed) != "" || filepath.IsAbs(trimmed) {
		return errors.New("drive-prefixed and absolute paths are forbidden")
	}
	if strings.ContainsRune(trimmed, ':') {
		return errors.New("colon syntax in path segments is forbidden")
	}
	return nil
}

func hasParentTraversalSegment(slashed string) bool {
	for _, seg := range strings.Split(slashed, "/") {
		if strings.TrimSpace(seg) == ".." {
			return true
		}
	}
	return false
}

func isWithinSlashRel(cleanedSlash string) bool {
	if cleanedSlash == "." {
		return true
	}
	if cleanedSlash == "" || cleanedSlash == ".." ||
		strings.HasPrefix(cleanedSlash, "../") ||
		strings.HasPrefix(cleanedSlash, "/") {
		return false
	}
	return !slices.Contains(strings.Split(cleanedSlash, "/"), "..")
}

func isProtectedDotEnvToken(token string) bool {
	lower := strings.TrimRight(strings.ToLower(strings.TrimSpace(token)), " .")
	return strings.HasPrefix(lower, ".env")
}

// hasProtectedDotEnvSegment inspects every path segment across both POSIX and
// Windows separators without truncating text after a colon, blocking variants
// such as ".env.", ".env ", ".ENV.LOCAL", "C:.env", "C:sub\.env", and
// ".env::$DATA".
func hasProtectedDotEnvSegment(relPath string) bool {
	slashed := strings.ReplaceAll(strings.TrimSpace(relPath), `\`, "/")
	for _, seg := range strings.Split(slashed, "/") {
		if isProtectedDotEnvToken(seg) {
			return true
		}
		if strings.ContainsRune(seg, ':') {
			for _, part := range strings.Split(seg, ":") {
				if isProtectedDotEnvToken(part) {
					return true
				}
			}
		}
	}
	return false
}

// hasProtectedColonSegment inspects drive-stripped paths and colon-delimited
// sub-segments so protected workspace names like ".git", ".teamhub", or
// ".claude" cannot hide behind a Windows drive prefix or colon separator.
func hasProtectedColonSegment(relPath string) bool {
	trimmed := strings.TrimSpace(relPath)
	if hasWindowsDrivePrefix(trimmed) && permission.IsProtectedWorkspacePath(trimmed[2:]) {
		return true
	}
	slashed := strings.ReplaceAll(trimmed, `\`, "/")
	for _, seg := range strings.Split(slashed, "/") {
		if !strings.ContainsRune(seg, ':') {
			continue
		}
		for _, part := range strings.Split(seg, ":") {
			if permission.IsProtectedWorkspaceSegment(part) {
				return true
			}
		}
	}
	return false
}

func confineRelativeToEffectiveDir(resolvedRoot, effectiveDir, rawPath string) (string, error) {
	if strings.ContainsRune(rawPath, '\x00') {
		return "", errors.New("null byte in path")
	}
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", errors.New("empty path")
	}
	if strings.HasPrefix(trimmed, "~") {
		return "", errors.New("home-relative paths are forbidden")
	}
	if err := rejectUnsafePathSyntax(trimmed); err != nil {
		return "", err
	}
	slashed := strings.ReplaceAll(trimmed, `\`, "/")
	if hasParentTraversalSegment(slashed) {
		return "", errors.New("path escapes workspace grant")
	}
	if permission.IsProtectedWorkspacePath(slashed) || hasProtectedDotEnvSegment(slashed) || hasProtectedColonSegment(slashed) {
		return "", errors.New("access to protected workspace path is forbidden")
	}
	if effectiveDir == resolvedRoot {
		return ConfinePath(resolvedRoot, rawPath)
	}
	baseRel, err := filepath.Rel(resolvedRoot, effectiveDir)
	if err != nil || !isWithinRel(baseRel) {
		return "", errors.New("path escapes workspace grant")
	}
	joinedRel := trimmed
	if baseRel != "." {
		joinedRel = filepath.Join(baseRel, trimmed)
	}
	return ConfinePath(resolvedRoot, joinedRel)
}

// extractGitLSFilesExcludeShortArg parses git ls-files short-option tokens
// containing -x (standalone "-x", sticky "-x*.XML", or bundled "-mx" /
// "-mx*.XML"). Capital -X (--exclude-from) is already rejected before this
// helper runs.
func extractGitLSFilesExcludeShortArg(arg string) (pattern string, expectNext bool, ok bool) {
	if len(arg) < 2 || arg[0] != '-' || arg[1] == '-' {
		return "", false, false
	}
	idx := strings.IndexByte(arg[1:], 'x')
	if idx < 0 {
		return "", false, false
	}
	pos := idx + 1
	if pos == len(arg)-1 {
		return "", true, true
	}
	return arg[pos+1:], false, true
}

// validateGitExcludePattern validates a git ls-files -x / --exclude gitignore
// pattern without calling OS filepath.EvalSymlinks (which rejects wildcard
// characters such as '*' on Windows with ERROR_INVALID_NAME). It still blocks
// absolute, root-relative, drive-prefixed, colon, parent-traversal, and
// protected workspace patterns.
func validateGitExcludePattern(pattern string) error {
	if strings.ContainsRune(pattern, '\x00') {
		return errors.New("null byte in git exclude pattern")
	}
	trimmed := strings.TrimSpace(pattern)
	if trimmed == "" {
		return errors.New("empty git exclude pattern")
	}
	check := strings.TrimLeft(trimmed, "!")
	if check == "" {
		return errors.New("empty git exclude pattern")
	}
	if strings.HasPrefix(check, "~") {
		return errors.New("home-relative git exclude pattern is forbidden")
	}
	if err := rejectUnsafePathSyntax(check); err != nil {
		return err
	}
	slashed := strings.ReplaceAll(check, `\`, "/")
	if hasParentTraversalSegment(slashed) {
		return errors.New("parent traversal in git exclude pattern is forbidden")
	}
	if permission.IsProtectedWorkspacePath(slashed) || hasProtectedDotEnvSegment(slashed) || hasProtectedColonSegment(slashed) {
		return errors.New("protected path in git exclude pattern is forbidden")
	}
	for _, seg := range strings.Split(slashed, "/") {
		lower := strings.TrimRight(strings.ToLower(strings.TrimSpace(seg)), " .")
		if strings.Contains(lower, ".env") {
			return errors.New("protected path in git exclude pattern is forbidden")
		}
	}
	return nil
}
