// Package agentconnectedapps lets Agents search and call the tools of the
// connected apps their sponsor granted them, and holds the writes that need the
// sponsor's confirmation.
package agentconnectedapps

import (
	"encoding/json"
	"math"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/vektah/gqlparser/v2/ast"
	"github.com/vektah/gqlparser/v2/parser"
)

// toolTier is how TeamHub classifies one provider tool call before combining it
// with the connection's write policy. Neither the CLI nor the host decides
// whether a connected-app write waits for the sponsor.
type toolTier int

const (
	// tierConfirmStrict always holds the call for a sponsor confirmation card
	// and never offers "Always allow", regardless of write_policy.
	tierConfirmStrict toolTier = iota
	// tierWorkspaceWrite holds non-destructive workspace mutations on "auto"
	// (offering "Always allow <App>"), runs immediately on "always_allow", and
	// holds without remember on "always_ask".
	tierWorkspaceWrite
	// tierDirectWrite runs immediately unless write_policy is "always_ask".
	tierDirectWrite
	// tierReadOnly runs immediately.
	tierReadOnly
)

// linearGraphQLTool runs any GraphQL document against Linear, so its slug
// alone cannot say whether a call reads or writes.
const linearGraphQLTool = "LINEAR_RUN_QUERY_OR_MUTATION"

// githubGraphQLTool runs any GraphQL document against GitHub, so its query
// argument determines whether a call reads or writes.
const githubGraphQLTool = "GITHUB_RUN_GRAPH_QL_QUERY"

// githubCommitMultipleFilesTool can both upsert and delete files in one commit,
// so its arguments determine whether confirmation stays strict.
const githubCommitMultipleFilesTool = "GITHUB_COMMIT_MULTIPLE_FILES"

// googleCalendarBatchTool runs arbitrary batched HTTP operations, including
// DELETE requests, so its arguments determine whether confirmation is strict.
const googleCalendarBatchTool = "GOOGLECALENDAR_BATCH_EVENTS"

// githubCreateReferenceTool creates a new Git reference in a GitHub repository.
// Only well-formed new branch refs under refs/heads/* (excluding main/master)
// with strictly whitelisted arguments and no force/delete flags qualify as
// tierWorkspaceWrite. Tag refs (refs/tags/*) always remain tierConfirmStrict so
// always_allow never silently triggers tag-based release pipelines.
const githubCreateReferenceTool = "GITHUB_CREATE_A_REFERENCE"

// githubDeleteReferenceTool deletes a Git reference in a GitHub repository.
// Only well-formed non-default branch refs under heads/* or refs/heads/*
// (excluding main/master) with strictly whitelisted arguments qualify as
// tierWorkspaceWrite. Tag refs and default branches always fail closed to
// tierConfirmStrict.
const githubDeleteReferenceTool = "GITHUB_DELETE_A_REFERENCE"

// githubDeleteBranchTool deletes a branch in a GitHub repository when exposed
// as a dedicated provider tool. Only safe non-default branch names with
// strictly whitelisted arguments qualify as tierWorkspaceWrite.
const githubDeleteBranchTool = "GITHUB_DELETE_BRANCH"

// githubCreateOrUpdateFileTool writes a single file through the GitHub
// Contents API. Only writes to non-sensitive repository paths on an explicit
// safe non-default branch qualify as tierWorkspaceWrite; sensitive, malformed,
// omitted, or default-branch targets fail closed to tierConfirmStrict.
const githubCreateOrUpdateFileTool = "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS"

// githubCreateTreeTool constructs a Git tree object in a GitHub repository.
// Tree mutations targeting sensitive paths, non-blob modes (symlinks, subtrees,
// submodules), full tree replacements without base_tree, or unknown keys fail
// closed to tierConfirmStrict.
const githubCreateTreeTool = "GITHUB_CREATE_A_TREE"

// classifyTool assigns a provider tool call to its risk tier using explicit
// allowlists, Composio annotations/tags, and fail-closed destructive verb
// checks. Unlisted tools without an explicit readOnlyHint fail closed to
// tierConfirmStrict so neither verb guessing nor always_allow ever bypasses
// confirmation for unreviewed external mutations.
func classifyTool(tool composio.Tool, arguments map[string]any) toolTier {
	slug := tool.Slug
	switch {
	case strictConfirmTools[slug]:
		return tierConfirmStrict
	case readTools[slug]:
		if tool.IsDestructiveHint() {
			return tierConfirmStrict
		}
		return tierReadOnly
	case directWriteTools[slug]:
		return tierDirectWrite
	// Generic GraphQL executors may carry a coarse tool-level destructiveHint
	// because they can run mutations; trust the parsed GraphQL AST so proven
	// pure ast.Query documents run as read-only while all mutations,
	// subscriptions, mixed, empty, or invalid documents fail closed to
	// tierConfirmStrict.
	case slug == linearGraphQLTool:
		if onlyQueries(arguments["query_or_mutation"]) {
			return tierReadOnly
		}
		return tierConfirmStrict
	case slug == githubGraphQLTool:
		if onlyQueries(arguments["query"]) {
			return tierReadOnly
		}
		return tierConfirmStrict
	// GITHUB_COMMIT_MULTIPLE_FILES carries a coarse provider-level
	// destructiveHint because it can delete files or force-update branches;
	// trust strict argument validation so safe non-default feature-branch
	// commits qualify as tierWorkspaceWrite while default branches, force
	// updates, sensitive paths, or unknown keys fail closed.
	case slug == githubCommitMultipleFilesTool:
		if githubCommitIsSafeWorkspaceWrite(arguments) {
			return tierWorkspaceWrite
		}
		return tierConfirmStrict
	// Deleting a non-default feature branch ref is routine PR cleanup; check
	// the exact reference before destructive-verb fallback so tag refs,
	// default branches, and malformed payloads still fail closed.
	case slug == githubDeleteReferenceTool:
		if githubDeleteReferenceIsSafeBranch(arguments) {
			return tierWorkspaceWrite
		}
		return tierConfirmStrict
	case slug == githubDeleteBranchTool:
		if githubDeleteBranchIsSafe(arguments) {
			return tierWorkspaceWrite
		}
		return tierConfirmStrict
	case slug == googleCalendarBatchTool:
		if !tool.IsDestructiveHint() && calendarBatchHasOnlyNonDeleteOps(arguments) {
			return tierWorkspaceWrite
		}
		return tierConfirmStrict
	case tool.IsDestructiveHint() || hasDestructiveVerb(tool):
		return tierConfirmStrict
	case slug == githubCreateReferenceTool:
		if githubCreateReferenceIsSafe(arguments) {
			return tierWorkspaceWrite
		}
		return tierConfirmStrict
	case slug == githubCreateOrUpdateFileTool:
		if githubCreateOrUpdateFileIsSafe(arguments) {
			return tierWorkspaceWrite
		}
		return tierConfirmStrict
	case slug == githubCreateTreeTool:
		if githubCreateTreeIsSafe(arguments) {
			return tierWorkspaceWrite
		}
		return tierConfirmStrict
	case workspaceWriteTools[slug]:
		return tierWorkspaceWrite
	case tool.IsReadOnlyHint():
		return tierReadOnly
	default:
		return tierConfirmStrict
	}
}

func actionTokens(tool composio.Tool) []string {
	slug := strings.ToUpper(strings.TrimSpace(tool.Slug))
	if slug == "" {
		return nil
	}
	rest := slug
	if prefix := strings.ToUpper(strings.TrimSpace(tool.Toolkit.Slug)); prefix != "" {
		prefix = strings.ReplaceAll(prefix, "-", "_")
		if strings.HasPrefix(rest, prefix+"_") {
			rest = strings.TrimPrefix(rest, prefix+"_")
		} else if idx := strings.IndexByte(rest, '_'); idx >= 0 {
			rest = rest[idx+1:]
		}
	} else if idx := strings.IndexByte(rest, '_'); idx >= 0 {
		rest = rest[idx+1:]
	}
	if rest == "" {
		return nil
	}
	raw := strings.Split(rest, "_")
	tokens := make([]string, 0, len(raw))
	for _, token := range raw {
		if token != "" {
			tokens = append(tokens, token)
		}
	}
	return tokens
}

func hasDestructiveVerb(tool composio.Tool) bool {
	tokens := actionTokens(tool)
	for i, token := range tokens {
		if destructiveActionVerbs[token] {
			return true
		}
		if token == "FORCE" && i+1 < len(tokens) && tokens[i+1] == "PUSH" {
			return true
		}
	}
	return false
}

// strictConfirmTools are outbound messaging, file-sharing, destructive, and
// external-notification actions that always wait for explicit sponsor
// confirmation and never offer "Always allow".
var strictConfirmTools = map[string]bool{
	"DISCORDBOT_CREATE_MESSAGE":                            true,
	"FEISHU_MAIL_SEND_DRAFT":                               true,
	"GMAIL_BATCH_MODIFY_MESSAGES":                          true,
	"GMAIL_REPLY_TO_THREAD":                                true,
	"GMAIL_SEND_DRAFT":                                     true,
	"GMAIL_SEND_EMAIL":                                     true,
	"GOOGLECALENDAR_DELETE_EVENT":                          true,
	"GOOGLEDRIVE_RESUMABLE_UPLOAD":                         true,
	"OUTLOOK_CANCEL_CALENDAR_EVENT":                        true,
	"OUTLOOK_CANCEL_EVENT":                                 true,
	"OUTLOOK_DELETE_CALENDAR_EVENT":                        true,
	"OUTLOOK_DELETE_CALENDAR_EVENT_FROM_SPECIFIC_CALENDAR": true,
	"OUTLOOK_MOVE_MESSAGE":                                 true,
	"OUTLOOK_REPLY_EMAIL":                                  true,
	"OUTLOOK_SEND_DRAFT":                                   true,
	"OUTLOOK_SEND_EMAIL":                                   true,
	"SLACK_SEND_MESSAGE":                                   true,
	"SLACK_UPLOAD_OR_CREATE_A_FILE_IN_SLACK":               true,
}

var destructiveActionVerbs = map[string]bool{
	"BROADCAST": true,
	"CANCEL":    true,
	"CHARGE":    true,
	"DELETE":    true,
	"DESTROY":   true,
	"FORWARD":   true,
	"GRANT":     true,
	"INVITE":    true,
	"MERGE":     true,
	"PAY":       true,
	"POST":      true,
	"PUBLISH":   true,
	"PURCHASE":  true,
	"PURGE":     true,
	"REMOVE":    true,
	"REPLY":     true,
	"REVOKE":    true,
	"SEND":      true,
	"SHARE":     true,
	"TRASH":     true,
	"TWEET":     true,
	"UPLOAD":    true,
}

// calendarBatchHasOnlyNonDeleteOps reports whether GOOGLECALENDAR_BATCH_EVENTS
// explicitly lists non-empty operations where none uses HTTP DELETE. Dual keys
// ("operations" + "requests"), case variants, unknown top-level keys, missing,
// empty, or malformed operation lists fail closed to strict confirmation.
func calendarBatchHasOnlyNonDeleteOps(arguments map[string]any) bool {
	if len(arguments) == 0 {
		return false
	}
	var rawOps any
	opsKeyCount := 0
	for key, value := range arguments {
		switch key {
		case "operations", "requests":
			opsKeyCount++
			rawOps = value
		case "fail_fast":
			if _, ok := value.(bool); !ok {
				return false
			}
		default:
			// Fail closed on any unknown key or case variant (for example
			// "Operations", "REQUESTS", or unrecognized batch wrappers).
			return false
		}
	}
	// Reject ambiguous dual-key payloads carrying both "operations" and "requests".
	if opsKeyCount != 1 {
		return false
	}
	entries, ok := rawOps.([]any)
	if !ok || len(entries) == 0 {
		return false
	}
	for _, entry := range entries {
		item, ok := entry.(map[string]any)
		if !ok {
			return false
		}
		for key := range item {
			if (strings.EqualFold(key, "method") && key != "method") ||
				strings.EqualFold(key, "http_method") ||
				strings.EqualFold(key, "x-http-method-override") ||
				strings.EqualFold(key, "_method") {
				return false
			}
		}
		method, ok := item["method"].(string)
		method = strings.ToUpper(strings.TrimSpace(method))
		if !ok {
			return false
		}
		switch method {
		case "GET", "POST", "PUT", "PATCH":
		default:
			return false
		}
	}
	return true
}

var (
	githubOwnerPattern = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$`)
	githubRepoPattern  = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}$`)
)

// githubCreateReferenceIsSafe reports whether a GITHUB_CREATE_A_REFERENCE call
// creates a well-formed new branch under refs/heads/* (excluding main/master)
// using only strictly whitelisted arguments and without force/delete flags. Any
// unknown key, case variant, tag ref, malformed input, or suspicious value
// fails closed to tierConfirmStrict.
func githubCreateReferenceIsSafe(arguments map[string]any) bool {
	if len(arguments) == 0 {
		return false
	}
	for key, value := range arguments {
		switch key {
		case "owner", "repo", "ref", "sha":
			// Validated strictly below.
		case "force", "delete":
			// Optional flags are only permitted when explicitly boolean false.
			flag, ok := value.(bool)
			if !ok || flag {
				return false
			}
		default:
			// Fail closed on any unknown key or case variant (for example
			// "Force", "DELETE", or "force_update").
			return false
		}
	}
	owner, ok := arguments["owner"].(string)
	if !ok || !isSafeGitHubOwner(owner) {
		return false
	}
	repo, ok := arguments["repo"].(string)
	if !ok || !isSafeGitHubRepo(repo) {
		return false
	}
	sha, ok := arguments["sha"].(string)
	if !ok || !isValidGitSHA(sha) {
		return false
	}
	ref, ok := arguments["ref"].(string)
	if !ok {
		return false
	}
	return isSafeNewGitRef(ref)
}

func isSafeGitHubOwner(value string) bool {
	return githubOwnerPattern.MatchString(value)
}

func isSafeGitHubRepo(value string) bool {
	if !githubRepoPattern.MatchString(value) {
		return false
	}
	return value != "." && value != ".." && !strings.Contains(value, "..")
}

func isValidGitSHA(value string) bool {
	if len(value) != 40 && len(value) != 64 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return false
		}
	}
	return true
}

func isValidGitBranchName(name string) bool {
	if name == "" || name != strings.TrimSpace(name) || !utf8.ValidString(name) {
		return false
	}
	if len(name) > 255 || name == "@" || strings.HasPrefix(name, "-") {
		return false
	}
	if strings.HasPrefix(name, "/") || strings.HasSuffix(name, "/") ||
		strings.HasPrefix(name, ".") || strings.HasSuffix(name, ".") {
		return false
	}
	if strings.Contains(name, "//") || strings.Contains(name, "..") || strings.Contains(name, "@{") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if part == "" || strings.HasPrefix(part, ".") || strings.HasSuffix(part, ".") || strings.HasSuffix(strings.ToLower(part), ".lock") {
			return false
		}
	}
	for _, r := range name {
		if r <= 0x20 || r == 0x7f || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.IsSpace(r) {
			return false
		}
		switch r {
		case '~', '^', ':', '?', '*', '[', '\\':
			return false
		}
	}
	return true
}

func isSafeNonDefaultBranchName(name string) bool {
	if !isValidGitBranchName(name) {
		return false
	}
	if strings.EqualFold(name, "main") || strings.EqualFold(name, "master") || strings.EqualFold(name, "HEAD") {
		return false
	}
	lower := strings.ToLower(name)
	for _, forbiddenPrefix := range []string{"refs/", "heads/", "tags/", "remotes/", "pull/", "notes/"} {
		if strings.HasPrefix(lower, forbiddenPrefix) {
			return false
		}
	}
	return true
}

func isSafeNewGitRef(ref string) bool {
	if ref == "" || ref != strings.TrimSpace(ref) || !utf8.ValidString(ref) {
		return false
	}
	if !strings.HasPrefix(ref, "refs/heads/") {
		return false
	}
	return isSafeNonDefaultBranchName(strings.TrimPrefix(ref, "refs/heads/"))
}

func isSafeDeleteGitRef(ref string) bool {
	if ref == "" || ref != strings.TrimSpace(ref) || !utf8.ValidString(ref) {
		return false
	}
	if strings.HasPrefix(ref, "refs/heads/") {
		return isSafeNonDefaultBranchName(strings.TrimPrefix(ref, "refs/heads/"))
	}
	if strings.HasPrefix(ref, "heads/") {
		return isSafeNonDefaultBranchName(strings.TrimPrefix(ref, "heads/"))
	}
	return false
}

// githubDeleteReferenceIsSafeBranch reports whether GITHUB_DELETE_A_REFERENCE
// deletes a well-formed non-default branch ref using strictly whitelisted
// arguments. Tag refs, default branches, unknown keys, and malformed inputs
// fail closed to tierConfirmStrict.
func githubDeleteReferenceIsSafeBranch(arguments map[string]any) bool {
	if len(arguments) == 0 || !argsOnlyHaveKeys(arguments, "owner", "repo", "ref") {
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
	ref, ok := arguments["ref"].(string)
	if !ok {
		return false
	}
	return isSafeDeleteGitRef(ref)
}

// githubDeleteBranchIsSafe reports whether GITHUB_DELETE_BRANCH deletes a
// well-formed non-default branch using strictly whitelisted arguments.
func githubDeleteBranchIsSafe(arguments map[string]any) bool {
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
// targets CI workflows, actions, ownership/guard files, dependabot/git config,
// license/legal notices, security policy files, git metadata, or any invalid path.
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
	case norm == ".gitmodules" || norm == ".gitattributes":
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

// parseGitHubCommitMaxRetries validates the optional Composio max_retries
// integer field (0..10), failing closed on booleans, strings, fractions,
// negatives, or oversized values.
func parseGitHubCommitMaxRetries(raw any) (value int, present bool, ok bool) {
	if raw == nil {
		return 0, false, true
	}
	switch typed := raw.(type) {
	case int:
		if typed < 0 || typed > 10 {
			return 0, true, false
		}
		return typed, true, true
	case int64:
		if typed < 0 || typed > 10 {
			return 0, true, false
		}
		return int(typed), true, true
	case float64:
		if math.IsNaN(typed) || math.IsInf(typed, 0) || math.Trunc(typed) != typed || typed < 0 || typed > 10 {
			return 0, true, false
		}
		return int(typed), true, true
	case json.Number:
		n, err := typed.Int64()
		if err != nil || n < 0 || n > 10 {
			return 0, true, false
		}
		return int(n), true, true
	default:
		return 0, true, false
	}
}

// githubCreateOrUpdateFileIsSafe reports whether
// GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS writes a safe repository path on an
// explicit non-default branch with only recognized arguments.
func githubCreateOrUpdateFileIsSafe(arguments map[string]any) bool {
	if len(arguments) == 0 || !argsOnlyHaveKeys(arguments,
		"owner", "repo", "path", "branch", "message", "content", "sha", "committer", "author",
	) {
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
	path, ok := arguments["path"].(string)
	if !ok || isSensitiveGitHubPath(path) {
		return false
	}
	branch, ok := arguments["branch"].(string)
	if !ok || !isSafeNonDefaultBranchName(branch) {
		return false
	}
	for _, key := range []string{"message", "content", "sha"} {
		if raw, exists := arguments[key]; exists && raw != nil {
			if _, isStr := raw.(string); !isStr {
				return false
			}
		}
	}
	if _, ok := githubCommitActorSummary(arguments["author"]); !ok {
		return false
	}
	if _, ok := githubCommitActorSummary(arguments["committer"]); !ok {
		return false
	}
	return true
}

// githubCommitAllowedKeys are the top-level GITHUB_COMMIT_MULTIPLE_FILES keys
// recognized by both risk classification and structured confirmation cards.
var githubCommitAllowedKeys = []string{
	"owner", "repo", "branch", "base_branch", "message", "commit_message",
	"upserts", "deletes", "author", "committer", "create_branch", "force",
	"max_retries",
}

// githubCommitIsSafeWorkspaceWrite reports whether GITHUB_COMMIT_MULTIPLE_FILES
// targets a valid non-default branch with force omitted/false, recognized
// arguments only, safe non-sensitive repository paths for both upserts and
// deletes, and standard file modes. Any default branch, force flag, sensitive
// path, non-blob mode, traversal path, empty mutation set, or unknown key fails
// closed to strict confirmation.
func githubCommitIsSafeWorkspaceWrite(arguments map[string]any) bool {
	if len(arguments) == 0 {
		return false
	}
	if !argsOnlyHaveKeys(arguments, githubCommitAllowedKeys...) {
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
	if !ok || !isSafeNonDefaultBranchName(branch) {
		return false
	}
	if rawBase, exists := arguments["base_branch"]; exists && rawBase != nil {
		baseBranch, isStr := rawBase.(string)
		if !isStr || !isValidGitBranchName(baseBranch) {
			return false
		}
	}
	for _, key := range []string{"message", "commit_message"} {
		if raw, exists := arguments[key]; exists && raw != nil {
			if _, isStr := raw.(string); !isStr {
				return false
			}
		}
	}
	if rawCreate, exists := arguments["create_branch"]; exists && rawCreate != nil {
		if _, isBool := rawCreate.(bool); !isBool {
			return false
		}
	}
	if force, ok := arguments["force"]; ok && force != nil {
		flag, isBool := force.(bool)
		if !isBool || flag {
			return false
		}
	}
	if _, _, ok := parseGitHubCommitMaxRetries(arguments["max_retries"]); !ok {
		return false
	}
	if _, ok := githubCommitActorSummary(arguments["author"]); !ok {
		return false
	}
	if _, ok := githubCommitActorSummary(arguments["committer"]); !ok {
		return false
	}

	mutationCount := 0
	if rawUpserts, exists := arguments["upserts"]; exists && rawUpserts != nil {
		upserts, isList := rawUpserts.([]any)
		if !isList {
			return false
		}
		for _, entry := range upserts {
			item, isMap := entry.(map[string]any)
			if !isMap || !argsOnlyHaveKeys(item, "path", "content", "encoding", "mode") {
				return false
			}
			path, ok := item["path"].(string)
			if !ok || isSensitiveGitHubPath(path) {
				return false
			}
			content, hasContent := item["content"]
			if !hasContent || content == nil {
				return false
			}
			if _, isStr := content.(string); !isStr {
				return false
			}
			if rawEnc, exists := item["encoding"]; exists && rawEnc != nil {
				if _, isStr := rawEnc.(string); !isStr {
					return false
				}
			}
			if rawMode, exists := item["mode"]; exists && rawMode != nil {
				mode, isStr := rawMode.(string)
				if !isStr || !isSafeGitHubFileMode(mode) {
					return false
				}
			}
			mutationCount++
		}
	}

	if rawDeletes, exists := arguments["deletes"]; exists && rawDeletes != nil {
		deletes, isList := rawDeletes.([]any)
		if !isList {
			return false
		}
		for _, entry := range deletes {
			var path string
			switch typed := entry.(type) {
			case string:
				path = typed
			case map[string]any:
				if !argsOnlyHaveKeys(typed, "path") {
					return false
				}
				var isStr bool
				path, isStr = typed["path"].(string)
				if !isStr {
					return false
				}
			default:
				return false
			}
			if isSensitiveGitHubPath(path) {
				return false
			}
			mutationCount++
		}
	}

	return mutationCount > 0
}

// onlyQueries reports whether document is a GraphQL document whose operations
// are all queries. A document that does not parse, declares no operation, or
// declares a mutation or subscription is held like any other write.
func onlyQueries(document any) bool {
	text, ok := document.(string)
	if !ok {
		return false
	}
	parsed, err := parser.ParseQuery(&ast.Source{Input: text})
	if err != nil || len(parsed.Operations) == 0 {
		return false
	}
	for _, operation := range parsed.Operations {
		if operation.Operation != ast.Query {
			return false
		}
	}
	return true
}

// readTools are the provider reads the wrapped connector commands make,
// including the draft reads TeamHub makes to build a send-draft card, plus the
// Discord reads of the connected guild, its channels, threads, and messages
// (which run at once only inside the connected guild; see discordReadInScope), the
// Slack reads Agents make through the generic execute to find direct messages
// and the people in them, and the Linear reads, which have no wrapped command.
// A read the generic execute names outside this list is held like a write.
var readTools = map[string]bool{
	"DISCORDBOT_GET_CONNECTED_GUILD":                      true,
	"DISCORDBOT_GET_GUILD":                                true,
	"DISCORDBOT_LIST_GUILD_CHANNELS":                      true,
	"DISCORDBOT_LIST_GUILD_SCHEDULED_EVENTS":              true,
	"DISCORDBOT_GET_CHANNEL":                              true,
	"DISCORDBOT_GET_ACTIVE_GUILD_THREADS":                 true,
	"DISCORDBOT_LIST_PUBLIC_ARCHIVED_THREADS":             true,
	"DISCORDBOT_LIST_MESSAGES":                            true,
	"DISCORDBOT_GET_MESSAGE":                              true,
	"DISCORDBOT_LIST_PINNED_MESSAGES":                     true,
	"FAL_AI_GET_MODELS":                                   true,
	"FEISHU_MAIL_GET_ATTACHMENT":                          true,
	"FEISHU_MAIL_GET_DRAFT":                               true,
	"FEISHU_MAIL_GET_MESSAGE":                             true,
	"FEISHU_MAIL_GET_THREAD":                              true,
	"FEISHU_MAIL_LIST_MESSAGES":                           true,
	"FAL_AI_GET_PRICING":                                  true,
	"FAL_AI_GET_QUEUE_REQUEST_RESULT":                     true,
	"FAL_AI_QUEUE_GET_STATUS":                             true,
	"FIGMA_GET_COMMENTS_IN_A_FILE":                        true,
	"FIGMA_GET_FILE_JSON":                                 true,
	"FIGMA_GET_FILE_NODES":                                true,
	"FIGMA_RENDER_IMAGES_OF_FILE_NODES":                   true,
	"GITHUB_GET_AN_ISSUE":                                 true,
	"GITHUB_GET_A_PULL_REQUEST":                           true,
	"GITHUB_GET_A_REPOSITORY":                             true,
	"GITHUB_GET_A_REPOSITORY_README":                      true,
	"GITHUB_GET_THE_AUTHENTICATED_USER":                   true,
	"GITHUB_LIST_ISSUE_COMMENTS":                          true,
	"GITHUB_LIST_PULL_REQUESTS_FILES":                     true,
	"GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER": true,
	"GITHUB_SEARCH_ISSUES_AND_PULL_REQUESTS":              true,
	"GMAIL_FETCH_EMAILS":                                  true,
	"GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID":                   true,
	"GMAIL_FETCH_MESSAGE_BY_THREAD_ID":                    true,
	"GMAIL_GET_ATTACHMENT":                                true,
	"GMAIL_GET_DRAFT":                                     true,
	"GMAIL_GET_MESSAGE":                                   true,
	"GMAIL_GET_PROFILE":                                   true,
	"GMAIL_LIST_MESSAGES":                                 true,
	"GMAIL_SEARCH":                                        true,
	"GOOGLECALENDAR_EVENTS_GET":                           true,
	"GOOGLECALENDAR_EVENTS_LIST":                          true,
	"GOOGLECALENDAR_FREE_BUSY_QUERY":                      true,
	"GOOGLECALENDAR_GET_CALENDAR":                         true,
	"GOOGLECALENDAR_GET_EVENT":                            true,
	"GOOGLECALENDAR_LIST_CALENDARS":                       true,
	"GOOGLECALENDAR_LIST_EVENTS":                          true,
	"GOOGLEDRIVE_DOWNLOAD_FILE":                           true,
	"GOOGLEDRIVE_EXPORT_GOOGLE_WORKSPACE_FILE":            true,
	"GOOGLEDRIVE_FIND_FILE":                               true,
	"GOOGLEDRIVE_GET_FILE":                                true,
	"GOOGLEDRIVE_GET_FILE_METADATA":                       true,
	"GOOGLEDRIVE_LIST_FILES":                              true,
	"HIGGSFIELD_MCP_JOB_STATUS":                           true,
	"HIGGSFIELD_MCP_MODELS_EXPLORE":                       true,
	"LINEAR_GET_ALL_LINEAR_TEAMS":                         true,
	"LINEAR_GET_ATTACHMENT":                               true,
	"LINEAR_GET_COMMENT":                                  true,
	"LINEAR_GET_CURRENT_USER":                             true,
	"LINEAR_GET_CYCLES_BY_TEAM_ID":                        true,
	"LINEAR_GET_ISSUE_DEFAULTS":                           true,
	"LINEAR_GET_LINEAR_ISSUE":                             true,
	"LINEAR_GET_LINEAR_PROJECT":                           true,
	"LINEAR_GET_PROJECT_UPDATE":                           true,
	"LINEAR_LIST_COMMENTS":                                true,
	"LINEAR_LIST_ISSUES_BY_TEAM_ID":                       true,
	"LINEAR_LIST_ISSUE_DRAFTS":                            true,
	"LINEAR_LIST_LINEAR_CYCLES":                           true,
	"LINEAR_LIST_LINEAR_ISSUES":                           true,
	"LINEAR_LIST_LINEAR_LABELS":                           true,
	"LINEAR_LIST_LINEAR_PROJECTS":                         true,
	"LINEAR_LIST_LINEAR_STATES":                           true,
	"LINEAR_LIST_LINEAR_TEAMS":                            true,
	"LINEAR_LIST_LINEAR_USERS":                            true,
	"LINEAR_LIST_PROJECT_UPDATES":                         true,
	"LINEAR_SEARCH_ISSUES":                                true,
	"LINEAR_VALIDATE_CREDENTIAL":                          true,
	"LINEAR_WHO_AM_I":                                     true,
	"NOTION_GET_PAGE_MARKDOWN":                            true,
	"NOTION_RETRIEVE_PAGE":                                true,
	"NOTION_SEARCH_NOTION_PAGE":                           true,
	"OUTLOOK_DOWNLOAD_OUTLOOK_ATTACHMENT":                 true,
	"OUTLOOK_GET_CALENDAR_EVENT":                          true,
	"OUTLOOK_GET_CALENDAR_SCHEDULE":                       true,
	"OUTLOOK_GET_CALENDAR_VIEW":                           true,
	"OUTLOOK_GET_EVENT":                                   true,
	"OUTLOOK_GET_MAILBOX_SETTINGS":                        true,
	"OUTLOOK_GET_MESSAGE":                                 true,
	"OUTLOOK_LIST_CALENDARS":                              true,
	"OUTLOOK_LIST_EVENTS":                                 true,
	"OUTLOOK_LIST_MESSAGES":                               true,
	"OUTLOOK_LIST_OUTLOOK_ATTACHMENTS":                    true,
	"OUTLOOK_QUERY_EMAILS":                                true,
	"SLACK_DOWNLOAD_SLACK_FILE":                           true,
	"SLACK_FETCH_CONVERSATION_HISTORY":                    true,
	"SLACK_FETCH_ITEM_REACTIONS":                          true,
	"SLACK_FETCH_MESSAGE_THREAD_FROM_A_CONVERSATION":      true,
	"SLACK_FIND_CHANNELS":                                 true,
	"SLACK_FIND_USER_BY_EMAIL_ADDRESS":                    true,
	"SLACK_FIND_USERS":                                    true,
	"SLACK_GET_UNREAD_MESSAGES_FROM_USER":                 true,
	"SLACK_LIST_ALL_CHANNELS":                             true,
	"SLACK_LIST_ALL_USERS":                                true,
	"SLACK_LIST_CONVERSATIONS":                            true,
	"SLACK_LIST_UNREAD_CHANNEL_MESSAGES":                  true,
	"SLACK_RETRIEVE_CONVERSATION_MEMBERS_LIST":            true,
	"SLACK_RETRIEVE_DETAILED_INFORMATION_ABOUT_A_FILE":    true,
	"SLACK_RETRIEVE_MESSAGE_PERMALINK_URL":                true,
	"SLACK_SEARCH_MESSAGES":                               true,
	"SLACK_TEST_AUTH":                                     true,
}

// workspaceWriteTools are known non-destructive workspace mutations where
// "auto" asks with "Always allow <App>" and "always_allow" runs directly.
var workspaceWriteTools = map[string]bool{
	"FAL_AI_SUBMIT_ASYNC_JOB":                           true,
	"FIGMA_ADD_A_COMMENT_TO_A_FILE":                     true,
	"GITHUB_ADD_LABELS_TO_AN_ISSUE":                     true,
	"GITHUB_CREATE_A_BLOB":                              true,
	"GITHUB_CREATE_A_COMMIT":                            true,
	"GITHUB_CREATE_A_PULL_REQUEST":                      true,
	"GITHUB_CREATE_A_REFERENCE":                         true,
	"GITHUB_CREATE_A_REVIEW_COMMENT_FOR_A_PULL_REQUEST": true,
	"GITHUB_CREATE_AN_ISSUE":                            true,
	"GITHUB_CREATE_AN_ISSUE_COMMENT":                    true,
	"GITHUB_SYNC_FORK_BRANCH_WITH_UPSTREAM":             true,
	"GITHUB_UPDATE_A_PULL_REQUEST":                      true,
	"GITHUB_UPDATE_AN_ISSUE":                            true,
	"GITHUB_UPDATE_AN_ISSUE_COMMENT":                    true,
	"GOOGLECALENDAR_CREATE_EVENT":                       true,
	"GOOGLECALENDAR_PATCH_EVENT":                        true,
	"HIGGSFIELD_MCP_GENERATE_IMAGE":                     true,
	"HIGGSFIELD_MCP_GENERATE_VIDEO":                     true,
	"LINEAR_ADD_LABEL_TO_ISSUE":                         true,
	"LINEAR_CREATE_COMMENT":                             true,
	"LINEAR_CREATE_ISSUE":                               true,
	"LINEAR_CREATE_ISSUE_LABEL":                         true,
	"LINEAR_CREATE_LINEAR_COMMENT":                      true,
	"LINEAR_CREATE_LINEAR_ISSUE":                        true,
	"LINEAR_CREATE_LINEAR_PROJECT":                      true,
	"LINEAR_CREATE_PROJECT_UPDATE":                      true,
	"LINEAR_FIND_OR_CREATE_ISSUE":                       true,
	"LINEAR_UPDATE_COMMENT":                             true,
	"LINEAR_UPDATE_ISSUE":                               true,
	"LINEAR_UPDATE_LINEAR_ISSUE":                        true,
	"LINEAR_UPDATE_LINEAR_PROJECT":                      true,
	"NOTION_APPEND_BLOCK_CHILDREN":                      true,
	"NOTION_INSERT_ROW_DATABASE":                        true,
	"NOTION_UPDATE_BLOCK":                               true,
	"NOTION_UPDATE_PAGE":                                true,
	"NOTION_UPDATE_PAGE_MARKDOWN":                       true,
	"NOTION_UPDATE_ROW_DATABASE":                        true,
	"OUTLOOK_CALENDAR_CREATE_EVENT":                     true,
	"OUTLOOK_UPDATE_CALENDAR_EVENT":                     true,
	"OUTLOOK_UPDATE_CALENDAR_EVENT_IN_CALENDAR":         true,
	"OUTLOOK_UPDATE_EMAIL":                              true,
	"SLACK_ADD_REACTION_TO_AN_ITEM":                     true,
}

// directWriteTools are genuinely safe, non-destructive, non-outbound
// preparatory writes (private drafts, draft attachments, empty folders,
// additive Notion pages with history, opening a DM).
var directWriteTools = map[string]bool{
	"FAL_AI_UPLOAD_FILE":                       true,
	"FEISHU_MAIL_ARCHIVE":                      true,
	"FEISHU_MAIL_CREATE_DRAFT":                 true,
	"FEISHU_MAIL_UPDATE_DRAFT":                 true,
	"GMAIL_CREATE_EMAIL_DRAFT":                 true,
	"GMAIL_UPDATE_DRAFT":                       true,
	"GOOGLEDRIVE_CREATE_FOLDER":                true,
	"HIGGSFIELD_MCP_MEDIA_CONFIRM":             true,
	"HIGGSFIELD_MCP_MEDIA_UPLOAD":              true,
	"NOTION_ADD_MULTIPLE_PAGE_CONTENT":         true,
	"NOTION_CREATE_NOTION_PAGE":                true,
	"OUTLOOK_ADD_MAIL_ATTACHMENT":              true,
	"OUTLOOK_CREATE_ATTACHMENT_UPLOAD_SESSION": true,
	"OUTLOOK_CREATE_DRAFT":                     true,
	"OUTLOOK_CREATE_DRAFT_REPLY":               true,
	"OUTLOOK_CREATE_REPLY_ALL_DRAFT":           true,
	"SLACK_OPEN_DM":                            true,
	"SLACK_REMOVE_REACTION_FROM_ITEM":          true,
}
