package precheck

import (
	"errors"
	"fmt"
	"path"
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
	if err := validateWindowsRawAndTrimmed(rawPath, trimmed); err != nil {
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
	confined, err := ConfinePath(resolvedRoot, joinedRel)
	if err != nil {
		return "", err
	}
	if rawPath != trimmed {
		joinedRaw := rawPath
		if baseRel != "." {
			joinedRaw = filepath.Join(baseRel, rawPath)
		}
		if _, rawErr := ConfinePath(resolvedRoot, joinedRaw); rawErr != nil {
			return "", rawErr
		}
	}
	return confined, nil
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
		if isProtectedDotEnvExcludeSegment(seg) {
			return errors.New("protected path in git exclude pattern is forbidden")
		}
	}
	return nil
}

// isProtectedDotEnvExcludeSegment blocks dotenv literals (".env", ".env.local",
// ".env-prod", ".env_test", ".envrc") and wildcard patterns that can match a
// dotenv file (such as "*.env", "*.env*", "*.env.local", "[.]env", or "?env*")
// while allowing ordinary filenames containing ".env" as a non-leading
// substring (such as "src/my.env.go" or "config.environment.json").
func isProtectedDotEnvExcludeSegment(seg string) bool {
	lower := strings.TrimRight(strings.ToLower(strings.TrimSpace(seg)), " .")
	if lower == "" {
		return false
	}
	if isProtectedDotEnvToken(lower) {
		return true
	}
	if !strings.ContainsAny(lower, "*?[") {
		return false
	}
	trimmedStars := strings.TrimLeft(lower, "*")
	if isProtectedDotEnvGlobSuffix(trimmedStars) {
		return true
	}
	if strings.HasPrefix(trimmedStars, ".") || strings.HasPrefix(trimmedStars, "?") || strings.HasPrefix(trimmedStars, "[") {
		for _, probe := range []string{".env", ".env.local", ".env-prod", ".env_test", ".envrc"} {
			if matched, err := path.Match(lower, probe); err != nil || matched {
				return true
			}
		}
	}
	return false
}

func isProtectedDotEnvGlobSuffix(s string) bool {
	if !strings.HasPrefix(s, ".env") {
		return false
	}
	if len(s) == len(".env") || s == ".envrc" {
		return true
	}
	next := s[len(".env")]
	isAlphaNum := (next >= 'a' && next <= 'z') || (next >= '0' && next <= '9')
	return !isAlphaNum
}

func isGitDiffMandatoryNonPathValueFlag(flag string) bool {
	switch flag {
	case "--diff-algorithm", "--diff-filter", "--anchored", "--word-diff-regex",
		"--ws-error-highlight", "--src-prefix", "--dst-prefix", "--line-prefix",
		"--inter-hunk-context", "--output-indicator-new", "--output-indicator-old",
		"--output-indicator-context", "--stat-width", "--stat-name-width",
		"--stat-graph-width", "--stat-count", "--color-moved-ws", "--find-object",
		"--max-depth", "--ignore-matching-lines":
		return true
	default:
		return false
	}
}

func isGitDiffEqualsNonPathValueFlag(name string) bool {
	if isGitDiffMandatoryNonPathValueFlag(name) {
		return true
	}
	switch name {
	case "--abbrev", "--unified", "--color", "--word-diff", "--submodule", "--ignore-submodules":
		return true
	default:
		return false
	}
}

// isGitNonPathEqualsValueFlag reports whether `--<name>=<value>` for subcommand
// takes a non-path value (format string, commit-message grep pattern, author,
// timestamp, count, or diff option) so colons or single-letter prefixes such as
// `--format=X:%s` or `--pretty=format:%h:%s` are not misclassified as Windows
// drive prefixes or NTFS alternate data streams.
func isGitNonPathEqualsValueFlag(subcommand, name string) bool {
	switch subcommand {
	case "log", "show", "rev-list":
		switch name {
		case "--format", "--pretty", "--tformat",
			"--grep", "--grep-reflog", "--author", "--committer",
			"--since", "--until", "--after", "--before", "--since-as-filter",
			"--max-age", "--min-age",
			"--date", "--encoding", "--max-count", "--skip",
			"--min-parents", "--max-parents",
			"--decorate-refs", "--decorate-refs-exclude", "--decorate",
			"--branches", "--tags", "--remotes", "--glob", "--exclude",
			"--exclude-hidden", "--diff-merges":
			return true
		}
		return isGitDiffEqualsNonPathValueFlag(name)
	case "shortlog":
		switch name {
		case "--format", "--grep", "--grep-reflog", "--author",
			"--since", "--until", "--after", "--before", "--since-as-filter",
			"--max-age", "--min-age",
			"--date", "--encoding", "--max-count", "--skip",
			"--group", "--branches", "--tags", "--remotes", "--glob", "--exclude":
			return true
		}
		return isGitDiffEqualsNonPathValueFlag(name)
	case "diff":
		return isGitDiffEqualsNonPathValueFlag(name)
	case "blame":
		switch name {
		case "--since", "--until", "--after", "--before", "--since-as-filter",
			"--date", "--encoding", "--abbrev", "--ignore-rev",
			"--diff-algorithm", "--reverse":
			return true
		}
		return false
	case "rev-parse":
		switch name {
		case "--abbrev-ref", "--short", "--branches", "--tags", "--remotes",
			"--glob", "--exclude", "--exclude-hidden", "--disambiguate",
			"--since", "--after", "--until", "--before", "--path-format":
			return true
		}
		return false
	case "branch":
		switch name {
		case "--format", "--sort", "--abbrev", "--color", "--column":
			return true
		}
		return false
	case "tag":
		switch name {
		case "--format", "--sort", "--color", "--column":
			return true
		}
		return false
	case "ls-tree":
		return name == "--format" || name == "--abbrev"
	case "describe":
		switch name {
		case "--match", "--exclude", "--abbrev", "--candidates":
			return true
		}
		return false
	case "status":
		switch name {
		case "--porcelain", "--untracked-files", "--ignored",
			"--ignore-submodules", "--column", "--find-renames":
			return true
		}
		return false
	default:
		return false
	}
}

// isGitSeparateNonPathValueFlag reports whether flag unconditionally requires a
// separate following non-path value token for subcommand (and rejects a
// flag-like token including "--"). Optional-argument flags (such as --pretty on
// log/show, --abbrev-ref/--short/--branches/--tags/--remotes on rev-parse,
// --merged/--contains on branch/tag, -M/-C/--abbrev on blame, or boolean
// shortlog -n / --committer) MUST NEVER be listed here because git would parse
// the following token as a revision or pathspec.
func isGitSeparateNonPathValueFlag(subcommand, flag string) bool {
	switch subcommand {
	case "log", "show":
		switch flag {
		case "-n", "-S", "-G", "-I", "-l",
			"--max-count", "--skip", "--grep", "--grep-reflog",
			"--author", "--committer",
			"--since", "--until", "--after", "--before", "--since-as-filter",
			"--max-age", "--min-age",
			"--date", "--encoding",
			"--glob", "--exclude", "--exclude-hidden", "--diff-merges":
			return true
		}
		return isGitDiffMandatoryNonPathValueFlag(flag)
	case "diff":
		switch flag {
		case "-S", "-G", "-I", "-l":
			return true
		}
		return isGitDiffMandatoryNonPathValueFlag(flag)
	case "rev-list":
		switch flag {
		case "-n", "-S", "-G", "-I", "-l",
			"--max-count", "--skip", "--grep", "--grep-reflog",
			"--author", "--committer",
			"--since", "--until", "--after", "--before", "--since-as-filter",
			"--max-age", "--min-age",
			"--date", "--encoding",
			"--glob", "--exclude", "--exclude-hidden", "--diff-merges":
			return true
		}
		return isGitDiffMandatoryNonPathValueFlag(flag)
	case "shortlog":
		switch flag {
		case "--max-count", "--skip", "--grep", "--grep-reflog", "--author",
			"--since", "--until", "--after", "--before", "--since-as-filter",
			"--max-age", "--min-age",
			"--date", "--encoding", "--group":
			return true
		}
		return false
	case "blame":
		switch flag {
		case "-L", "--since", "--until", "--after", "--before", "--since-as-filter",
			"--date", "--encoding", "--ignore-rev", "--diff-algorithm", "--reverse":
			return true
		}
		return false
	case "branch":
		return flag == "--format" || flag == "--sort" || flag == "--points-at"
	case "tag":
		return flag == "--format" || flag == "--sort"
	case "ls-tree":
		return flag == "--format"
	case "describe":
		return flag == "--match" || flag == "--exclude" || flag == "--candidates"
	default:
		return false
	}
}

// extractGitLineRangeShortArg parses git log/show short-option tokens
// containing -L (standalone "-L", sticky "-L1,5:README.md", or bundled
// "-qL" / "-qL1,5:README.md") while stopping before value-taking short flags
// whose operand consumes the remainder of the token.
func extractGitLineRangeShortArg(arg string) (spec string, expectNext bool, ok bool) {
	if len(arg) < 2 || arg[0] != '-' || arg[1] == '-' {
		return "", false, false
	}
	for i := 1; i < len(arg); i++ {
		ch := arg[i]
		if ch == 'L' {
			if i == len(arg)-1 {
				return "", true, true
			}
			return arg[i+1:], false, true
		}
		if strings.IndexByte("SGIUBCMlnX", ch) >= 0 {
			return "", false, false
		}
	}
	return "", false, false
}

// extractGitLineRangeFile parses a git log/show -L spec of the form
// `[ ^ ]<start>[,<end>]:<file>` or `[ ^ ]:<funcname>:<file>` and returns the
// trailing `<file>` component. Regex bounds `/pattern/` (supporting escaped
// `\/` and `\\`) and escaped colons `\:` inside `:<funcname>:` are skipped
// before splitting on the file delimiter so colons in patterns do not corrupt
// file extraction, while malformed specs fail closed.
func extractGitLineRangeFile(spec string) (string, error) {
	if spec == "" || strings.ContainsRune(spec, '\x00') {
		return "", fmt.Errorf("git -L spec %q is invalid", spec)
	}
	// Form 2: `:<funcname>:<file>` or `^:<funcname>:<file>`.
	if strings.HasPrefix(spec, ":") || strings.HasPrefix(spec, "^:") {
		i := 1
		if spec[0] == '^' {
			i = 2
		}
		start := i
		for i < len(spec) {
			if spec[i] == '\\' {
				if i+1 >= len(spec) {
					return "", fmt.Errorf("git -L spec %q is invalid", spec)
				}
				i += 2
				continue
			}
			if spec[i] == ':' {
				break
			}
			i++
		}
		if i == start || i >= len(spec) || spec[i] != ':' || i+1 >= len(spec) {
			return "", fmt.Errorf("git -L spec %q is invalid", spec)
		}
		return spec[i+1:], nil
	}

	// Form 1: `[ ^ ]<start>[,<end>]:<file>` (with optional empty start or end).
	s := spec
	if strings.HasPrefix(s, "^/") {
		s = s[1:]
	}
	i := 0
	hasStart := false
	switch {
	case i < len(s) && s[i] == '/':
		next, ok := scanGitLineRangeRegex(s, i)
		if !ok {
			return "", fmt.Errorf("git -L spec %q is invalid", spec)
		}
		i = next
		hasStart = true
	case i < len(s) && s[i] == ',':
		// Empty start is allowed only when followed by a non-empty end.
	default:
		next, ok := scanGitLineRangeNumber(s, i, false)
		if !ok {
			return "", fmt.Errorf("git -L spec %q is invalid", spec)
		}
		i = next
		hasStart = true
	}

	if i < len(s) && s[i] == ',' {
		i++
		switch {
		case i < len(s) && s[i] == ':':
			if !hasStart {
				return "", fmt.Errorf("git -L spec %q is invalid", spec)
			}
		case i < len(s) && s[i] == '/':
			next, ok := scanGitLineRangeRegex(s, i)
			if !ok {
				return "", fmt.Errorf("git -L spec %q is invalid", spec)
			}
			i = next
		default:
			next, ok := scanGitLineRangeNumber(s, i, true)
			if !ok {
				return "", fmt.Errorf("git -L spec %q is invalid", spec)
			}
			i = next
		}
	}

	if i >= len(s) || s[i] != ':' || i+1 >= len(s) {
		return "", fmt.Errorf("git -L spec %q is invalid", spec)
	}
	return s[i+1:], nil
}

func scanGitLineRangeRegex(s string, start int) (int, bool) {
	if start >= len(s) || s[start] != '/' {
		return 0, false
	}
	i := start + 1
	for i < len(s) {
		if s[i] == '\\' {
			if i+1 >= len(s) {
				return 0, false
			}
			i += 2
			continue
		}
		if s[i] == '/' {
			if i == start+1 {
				return 0, false
			}
			return i + 1, true
		}
		i++
	}
	return 0, false
}

func scanGitLineRangeNumber(s string, start int, allowMinus bool) (int, bool) {
	i := start
	if i < len(s) && (s[i] == '+' || (allowMinus && s[i] == '-')) {
		i++
	}
	digitStart := i
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	if i == digitStart {
		return 0, false
	}
	return i, true
}

// splitGitShowObjectSpec splits a `git show` explicit `<object>` operand of the
// form `<rev>:<path>` or `:<stage>:<path>` (stages 0-3) into its target path
// after validating `<rev>` / `<stage>` safely against flag injection, drive
// prefixes, traversal, and protected segments.
func splitGitShowObjectSpec(arg string) (string, bool) {
	if arg == "" || strings.ContainsRune(arg, '\x00') || arg != strings.TrimSpace(arg) {
		return "", false
	}
	if strings.HasPrefix(arg, ":") {
		stage, pathPart, ok := strings.Cut(arg[1:], ":")
		if !ok || len(stage) != 1 || stage[0] < '0' || stage[0] > '3' || pathPart == "" {
			return "", false
		}
		return pathPart, true
	}
	rev, pathPart, ok := strings.Cut(arg, ":")
	if !ok || rev == "" || pathPart == "" {
		return "", false
	}
	if !isSafeGitShowRev(rev) {
		return "", false
	}
	return pathPart, true
}

func isSafeGitShowRev(rev string) bool {
	if rev == "" || strings.HasPrefix(rev, "-") || strings.HasPrefix(rev, "/") ||
		strings.HasPrefix(rev, `\`) || strings.HasPrefix(rev, "~") || strings.HasPrefix(rev, ".") {
		return false
	}
	// Reject single ASCII letters so Windows drive prefixes (C:..., D:...)
	// can never be treated as a git revision name.
	if len(rev) == 1 && ((rev[0] >= 'a' && rev[0] <= 'z') || (rev[0] >= 'A' && rev[0] <= 'Z')) {
		return false
	}
	if strings.HasSuffix(rev, "/") || strings.HasSuffix(rev, ".") ||
		strings.Contains(rev, "..") || strings.Contains(rev, "//") {
		return false
	}
	for i := 0; i < len(rev); i++ {
		c := rev[i]
		switch {
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'):
		case c == '.' || c == '_' || c == '/' || c == '-' || c == '+' || c == '~' || c == '^' || c == '@':
		default:
			return false
		}
	}
	if hasProtectedDotEnvSegment(rev) {
		return false
	}
	for _, seg := range strings.Split(rev, "/") {
		if permission.IsProtectedWorkspaceSegment(seg) {
			return false
		}
	}
	return true
}

func confineGitShowObjectSpec(arg, resolvedRoot, effectiveDir string) error {
	pathPart, ok := splitGitShowObjectSpec(arg)
	if !ok {
		return fmt.Errorf("git object spec %q is invalid", arg)
	}
	if _, err := ConfinePath(resolvedRoot, pathPart); err != nil {
		return fmt.Errorf("git object path %q rejected: %w", arg, err)
	}
	if effectiveDir != resolvedRoot {
		if _, err := confineRelativeToEffectiveDir(resolvedRoot, effectiveDir, pathPart); err != nil {
			return fmt.Errorf("git object path %q rejected: %w", arg, err)
		}
	}
	return nil
}

func isGitRevisionRangeSubcommand(subcommand string) bool {
	switch subcommand {
	case "log", "diff", "rev-list", "shortlog", "show", "blame", "rev-parse":
		return true
	default:
		return false
	}
}

type gitNextArgKind uint8

const (
	gitNextArgNone gitNextArgKind = iota
	gitNextArgPath
	// gitNextArgAllowDoubleDashPath covers rev-parse separate path flags
	// (`--prefix`, `--git-path`) whose real git parser unconditionally consumes
	// argv[i+1] even when literal "--", while still rejecting other "-*" tokens
	// and confining the value through ConfinePath.
	gitNextArgAllowDoubleDashPath
	gitNextArgLineRange
	gitNextArgExcludePattern
	gitNextArgNonPathValue
	// gitNextArgAllowDoubleDashValue covers git separate value flags whose real
	// parser unconditionally consumes argv[i+1] even when literal "--"
	// (`rev-parse --default`, `log`/`show` `--decorate-refs`,
	// `--decorate-refs-exclude`), while still rejecting other "-*" flag tokens.
	gitNextArgAllowDoubleDashValue
)

type gitFlagAction struct {
	nextKind      gitNextArgKind
	inlineExclude string
	hasExclude    bool
	inlineRange   string
	hasRange      bool
}

func isGitSeparateAllowDoubleDashPathFlag(subcommand, flag string) bool {
	return subcommand == "rev-parse" && (flag == "--prefix" || flag == "--git-path")
}

func isGitSeparatePathValueFlag(subcommand, flag string) bool {
	switch subcommand {
	case "diff", "log", "show", "rev-list":
		return flag == "--skip-to" || flag == "--rotate-to"
	default:
		return false
	}
}

func isGitSeparateAllowDoubleDashValueFlag(subcommand, flag string) bool {
	switch subcommand {
	case "rev-parse":
		return flag == "--default"
	case "log", "show":
		return flag == "--decorate-refs" || flag == "--decorate-refs-exclude"
	default:
		return false
	}
}

// classifyGitSeparateValueFlag is the single authoritative classifier shared by
// findGitDoubleDashIndex and validatePrecheckGit so both scans agree on every
// flag that consumes a separate following token before `--`.
func classifyGitSeparateValueFlag(subcommand, arg string) gitFlagAction {
	if _, _, hasEq := strings.Cut(arg, "="); hasEq {
		return gitFlagAction{}
	}
	if subcommand == "ls-files" {
		if arg == "--exclude" {
			return gitFlagAction{nextKind: gitNextArgExcludePattern}
		}
		if pattern, expectNext, ok := extractGitLSFilesExcludeShortArg(arg); ok {
			if expectNext {
				return gitFlagAction{nextKind: gitNextArgExcludePattern}
			}
			return gitFlagAction{inlineExclude: pattern, hasExclude: true}
		}
	}
	if isGitSeparateAllowDoubleDashPathFlag(subcommand, arg) {
		return gitFlagAction{nextKind: gitNextArgAllowDoubleDashPath}
	}
	if isGitSeparatePathValueFlag(subcommand, arg) {
		return gitFlagAction{nextKind: gitNextArgPath}
	}
	if subcommand == "log" || subcommand == "show" {
		if spec, expectNext, ok := extractGitLineRangeShortArg(arg); ok {
			if expectNext {
				return gitFlagAction{nextKind: gitNextArgLineRange}
			}
			return gitFlagAction{inlineRange: spec, hasRange: true}
		}
	}
	if isGitSeparateAllowDoubleDashValueFlag(subcommand, arg) {
		return gitFlagAction{nextKind: gitNextArgAllowDoubleDashValue}
	}
	if isGitSeparateNonPathValueFlag(subcommand, arg) {
		return gitFlagAction{nextKind: gitNextArgNonPathValue}
	}
	return gitFlagAction{}
}

func validateGitNextValueToken(kind gitNextArgKind, arg string) error {
	switch kind {
	case gitNextArgPath, gitNextArgNonPathValue:
		if arg == "" || strings.HasPrefix(arg, "-") {
			return fmt.Errorf("git flag requires a non-flag argument, got %q", arg)
		}
	case gitNextArgAllowDoubleDashPath, gitNextArgAllowDoubleDashValue:
		if arg == "" || (strings.HasPrefix(arg, "-") && arg != "--") {
			return fmt.Errorf("git flag requires a non-flag argument, got %q", arg)
		}
	}
	return nil
}

func findGitDoubleDashIndex(subcommand string, subArgs []string) int {
	pending := gitNextArgNone
	for i, arg := range subArgs {
		if pending != gitNextArgNone {
			kind := pending
			pending = gitNextArgNone
			if err := validateGitNextValueToken(kind, arg); err != nil {
				return -1
			}
			continue
		}
		if arg == "--" {
			return i
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		pending = classifyGitSeparateValueFlag(subcommand, arg).nextKind
	}
	return -1
}

// isUnambiguousGitOmittedHeadRange reports whether arg is a single-segment git
// revision range with an omitted HEAD right-hand side (`<rev>..` or `<rev>...`)
// containing no path separators, colons, whitespace, or protected/device names.
// Callers must only invoke this strictly before an explicit `--` separator in a
// revision-range git subcommand, never after `--` and never for path arguments.
func isUnambiguousGitOmittedHeadRange(arg string) (string, bool) {
	if arg == "" || strings.ContainsRune(arg, '\x00') || arg != strings.TrimSpace(arg) {
		return "", false
	}
	if strings.ContainsAny(arg, " \t\r\n/\\:") {
		return "", false
	}
	var lhs string
	switch {
	case strings.HasSuffix(arg, "..."):
		lhs = strings.TrimSuffix(arg, "...")
	case strings.HasSuffix(arg, ".."):
		lhs = strings.TrimSuffix(arg, "..")
	default:
		return "", false
	}
	if lhs == "" || strings.HasPrefix(lhs, "-") || strings.HasPrefix(lhs, ".") ||
		strings.HasPrefix(lhs, "~") || strings.HasPrefix(lhs, "^") ||
		strings.HasSuffix(lhs, ".") || strings.Contains(lhs, "..") {
		return "", false
	}
	for i := 0; i < len(lhs); i++ {
		c := lhs[i]
		switch {
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'):
		case c == '.' || c == '_' || c == '-' || c == '+' || c == '~' || c == '^' || c == '@':
		default:
			return "", false
		}
	}
	if hasProtectedDotEnvSegment(lhs) || permission.IsProtectedWorkspaceSegment(lhs) || isWindowsReservedDeviceName(lhs) {
		return "", false
	}
	return lhs, true
}
