package worktree

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	windowsDrivePrefixPattern   = regexp.MustCompile(`^[A-Za-z]:`)
	windowsDriveFullPattern     = regexp.MustCompile(`^[a-z]:$`)
	windowsUsersRootPattern     = regexp.MustCompile(`^[a-z]:/users$`)
	windowsSystemSubtreePattern = regexp.MustCompile(`^[a-z]:/(windows|program files|program files \(x86\)|programdata)(/|$)`)
	diffHeaderPrefixPattern     = regexp.MustCompile(`^diff\s+`)
)

var sensitiveExactNames = map[string]struct{}{
	".env":                 {},
	".npmrc":               {},
	".pypirc":              {},
	".netrc":               {},
	".gitconfig":           {},
	".git-credentials":     {},
	"id_rsa":               {},
	"id_ed25519":           {},
	"id_ecdsa":             {},
	"id_dsa":               {},
	"credentials":          {},
	"credentials.json":     {},
	"devices.json":         {},
	"device-sessions.json": {},
	"local-account.json":   {},
	"local-identity.key":   {},
	"secrets.json":         {},
	"secret.json":          {},
	"master.key":           {},
	"service-account.json": {},
	"kubeconfig":           {},
}

var sensitiveDirSegments = map[string]struct{}{
	".ssh":      {},
	".aws":      {},
	".kube":     {},
	".gnupg":    {},
	".docker":   {},
	".azure":    {},
	".npm":      {},
	"keychains": {},
}

var sensitiveDotDirNames = map[string]struct{}{
	".env":    {},
	".npmrc":  {},
	".pypirc": {},
	".netrc":  {},
}

var sensitiveAllowedEnvExamples = map[string]struct{}{
	".env.example":  {},
	".env.sample":   {},
	".env.template": {},
	".env.defaults": {},
}

var sensitiveExtensions = map[string]struct{}{
	".pem": {},
	".key": {},
	".p12": {},
	".pfx": {},
	".jks": {},
}

var languageByExt = map[string]string{
	".ts":         "typescript",
	".tsx":        "typescript",
	".mts":        "typescript",
	".cts":        "typescript",
	".js":         "javascript",
	".jsx":        "javascript",
	".mjs":        "javascript",
	".cjs":        "javascript",
	".go":         "go",
	".rs":         "rust",
	".py":         "python",
	".json":       "json",
	".yaml":       "yaml",
	".yml":        "yaml",
	".toml":       "toml",
	".md":         "markdown",
	".mdx":        "markdown",
	".sh":         "shell",
	".bash":       "shell",
	".zsh":        "shell",
	".sql":        "sql",
	".css":        "css",
	".scss":       "css",
	".html":       "html",
	".xml":        "xml",
	".swift":      "swift",
	".kt":         "kotlin",
	".java":       "java",
	".c":          "c",
	".h":          "c",
	".cpp":        "cpp",
	".hpp":        "cpp",
	".dockerfile": "dockerfile",
}

// WorktreeIDForPath computes a deterministic short identifier for a canonical path.
func WorktreeIDForPath(realPath string) string {
	normalized := realPath
	if runtime.GOOS == "windows" {
		normalized = strings.ToLower(normalized)
	}
	sum := sha256.Sum256([]byte(normalized))
	return "wt_" + hex.EncodeToString(sum[:8])
}

// ValidateBranchName verifies that branch is a safe Git branch name and cannot
// inject Git options or malformed ref syntax.
func ValidateBranchName(branch string) error {
	if err := validateGitRefCore(branch, CodeInvalidBranch, ErrInvalidBranch, "branch"); err != nil {
		return err
	}
	if strings.EqualFold(branch, "HEAD") {
		return newError(CodeInvalidBranch, ErrInvalidBranch, "branch name cannot be HEAD")
	}
	return nil
}

// ValidateRefName verifies that a base ref (branch, tag, commit SHA, or remote ref)
// is safe to pass to Git without option injection or malformed ref characters.
func ValidateRefName(ref string) error {
	return validateGitRefCore(ref, CodeInvalidRef, ErrInvalidRef, "ref")
}

func validateGitRefCore(value, code string, sentinel error, label string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || trimmed != value {
		return newError(code, sentinel, "%s must be non-empty without surrounding whitespace", label)
	}
	if len(trimmed) > 128 {
		return newError(code, sentinel, "%s exceeds maximum length of 128 characters", label)
	}
	if strings.HasPrefix(trimmed, "-") || strings.HasPrefix(trimmed, "/") || strings.HasSuffix(trimmed, "/") || strings.HasSuffix(trimmed, ".") {
		return newError(code, sentinel, "%s contains a disallowed leading or trailing character", label)
	}
	if strings.Contains(trimmed, "..") || strings.Contains(trimmed, "//") || strings.Contains(trimmed, "@{") || trimmed == "@" {
		return newError(code, sentinel, "%s contains a disallowed Git ref sequence", label)
	}
	for _, r := range trimmed {
		if r <= 0x20 || r == 0x7f || unicode.IsControl(r) || unicode.IsSpace(r) {
			return newError(code, sentinel, "%s contains control or whitespace characters", label)
		}
		switch r {
		case '~', '^', ':', '?', '*', '[', '\\':
			return newError(code, sentinel, "%s contains disallowed Git ref character %q", label, r)
		}
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, ".") || strings.HasSuffix(seg, ".lock") {
			return newError(code, sentinel, "%s contains an invalid path component %q", label, seg)
		}
	}
	return nil
}

// BuildBranchName constructs a canonical Linger branch name like "linger/<short-id>-<slug>".
func BuildBranchName(taskID, slug string) string {
	shortID := sanitizeShortID(taskID)
	if shortID == "" {
		shortID = randomShortHex(4)
	}
	cleanSlug := SanitizeSlug(slug)
	if cleanSlug == "" {
		return DefaultBranchPrefix + shortID
	}
	return DefaultBranchPrefix + shortID + "-" + cleanSlug
}

// SanitizeSlug normalizes a human label into a lowercase ASCII branch/folder slug.
func SanitizeSlug(raw string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(strings.TrimSpace(raw)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
		if b.Len() >= 48 {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}

func sanitizeShortID(taskID string) string {
	trimmed := strings.TrimSpace(taskID)
	trimmed = strings.TrimPrefix(trimmed, "workitem_")
	trimmed = strings.TrimPrefix(trimmed, "task_")
	var b strings.Builder
	for _, r := range strings.ToLower(trimmed) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			if b.Len() == 8 {
				break
			}
		}
	}
	return b.String()
}

func randomShortHex(numBytes int) string {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "worktree"
	}
	return hex.EncodeToString(buf)
}

func splitPathSegments(raw string) []string {
	fields := strings.FieldsFunc(raw, func(r rune) bool {
		return r == '/' || r == '\\'
	})
	return fields
}

// HasGitInternalSegment reports whether any segment in relPath is ".git".
func HasGitInternalSegment(relPath string) bool {
	for _, seg := range splitPathSegments(relPath) {
		if strings.EqualFold(seg, ".git") {
			return true
		}
	}
	return false
}

// HasSensitiveDirectorySegment reports whether targetPath traverses a credential or git metadata directory.
func HasSensitiveDirectorySegment(targetPath string) bool {
	segments := splitPathSegments(targetPath)
	if len(segments) == 0 {
		return false
	}
	lowerSegs := make([]string, len(segments))
	for i, seg := range segments {
		lowerSegs[i] = strings.ToLower(seg)
	}
	for i, seg := range lowerSegs {
		if seg == ".git" {
			return true
		}
		if _, ok := sensitiveDirSegments[seg]; ok {
			return true
		}
		if _, ok := sensitiveDotDirNames[seg]; ok {
			return true
		}
		if strings.HasPrefix(seg, ".env.") {
			if _, allowed := sensitiveAllowedEnvExamples[seg]; !allowed {
				return true
			}
		}
		if seg == ".config" && i+1 < len(lowerSegs) {
			switch lowerSegs[i+1] {
			case "gcloud", "gh", "aws", "helm", "op":
				return true
			}
		}
		if seg == ".local" && i+2 < len(lowerSegs) && lowerSegs[i+1] == "share" && lowerSegs[i+2] == "keyrings" {
			return true
		}
	}
	return false
}

// IsSensitiveFilePath reports whether a relative workspace path targets a secret or credential file.
func IsSensitiveFilePath(relPath string) bool {
	segments := splitPathSegments(relPath)
	if len(segments) == 0 {
		return false
	}
	if HasSensitiveDirectorySegment(relPath) {
		return true
	}
	base := strings.ToLower(segments[len(segments)-1])
	if _, allowed := sensitiveAllowedEnvExamples[base]; allowed {
		return false
	}
	if _, blocked := sensitiveExactNames[base]; blocked {
		return true
	}
	if strings.HasPrefix(base, ".env.") {
		return true
	}
	if strings.HasPrefix(base, ".") && strings.HasSuffix(base, "_history") {
		return true
	}
	if strings.HasPrefix(base, "id_rsa.") || strings.HasPrefix(base, "id_ed25519.") || strings.HasPrefix(base, "id_ecdsa.") {
		return !strings.HasSuffix(base, ".pub")
	}
	ext := strings.ToLower(path.Ext(base))
	if _, blocked := sensitiveExtensions[ext]; blocked {
		return true
	}
	return false
}

// NormalizeRelPath validates and canonicalizes a relative POSIX path inside a worktree.
func NormalizeRelPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "." {
		return "", nil
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f || r == '\\' {
			return "", newError(CodeInvalidPath, ErrInvalidPath, "worktree path contains disallowed characters")
		}
	}
	if strings.HasPrefix(trimmed, "/") || windowsDrivePrefixPattern.MatchString(trimmed) {
		return "", newError(CodeInvalidPath, ErrInvalidPath, "worktree path must be relative")
	}
	rawParts := strings.Split(trimmed, "/")
	parts := make([]string, 0, len(rawParts))
	for _, seg := range rawParts {
		if seg == "" {
			continue
		}
		if seg == "." || seg == ".." {
			return "", newError(CodeInvalidPath, ErrInvalidPath, "path traversal segments are not permitted")
		}
		if strings.EqualFold(seg, ".git") {
			return "", newError(CodeForbiddenPath, ErrForbiddenPath, "git internal metadata cannot be accessed directly")
		}
		parts = append(parts, seg)
	}
	return strings.Join(parts, "/"), nil
}

// isInsideRoot checks whether canonical targetReal equals or lies within canonical rootReal.
func isInsideRoot(rootReal, targetReal string) bool {
	cleanRoot := filepath.Clean(rootReal)
	cleanTarget := filepath.Clean(targetReal)
	if runtime.GOOS == "windows" {
		if strings.EqualFold(cleanRoot, cleanTarget) {
			return true
		}
		rel, err := filepath.Rel(strings.ToLower(cleanRoot), strings.ToLower(cleanTarget))
		if err != nil {
			return false
		}
		return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
	}
	if cleanTarget == cleanRoot {
		return true
	}
	rel, err := filepath.Rel(cleanRoot, cleanTarget)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// ResolveConfinedTarget resolves rawRelPath under canonical rootReal, verifying symlink
// confinement and blocking .git internal metadata.
func ResolveConfinedTarget(rootReal, rawRelPath string) (relPath, absPath, realPath string, err error) {
	norm, err := NormalizeRelPath(rawRelPath)
	if err != nil {
		return "", "", "", err
	}
	absPath = rootReal
	if norm != "" {
		absPath = filepath.Join(rootReal, filepath.FromSlash(norm))
	}
	cleanedAbs := filepath.Clean(absPath)
	if !isInsideRoot(rootReal, cleanedAbs) {
		return "", "", "", newError(CodeOutsideWorktree, ErrOutsideWorktree, "target path resolves outside the worktree root")
	}
	resolved, err := filepath.EvalSymlinks(cleanedAbs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", "", newError(CodeNotFound, ErrNotFound, "target path was not found in worktree")
		}
		return "", "", "", newError(CodeOutsideWorktree, ErrOutsideWorktree, "unable to verify target path confinement")
	}
	resolved = filepath.Clean(resolved)
	if !isInsideRoot(rootReal, resolved) {
		return "", "", "", newError(CodeOutsideWorktree, ErrOutsideWorktree, "symlink resolves outside the worktree root")
	}
	relFromRoot, err := filepath.Rel(rootReal, resolved)
	if err != nil {
		return "", "", "", newError(CodeOutsideWorktree, ErrOutsideWorktree, "unable to compute confined relative path")
	}
	relSlash := filepath.ToSlash(relFromRoot)
	if relSlash != "." && HasGitInternalSegment(relSlash) {
		return "", "", "", newError(CodeForbiddenPath, ErrForbiddenPath, "git internal metadata cannot be accessed directly")
	}
	return norm, cleanedAbs, resolved, nil
}

func isPosixEqualOrInside(prefix, target string) bool {
	if target == prefix {
		return true
	}
	withSlash := prefix
	if !strings.HasSuffix(withSlash, "/") {
		withSlash += "/"
	}
	return strings.HasPrefix(target, withSlash)
}

func tryEvalPath(raw string) string {
	cleaned := filepath.Clean(raw)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved)
	}
	// Resolve the deepest existing ancestor so symlinks in parent segments
	// (for example "<symlink-to-ssh>/new-subdir") cannot bypass path checks.
	var tail []string
	cur := cleaned
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...))
		}
	}
	if abs, err := filepath.Abs(cleaned); err == nil {
		return filepath.Clean(abs)
	}
	return cleaned
}

// IsDisallowedWorkspaceRoot rejects filesystem roots, $HOME, tmpdir root, OS directories,
// and sensitive credential directories as repository or worktree roots.
func IsDisallowedWorkspaceRoot(rawDir string) bool {
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" {
		return true
	}
	if windowsDrivePrefixPattern.MatchString(trimmed) {
		winPosix := strings.ToLower(strings.TrimRight(strings.ReplaceAll(trimmed, "\\", "/"), "/"))
		if windowsDriveFullPattern.MatchString(winPosix) ||
			windowsUsersRootPattern.MatchString(winPosix) ||
			windowsSystemSubtreePattern.MatchString(winPosix) ||
			HasSensitiveDirectorySegment(winPosix) {
			return true
		}
	}
	if HasSensitiveDirectorySegment(trimmed) {
		return true
	}
	normalized := tryEvalPath(trimmed)
	if normalized == filepath.Dir(normalized) {
		return true
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if sameCanonicalPath(normalized, tryEvalPath(home)) {
			return true
		}
	}
	tmpReal := tryEvalPath(os.TempDir())
	if sameCanonicalPath(normalized, tmpReal) {
		return true
	}
	if HasSensitiveDirectorySegment(normalized) {
		return true
	}

	posixLower := strings.ToLower(strings.TrimRight(strings.ReplaceAll(normalized, "\\", "/"), "/"))
	tmpLower := strings.ToLower(strings.TrimRight(strings.ReplaceAll(tmpReal, "\\", "/"), "/"))

	switch posixLower {
	case "", "/", "/home", "/users", "/tmp", "/opt", "/private", "/private/tmp", "/volumes":
		return true
	}

	disallowedSubtreeUnix := []string{
		"/etc",
		"/private/etc",
		"/usr",
		"/bin",
		"/sbin",
		"/lib",
		"/lib64",
		"/proc",
		"/sys",
		"/dev",
		"/boot",
		"/root",
		"/system",
		"/library",
		"/applications",
	}
	for _, prefix := range disallowedSubtreeUnix {
		if isPosixEqualOrInside(prefix, posixLower) {
			return true
		}
	}

	if isPosixEqualOrInside("/var", posixLower) || isPosixEqualOrInside("/private/var", posixLower) {
		isStrictTempChild := tmpLower != "" && posixLower != tmpLower && isPosixEqualOrInside(tmpLower, posixLower)
		if !isStrictTempChild {
			return true
		}
	}

	if windowsUsersRootPattern.MatchString(posixLower) || windowsSystemSubtreePattern.MatchString(posixLower) {
		return true
	}
	return false
}

func sameCanonicalPath(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// InferLanguage returns a syntax-highlight language name for filename.
func InferLanguage(filename string) string {
	lower := strings.ToLower(filename)
	if lower == "dockerfile" {
		return "dockerfile"
	}
	if lower == "makefile" {
		return "makefile"
	}
	if lang, ok := languageByExt[path.Ext(lower)]; ok {
		return lang
	}
	return "text"
}

// TruncateUTF8 truncates input to at most maxBytes without splitting a UTF-8 sequence.
func TruncateUTF8(input string, maxBytes int) (string, bool) {
	if maxBytes <= 0 {
		return "", len(input) > 0
	}
	if len(input) <= maxBytes {
		return input, false
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(input[end]) {
		end--
	}
	return input[:end], true
}

func parseCQuotedToken(input string, startIdx int) (string, int, bool) {
	if startIdx >= len(input) || input[startIdx] != '"' {
		return "", 0, false
	}
	out := make([]byte, 0, len(input)-startIdx)
	i := startIdx + 1
	for i < len(input) {
		ch := input[i]
		if ch == '"' {
			return string(out), i + 1, true
		}
		if ch == '\\' {
			i++
			if i >= len(input) {
				return "", 0, false
			}
			esc := input[i]
			if esc >= '0' && esc <= '7' {
				if i+3 > len(input) {
					return "", 0, false
				}
				oct := input[i : i+3]
				val, err := strconv.ParseUint(oct, 8, 8)
				if err != nil {
					return "", 0, false
				}
				out = append(out, byte(val))
				i += 3
				continue
			}
			var mapped byte
			switch esc {
			case 'a':
				mapped = 0x07
			case 'b':
				mapped = 0x08
			case 'f':
				mapped = 0x0c
			case 'n':
				mapped = 0x0a
			case 'r':
				mapped = 0x0d
			case 't':
				mapped = 0x09
			case 'v':
				mapped = 0x0b
			case '"':
				mapped = '"'
			case '\\':
				mapped = '\\'
			default:
				return "", 0, false
			}
			out = append(out, mapped)
			i++
			continue
		}
		out = append(out, ch)
		i++
	}
	return "", 0, false
}

func stripDiffSidePrefix(token, prefix string) (string, bool) {
	if !strings.HasPrefix(token, prefix) {
		return "", false
	}
	rest := token[len(prefix):]
	return rest, rest != ""
}

// ParseGitDiffHeaderPaths extracts the (aPath, bPath) pair from a "diff --git " header line.
func ParseGitDiffHeaderPaths(line string) (string, string, bool) {
	if !strings.HasPrefix(line, "diff --git ") {
		return "", "", false
	}
	rest := line[len("diff --git "):]
	if rest == "" {
		return "", "", false
	}

	// Case 1: Left side is C-quoted ("a/...").
	if strings.HasPrefix(rest, `"`) {
		leftVal, nextIdx, ok := parseCQuotedToken(rest, 0)
		if !ok || nextIdx >= len(rest) || rest[nextIdx] != ' ' {
			return "", "", false
		}
		rightStart := nextIdx + 1
		var rightVal string
		if rightStart < len(rest) && rest[rightStart] == '"' {
			val, endIdx, rightOK := parseCQuotedToken(rest, rightStart)
			if !rightOK || endIdx != len(rest) {
				return "", "", false
			}
			rightVal = val
		} else {
			rightVal = rest[rightStart:]
		}
		aPath, okA := stripDiffSidePrefix(leftVal, "a/")
		bPath, okB := stripDiffSidePrefix(rightVal, "b/")
		if !okA || !okB {
			return "", "", false
		}
		return aPath, bPath, true
	}

	// Case 2: Left side unquoted, right side C-quoted (a/... "b/...").
	if strings.HasSuffix(rest, `"`) {
		splitIdx := strings.LastIndex(rest, ` "b/`)
		if splitIdx <= 0 {
			return "", "", false
		}
		leftVal := rest[:splitIdx]
		rightVal, endIdx, rightOK := parseCQuotedToken(rest, splitIdx+1)
		if !rightOK || endIdx != len(rest) {
			return "", "", false
		}
		aPath, okA := stripDiffSidePrefix(leftVal, "a/")
		bPath, okB := stripDiffSidePrefix(rightVal, "b/")
		if !okA || !okB {
			return "", "", false
		}
		return aPath, bPath, true
	}

	// Case 3: Both sides unquoted (a/<left> b/<right>).
	if !strings.HasPrefix(rest, "a/") {
		return "", "", false
	}
	type pair struct{ a, b string }
	var candidates []pair
	searchFrom := 2
	for searchFrom < len(rest) {
		relIdx := strings.Index(rest[searchFrom:], " b/")
		if relIdx == -1 {
			break
		}
		sepIdx := searchFrom + relIdx
		aPath := rest[2:sepIdx]
		bPath := rest[sepIdx+3:]
		if aPath != "" && bPath != "" {
			candidates = append(candidates, pair{a: aPath, b: bPath})
		}
		searchFrom = sepIdx + 1
	}
	if len(candidates) == 1 {
		return candidates[0].a, candidates[0].b, true
	}
	if len(candidates) > 1 {
		var exact []pair
		for _, c := range candidates {
			if c.a == c.b {
				exact = append(exact, c)
			}
		}
		if len(exact) == 1 {
			return exact[0].a, exact[0].b, true
		}
	}
	return "", "", false
}

func isBlockedDiffPath(relPath string) bool {
	if relPath == "" ||
		relPath == ".." ||
		strings.HasPrefix(relPath, "../") ||
		strings.Contains(relPath, "/../") ||
		strings.HasPrefix(relPath, "/") {
		return true
	}
	return HasGitInternalSegment(relPath) || IsSensitiveFilePath(relPath)
}

func parseSingleDiffPathToken(raw string) (string, bool) {
	if raw == "" {
		return "", false
	}
	if strings.HasPrefix(raw, `"`) {
		val, nextIdx, ok := parseCQuotedToken(raw, 0)
		if !ok || nextIdx != len(raw) || val == "" {
			return "", false
		}
		return val, true
	}
	return raw, true
}

func parseCombinedDiffHeaderPath(line string) (string, bool) {
	var rest string
	switch {
	case strings.HasPrefix(line, "diff --cc "):
		rest = line[len("diff --cc "):]
	case strings.HasPrefix(line, "diff --combined "):
		rest = line[len("diff --combined "):]
	default:
		return "", false
	}
	return parseSingleDiffPathToken(rest)
}

// FilterSensitiveDiffSections drops any diff section touching sensitive or .git paths,
// failing closed on unrecognized or unparseable diff headers.
func FilterSensitiveDiffSections(rawDiff string) string {
	if rawDiff == "" {
		return ""
	}
	lines := strings.Split(rawDiff, "\n")
	out := make([]string, 0, len(lines))
	skipSection := true
	for _, rawLine := range lines {
		line := strings.TrimSuffix(rawLine, "\r")
		if strings.HasPrefix(line, "* Unmerged path ") {
			skipSection = true
			unmerged, ok := parseSingleDiffPathToken(strings.TrimSpace(line[len("* Unmerged path "):]))
			if ok && !isBlockedDiffPath(unmerged) {
				out = append(out, line)
			}
			continue
		}
		if diffHeaderPrefixPattern.MatchString(line) {
			switch {
			case strings.HasPrefix(line, "diff --git "):
				aPath, bPath, ok := ParseGitDiffHeaderPaths(line)
				if !ok {
					skipSection = true
				} else {
					skipSection = isBlockedDiffPath(aPath) || isBlockedDiffPath(bPath)
				}
			case strings.HasPrefix(line, "diff --cc "), strings.HasPrefix(line, "diff --combined "):
				combined, ok := parseCombinedDiffHeaderPath(line)
				skipSection = !ok || isBlockedDiffPath(combined)
			default:
				skipSection = true
			}
		}
		if !skipSection {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n")
}
