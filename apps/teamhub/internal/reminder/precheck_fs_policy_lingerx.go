package reminder

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

var jqBlockedPrecheckTokens = map[string]struct{}{
	"$ENV":            {},
	"env":             {},
	"input_filename":  {},
	"debug":           {},
	"import":          {},
	"include":         {},
	"module":          {},
	"modulemeta":      {},
	"get_jq_origin":   {},
	"get_prog_origin": {},
	"get_search_list": {},
}

var protectedPrecheckSegments = map[string]bool{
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

var protectedPrecheckRootDirs = map[string]bool{
	"agent": true,
}

func isProtectedPrecheckSegment(segment string) bool {
	lower := strings.ToLower(strings.TrimSpace(segment))
	if lower == "" || lower == "." || lower == ".." {
		return false
	}
	if idx := strings.IndexByte(lower, ':'); idx >= 0 {
		lower = lower[:idx]
		if lower == "" || lower == "." || lower == ".." {
			return false
		}
	}
	if protectedPrecheckSegments[lower] || strings.HasPrefix(lower, ".env.") {
		return true
	}
	trimmed := strings.TrimRight(lower, " .")
	if trimmed != "" && trimmed != lower {
		if protectedPrecheckSegments[trimmed] || strings.HasPrefix(trimmed, ".env.") {
			return true
		}
	}
	return false
}

func isProtectedPrecheckPath(relPath string) bool {
	trimmed := strings.TrimSpace(relPath)
	if trimmed == "" {
		return false
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return true
	}
	slashed := strings.ReplaceAll(trimmed, `\`, "/")
	if hasProtectedPrecheckSegment(slashed, false) {
		return true
	}
	cleaned := strings.TrimLeft(path.Clean(slashed), "/")
	if cleaned == "" || cleaned == "." {
		return false
	}
	return hasProtectedPrecheckSegment(cleaned, true)
}

func hasProtectedPrecheckSegment(slashed string, checkRootDir bool) bool {
	firstMeaningful := true
	for _, segment := range strings.Split(slashed, "/") {
		if segment == "" || segment == "." {
			continue
		}
		if isProtectedPrecheckSegment(segment) {
			return true
		}
		if checkRootDir && firstMeaningful {
			lower := strings.TrimRight(strings.ToLower(strings.TrimSpace(segment)), " .")
			if protectedPrecheckRootDirs[lower] {
				return true
			}
		}
		firstMeaningful = false
	}
	return false
}

func isSafeRelativePrecheckPath(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "-" || isUnsafeGitPathOperand(trimmed) {
		return false
	}
	return !isProtectedPrecheckPath(trimmed)
}

func validateReadOnlyJQArgs(args []string) bool {
	_, files, nullInput, ok := parseReadOnlyJQArgs(args)
	if !ok {
		return false
	}
	if len(files) == 0 && !nullInput {
		return false
	}
	for _, file := range files {
		if !isSafeRelativePrecheckPath(file) {
			return false
		}
	}
	return true
}

func parseReadOnlyJQArgs(args []string) (filter string, files []string, nullInput, ok bool) {
	afterDoubleDash := false
	var positionals []string

	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			switch arg {
			case "--exit-status", "--raw-output", "--compact-output", "--sort-keys", "--monochrome-output", "--slurp":
				continue
			case "--null-input":
				nullInput = true
				continue
			case "--arg", "--argjson":
				if i+1 >= len(args) || i+2 >= len(args) {
					return "", nil, false, false
				}
				if !isValidPrecheckJQArgName(args[i+1]) {
					return "", nil, false, false
				}
				i += 2
				continue
			default:
				return "", nil, false, false
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'e', 'r', 'c', 'S', 'M', 's':
				case 'n':
					nullInput = true
				default:
					return "", nil, false, false
				}
			}
			continue
		}
		positionals = append(positionals, arg)
	}
	if len(positionals) == 0 {
		return "", nil, false, false
	}
	filter = positionals[0]
	if err := validatePrecheckJQFilter(filter); err != nil {
		return "", nil, false, false
	}
	return filter, positionals[1:], nullInput, true
}

// validatePrecheckJQFilter lexically scans a jq filter expression, tracking
// string literals, nested \(...) string interpolations, and # line comments so
// module directives, file-loading metadata calls, and environment accessors
// cannot be smuggled while preserving legitimate string literals and .field
// accesses.
func validatePrecheckJQFilter(filter string) error {
	if strings.TrimSpace(filter) == "" {
		return errors.New("jq filter expression is empty")
	}
	if strings.ContainsRune(filter, '\x00') {
		return errors.New("jq filter contains null byte")
	}

	inString := false
	var interpStack []int

	for i := 0; i < len(filter); {
		if inString {
			ch := filter[i]
			if ch == '\\' {
				if i+1 >= len(filter) {
					return errors.New("unterminated escape sequence in jq string literal")
				}
				if filter[i+1] == '(' {
					inString = false
					interpStack = append(interpStack, 1)
				}
				i += 2
				continue
			}
			if ch == '"' {
				inString = false
			}
			i++
			continue
		}

		ch := filter[i]
		switch {
		case ch == '#':
			next, err := skipPrecheckJQComment(filter, i)
			if err != nil {
				return err
			}
			i = next
		case ch == '"':
			inString = true
			i++
		case ch == '\\':
			return errors.New("unexpected backslash outside jq string literal")
		case ch == '(':
			if len(interpStack) > 0 {
				interpStack[len(interpStack)-1]++
			}
			i++
		case ch == ')':
			if len(interpStack) > 0 {
				top := len(interpStack) - 1
				interpStack[top]--
				if interpStack[top] == 0 {
					interpStack = interpStack[:top]
					inString = true
				}
			}
			i++
		case ch == '$':
			i++
			for i < len(filter) {
				if filter[i] == ' ' || filter[i] == '\t' || filter[i] == '\n' || filter[i] == '\r' {
					i++
					continue
				}
				if filter[i] == '#' {
					next, err := skipPrecheckJQComment(filter, i)
					if err != nil {
						return err
					}
					i = next
					continue
				}
				break
			}
			if i < len(filter) && isPrecheckJQIdentStart(filter[i]) {
				start := i
				i++
				for i < len(filter) && isPrecheckJQIdentContinue(filter[i]) {
					i++
				}
				if filter[start:i] == "ENV" {
					return errors.New(`jq filter token "$ENV" is forbidden in read-only precheck`)
				}
			}
		case isPrecheckJQIdentStart(ch):
			start := i
			i++
			for i < len(filter) && isPrecheckJQIdentContinue(filter[i]) {
				i++
			}
			tok := filter[start:i]
			isFieldAccess := start > 0 && filter[start-1] == '.' && !(start >= 2 && filter[start-2] == '.')
			if !isFieldAccess {
				if _, blocked := jqBlockedPrecheckTokens[tok]; blocked {
					return fmt.Errorf("jq filter token %q is forbidden in read-only precheck", tok)
				}
			}
		default:
			i++
		}
	}

	if inString || len(interpStack) > 0 {
		return errors.New("unterminated jq string literal or interpolation")
	}
	return nil
}

func isValidPrecheckJQArgName(name string) bool {
	if name == "" || name == "ENV" || !isPrecheckJQIdentStart(name[0]) {
		return false
	}
	for i := 1; i < len(name); i++ {
		if !isPrecheckJQIdentContinue(name[i]) {
			return false
		}
	}
	return true
}

func skipPrecheckJQComment(filter string, start int) (int, error) {
	i := start
	for i < len(filter) && filter[i] != '\n' && filter[i] != '\r' {
		if filter[i] == '\\' && i+1 < len(filter) && (filter[i+1] == '\n' || filter[i+1] == '\r') {
			return 0, errors.New("jq comment line continuation is forbidden in read-only precheck")
		}
		i++
	}
	return i, nil
}

func isPrecheckJQIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

func isPrecheckJQIdentContinue(b byte) bool {
	return isPrecheckJQIdentStart(b) || (b >= '0' && b <= '9')
}

func validateReadOnlyLSArgs(args []string) bool {
	paths, ok := parseReadOnlyLSArgs(args)
	if !ok {
		return false
	}
	for _, p := range paths {
		if !isSafeRelativePrecheckPath(p) {
			return false
		}
	}
	return true
}

func parseReadOnlyLSArgs(args []string) ([]string, bool) {
	afterDoubleDash := false
	var paths []string
	for _, arg := range args {
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			switch arg {
			case "--all", "--almost-all", "--directory", "--reverse", "--human-readable", "--classify", "--color=never":
				continue
			default:
				return nil, false
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'a', 'A', 'l', '1', 'h', 't', 'r', 'S', 'd', 'F', 'R':
				default:
					return nil, false
				}
			}
			continue
		}
		paths = append(paths, arg)
	}
	return paths, true
}

func validateReadOnlyStatArgs(args []string) bool {
	paths, ok := parseReadOnlyStatArgs(args)
	if !ok || len(paths) == 0 {
		return false
	}
	for _, p := range paths {
		if !isSafeRelativePrecheckPath(p) {
			return false
		}
	}
	return true
}

func parseReadOnlyStatArgs(args []string) ([]string, bool) {
	afterDoubleDash := false
	var paths []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			name, _, hasEq := strings.Cut(arg, "=")
			switch name {
			case "--terse", "--dereference":
				continue
			case "--format", "--printf":
				if !hasEq {
					if i+1 >= len(args) {
						return nil, false
					}
					i++
				}
				continue
			default:
				return nil, false
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			switch arg {
			case "-L", "-x", "-s", "-t":
				continue
			case "-f", "-c":
				if i+1 >= len(args) {
					return nil, false
				}
				i++
				continue
			default:
				return nil, false
			}
		}
		paths = append(paths, arg)
	}
	return paths, true
}

func validateReadOnlyTestArgs(args []string) bool {
	paths, ok := parseReadOnlyTestArgs(args)
	if !ok {
		return false
	}
	for _, p := range paths {
		if !isSafeRelativePrecheckPath(p) {
			return false
		}
	}
	return true
}

func parseReadOnlyTestArgs(args []string) ([]string, bool) {
	if len(args) == 0 {
		return nil, false
	}
	if args[0] == "!" {
		args = args[1:]
		if len(args) == 0 {
			return nil, false
		}
	}
	switch len(args) {
	case 1:
		if strings.HasPrefix(args[0], "-") {
			return nil, false
		}
		return nil, true
	case 2:
		op, operand := args[0], args[1]
		switch op {
		case "-e", "-f", "-d", "-s", "-r", "-w", "-x", "-L", "-h":
			return []string{operand}, true
		case "-n", "-z":
			return nil, true
		default:
			return nil, false
		}
	case 3:
		left, op, right := args[0], args[1], args[2]
		switch op {
		case "=", "==", "!=":
			return nil, true
		case "-eq", "-ne", "-lt", "-le", "-gt", "-ge":
			if _, err := strconv.ParseInt(left, 10, 64); err != nil {
				return nil, false
			}
			if _, err := strconv.ParseInt(right, 10, 64); err != nil {
				return nil, false
			}
			return nil, true
		case "-nt", "-ot":
			return []string{left, right}, true
		default:
			return nil, false
		}
	default:
		return nil, false
	}
}

// validateServerFallbackClauses enforces filesystem confinement before running
// validated precheck clauses on the TeamHub server. When confinedWorkDir is
// empty, jq file operands, ls, stat, and file-probing test/[ expressions fail
// closed so ServerFallback cannot read or probe host server files.
func validateServerFallbackClauses(clauses []precheckClause, confinedWorkDir string) (string, error) {
	trimmedRoot := strings.TrimSpace(confinedWorkDir)
	var resolvedRoot string
	if trimmedRoot != "" {
		var err error
		resolvedRoot, err = resolveConfinedPrecheckRoot(trimmedRoot)
		if err != nil {
			return "", err
		}
	}

	confineAll := func(program string, paths []string) error {
		if resolvedRoot == "" {
			return fmt.Errorf("%s filesystem access is forbidden without a confined workspace directory", program)
		}
		for _, p := range paths {
			if _, err := confineServerPrecheckPath(resolvedRoot, p); err != nil {
				return fmt.Errorf("%s path %q rejected: %w", program, p, err)
			}
		}
		return nil
	}

	for _, clause := range clauses {
		switch clause.program {
		case "jq":
			_, files, nullInput, ok := parseReadOnlyJQArgs(clause.args)
			if !ok {
				return "", errors.New("jq arguments rejected by read-only policy")
			}
			if len(files) > 0 {
				if err := confineAll("jq", files); err != nil {
					return "", err
				}
			} else if !nullInput {
				return "", errors.New("jq requires -n when no confined file operand is provided")
			}
		case "ls":
			paths, ok := parseReadOnlyLSArgs(clause.args)
			if !ok {
				return "", errors.New("ls arguments rejected by read-only policy")
			}
			if resolvedRoot == "" {
				return "", errors.New("ls is forbidden without a confined workspace directory")
			}
			if err := confineAll("ls", paths); err != nil {
				return "", err
			}
		case "stat":
			paths, ok := parseReadOnlyStatArgs(clause.args)
			if !ok || len(paths) == 0 {
				return "", errors.New("stat arguments rejected by read-only policy")
			}
			if err := confineAll("stat", paths); err != nil {
				return "", err
			}
		case "test":
			paths, ok := parseReadOnlyTestArgs(clause.args)
			if !ok {
				return "", errors.New("test arguments rejected by read-only policy")
			}
			if len(paths) > 0 {
				if err := confineAll("test", paths); err != nil {
					return "", err
				}
			}
		case "[":
			if len(clause.args) == 0 || clause.args[len(clause.args)-1] != "]" {
				return "", errors.New("unclosed [ expression")
			}
			paths, ok := parseReadOnlyTestArgs(clause.args[:len(clause.args)-1])
			if !ok {
				return "", errors.New("[ arguments rejected by read-only policy")
			}
			if len(paths) > 0 {
				if err := confineAll("[", paths); err != nil {
					return "", err
				}
			}
		}
	}
	return resolvedRoot, nil
}

func resolveConfinedPrecheckRoot(root string) (string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("resolve confined precheck root: %w", err)
	}
	info, err := os.Stat(absRoot)
	if err != nil || !info.IsDir() {
		return "", errors.New("confined precheck root directory is unavailable")
	}
	resolved, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("resolve confined precheck root symlinks: %w", err)
	}
	return filepath.Clean(resolved), nil
}

func confineServerPrecheckPath(resolvedRoot, rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || trimmed == "-" {
		return "", errors.New("invalid path")
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return "", errors.New("null byte in path")
	}
	if strings.HasPrefix(trimmed, "~") || isUnsafeGitPathOperand(trimmed) {
		return "", errors.New("path escapes confined workspace")
	}
	if isProtectedPrecheckPath(trimmed) {
		return "", errors.New("access to protected workspace path is forbidden")
	}

	candidate := filepath.Clean(filepath.Join(resolvedRoot, trimmed))
	rel, err := filepath.Rel(resolvedRoot, candidate)
	if err != nil || !isWithinPrecheckRel(rel) {
		return "", errors.New("path escapes confined workspace")
	}
	if rel != "." && isProtectedPrecheckPath(rel) {
		return "", errors.New("access to protected workspace path is forbidden")
	}

	realPath, err := evalPrecheckSymlinksWithMissingTail(candidate)
	if err != nil {
		return "", errors.New("path cannot be resolved safely inside confined workspace")
	}
	realRel, err := filepath.Rel(resolvedRoot, realPath)
	if err != nil || !isWithinPrecheckRel(realRel) {
		return "", errors.New("symlink target escapes confined workspace")
	}
	if realRel != "." && isProtectedPrecheckPath(realRel) {
		return "", errors.New("symlink target points to a protected workspace path")
	}
	return realPath, nil
}

func isWithinPrecheckRel(rel string) bool {
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return !slices.Contains(strings.Split(filepath.ToSlash(rel), "/"), "..")
}

func evalPrecheckSymlinksWithMissingTail(target string) (string, error) {
	cleaned := filepath.Clean(target)
	var missing []string
	cur := cleaned
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			parts := make([]string, 0, len(missing)+1)
			parts = append(parts, resolved)
			for i := len(missing) - 1; i >= 0; i-- {
				parts = append(parts, missing[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		if info, lerr := os.Lstat(cur); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("dangling symlink cannot be resolved safely")
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}
}

// hasUnsafeRawPrecheckProgramInvocation prevents rejected read-only precheck
// programs (git, jq, ls, stat, test, [) from falling through to the legacy
// shell runner after policy parsing fails.
func hasUnsafeRawPrecheckProgramInvocation(command string) bool {
	if hasUnsafeRawGitInvocation(command) {
		return true
	}
	return hasUnsafeRawProgramInSegments(command, 0)
}

func hasUnsafeRawProgramInSegments(command string, depth int) bool {
	if depth > 2 {
		return true
	}
	segments := splitRawShellSegments(command)
	for _, seg := range segments {
		tokens := tokenizeRawShellWords(seg)
		if inspectRawCommandTokens(tokens, depth) {
			return true
		}
	}
	return false
}

func splitRawShellSegments(command string) []string {
	var segments []string
	start := 0
	for i := 0; i < len(command); i++ {
		switch command[i] {
		case ';', '&', '|', '(', ')', '{', '}', '`', '\n', '\r':
			if i > start {
				segments = append(segments, command[start:i])
			}
			start = i + 1
		}
	}
	if start < len(command) {
		segments = append(segments, command[start:])
	}
	return segments
}

func tokenizeRawShellWords(segment string) []string {
	var words []string
	i := 0
	for i < len(segment) {
		for i < len(segment) && (segment[i] == ' ' || segment[i] == '\t') {
			i++
		}
		if i >= len(segment) {
			break
		}
		var b strings.Builder
		var quote byte
		for i < len(segment) {
			ch := segment[i]
			if quote == 0 && (ch == ' ' || ch == '\t') {
				break
			}
			if quote != 0 {
				if ch == quote {
					quote = 0
				} else if quote == '"' && ch == '\\' && i+1 < len(segment) {
					i++
					b.WriteByte(segment[i])
				} else {
					b.WriteByte(ch)
				}
				i++
				continue
			}
			if ch == '\'' || ch == '"' {
				quote = ch
				i++
				continue
			}
			if ch == '\\' && i+1 < len(segment) {
				i++
				b.WriteByte(segment[i])
				i++
				continue
			}
			b.WriteByte(ch)
			i++
		}
		words = append(words, b.String())
	}
	return words
}

func inspectRawCommandTokens(tokens []string, depth int) bool {
	i := 0
	for i < len(tokens) {
		tok := tokens[i]
		if tok == "" {
			i++
			continue
		}
		if isRawRedirectionToken(tok) {
			if tok == ">" || tok == ">>" || tok == "<" || tok == "2>" || tok == "1>" || tok == "&>" {
				i += 2
			} else {
				i++
			}
			continue
		}
		if isRawEnvAssignment(tok) {
			i++
			continue
		}
		lower := strings.ToLower(rawCommandBase(tok))
		switch lower {
		case "if", "then", "else", "elif", "do", "while", "until", "!":
			i++
			continue
		case "command", "exec", "nohup", "time", "nice", "builtin":
			i++
			for i < len(tokens) && strings.HasPrefix(tokens[i], "-") {
				flag := tokens[i]
				i++
				if flag == "--" {
					break
				}
				if (lower == "exec" && flag == "-a") || (lower == "nice" && flag == "-n") {
					if i < len(tokens) {
						i++
					}
				}
			}
			continue
		case "env":
			i++
			for i < len(tokens) && (strings.HasPrefix(tokens[i], "-") || isRawEnvAssignment(tokens[i])) {
				i++
			}
			continue
		case "git", "jq", "ls", "stat", "test", "[":
			return true
		case "sh", "bash", "dash", "zsh", "ash", "ksh":
			for j := i + 1; j < len(tokens)-1; j++ {
				if isShellInlineCmdFlag(tokens[j]) {
					if hasUnsafeRawProgramInSegments(tokens[j+1], depth+1) {
						return true
					}
				}
			}
			return false
		default:
			return false
		}
	}
	return false
}

func isShellInlineCmdFlag(flag string) bool {
	if !strings.HasPrefix(flag, "-") || strings.HasPrefix(flag, "--") || len(flag) < 2 {
		return false
	}
	return strings.ContainsRune(flag[1:], 'c')
}

func isRawRedirectionToken(tok string) bool {
	return strings.HasPrefix(tok, ">") || strings.HasPrefix(tok, "<") ||
		strings.HasPrefix(tok, "1>") || strings.HasPrefix(tok, "2>") || strings.HasPrefix(tok, "&>")
}

func isRawEnvAssignment(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return false
	}
	name := tok[:eq]
	for idx := 0; idx < len(name); idx++ {
		c := name[idx]
		if idx == 0 {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_') {
				return false
			}
		} else if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func rawCommandBase(tok string) string {
	normalized := strings.ReplaceAll(tok, `\`, "/")
	if idx := strings.LastIndexByte(normalized, '/'); idx >= 0 {
		return normalized[idx+1:]
	}
	return normalized
}
