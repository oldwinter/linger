// Package precheck lexically validates and executes read-only Routine
// precheck commands confined to an authorized WorkspaceGrant without invoking
// an interactive shell.
package precheck

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit"
)

const (
	// MaxCommandBytes matches TeamHub's room_reminders.precheck_command bound.
	MaxCommandBytes = 1000
	// MaxClauses bounds how many chained simple commands one precheck may run.
	MaxClauses = 16
)

// ChainOp describes how a clause connects to the previous clause.
type ChainOp int

// Supported clause chaining operators between sequential precheck commands.
const (
	// ChainNone marks the first clause in a precheck command chain.
	ChainNone ChainOp = iota
	// ChainSeq runs the next clause unconditionally (;).
	ChainSeq
	// ChainAnd runs the next clause only when the previous clause exited 0 (&&).
	ChainAnd
	// ChainOr runs the next clause only when the previous clause exited non-zero (||).
	ChainOr
)

// StderrMode describes the optional trailing stderr redirection on a clause.
type StderrMode int

// Supported trailing stderr redirection modes on a validated precheck clause.
const (
	// StderrDefault captures stderr separately from stdout.
	StderrDefault StderrMode = iota
	// StderrToStdout merges stderr into stdout (2>&1).
	StderrToStdout
	// StderrDiscard drops stderr output (2>/dev/null).
	StderrDiscard
)

// Clause is one validated, shell-free simple command in a precheck chain.
type Clause struct {
	Op      ChainOp
	Program string
	Args    []string
	Stderr  StderrMode
}

// ParseAndValidate lexically parses raw into a chain of simple commands,
// enforces strict shell metacharacter bans, checks the read-only program/flag
// allowlist, and verifies that every file or directory operand stays strictly
// inside grantRoot without touching protected workspace paths.
func ParseAndValidate(raw, grantRoot string) ([]Clause, error) {
	if err := permission.ValidateStrictLexicalText(raw, MaxCommandBytes); err != nil {
		return nil, err
	}
	resolvedRoot, err := resolveGrantRoot(grantRoot)
	if err != nil {
		return nil, err
	}

	clauses, err := tokenizeClauses(raw)
	if err != nil {
		return nil, err
	}
	if len(clauses) == 0 {
		return nil, errors.New("precheck command is empty")
	}
	if len(clauses) > MaxClauses {
		return nil, fmt.Errorf("precheck command exceeds maximum of %d chained commands", MaxClauses)
	}
	for i := range clauses {
		if err := validateClause(&clauses[i], resolvedRoot); err != nil {
			return nil, err
		}
	}
	return clauses, nil
}

type rawToken struct {
	text   string
	quoted bool
}

func tokenizeClauses(raw string) ([]Clause, error) {
	var clauses []Clause
	pendingOp := ChainNone
	var tokens []rawToken

	flushClause := func(nextOp ChainOp) error {
		if len(tokens) == 0 {
			return errors.New("empty command around chain operator")
		}
		clause, err := buildClause(pendingOp, tokens)
		if err != nil {
			return err
		}
		clauses = append(clauses, clause)
		tokens = nil
		pendingOp = nextOp
		return nil
	}

	i := 0
	for i < len(raw) {
		for i < len(raw) && (raw[i] == ' ' || raw[i] == '\t') {
			i++
		}
		if i >= len(raw) {
			break
		}

		// Chain operators.
		switch raw[i] {
		case ';':
			if err := flushClause(ChainSeq); err != nil {
				return nil, err
			}
			i++
			continue
		case '&':
			if i+1 < len(raw) && raw[i+1] == '&' {
				if err := flushClause(ChainAnd); err != nil {
					return nil, err
				}
				i += 2
				continue
			}
			return nil, errors.New("background execution (&) is forbidden")
		case '|':
			if i+1 < len(raw) && raw[i+1] == '|' {
				if err := flushClause(ChainOr); err != nil {
					return nil, err
				}
				i += 2
				continue
			}
			return nil, errors.New("shell pipes (|) are forbidden")
		}

		// Exact trailing stderr redirect tokens: 2>&1 or 2>/dev/null.
		if rest := raw[i:]; strings.HasPrefix(rest, "2>&1") && isTokenDelimiter(rest, len("2>&1")) {
			tokens = append(tokens, rawToken{text: "2>&1", quoted: false})
			i += len("2>&1")
			continue
		}
		if rest := raw[i:]; strings.HasPrefix(rest, "2>/dev/null") && isTokenDelimiter(rest, len("2>/dev/null")) {
			tokens = append(tokens, rawToken{text: "2>/dev/null", quoted: false})
			i += len("2>/dev/null")
			continue
		}

		var word strings.Builder
		hasContent := false
		wasQuoted := false
		for i < len(raw) {
			c := raw[i]
			if c == ' ' || c == '\t' || c == ';' || c == '&' || c == '|' {
				break
			}
			switch {
			case c == '\'':
				closing := strings.IndexByte(raw[i+1:], '\'')
				if closing < 0 {
					return nil, errors.New("unterminated single quote")
				}
				segment := raw[i+1 : i+1+closing]
				if strings.Contains(segment, "$(") || strings.ContainsRune(segment, '`') {
					return nil, errors.New("command substitution is forbidden")
				}
				word.WriteString(segment)
				i += closing + 2
				hasContent = true
				wasQuoted = true
			case c == '"':
				return nil, errors.New("double quotes are forbidden; use single quotes for literal arguments")
			case c == '>' || c == '<':
				return nil, errors.New("shell redirections are forbidden except trailing 2>&1 or 2>/dev/null")
			case c == '$' || c == '`':
				return nil, errors.New("variable expansion and command substitution are forbidden")
			case c == '(' || c == ')' || c == '{' || c == '}':
				return nil, errors.New("subshells and command groups are forbidden")
			case c == '\\' || c == '*' || c == '?' || c == '#':
				return nil, errors.New("shell metacharacters and globs are forbidden")
			case c == '!':
				// Allow standalone `!` or `!=` tokens inside `test`/`[` expressions only.
				if !hasContent && isTokenDelimiter(raw[i:], 1) {
					word.WriteByte(c)
					i++
					hasContent = true
				} else if !hasContent && strings.HasPrefix(raw[i:], "!=") && isTokenDelimiter(raw[i:], 2) {
					word.WriteString("!=")
					i += 2
					hasContent = true
				} else {
					return nil, errors.New("shell history expansion (!) is forbidden")
				}
			case c == '[' || c == ']':
				// Allow standalone `[` or `]` token so POSIX `[ ... ]` can be validated by the test allowlist.
				if !hasContent && isTokenDelimiter(raw[i:], 1) {
					word.WriteByte(c)
					i++
					hasContent = true
				} else {
					return nil, errors.New("bracket globbing is forbidden")
				}
			case c == '~':
				if !hasContent || strings.HasSuffix(word.String(), "=") {
					return nil, errors.New("tilde home expansion is forbidden")
				}
				word.WriteByte(c)
				i++
				hasContent = true
			default:
				if c < 0x20 || c == 0x7f {
					return nil, errors.New("control characters are forbidden")
				}
				word.WriteByte(c)
				i++
				hasContent = true
			}
		}
		if !hasContent {
			return nil, errors.New("empty token in command")
		}
		tokens = append(tokens, rawToken{text: word.String(), quoted: wasQuoted})
	}

	if pendingOp != ChainNone && len(tokens) == 0 {
		return nil, errors.New("trailing chain operator without command")
	}
	if len(tokens) > 0 {
		if err := flushClause(ChainNone); err != nil {
			return nil, err
		}
	}
	return clauses, nil
}

func isTokenDelimiter(s string, offset int) bool {
	if offset >= len(s) {
		return true
	}
	c := s[offset]
	return c == ' ' || c == '\t' || c == ';' || c == '&' || c == '|'
}

func buildClause(op ChainOp, tokens []rawToken) (Clause, error) {
	stderrMode := StderrDefault
	end := len(tokens)
	if end > 0 && !tokens[end-1].quoted {
		switch tokens[end-1].text {
		case "2>&1":
			stderrMode = StderrToStdout
			end--
		case "2>/dev/null":
			stderrMode = StderrDiscard
			end--
		}
	}
	for i := 0; i < end; i++ {
		if !tokens[i].quoted && (tokens[i].text == "2>&1" || tokens[i].text == "2>/dev/null") {
			return Clause{}, errors.New("stderr redirection is only allowed at the end of a command")
		}
	}
	if end == 0 {
		return Clause{}, errors.New("redirection without command")
	}
	program := tokens[0].text
	if strings.Contains(program, "=") {
		return Clause{}, errors.New("inline environment variable assignment is forbidden")
	}
	if strings.ContainsAny(program, "/\\") {
		return Clause{}, errors.New("path-qualified executables are forbidden")
	}
	args := make([]string, 0, end-1)
	for i := 1; i < end; i++ {
		if !tokens[i].quoted && (tokens[i].text == "[" || tokens[i].text == "]") {
			if !(program == "[" && i == end-1 && tokens[i].text == "]") {
				return Clause{}, errors.New("unexpected bracket token")
			}
		}
		if !tokens[i].quoted && (tokens[i].text == "!" || tokens[i].text == "!=") && program != "test" && program != "[" {
			return Clause{}, errors.New("unexpected ! token")
		}
		args = append(args, tokens[i].text)
	}
	return Clause{
		Op:      op,
		Program: program,
		Args:    args,
		Stderr:  stderrMode,
	}, nil
}

func validateClause(clause *Clause, resolvedRoot string) error {
	switch clause.Program {
	case "git":
		return validatePrecheckGit(clause.Args, resolvedRoot)
	case "gh":
		if ok, reason := permission.ValidateReadOnlyGH(clause.Args); !ok {
			return errors.New(reason)
		}
		return nil
	case "teamhub":
		if len(clause.Args) >= 2 && (clause.Args[1] == "suggest" || (len(clause.Args) >= 3 && clause.Args[2] == "suggest")) {
			return errors.New("teamhub suggest is mutating and forbidden in read-only prechecks")
		}
		if ok, reason := permission.ValidateReadOnlyTeamHub(clause.Args); !ok {
			return errors.New(reason)
		}
		return nil
	case "ls":
		return validatePrecheckLS(clause.Args, resolvedRoot)
	case "stat":
		return validatePrecheckStat(clause.Args, resolvedRoot)
	case "test":
		return validatePrecheckTest(clause.Args, resolvedRoot)
	case "[":
		if len(clause.Args) == 0 || clause.Args[len(clause.Args)-1] != "]" {
			return errors.New("unclosed [ expression")
		}
		return validatePrecheckTest(clause.Args[:len(clause.Args)-1], resolvedRoot)
	case "jq":
		return validatePrecheckJQ(clause.Args, resolvedRoot)
	case "true", "false":
		if len(clause.Args) > 0 {
			return fmt.Errorf("%s accepts no arguments", clause.Program)
		}
		return nil
	default:
		return fmt.Errorf("command %q is not in the read-only precheck allowlist", clause.Program)
	}
}

func validatePrecheckGit(args []string, resolvedRoot string) error {
	inv, ok, reason := permission.ValidateReadOnlyGitInWorkspace(args, resolvedRoot)
	if !ok {
		return errors.New(reason)
	}
	// Enforce WorkspaceGrant confinement on global -C repository directories.
	effectiveDir := resolvedRoot
	for _, dir := range inv.GlobalCDirs {
		confinedDir, err := confineRelativeToEffectiveDir(resolvedRoot, effectiveDir, dir)
		if err != nil {
			return fmt.Errorf("git -C path rejected: %w", err)
		}
		effectiveDir = confinedDir
	}

	confineRelative := func(raw string) error {
		if _, err := ConfinePath(resolvedRoot, raw); err != nil {
			return err
		}
		if effectiveDir != resolvedRoot {
			if _, err := confineRelativeToEffectiveDir(resolvedRoot, effectiveDir, raw); err != nil {
				return err
			}
		}
		return nil
	}

	// Enforce WorkspaceGrant confinement on subcommand flags, flag-embedded
	// paths, sticky short-flag paths, -L line-range file specs, and all
	// positional arguments (including relative symlink paths before `--`).
	afterDoubleDash := false
	expectPathNext := false
	expectLineRangeNext := false
	expectExcludePatternNext := false
	expectNonPathValueNext := false
	isLineLogSubcmd := inv.Subcommand == "log" || inv.Subcommand == "show"
	doubleDashIdx := findGitDoubleDashIndex(inv.Subcommand, inv.SubArgs)

	for i, arg := range inv.SubArgs {
		if expectPathNext {
			expectPathNext = false
			if err := confineRelative(arg); err != nil {
				return fmt.Errorf("git flag path %q rejected: %w", arg, err)
			}
			continue
		}
		if expectLineRangeNext {
			expectLineRangeNext = false
			if err := confineGitLineRangeSpec(arg, resolvedRoot, effectiveDir); err != nil {
				return err
			}
			continue
		}
		if expectExcludePatternNext {
			expectExcludePatternNext = false
			if err := validateGitExcludePattern(arg); err != nil {
				return fmt.Errorf("git exclude pattern %q rejected: %w", arg, err)
			}
			continue
		}
		if expectNonPathValueNext {
			expectNonPathValueNext = false
			if arg == "" || strings.HasPrefix(arg, "-") {
				return fmt.Errorf("git flag requires a non-flag argument, got %q", arg)
			}
			continue
		}
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") {
			if readonlygit.ForbiddenFlag(inv.Subcommand, arg) {
				return fmt.Errorf("git flag %q is forbidden in read-only prechecks", arg)
			}
			if reason := permission.CheckBannedReadOnlyGitSubcommandFlag(inv.Subcommand, arg); reason != "" {
				return errors.New(reason)
			}
			if name, eqVal, hasEq := strings.Cut(arg, "="); hasEq {
				if inv.Subcommand == "ls-files" && name == "--exclude" {
					if err := validateGitExcludePattern(eqVal); err != nil {
						return fmt.Errorf("git exclude pattern %q rejected: %w", arg, err)
					}
					continue
				}
				if isGitNonPathEqualsValueFlag(inv.Subcommand, name) {
					continue
				}
				if (isGitPathValueFlag(name) && eqVal != "") || looksLikeExternalPath(eqVal) {
					if err := confineRelative(eqVal); err != nil {
						return fmt.Errorf("git flag path %q rejected: %w", arg, err)
					}
				}
				continue
			}
			if inv.Subcommand == "ls-files" && arg == "--exclude" {
				expectExcludePatternNext = true
				continue
			}
			if inv.Subcommand == "ls-files" {
				if pattern, expectNext, ok := extractGitLSFilesExcludeShortArg(arg); ok {
					if expectNext {
						expectExcludePatternNext = true
					} else if err := validateGitExcludePattern(pattern); err != nil {
						return fmt.Errorf("git exclude pattern %q rejected: %w", arg, err)
					}
					continue
				}
			}
			if isGitSeparatePathValueFlag(arg) {
				expectPathNext = true
				continue
			}
			if isLineLogSubcmd {
				if spec, expectNext, ok := extractGitLineRangeShortArg(arg); ok {
					if expectNext {
						expectLineRangeNext = true
					} else if err := confineGitLineRangeSpec(spec, resolvedRoot, effectiveDir); err != nil {
						return err
					}
					continue
				}
			}
			if isGitSeparateNonPathValueFlag(inv.Subcommand, arg) {
				expectNonPathValueNext = true
				continue
			}
			if (inv.Subcommand == "log" || inv.Subcommand == "show" || inv.Subcommand == "rev-list" || inv.Subcommand == "shortlog") &&
				(arg == "--format" || arg == "--tformat") {
				return fmt.Errorf("git %s flag %q requires an =<value> argument", inv.Subcommand, arg)
			}
			if !strings.HasPrefix(arg, "--") && len(arg) > 2 && !isGitNonPathShortFlag(inv.Subcommand, arg[1]) {
				if attached := arg[2:]; looksLikeExternalPath(attached) {
					if err := confineRelative(attached); err != nil {
						return fmt.Errorf("git flag path %q rejected: %w", arg, err)
					}
				}
			}
			continue
		}
		if !afterDoubleDash && inv.Subcommand == "show" && strings.ContainsRune(arg, ':') {
			if err := confineGitShowObjectSpec(arg, resolvedRoot, effectiveDir); err != nil {
				return err
			}
			continue
		}
		if !afterDoubleDash && i < doubleDashIdx && isGitRevisionRangeSubcommand(inv.Subcommand) {
			if _, ok := isUnambiguousGitOmittedHeadRange(arg); ok {
				continue
			}
		}
		// Confine every positional argument unconditionally so relative symlink
		// paths before `--` cannot escape the workspace grant (for example via
		// `git diff outlink/host_secret.txt empty.txt`).
		if _, err := ConfinePath(resolvedRoot, arg); err != nil {
			return fmt.Errorf("git path argument %q rejected: %w", arg, err)
		}
		if effectiveDir != resolvedRoot {
			if _, err := confineRelativeToEffectiveDir(resolvedRoot, effectiveDir, arg); err != nil {
				return fmt.Errorf("git path argument %q rejected: %w", arg, err)
			}
		}
		if err := confineGitColonPaths(arg, resolvedRoot, effectiveDir); err != nil {
			return err
		}
	}
	if expectPathNext || expectLineRangeNext || expectExcludePatternNext || expectNonPathValueNext {
		return errors.New("git flag requires an argument")
	}
	return nil
}

func isGitPathValueFlag(name string) bool {
	switch name {
	case "--relative", "--skip-to", "--rotate-to", "--prefix", "--git-path":
		return true
	default:
		return false
	}
}

func isGitSeparatePathValueFlag(flag string) bool {
	switch flag {
	case "--skip-to", "--rotate-to", "--prefix", "--git-path":
		return true
	default:
		return false
	}
}

func isGitNonPathShortFlag(subcommand string, ch byte) bool {
	if ch == 'L' {
		// -L in blame is a line/regex range (may start with /regex/);
		// -L in log/show is validated by confineGitLineRangeSpec above.
		return true
	}
	switch subcommand {
	case "log", "diff", "show", "rev-list", "shortlog":
		// Pickaxe/regex search flags take literal text or regex operands, not file paths.
		return ch == 'S' || ch == 'G' || ch == 'I'
	case "ls-files":
		return ch == 'x'
	default:
		return false
	}
}

func confineGitLineRangeSpec(spec, resolvedRoot, effectiveDir string) error {
	filePart, err := extractGitLineRangeFile(spec)
	if err != nil {
		return err
	}
	if _, err := ConfinePath(resolvedRoot, filePart); err != nil {
		return fmt.Errorf("git -L path %q rejected: %w", spec, err)
	}
	if effectiveDir != resolvedRoot {
		if _, err := confineRelativeToEffectiveDir(resolvedRoot, effectiveDir, filePart); err != nil {
			return fmt.Errorf("git -L path %q rejected: %w", spec, err)
		}
	}
	return nil
}

func confineGitColonPaths(arg, resolvedRoot, effectiveDir string) error {
	for rest := arg; ; {
		_, pathPart, ok := strings.Cut(rest, ":")
		if !ok || pathPart == "" {
			break
		}
		if _, err := ConfinePath(resolvedRoot, pathPart); err != nil {
			return fmt.Errorf("git object path %q rejected: %w", arg, err)
		}
		if effectiveDir != resolvedRoot {
			if _, err := confineRelativeToEffectiveDir(resolvedRoot, effectiveDir, pathPart); err != nil {
				return fmt.Errorf("git object path %q rejected: %w", arg, err)
			}
		}
		rest = pathPart
	}
	return nil
}

func looksLikeExternalPath(arg string) bool {
	trimmed := strings.TrimSpace(arg)
	if trimmed == "" || strings.HasPrefix(trimmed, "-") {
		return false
	}
	if hasWindowsDrivePrefix(trimmed) || filepath.VolumeName(trimmed) != "" {
		return true
	}
	return permission.LooksLikeExternalGitPath(trimmed)
}

func validatePrecheckLS(args []string, resolvedRoot string) error {
	afterDoubleDash := false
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
				return fmt.Errorf("ls flag %q is not allowed", arg)
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'a', 'A', 'l', '1', 'h', 't', 'r', 'S', 'd', 'F', 'R':
				default:
					return fmt.Errorf("ls flag %q is not allowed", arg)
				}
			}
			continue
		}
		if _, err := ConfinePath(resolvedRoot, arg); err != nil {
			return fmt.Errorf("ls path %q rejected: %w", arg, err)
		}
	}
	return nil
}

func validatePrecheckStat(args []string, resolvedRoot string) error {
	afterDoubleDash := false
	pathCount := 0
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			if arg == "--terse" || arg == "--dereference" {
				continue
			}
			name, _, hasEq := strings.Cut(arg, "=")
			switch name {
			case "--format", "--printf":
				if !hasEq {
					if i+1 >= len(args) {
						return fmt.Errorf("stat %s requires a format argument", name)
					}
					i++
				}
				continue
			default:
				return fmt.Errorf("stat flag %q is not allowed", arg)
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			// Reject -f and -t outright because GNU coreutils treats them as
			// 0-argument flags (--file-system / --terse) while BSD stat treats
			// them as 1-argument format flags, creating a path-confinement gap.
			switch arg {
			case "-L", "-x", "-s":
				continue
			case "-c":
				if i+1 >= len(args) {
					return fmt.Errorf("stat %s requires a format argument", arg)
				}
				i++
				continue
			default:
				return fmt.Errorf("stat flag %q is not allowed", arg)
			}
		}
		if _, err := ConfinePath(resolvedRoot, arg); err != nil {
			return fmt.Errorf("stat path %q rejected: %w", arg, err)
		}
		pathCount++
	}
	if pathCount == 0 {
		return errors.New("stat requires at least one path inside the workspace")
	}
	return nil
}

func validatePrecheckTest(args []string, resolvedRoot string) error {
	if len(args) == 0 {
		return errors.New("test requires an expression")
	}
	if args[0] == "!" {
		args = args[1:]
		if len(args) == 0 {
			return errors.New("test negation requires an operand")
		}
	}
	switch len(args) {
	case 1:
		// Single literal string truthiness test; reject flags like -a/-o.
		if strings.HasPrefix(args[0], "-") {
			return fmt.Errorf("test unary operator %q requires an operand", args[0])
		}
		return nil
	case 2:
		op, operand := args[0], args[1]
		switch op {
		case "-e", "-f", "-d", "-s", "-r", "-w", "-x", "-L", "-h":
			if _, err := ConfinePath(resolvedRoot, operand); err != nil {
				return fmt.Errorf("test %s path %q rejected: %w", op, operand, err)
			}
			return nil
		case "-n", "-z":
			return nil
		default:
			return fmt.Errorf("test unary operator %q is not allowed", op)
		}
	case 3:
		left, op, right := args[0], args[1], args[2]
		switch op {
		case "=", "==":
			return nil
		case "!=":
			return nil
		case "-eq", "-ne", "-lt", "-le", "-gt", "-ge":
			if _, err := strconv.ParseInt(left, 10, 64); err != nil {
				return fmt.Errorf("test %s requires integer operands", op)
			}
			if _, err := strconv.ParseInt(right, 10, 64); err != nil {
				return fmt.Errorf("test %s requires integer operands", op)
			}
			return nil
		case "-nt", "-ot":
			if _, err := ConfinePath(resolvedRoot, left); err != nil {
				return fmt.Errorf("test %s path %q rejected: %w", op, left, err)
			}
			if _, err := ConfinePath(resolvedRoot, right); err != nil {
				return fmt.Errorf("test %s path %q rejected: %w", op, right, err)
			}
			return nil
		default:
			return fmt.Errorf("test binary operator %q is not allowed", op)
		}
	default:
		return errors.New("test only allows simple unary or binary expressions; chain with && or ||")
	}
}

var jqBlockedFilterTokens = map[string]struct{}{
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

func resolveGrantRoot(grantRoot string) (string, error) {
	trimmed := strings.TrimSpace(grantRoot)
	if trimmed == "" {
		return "", errors.New("workspace grant root path is required")
	}
	absRoot, err := filepath.Abs(trimmed)
	if err != nil {
		return "", fmt.Errorf("resolve workspace grant root: %w", err)
	}
	info, err := os.Stat(absRoot)
	if err != nil || !info.IsDir() {
		return "", errors.New("workspace grant root directory is unavailable")
	}
	resolved, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("resolve workspace grant symlinks: %w", err)
	}
	return filepath.Clean(resolved), nil
}

// ConfinePath verifies that rawPath stays strictly inside grantRoot (both
// lexically and after symlink resolution of any existing ancestor) and does not
// target or traverse any protected workspace segment such as .env, .ssh, or
// .teamhub. It fails closed identically across Unix and Windows for absolute,
// root-relative, UNC, drive-prefixed, colon/ADS, and backslash traversal paths.
func ConfinePath(grantRoot, rawPath string) (string, error) {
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
	resolvedRoot, err := resolveGrantRoot(grantRoot)
	if err != nil {
		return "", err
	}

	slashed := strings.ReplaceAll(trimmed, `\`, "/")
	if hasParentTraversalSegment(slashed) {
		return "", errors.New("path escapes workspace grant")
	}
	if permission.IsProtectedWorkspacePath(slashed) || hasProtectedDotEnvSegment(slashed) || hasProtectedColonSegment(slashed) {
		return "", errors.New("access to protected workspace path is forbidden")
	}
	cleanedSlash := path.Clean(slashed)
	if !isWithinSlashRel(cleanedSlash) {
		return "", errors.New("path escapes workspace grant")
	}
	if cleanedSlash != "." && (permission.IsProtectedWorkspacePath(cleanedSlash) || hasProtectedDotEnvSegment(cleanedSlash)) {
		return "", errors.New("access to protected workspace path is forbidden")
	}

	candidate := filepath.Clean(filepath.Join(resolvedRoot, trimmed))
	rel, err := filepath.Rel(resolvedRoot, candidate)
	if err != nil || !isWithinRel(rel) {
		return "", errors.New("path escapes workspace grant")
	}
	if rel != "." && (permission.IsProtectedWorkspacePath(rel) || hasProtectedDotEnvSegment(rel)) {
		return "", errors.New("access to protected workspace path is forbidden")
	}

	// Walk every path segment strictly inside resolvedRoot to reject Windows
	// reparse points / NTFS junctions, non-directory intermediates, and
	// multi-link hardlink files before any symlink/missing-tail resolution.
	if err := verifyConfinedSegments(resolvedRoot, rel); err != nil {
		return "", err
	}

	// Resolve symlinks along the deepest existing prefix so symlinks pointing
	// outside grantRoot cannot bypass lexical confinement.
	realPath, err := evalSymlinksWithMissingTail(resolvedRoot, candidate)
	if err != nil {
		return "", errors.New("path cannot be resolved safely inside workspace grant")
	}
	realRel, err := filepath.Rel(resolvedRoot, realPath)
	if err != nil || !isWithinRel(realRel) {
		return "", errors.New("symlink target escapes workspace grant")
	}
	if realRel != "." && (permission.IsProtectedWorkspacePath(realRel) || hasProtectedDotEnvSegment(realRel)) {
		return "", errors.New("symlink target points to a protected workspace path")
	}
	if realPath != candidate {
		if err := verifyConfinedSegments(resolvedRoot, realRel); err != nil {
			return "", err
		}
	}
	if rawPath != trimmed {
		rawCandidate := filepath.Clean(filepath.Join(resolvedRoot, rawPath))
		rawLexRel, rawLexErr := filepath.Rel(resolvedRoot, rawCandidate)
		if rawLexErr != nil || !isWithinRel(rawLexRel) {
			return "", errors.New("path escapes workspace grant")
		}
		if rawLexRel != "." && (permission.IsProtectedWorkspacePath(rawLexRel) || hasProtectedDotEnvSegment(rawLexRel)) {
			return "", errors.New("access to protected workspace path is forbidden")
		}
		if err := verifyConfinedSegments(resolvedRoot, rawLexRel); err != nil {
			return "", err
		}
		rawReal, rawErr := evalSymlinksWithMissingTail(resolvedRoot, rawCandidate)
		if rawErr != nil {
			return "", errors.New("path cannot be resolved safely inside workspace grant")
		}
		rawRel, relErr := filepath.Rel(resolvedRoot, rawReal)
		if relErr != nil || !isWithinRel(rawRel) {
			return "", errors.New("symlink target escapes workspace grant")
		}
		if rawRel != "." && (permission.IsProtectedWorkspacePath(rawRel) || hasProtectedDotEnvSegment(rawRel)) {
			return "", errors.New("symlink target points to a protected workspace path")
		}
		if rawReal != rawCandidate {
			if err := verifyConfinedSegments(resolvedRoot, rawRel); err != nil {
				return "", err
			}
		}
	}
	return realPath, nil
}

func isWithinRel(rel string) bool {
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	slashed := strings.ReplaceAll(filepath.ToSlash(rel), `\`, "/")
	if strings.HasPrefix(slashed, "/") || hasWindowsDrivePrefix(slashed) {
		return false
	}
	return !slices.Contains(strings.Split(slashed, "/"), "..")
}

func validatePrecheckRuntimeConstraints(clauses []Clause, resolvedRoot string) error {
	for _, clause := range clauses {
		if clause.Program != "git" {
			continue
		}
		inv, ok, reason := permission.ValidateReadOnlyGitInWorkspace(clause.Args, resolvedRoot)
		if !ok {
			return errors.New(reason)
		}
		if inv.Subcommand != "diff" {
			continue
		}
		targetDir := resolvedRoot
		for _, dir := range inv.GlobalCDirs {
			confined, err := confineRelativeToEffectiveDir(resolvedRoot, targetDir, dir)
			if err != nil {
				return fmt.Errorf("git -C path rejected: %w", err)
			}
			targetDir = confined
		}
		if !isInsideGitRepository(targetDir) {
			return errors.New("git diff requires a git repository (implicit --no-index is forbidden)")
		}
	}
	return nil
}

func isInsideGitRepository(dir string) bool {
	cur := filepath.Clean(dir)
	for {
		dotGit := filepath.Join(cur, ".git")
		if info, err := os.Stat(dotGit); err == nil {
			if info.IsDir() {
				// Match real git discovery: an empty `.git` directory without HEAD is
				// not a repository and would let `git diff` fall back to --no-index.
				if headInfo, headErr := os.Stat(filepath.Join(dotGit, "HEAD")); headErr == nil && headInfo.Mode().IsRegular() {
					return true
				}
			} else if info.Mode().IsRegular() {
				if raw, readErr := os.ReadFile(dotGit); readErr == nil && strings.HasPrefix(strings.TrimSpace(string(raw)), "gitdir:") {
					return true
				}
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}
