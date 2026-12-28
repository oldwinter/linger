package permission

import (
	"path"
	"strings"
)

// protectedWorkspaceSegments is the single source of truth for workspace
// directories and dotfiles whose modification (or unauthorized access during
// read_only_sweep) alters git hooks, agent/runtime configuration, credentials,
// package manager settings, or shell startup. Matching is always
// case-insensitive (protecting macOS APFS and Windows NTFS).
var protectedWorkspaceSegments = map[string]bool{
	".git":          true,
	".github":       true,
	".agents":       true,
	".claude":       true,
	".codex":        true,
	".gemini":       true,
	".cursor":       true,
	".pi":           true,
	".teamhub":      true,
	".lingerx":      true,
	".ssh":          true,
	".gnupg":        true,
	".aws":          true,
	".kube":         true,
	".docker":       true,
	".azure":        true,
	".config":       true,
	".netrc":        true,
	".husky":        true,
	".vscode":       true,
	".env":          true,
	".envrc":        true,
	".mcp.json":     true,
	".npmrc":        true,
	".gitconfig":    true,
	".gitmodules":   true,
	".bashrc":       true,
	".bash_profile": true,
	".bash_login":   true,
	".bash_logout":  true,
	".profile":      true,
	".zshrc":        true,
	".zshenv":       true,
	".zprofile":     true,
	".zlogin":       true,
	".zlogout":      true,
	".cshrc":        true,
	".tcshrc":       true,
	".kshrc":        true,
}

// protectedWorkspaceRootDirs lists top-level workspace directories managed by
// the Context runtime that must not be mutated without review (such as the
// isolated ./agent dependency project).
var protectedWorkspaceRootDirs = map[string]bool{
	"agent": true,
}

// IsProtectedWorkspaceSegment reports whether a single path segment matches a
// protected workspace entry regardless of letter case or trailing NTFS dots/spaces.
func IsProtectedWorkspaceSegment(segment string) bool {
	lower := strings.ToLower(strings.TrimSpace(segment))
	if lower == "" || lower == "." || lower == ".." {
		return false
	}
	// Strip NTFS Alternate Data Stream suffix (for example ".git:stream" or
	// ".env::$DATA") before matching protected workspace names.
	if idx := strings.IndexByte(lower, ':'); idx >= 0 {
		lower = lower[:idx]
		if lower == "" || lower == "." || lower == ".." {
			return false
		}
	}
	if protectedWorkspaceSegments[lower] || strings.HasPrefix(lower, ".env.") {
		return true
	}
	// Windows NTFS strips trailing dots and spaces when opening files, so
	// ".git." or ".mcp.json " resolves to the protected name.
	trimmed := strings.TrimRight(lower, " .")
	if trimmed != "" && trimmed != lower {
		if protectedWorkspaceSegments[trimmed] || strings.HasPrefix(trimmed, ".env.") {
			return true
		}
	}
	return false
}

// IsProtectedWorkspacePath is the single authoritative check for whether a
// workspace-relative path targets or traverses a protected directory or file.
// It normalizes both POSIX ("/") and Windows ("\") separators and compares
// segments case-insensitively before and after lexical cleaning.
func IsProtectedWorkspacePath(relPath string) bool {
	trimmed := strings.TrimSpace(relPath)
	if trimmed == "" {
		return false
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return true
	}
	slashed := strings.ReplaceAll(trimmed, `\`, "/")

	// Check raw segments first so traversal through a protected directory
	// (for example ".git/../foo") is still flagged before cleaning collapses it.
	if hasProtectedSegment(slashed, false) {
		return true
	}

	cleaned := path.Clean(slashed)
	cleaned = strings.TrimLeft(cleaned, "/")
	if cleaned == "" || cleaned == "." {
		return false
	}
	return hasProtectedSegment(cleaned, true)
}

func hasProtectedSegment(slashed string, checkRootDir bool) bool {
	firstMeaningful := true
	for _, segment := range strings.Split(slashed, "/") {
		if segment == "" || segment == "." {
			continue
		}
		if IsProtectedWorkspaceSegment(segment) {
			return true
		}
		if checkRootDir && firstMeaningful {
			lower := strings.TrimRight(strings.ToLower(strings.TrimSpace(segment)), " .")
			if protectedWorkspaceRootDirs[lower] {
				return true
			}
		}
		firstMeaningful = false
	}
	return false
}
