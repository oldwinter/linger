package agentconnectedapps

import (
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

func isSafeGitHubFileMode(mode string) bool {
	trimmed := strings.TrimSpace(mode)
	return trimmed == "100644" || trimmed == "100755"
}

func isSafeGitHubRepoPath(raw string) bool {
	if raw == "" || raw != strings.TrimSpace(raw) || !utf8.ValidString(raw) {
		return false
	}
	if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") || strings.Contains(raw, "\\") || strings.Contains(raw, "//") || strings.ContainsAny(raw, "%?#") {
		return false
	}
	if len(raw) >= 2 && ((raw[0] >= 'a' && raw[0] <= 'z') || (raw[0] >= 'A' && raw[0] <= 'Z')) && raw[1] == ':' {
		return false
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || (r != ' ' && unicode.IsSpace(r)) {
			return false
		}
	}
	for _, seg := range strings.Split(raw, "/") {
		if seg == "" || seg == "." || seg == ".." || seg != strings.TrimSpace(seg) {
			return false
		}
		if strings.EqualFold(strings.TrimRight(seg, ". "), ".git") {
			return false
		}
	}
	return true
}

// isSensitiveGitHubPath reports whether writing or deleting raw in a repository
// targets CI workflows, actions, ownership/guard files, dependabot/git config
// (including nested .gitattributes in any subdirectory), license/legal notices,
// security policy files, git metadata, or any invalid path.
func isSensitiveGitHubPath(raw string) bool {
	if !isSafeGitHubRepoPath(raw) {
		return true
	}
	rawSegs := strings.Split(raw, "/")
	normSegs := make([]string, 0, len(rawSegs))
	for _, seg := range rawSegs {
		segTrim := strings.TrimRight(strings.ToLower(seg), ". ")
		if segTrim == "" || segTrim == ".git" {
			return true
		}
		normSegs = append(normSegs, segTrim)
	}
	norm := strings.Join(normSegs, "/")
	wrapped := "/" + norm + "/"
	if strings.Contains(wrapped, "/.github/workflows/") ||
		strings.Contains(wrapped, "/.github/actions/") {
		return true
	}
	switch {
	case norm == ".github/codeowners" || norm == "codeowners" || norm == "docs/codeowners":
		return true
	case norm == ".github/dependabot.yml" || norm == ".github/dependabot.yaml":
		return true
	case norm == "evolution/guards" || strings.HasPrefix(norm, "evolution/guards/"):
		return true
	case norm == ".gitmodules" || path.Base(norm) == ".gitattributes":
		return true
	case norm == "license" || strings.HasPrefix(norm, "license.") || strings.HasPrefix(norm, "license-") || strings.HasPrefix(norm, "license_"):
		return true
	case norm == "notice" || strings.HasPrefix(norm, "notice.") || strings.HasPrefix(norm, "notice-") || strings.HasPrefix(norm, "notice_"):
		return true
	case norm == "security.md" || norm == ".github/security.md" || norm == "docs/security.md":
		return true
	}
	return false
}

// githubSyncForkBranchIsSafe reports whether
// GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM syncs a well-formed non-default fork
// branch using strictly whitelisted arguments. Default/protected branches
// (main, master, HEAD), ref-prefixed names, missing/empty/non-string branches,
// invalid owner/repo, and unknown keys fail closed to tierConfirmStrict.
func githubSyncForkBranchIsSafe(arguments map[string]any) bool {
	if len(arguments) == 0 || !argsOnlyHaveKeys(arguments, "owner", "repo", "branch") {
		return false
	}
	owner, ok := arguments["owner"].(string)
	if !ok || !isSafeGitHubOwner(owner) {
		return false
	}
	repo, ok := arguments["repo"].(string)
	if !ok || !isSafeGitHubRepo(repo) {
		return false
	}
	branch, ok := arguments["branch"].(string)
	if !ok {
		return false
	}
	return isSafeNonDefaultBranchName(branch)
}

// githubCreateTreeIsSafe reports whether GITHUB_CREATE_A_TREE constructs a
// delta tree over an explicit base_tree containing only standard blob entries
// on safe, non-sensitive repository paths. Full tree replacements (missing
// base_tree), sensitive paths, symlinks, subtree mounts, submodules, and
// unknown keys fail closed to tierConfirmStrict.
func githubCreateTreeIsSafe(arguments map[string]any) bool {
	if len(arguments) == 0 || !argsOnlyHaveKeys(arguments, "owner", "repo", "base_tree", "tree") {
		return false
	}
	owner, ok := arguments["owner"].(string)
	if !ok || !isSafeGitHubOwner(owner) {
		return false
	}
	repo, ok := arguments["repo"].(string)
	if !ok || !isSafeGitHubRepo(repo) {
		return false
	}
	rawTree, hasTree := arguments["tree"]
	if !hasTree {
		if rawBase, exists := arguments["base_tree"]; exists && rawBase != nil {
			baseTree, isStr := rawBase.(string)
			if !isStr || !isValidGitSHA(baseTree) {
				return false
			}
		}
		return true
	}
	baseTree, ok := arguments["base_tree"].(string)
	if !ok || !isValidGitSHA(baseTree) {
		return false
	}
	entries, isList := rawTree.([]any)
	if !isList || len(entries) == 0 {
		return false
	}
	for _, entry := range entries {
		item, isMap := entry.(map[string]any)
		if !isMap || !argsOnlyHaveKeys(item, "path", "mode", "type", "sha", "content") {
			return false
		}
		entryPath, ok := item["path"].(string)
		if !ok || isSensitiveGitHubPath(entryPath) {
			return false
		}
		mode, ok := item["mode"].(string)
		if !ok || !isSafeGitHubFileMode(mode) {
			return false
		}
		if rawType, exists := item["type"]; exists && rawType != nil {
			kind, isStr := rawType.(string)
			if !isStr || strings.TrimSpace(kind) != "blob" {
				return false
			}
		}
		hasTarget := false
		if shaVal, hasSHA := item["sha"]; hasSHA {
			if shaVal == nil {
				if item["content"] != nil {
					return false
				}
				hasTarget = true
			} else {
				shaStr, isStr := shaVal.(string)
				if !isStr || !isValidGitSHA(shaStr) {
					return false
				}
				hasTarget = true
			}
		}
		if rawContent, hasContent := item["content"]; hasContent && rawContent != nil {
			if _, isStr := rawContent.(string); !isStr {
				return false
			}
			hasTarget = true
		}
		if !hasTarget {
			return false
		}
	}
	return true
}
