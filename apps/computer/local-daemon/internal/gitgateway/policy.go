// Package gitgateway implements a host-side loopback Git Smart HTTP and GitHub
// REST capability proxy for OS-sandboxed Agent subprocesses.
//
// Sandboxed children never receive host GitHub tokens, SSH keys, or Keychain
// access. Instead, the Daemon mints an ephemeral per-Operation capability token
// (`lx_gitcap_*`) scoped to an explicit repository/ref/API allowlist and revokes
// it immediately when the Operation ends.
package gitgateway

import (
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

// DefaultProtectedRefs are always rejected on git-receive-pack unless
// explicitly absent from ProtectedRefs; NormalizePolicy always ensures the
// baseline protected refs remain present.
var DefaultProtectedRefs = []string{
	"refs/heads/main",
	"refs/heads/master",
	"refs/tags/*",
}

// DefaultAllowedPushRefGlobs restricts autonomous pushes to conventional
// non-protected feature branches.
var DefaultAllowedPushRefGlobs = []string{
	"refs/heads/feat/*",
	"refs/heads/fix/*",
	"refs/heads/chore/*",
	"refs/heads/refactor/*",
	"refs/heads/docs/*",
	"refs/heads/test/*",
	"refs/heads/perf/*",
	"refs/heads/ci/*",
}

// DefaultDeniedRepos unconditionally blocks upstream repositories by default.
var DefaultDeniedRepos = []string{
	"simplexai-labs/*",
}

// Policy defines fail-closed repository, Git ref, and GitHub REST API fencing
// rules evaluated outside the OS sandbox on the host Daemon.
type Policy struct {
	// Enabled opts in to proxying Git/GitHub traffic. Default is false
	// (fail-closed) until explicitly enabled by the host human Sponsor.
	Enabled bool `json:"enabled"`
	// AllowedRepos is an explicit allowlist of canonical "owner/repo" slugs
	// (case-insensitive normalized). Empty means deny all.
	AllowedRepos []string `json:"allowed_repos"`
	// DeniedRepos is evaluated before AllowedRepos and supports "owner/*"
	// wildcards (always includes "simplexai-labs/*").
	DeniedRepos []string `json:"denied_repos"`
	// AllowedPushRefGlobs limits git-receive-pack ref updates to matching
	// non-protected feature branches.
	AllowedPushRefGlobs []string `json:"allowed_push_ref_globs"`
	// ProtectedRefs are hard-denied on push/delete even if matched by an allow glob.
	ProtectedRefs []string `json:"protected_refs"`
	// AllowForcePush allows non-fast-forward updates on non-protected branches.
	// Default is false (reject force pushes fail-closed).
	AllowForcePush bool `json:"allow_force_push"`
	// AllowRefDelete allows deleting non-protected branches (new-oid == zero).
	// Default is false.
	AllowRefDelete bool `json:"allow_ref_delete"`
	// AllowPRCreate permits POST /repos/{owner}/{repo}/pulls, issue comments,
	// and pull reviews on allowlisted repos.
	AllowPRCreate bool `json:"allow_pr_create"`
	// AllowPRMerge is reserved for Phase-2 TeamHub Tier C confirmation cards.
	// Phase-1 unconditionally rejects PUT /repos/{owner}/{repo}/pulls/{n}/merge
	// regardless of this field.
	AllowPRMerge bool `json:"allow_pr_merge"`
	// ReadOnlyInSweepMode enforces read-only access whenever an Operation runs
	// in read_only_sweep mode. Always treated as true.
	ReadOnlyInSweepMode bool `json:"read_only_in_sweep_mode"`
}

// Normalized returns a fail-closed normalized copy of Policy with
// mandatory baseline protections (simplexai-labs/* denied, main/master/tags
// protected, ReadOnlyInSweepMode enforced, AllowPRMerge disabled in Phase-1).
func (p Policy) Normalized() Policy {
	out := Policy{
		Enabled:             p.Enabled,
		AllowForcePush:      p.AllowForcePush,
		AllowRefDelete:      p.AllowRefDelete,
		AllowPRCreate:       p.AllowPRCreate,
		AllowPRMerge:        false, // Phase-1 hard invariant: autonomous PR merge is forbidden.
		ReadOnlyInSweepMode: true,
	}
	for _, raw := range p.AllowedRepos {
		if canonical, ok := NormalizeRepoSlug(raw); ok && !slices.Contains(out.AllowedRepos, canonical) {
			out.AllowedRepos = append(out.AllowedRepos, canonical)
		}
	}
	for _, raw := range append(slices.Clone(DefaultDeniedRepos), p.DeniedRepos...) {
		if norm, ok := normalizeRepoPattern(raw); ok && !slices.Contains(out.DeniedRepos, norm) {
			out.DeniedRepos = append(out.DeniedRepos, norm)
		}
	}
	// Leases and the read-only Passport must list only effective grants.
	out.AllowedRepos = slices.DeleteFunc(out.AllowedRepos, out.repoDenied)
	for _, raw := range append(slices.Clone(DefaultProtectedRefs), p.ProtectedRefs...) {
		ref := strings.TrimSpace(raw)
		if ref != "" && !slices.Contains(out.ProtectedRefs, ref) {
			out.ProtectedRefs = append(out.ProtectedRefs, ref)
		}
	}
	if len(p.AllowedPushRefGlobs) == 0 {
		out.AllowedPushRefGlobs = slices.Clone(DefaultAllowedPushRefGlobs)
	} else {
		for _, raw := range p.AllowedPushRefGlobs {
			glob := strings.TrimSpace(raw)
			if glob != "" && !slices.Contains(out.AllowedPushRefGlobs, glob) {
				out.AllowedPushRefGlobs = append(out.AllowedPushRefGlobs, glob)
			}
		}
	}
	return out
}

// CheckRepo validates an "owner/repo" identifier against DeniedRepos then AllowedRepos.
func (p Policy) CheckRepo(rawRepo string) (string, error) {
	if !p.Enabled {
		return "", &PolicyError{Code: "gateway_disabled", Message: "scoped git gateway is disabled"}
	}
	canonical, ok := NormalizeRepoSlug(rawRepo)
	if !ok {
		return "", &PolicyError{Code: "invalid_repo", Message: "invalid repository identifier"}
	}
	if p.repoDenied(canonical) {
		return "", &PolicyError{Code: "repo_denied", Message: fmt.Sprintf("repository %q is hard-denied by policy", canonical)}
	}
	for _, allowed := range p.AllowedRepos {
		if strings.EqualFold(allowed, canonical) {
			return canonical, nil
		}
	}
	return "", &PolicyError{Code: "repo_not_allowlisted", Message: fmt.Sprintf("repository %q is not in allowlist", canonical)}
}

func (p Policy) repoDenied(canonical string) bool {
	return slices.ContainsFunc(p.DeniedRepos, func(pattern string) bool {
		return matchRepoPattern(pattern, canonical)
	})
}

// CheckPushRef validates a single git-receive-pack ref update target.
func (p Policy) CheckPushRef(refName string, isDelete bool, isForce bool, readOnlySweep bool) error {
	if !p.Enabled {
		return &PolicyError{Code: "gateway_disabled", Message: "scoped git gateway is disabled"}
	}
	if readOnlySweep {
		return &PolicyError{Code: "read_only_sweep", Message: "git push is forbidden in read_only_sweep mode"}
	}
	if !isValidGitRefName(refName) {
		return &PolicyError{Code: "invalid_ref", Message: "invalid git ref name"}
	}
	for _, prot := range p.ProtectedRefs {
		if matchRefPattern(prot, refName) {
			return &PolicyError{Code: "protected_ref_denied", Message: fmt.Sprintf("pushing to protected ref %q is forbidden", refName)}
		}
	}
	if isDelete && !p.AllowRefDelete {
		return &PolicyError{Code: "ref_delete_denied", Message: fmt.Sprintf("deleting ref %q is forbidden by policy", refName)}
	}
	if isForce && !p.AllowForcePush {
		return &PolicyError{Code: "force_push_denied", Message: fmt.Sprintf("non-fast-forward force push to %q is forbidden by policy", refName)}
	}
	for _, glob := range p.AllowedPushRefGlobs {
		if matchRefPattern(glob, refName) {
			return nil
		}
	}
	return &PolicyError{Code: "ref_not_allowlisted", Message: fmt.Sprintf("ref %q does not match any allowed push ref pattern", refName)}
}

// CheckAPIRoute validates a GitHub REST API request path and HTTP method
// against repository fencing and Phase-1 endpoint tiering, returning the
// canonical owner/repo and normalized path for unified validation & forwarding.
func (p Policy) CheckAPIRoute(method, rawPath string, readOnlySweep bool) (string, string, error) {
	if !p.Enabled {
		return "", "", &PolicyError{Code: "gateway_disabled", Message: "scoped git gateway is disabled"}
	}
	parts, err := decodeSafePathSegments(rawPath)
	if err != nil {
		return "", "", &PolicyError{Code: "invalid_api_path", Message: "malformed API path"}
	}
	if len(parts) < 3 || parts[0] != "repos" {
		return "", "", &PolicyError{Code: "api_route_denied", Message: "only /repos/{owner}/{repo}/... routes are permitted"}
	}
	repo, err := p.CheckRepo(parts[1] + "/" + parts[2])
	if err != nil {
		return "", "", err
	}
	sub := parts[3:]
	owner, repoName, _ := strings.Cut(repo, "/")
	cleaned := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repoName)
	for _, segment := range sub {
		cleaned += "/" + url.PathEscape(segment)
	}
	for _, variant := range expandSubpathVariants(sub) {
		if isHardDeniedAPISubpath(variant) {
			return "", "", &PolicyError{Code: "api_route_denied", Message: "sensitive repository administrative endpoint is forbidden"}
		}
		// Phase-1 hard invariant: PR merge is unconditionally denied.
		if len(variant) >= 3 && strings.EqualFold(variant[0], "pulls") && strings.EqualFold(variant[2], "merge") {
			return "", "", &PolicyError{Code: "pr_merge_denied", Message: "merging pull requests is forbidden in scoped git gateway Phase-1"}
		}
	}

	switch method {
	case http.MethodGet, http.MethodHead:
		if isAllowedReadSubpath(sub) {
			return repo, cleaned, nil
		}
		return "", "", &PolicyError{Code: "api_route_denied", Message: "read API route is not allowlisted"}
	case http.MethodPost:
		if readOnlySweep {
			return "", "", &PolicyError{Code: "read_only_sweep", Message: "API writes are forbidden in read_only_sweep mode"}
		}
		if !p.AllowPRCreate {
			return "", "", &PolicyError{Code: "pr_create_denied", Message: "pull request mutations are disabled by policy"}
		}
		if isAllowedWriteSubpath(sub) {
			return repo, cleaned, nil
		}
		return "", "", &PolicyError{Code: "api_route_denied", Message: "write API route is not allowlisted"}
	default:
		return "", "", &PolicyError{Code: "api_method_denied", Message: fmt.Sprintf("HTTP method %s is forbidden by scoped git gateway", method)}
	}
}

func isHardDeniedAPISubpath(sub []string) bool {
	if len(sub) == 0 {
		return false
	}
	switch strings.ToLower(sub[0]) {
	case "secrets", "variables", "hooks", "keys", "environments", "collaborators", "invitations", "transfer", "settings", "releases", "merges", "git", "deployments", "pages", "vulnerability-alerts", "automated-security-fixes", "rulesets", "rules", "dependabot", "codespaces", "security-advisories", "secret-scanning", "code-scanning", "interaction-limits", "private-vulnerability-reporting", "properties", "attestations", "autolinks", "import", "teams", "dispatches":
		return true
	case "actions":
		if len(sub) >= 2 {
			switch strings.ToLower(sub[1]) {
			case "secrets", "variables", "permissions", "oidc", "runners", "organization-secrets", "organization-variables", "cache":
				return true
			}
		}
	case "branches":
		if len(sub) >= 3 {
			for _, seg := range sub[2:] {
				switch strings.ToLower(seg) {
				case "protection", "rename", "rules", "rulesets", "settings", "secrets", "variables", "hooks", "keys", "permissions", "collaborators", "restrictions", "enforce_admins", "required_status_checks", "required_pull_request_reviews", "required_signatures", "merge", "merges":
					return true
				}
			}
		}
	}
	return false
}

func isAllowedReadSubpath(sub []string) bool {
	if len(sub) == 0 {
		return true // GET /repos/{owner}/{repo}
	}
	switch sub[0] {
	case "pulls":
		if len(sub) == 1 {
			return true
		}
		if len(sub) == 2 && isDigits(sub[1]) {
			return true
		}
		if len(sub) == 3 && isDigits(sub[1]) {
			switch sub[2] {
			case "files", "comments", "reviews", "commits":
				return true
			}
		}
	case "issues":
		if len(sub) == 1 {
			return true
		}
		if len(sub) == 2 && isDigits(sub[1]) {
			return true
		}
		if len(sub) == 3 && isDigits(sub[1]) && sub[2] == "comments" {
			return true
		}
	case "commits":
		if len(sub) >= 2 && segmentDecodesToSlash(sub[1]) {
			return false
		}
		if len(sub) <= 2 {
			return true
		}
		if len(sub) == 3 && (sub[2] == "check-runs" || sub[2] == "check-suites" || sub[2] == "status" || sub[2] == "statuses") {
			return true
		}
	case "actions":
		if len(sub) >= 2 && sub[1] == "runs" {
			if len(sub) == 2 || (len(sub) == 3 && isDigits(sub[2])) || (len(sub) == 4 && isDigits(sub[2]) && (sub[3] == "jobs" || sub[3] == "logs")) {
				return true
			}
		}
		if len(sub) == 4 && sub[1] == "jobs" && isDigits(sub[2]) && sub[3] == "logs" {
			return true
		}
	case "branches":
		if len(sub) == 1 {
			return true
		}
		if len(sub) == 2 {
			return !segmentHasMultiEncodedSlash(sub[1]) && isValidGitRefName("refs/heads/"+sub[1])
		}
	case "compare":
		return len(sub) == 2 && !segmentHasMultiEncodedSlash(sub[1])
	case "contents":
		return len(sub) >= 1
	}
	return false
}

func isAllowedWriteSubpath(sub []string) bool {
	// POST /repos/{owner}/{repo}/pulls
	if len(sub) == 1 && sub[0] == "pulls" {
		return true
	}
	// POST /repos/{owner}/{repo}/issues/{number}/comments
	if len(sub) == 3 && sub[0] == "issues" && isDigits(sub[1]) && sub[2] == "comments" {
		return true
	}
	// POST /repos/{owner}/{repo}/pulls/{number}/reviews
	if len(sub) == 3 && sub[0] == "pulls" && isDigits(sub[1]) && sub[2] == "reviews" {
		return true
	}
	return false
}

// PolicyError is a structured, secret-free error returned when a Git or API
// request violates the scoped gateway policy.
type PolicyError struct {
	Code    string
	Message string
}

func (e *PolicyError) Error() string {
	return e.Code + ": " + e.Message
}

// NormalizeRepoSlug validates and canonicalizes an "owner/repo" string (lower-case).
func NormalizeRepoSlug(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimSuffix(trimmed, ".git")
	if len(trimmed) < 3 || len(trimmed) > 128 || strings.ContainsAny(trimmed, "\x00\r\n\t \\?") {
		return "", false
	}
	if hasEncodedTraversal(trimmed) {
		return "", false
	}
	owner, repo, ok := strings.Cut(trimmed, "/")
	if !ok || strings.Contains(repo, "/") {
		return "", false
	}
	if !isSafeRepoIdent(owner) || !isSafeRepoIdent(repo) {
		return "", false
	}
	return strings.ToLower(owner) + "/" + strings.ToLower(repo), true
}

func normalizeRepoPattern(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimSuffix(trimmed, ".git")
	owner, repo, ok := strings.Cut(trimmed, "/")
	if !ok || strings.Contains(repo, "/") || !isSafeRepoIdent(owner) {
		return "", false
	}
	if repo == "*" {
		return strings.ToLower(owner) + "/*", true
	}
	if !isSafeRepoIdent(repo) {
		return "", false
	}
	return strings.ToLower(owner) + "/" + strings.ToLower(repo), true
}

func matchRepoPattern(pattern, canonicalRepo string) bool {
	if strings.HasSuffix(pattern, "/*") {
		prefix := strings.TrimSuffix(pattern, "*")
		return strings.HasPrefix(canonicalRepo, prefix)
	}
	return strings.EqualFold(pattern, canonicalRepo)
}

func isSafeRepoIdent(seg string) bool {
	if len(seg) == 0 || len(seg) > 64 || seg == "." || seg == ".." {
		return false
	}
	for i := 0; i < len(seg); i++ {
		c := seg[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' && c != '_' && c != '.' {
			return false
		}
	}
	return true
}

func isValidGitRefName(ref string) bool {
	if len(ref) == 0 || len(ref) > 256 || !strings.HasPrefix(ref, "refs/") {
		return false
	}
	if strings.Contains(ref, "..") || strings.Contains(ref, "//") || strings.Contains(ref, "@{") ||
		strings.HasSuffix(ref, "/") || strings.HasSuffix(ref, ".") || strings.HasSuffix(ref, ".lock") {
		return false
	}
	for _, comp := range strings.Split(ref, "/") {
		if comp == "" || strings.HasPrefix(comp, ".") || strings.HasSuffix(comp, ".lock") {
			return false
		}
	}
	for i := 0; i < len(ref); i++ {
		c := ref[i]
		if c <= 0x20 || c >= 0x7f || strings.ContainsRune("~^:?*[\\", rune(c)) {
			return false
		}
	}
	return true
}

func matchRefPattern(pattern, ref string) bool {
	if strings.HasSuffix(pattern, "/*") {
		prefix := strings.TrimSuffix(pattern, "*")
		return strings.HasPrefix(ref, prefix) && len(ref) > len(prefix)
	}
	return pattern == ref
}

func hasEncodedTraversal(raw string) bool {
	_, err := decodeSafePathSegments(raw)
	return err != nil
}

// decodeSafePathSegments decodes each URL path segment independently. An
// encoded slash remains part of that segment, which is required for GitHub's
// compare/{base}...{head} route and branch names containing '/'. Traversal is
// rejected only for actual dot path segments rather than by substring.
func decodeSafePathSegments(raw string) ([]string, error) {
	const maxPathDecodePasses = 4
	trimmed := strings.TrimPrefix(raw, "/")
	if trimmed == "" {
		return nil, fmt.Errorf("empty path")
	}
	encoded := strings.Split(trimmed, "/")
	parts := make([]string, 0, len(encoded))
	for _, segment := range encoded {
		if segment == "" {
			continue
		}
		wireDecoded, err := url.PathUnescape(segment)
		if err != nil {
			return nil, fmt.Errorf("unsafe path segment")
		}
		if unsafeDecodedPath(wireDecoded) {
			return nil, fmt.Errorf("unsafe decoded path segment")
		}
		cur := wireDecoded
		for pass := 0; pass < maxPathDecodePasses; pass++ {
			next, changed := unescapeValidPercentTokens(cur)
			if !changed {
				break
			}
			if unsafeDecodedPath(next) {
				return nil, fmt.Errorf("unsafe decoded path segment")
			}
			cur = next
		}
		if _, stillChanging := unescapeValidPercentTokens(cur); stillChanging {
			return nil, fmt.Errorf("overly encoded path segment")
		}
		parts = append(parts, wireDecoded)
	}
	return parts, nil
}

// unescapeValidPercentTokens decodes complete %HH sequences and leaves stray
// or malformed '%' bytes untouched so they remain literal characters.
func unescapeValidPercentTokens(s string) (string, bool) {
	if !strings.Contains(s, "%") {
		return s, false
	}
	var b strings.Builder
	b.Grow(len(s))
	changed := false
	for i := 0; i < len(s); i++ {
		if s[i] != '%' || i+2 >= len(s) {
			b.WriteByte(s[i])
			continue
		}
		hi, okHi := hexValue(s[i+1])
		lo, okLo := hexValue(s[i+2])
		if !okHi || !okLo {
			b.WriteByte(s[i])
			continue
		}
		b.WriteByte(hi<<4 | lo)
		changed = true
		i += 2
	}
	if !changed {
		return s, false
	}
	return b.String(), true
}

func hexValue(c byte) (byte, bool) {
	switch {
	case c >= '0' && c <= '9':
		return c - '0', true
	case c >= 'a' && c <= 'f':
		return c - 'a' + 10, true
	case c >= 'A' && c <= 'F':
		return c - 'A' + 10, true
	default:
		return 0, false
	}
}

func unsafeDecodedPath(decoded string) bool {
	if decoded == "" || strings.ContainsAny(decoded, "\x00\r\n\\") {
		return true
	}
	for _, sub := range strings.Split(decoded, "/") {
		if sub == "" || sub == "." || sub == ".." {
			return true
		}
	}
	return false
}

func isDigits(s string) bool {
	if len(s) == 0 || len(s) > 12 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func expandSubpathVariants(sub []string) [][]string {
	const maxPathDecodePasses = 4
	if len(sub) == 0 {
		return nil
	}
	cur := slices.Clone(sub)
	variants := make([][]string, 0, maxPathDecodePasses+2)
	variants = append(variants, cur)
	if expanded := splitSegmentsOnSlash(cur); !slices.Equal(expanded, cur) {
		variants = append(variants, expanded)
	}
	for pass := 0; pass < maxPathDecodePasses; pass++ {
		next := make([]string, len(cur))
		changed := false
		for i, seg := range cur {
			decoded, segChanged := unescapeValidPercentTokens(seg)
			next[i] = decoded
			if segChanged {
				changed = true
			}
		}
		if !changed {
			break
		}
		cur = next
		variants = append(variants, splitSegmentsOnSlash(cur))
	}
	return variants
}

func splitSegmentsOnSlash(segments []string) []string {
	out := make([]string, 0, len(segments))
	for _, seg := range segments {
		for _, piece := range strings.Split(seg, "/") {
			if piece != "" {
				out = append(out, piece)
			}
		}
	}
	return out
}

func segmentDecodesToSlash(seg string) bool {
	if strings.Contains(seg, "/") {
		return true
	}
	return segmentHasMultiEncodedSlash(seg)
}

func segmentHasMultiEncodedSlash(seg string) bool {
	const maxPathDecodePasses = 4
	cur := seg
	for pass := 0; pass < maxPathDecodePasses; pass++ {
		next, changed := unescapeValidPercentTokens(cur)
		if !changed {
			return false
		}
		if strings.Contains(next, "/") && !strings.Contains(cur, "/") {
			return true
		}
		if strings.Count(next, "/") > strings.Count(cur, "/") {
			return true
		}
		cur = next
	}
	return false
}
