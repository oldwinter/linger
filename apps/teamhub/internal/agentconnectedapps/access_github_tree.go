package agentconnectedapps

import "strings"

func isSafeGitHubFileMode(mode string) bool {
	trimmed := strings.TrimSpace(mode)
	return trimmed == "100644" || trimmed == "100755"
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
		path, ok := item["path"].(string)
		if !ok || isSensitiveGitHubPath(path) {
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
