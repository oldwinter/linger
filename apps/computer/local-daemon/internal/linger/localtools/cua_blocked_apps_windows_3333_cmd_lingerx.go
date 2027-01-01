package localtools

import (
	"strings"
)

const (
	psMarkNone uint8 = iota
	psMarkBraceOpen
	psMarkBraceClose
	psMarkSubExprOpen
	psMarkSubExprClose
)

// unescapeWindowsCmdCarets resolves cmd.exe caret escapes (`^X` -> `X`,
// `^^` -> `^`) outside double quotes while leaving quoted characters intact.
func unescapeWindowsCmdCarets(s string) string {
	if !strings.ContainsRune(s, '^') {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	inDQ := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch == '"' {
			inDQ = !inDQ
			b.WriteByte(ch)
			continue
		}
		if !inDQ && ch == '^' {
			if i+1 < len(s) {
				i++
				b.WriteByte(s[i])
			}
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// unescapeWindowsCmdTokenCarets resolves cmd.exe carets on an argv token when
// it was not leading-quoted (so `c^all`, `ca^ll`, `f^or`, `i^f`, `e^lse`,
// `i^n`, and `d^o` normalize before builtin/keyword matching).
func unescapeWindowsCmdTokenCarets(tok string, leadingQuoted bool) string {
	if leadingQuoted || !strings.ContainsRune(tok, '^') {
		return tok
	}
	return unescapeWindowsCmdCarets(tok)
}

// hasWindowsCmdLeadingDelimiter reports whether an unquoted cmd.exe token
// starts with a leading control/whitespace delimiter (`@`, `(`, `,`, `;`, `=`)
// or contains a caret escape `^`.
func hasWindowsCmdLeadingDelimiterOrCaret(tok string) bool {
	s := strings.TrimSpace(tok)
	if s == "" {
		return false
	}
	switch s[0] {
	case '@', '(', ',', ';', '=':
		return true
	}
	return strings.ContainsRune(s, '^')
}

// isPowerShellStopParsingToken reports whether a token is PowerShell's `--%`
// stop-parsing operator.
func isPowerShellStopParsingToken(raw string) bool {
	return normalizePowerShellToken(raw) == "--%"
}

// stripPowerShellStopParsingArgs removes unquoted `--%` stop-parsing tokens
// from a PowerShell segment's argument list before dispatching to wrapped
// native launchers (such as `cmd --% /c ...` or `sftp --% -D...`).
func stripPowerShellStopParsingArgs(argv []string, quoted []bool) ([]string, []bool) {
	if len(argv) <= 1 {
		return argv, quoted
	}
	found := false
	for i := 1; i < len(argv); i++ {
		if i < len(quoted) && quoted[i] {
			continue
		}
		if isPowerShellStopParsingToken(argv[i]) {
			found = true
			break
		}
	}
	if !found {
		return argv, quoted
	}
	outArgv := make([]string, 0, len(argv)-1)
	var outQuoted []bool
	if len(quoted) > 0 {
		outQuoted = make([]bool, 0, len(argv)-1)
	}
	for i := 0; i < len(argv); i++ {
		isQ := i < len(quoted) && quoted[i]
		if i > 0 && !isQ && isPowerShellStopParsingToken(argv[i]) {
			continue
		}
		outArgv = append(outArgv, argv[i])
		if len(quoted) > 0 {
			outQuoted = append(outQuoted, isQ)
		}
	}
	return outArgv, outQuoted
}

type psOpenEntry struct {
	pos       int
	isSubExpr bool
}

// computePowerShellBracketMarks performs a single O(N) stack pass over a
// PowerShell command string (respecting single/double quotes and backtick
// escapes) and marks every matched `{ ... }` scriptblock and `$( ... )`
// subexpression boundary. Unbalanced `{` or `$(` remain unmarked (0) so
// outer separators still split cleanly and fail closed.
func computePowerShellBracketMarks(raw string) []uint8 {
	if !strings.ContainsRune(raw, '{') && !strings.Contains(raw, "$(") {
		return nil
	}
	n := len(raw)
	marks := make([]uint8, n)
	var (
		braceStack []int
		parenStack []psOpenEntry
		inQuote    byte
		anyMarked  bool
	)
	for i := 0; i < n; i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == '`' && inQuote == '"' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				if i+1 < n && raw[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '`' && i+1 < n {
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
		case '{':
			braceStack = append(braceStack, i)
		case '}':
			if len(braceStack) > 0 {
				openPos := braceStack[len(braceStack)-1]
				braceStack = braceStack[:len(braceStack)-1]
				marks[openPos] = psMarkBraceOpen
				marks[i] = psMarkBraceClose
				anyMarked = true
			}
		case '(':
			isSub := i > 0 && raw[i-1] == '$'
			parenStack = append(parenStack, psOpenEntry{pos: i, isSubExpr: isSub})
		case ')':
			if len(parenStack) > 0 {
				top := parenStack[len(parenStack)-1]
				parenStack = parenStack[:len(parenStack)-1]
				if top.isSubExpr {
					marks[top.pos] = psMarkSubExprOpen
					marks[i] = psMarkSubExprClose
					anyMarked = true
				}
			}
		}
	}
	if !anyMarked {
		return nil
	}
	return marks
}

func hasStructuredOrSafeWindowsSegment(segs []windowsShellSegment, dialect windowsShellDialect) bool {
	prevPipedOut := false
	for _, seg := range segs {
		curPipedIn := prevPipedOut
		prevPipedOut = seg.pipedOut
		if curPipedIn && isPipedStdinExecSegment(seg, dialect) {
			return true
		}
		if dialect == winShellDialectPowerShell && curPipedIn {
			if _, ok := isPipedPowerShellExecSink(seg); ok {
				return true
			}
		}
		if dialect == winShellDialectPowerShell {
			peeled := peelOuterPowerShellGroupWrappers(normalizePowerShellCommandText(seg.rawText))
			if peeled != seg.rawText {
				return true
			}
			if _, ok := unwrapPowerShellScriptBlock(seg.rawText); ok {
				return true
			}
			if _, ok := foldPowerShellDynamicCallOperator(seg.rawText); ok {
				return true
			}
			if _, ok := extractPowerShellDynamicCallRest(seg.rawText); ok {
				return true
			}
			if strings.ContainsRune(seg.rawText, '`') {
				return true
			}
			if hasPowerShellDotNetProcessStart(seg.rawText) || hasPowerShellWmiClassReference(seg.rawText) || hasPowerShellDynamicExecPrimitive(seg.rawText) {
				return true
			}
			if len(extractPowerShellEmbeddedScriptBlocks(seg.rawText)) > 0 ||
				len(extractPowerShellSubexpressions(seg.rawText)) > 0 ||
				len(extractPowerShellConditionParens(seg.rawText)) > 0 ||
				hasPowerShellInlineCommandParens(seg.rawText) {
				return true
			}
		}
		if len(seg.argv) == 0 {
			continue
		}
		if !seg.unsafeMeta && isSafeWindowsPrintSegment(seg, dialect) {
			return true
		}
		argv := seg.argv
		if dialect == winShellDialectCmd {
			if strings.ContainsRune(seg.rawText, '"') || hasWindowsCmdLeadingDelimiterOrCaret(argv[0]) {
				return true
			}
			if _, ok := extractWindowsCmdForFSubcommand(seg.rawText); ok {
				return true
			}
			argv, _ = stripWindowsCmdCommandPrefixes(argv, nil)
			if _, _, elseArgv, _ := splitWindowsCmdIfElseBranches(argv, nil); len(elseArgv) > 0 {
				return true
			}
		} else {
			argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
			argv, _, _ = stripPowerShellAssignmentPrefix(argv, nil)
			argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
		}
		if len(argv) == 0 {
			continue
		}
		headExe := foldWindowsInlineDoubleQuotes(argv[0])
		if dialect == winShellDialectCmd && isDynamicWindowsCmdExecutableHead(headExe) {
			return true
		}
		if dialect == winShellDialectPowerShell &&
			(isWindowsPowerShellStartProcessCmdlet(headExe) ||
				isWindowsPowerShellIEXCmdlet(headExe) ||
				isWindowsPowerShellInvokeItemCmdlet(headExe) ||
				isWindowsPowerShellInvokeCommandCmdlet(headExe) ||
				isWindowsPowerShellCimWmiCmdlet(headExe) ||
				isWindowsPowerShellAliasCreationCmdlet(headExe) ||
				isWindowsPowerShellProviderItemCmdlet(headExe) ||
				isWindowsPowerShellJobCmdlet(headExe) ||
				isWindowsPowerShellAddTypeCmdlet(headExe)) {
			return true
		}
		if normalizeWindowsLauncherBase(headExe) == "forfiles" ||
			windowsStructuredLauncherKindForExe(headExe) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(headExe) != winWrapperNone ||
			isPosixScriptInterpreter(headExe) ||
			isPosixExternalWrapper(headExe) ||
			isPosixGitCommand(headExe) ||
			isWindowsMshtaLauncher(headExe) ||
			isWindowsRundll32Launcher(headExe) ||
			(dialect == winShellDialectCmd && isWindowsIndirectLauncher(headExe)) {
			return true
		}
	}
	return false
}
