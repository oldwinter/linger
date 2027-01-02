package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// analyzePosixHereStringsForCommandWithForce inspects here-string payloads fed
// into stdin-reading shells (or forced via an FD device path reference),
// failing closed on unresolved variables while keeping benign consumers intact.
func analyzePosixHereStringsForCommandWithForce(argv []string, hereStrings []string, homeMutated bool, forceFD bool, depth int, allowTailFallback bool) []*permission.Desktop {
	if len(argv) == 0 || len(hereStrings) == 0 || (!forceFD && !isPosixStdinReadingShell(argv)) {
		return nil
	}
	base := normalizeWindowsLauncherBase(argv[0])
	var out []*permission.Desktop
	for _, hs := range hereStrings {
		trimmed := strings.TrimSpace(hs)
		if trimmed == "" {
			continue
		}
		if hasUnsafePosixVarInLauncherArg(trimmed, homeMutated) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX here-string stdin execution"))
			continue
		}
		switch base {
		case "cmd", "commandprompt":
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(trimmed, true, depth+1, allowTailFallback)...)
		case "powershell", "pwsh", "windowspowershell":
			out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(trimmed, depth+1, allowTailFallback)...)
		case "perl":
			out = append(out, analyzePosixPerlCode(trimmed, depth+1, allowTailFallback)...)
		case "awk", "gawk", "mawk", "nawk":
			out = append(out, analyzePosixAwkProgram(trimmed, depth+1, allowTailFallback)...)
		case "sed", "gsed":
			out = append(out, analyzePosixSedScript(trimmed, depth+1, allowTailFallback)...)
		case "python", "python2", "python3", "py", "pythonw":
			out = append(out, analyzePosixPythonCode(trimmed)...)
		case "node", "nodejs":
			out = append(out, analyzePosixNodeCode(trimmed)...)
		case "ruby":
			out = append(out, analyzePosixRubyCode(trimmed)...)
		case "php":
			out = append(out, analyzePosixPHPCode(trimmed)...)
		case "tclsh", "expect":
			out = append(out, analyzePosixTclExpectCode(trimmed, depth+1, allowTailFallback)...)
		case "gdb":
			out = append(out, analyzePosixGdbCommand(trimmed, depth+1, allowTailFallback)...)
		case "make", "gmake":
			out = append(out, analyzePosixMakeEval(trimmed, depth+1, allowTailFallback)...)
		case "sqlite3":
			out = append(out, analyzePosixSqlite3Script(trimmed, depth+1, allowTailFallback)...)
		case "m4", "gm4":
			out = append(out, analyzePosixM4Script(trimmed, depth+1, allowTailFallback)...)
		case "ed":
			out = append(out, analyzePosixEdScript(trimmed, depth+1, allowTailFallback)...)
		case "tmux":
			out = append(out, analyzePosixTmuxControlScript(trimmed, depth+1, allowTailFallback)...)
		default:
			if isPosixVimToolBase(base) {
				out = append(out, analyzePosixVimExScript(trimmed, depth+1, allowTailFallback)...)
				continue
			}
			if strings.HasPrefix(base, "python3.") || strings.HasPrefix(base, "python2.") {
				out = append(out, analyzePosixPythonCode(trimmed)...)
				continue
			}
			if subCands, ok := analyzePosixShellCommandStringWithFallback(trimmed, depth+1, allowTailFallback); ok {
				out = append(out, subCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(trimmed, true, 0, allowTailFallback)...)
			}
		}
	}
	return out
}

// skipPosixExternalWrapperPrefix skips external POSIX command-wrapper prefixes
// (`timeout`, `nice`, `stdbuf`, `setsid`, and path-qualified `env`/`nohup`)
// along with their flags and duration/mode arguments.
func skipPosixExternalWrapperPrefix(argv []string, idx int) (int, bool) {
	if idx >= len(argv) {
		return idx, false
	}
	base := asciiLowerString(normalizeWindowsLauncherBase(strings.TrimSpace(argv[idx])))
	switch base {
	case "timeout":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if (t == "-k" || t == "-s" || t == "--kill-after" || t == "--signal") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			idx++
		}
		// Skip required DURATION operand.
		if idx < len(argv) {
			idx++
		}
		return idx, true
	case "nice":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if (t == "-n" || t == "--adjustment") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			idx++
		}
		return idx, true
	case "stdbuf":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if (t == "-i" || t == "-o" || t == "-e" || t == "--input" || t == "--output" || t == "--error") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			idx++
		}
		return idx, true
	case "setsid":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			idx++
		}
		return idx, true
	case "nohup":
		idx++
		if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
			idx++
		}
		return idx, true
	case "env":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if t == "-S" || strings.HasPrefix(t, "-S") || strings.HasPrefix(t, "--split-string") {
				return idx, false
			}
			if (t == "-u" || t == "-C" || t == "--unset" || t == "--chdir") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			if strings.HasPrefix(t, "-") || isPosixEnvAssignment(t) {
				idx++
				continue
			}
			break
		}
		return idx, true
	default:
		return skipPosixExtraWrapperPrefix(argv, idx)
	}
}

type posixScriptInterpreterKind uint8

const (
	posixScriptInterpNone posixScriptInterpreterKind = iota
	posixScriptInterpAwk
	posixScriptInterpPerl
	posixScriptInterpSed
	posixScriptInterpPython
	posixScriptInterpNode
	posixScriptInterpRuby
	posixScriptInterpPHP
	posixScriptInterpExpect
	posixScriptInterpTclsh
	posixScriptInterpGdb
	posixScriptInterpMake
	posixScriptInterpSqlite3
	posixScriptInterpM4
	posixScriptInterpEd
)

func posixScriptInterpreterKindForExe(exe string) posixScriptInterpreterKind {
	base := normalizeWindowsLauncherBase(exe)
	switch base {
	case "awk", "gawk", "mawk", "nawk":
		return posixScriptInterpAwk
	case "perl":
		return posixScriptInterpPerl
	case "sed", "gsed":
		return posixScriptInterpSed
	case "python", "python2", "python3", "py", "pythonw":
		return posixScriptInterpPython
	case "node", "nodejs":
		return posixScriptInterpNode
	case "ruby":
		return posixScriptInterpRuby
	case "php":
		return posixScriptInterpPHP
	case "expect":
		return posixScriptInterpExpect
	case "tclsh":
		return posixScriptInterpTclsh
	case "gdb":
		return posixScriptInterpGdb
	case "make", "gmake":
		return posixScriptInterpMake
	case "sqlite3":
		return posixScriptInterpSqlite3
	case "m4", "gm4":
		return posixScriptInterpM4
	case "ed":
		return posixScriptInterpEd
	default:
		if strings.HasPrefix(base, "python3.") || strings.HasPrefix(base, "python2.") {
			return posixScriptInterpPython
		}
		return posixScriptInterpNone
	}
}

func isPosixScriptInterpreter(exe string) bool {
	return posixScriptInterpreterKindForExe(exe) != posixScriptInterpNone
}

func analyzePosixEmbeddedCommand(cmd string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return nil
	}
	var out []*permission.Desktop
	if subCands, ok := analyzePosixShellCommandStringWithFallback(trimmed, depth+1, allowTailFallback); ok {
		out = append(out, subCands...)
	}
	out = append(out, extractWindowsCommandArgCandidatesWithFallback(trimmed, true, depth+1, allowTailFallback)...)
	return out
}

// foldSimpleQuotedConcat evaluates adjacent/concatenated static string literals
// (supporting `awk` adjacency `"a" "b"` and `perl` `.` concatenation `'a'.'b'`).
func foldSimpleQuotedConcat(raw string, allowDotConcat bool) (string, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false
	}
	var b strings.Builder
	i := 0
	n := len(s)
	terms := 0
	for i < n {
		for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n') {
			i++
		}
		if i >= n {
			break
		}
		if terms > 0 && allowDotConcat && s[i] == '.' {
			i++
			for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n') {
				i++
			}
			if i >= n {
				return "", false
			}
		}
		q := s[i]
		if q != '"' && q != '\'' {
			return "", false
		}
		i++
		closed := false
		for i < n {
			ch := s[i]
			if ch == '\\' && i+1 < n {
				if q == '"' {
					dec, nextPos, ok := decodeQuotedEscapeSequence(s, i)
					if !ok {
						return "", false
					}
					b.WriteString(dec)
					i = nextPos
					continue
				}
				if s[i+1] == '\'' || s[i+1] == '\\' {
					b.WriteByte(s[i+1])
					i += 2
					continue
				}
			}
			if ch == q {
				closed = true
				i++
				break
			}
			if q == '"' && allowDotConcat && (ch == '$' || ch == '@') {
				return "", false
			}
			b.WriteByte(ch)
			i++
		}
		if !closed {
			return "", false
		}
		terms++
	}
	if terms == 0 {
		return "", false
	}
	return b.String(), true
}

func findBalancedParensSimple(s string, openIdx int) int {
	if openIdx < 0 || openIdx >= len(s) || s[openIdx] != '(' {
		return -1
	}
	depth := 0
	inQuote := byte(0)
	for i := openIdx; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func analyzePosixAwkProgram(prog string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(prog)
	if trimmed == "" {
		return nil
	}
	if strings.HasPrefix(trimmed, "$") {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX awk script variable")}
	}
	var out []*permission.Desktop
	low := asciiLowerString(trimmed)
	n := len(trimmed)
	var parenMatches []int
	if strings.Contains(low, "system") && strings.ContainsRune(trimmed, '(') {
		parenMatches = computeSimpleParenMatches(trimmed)
	}
	inDQ := false
	inRegex := false
	inRegexClass := false
	awkRegexAllowed := true

	for i := 0; i < n; i++ {
		ch := trimmed[i]
		if inDQ {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == '"' {
				inDQ = false
				awkRegexAllowed = false
			}
			continue
		}
		if inRegex {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if inRegexClass {
				if ch == '[' {
					if endIdx, matched := probePosixBracketSubclass(trimmed, i, '/'); matched {
						i = endIdx
						continue
					}
				}
				if ch == ']' {
					inRegexClass = false
				}
				continue
			}
			if ch == '[' {
				inRegexClass = true
				if i+1 < n && trimmed[i+1] == '^' {
					i++
				}
				if i+1 < n && trimmed[i+1] == ']' {
					i++
				}
				continue
			}
			if ch == '/' {
				inRegex = false
				// Closing regex is a value expression; a following `/` is division.
				awkRegexAllowed = false
			}
			continue
		}
		if ch == '#' {
			for i < n && trimmed[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '"' {
			inDQ = true
			continue
		}
		if ch == '/' {
			if awkRegexAllowed {
				inRegex = true
				continue
			}
			awkRegexAllowed = true
			continue
		}
		if ch == '|' {
			if i+1 < n && trimmed[i+1] == '|' {
				i++
				awkRegexAllowed = true
				continue
			}
			// Unquoted single `|` or `|&` outside regexes in awk is a shell command pipe.
			afterIdx := i + 1
			if afterIdx < n && trimmed[afterIdx] == '&' {
				afterIdx++
			}
			afterIdx = skipASCIIHorizSpace(trimmed, afterIdx)
			rhsExpr, rhsEnd := extractAwkPipeRHSExpr(trimmed, afterIdx)
			rhsLow := asciiLowerString(rhsExpr)
			if rhsLow == "getline" || (strings.HasPrefix(rhsLow, "getline") && len(rhsLow) > 7 && !isASCIIIdentChar(rhsLow[7])) {
				lhsExpr := extractAwkPipeLHSExpr(trimmed, i)
				if folded, ok := foldSimpleQuotedConcat(lhsExpr, false); ok {
					out = append(out, analyzePosixEmbeddedCommand(folded, depth, allowTailFallback)...)
				} else {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX awk getline pipe command execution"))
				}
				i = max(i, rhsEnd-1)
				awkRegexAllowed = true
				continue
			}
			if folded, ok := foldSimpleQuotedConcat(rhsExpr, false); ok {
				out = append(out, analyzePosixEmbeddedCommand(folded, depth, allowTailFallback)...)
				i = max(i, rhsEnd-1)
				awkRegexAllowed = true
				continue
			}
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX awk pipe command execution"))
			i = max(i, rhsEnd-1)
			awkRegexAllowed = true
			continue
		}
		if isASCIIIdentChar(ch) && (i == 0 || !isASCIIIdentChar(low[i-1])) {
			end := i + 1
			for end < n && isASCIIIdentChar(low[end]) {
				end++
			}
			word := low[i:end]
			if word == "system" {
				openIdx := skipASCIIHorizSpace(trimmed, end)
				if openIdx < n && trimmed[openIdx] == '(' {
					closeIdx := -1
					if openIdx < len(parenMatches) {
						closeIdx = parenMatches[openIdx]
					}
					if closeIdx <= openIdx {
						out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX awk system() call"))
						i = openIdx
						awkRegexAllowed = false
						continue
					}
					if folded, ok := foldSimpleQuotedConcat(trimmed[openIdx+1:closeIdx], false); ok {
						out = append(out, analyzePosixEmbeddedCommand(folded, depth, allowTailFallback)...)
					} else {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX awk system() command"))
					}
					i = closeIdx
					awkRegexAllowed = false
					continue
				}
			}
			awkRegexAllowed = isAwkRegexTriggerKeyword(word)
			i = end - 1
			continue
		}
		if ch == '\n' {
			awkRegexAllowed = true
		} else if ch != ' ' && ch != '\t' && ch != '\r' {
			awkRegexAllowed = strings.IndexByte(",;({}[!~&=|?:+-*%}", ch) >= 0
		}
	}
	return out
}

func analyzePosixAwkArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out      []*permission.Desktop
		programs []string
		hasFile  bool
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if len(programs) == 0 && !hasFile && i+1 < len(args) {
				programs = append(programs, args[i+1])
			}
			break
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			switch {
			case tok == "-e" || tok == "--source":
				if i+1 < len(args) {
					i++
					programs = append(programs, args[i])
				}
			case strings.HasPrefix(tok, "-e") && len(tok) > 2:
				programs = append(programs, tok[2:])
			case strings.HasPrefix(tok, "--source="):
				programs = append(programs, strings.TrimPrefix(tok, "--source="))
			case tok == "-l" || tok == "--load" || strings.HasPrefix(tok, "--load=") || (strings.HasPrefix(tok, "-l") && len(tok) > 2):
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX gawk shared-library extension load"))
				if (tok == "-l" || tok == "--load") && i+1 < len(args) {
					i++
				}
			case tok == "-f" || tok == "--file" || tok == "-E" || tok == "--exec":
				hasFile = true
				if i+1 < len(args) {
					i++
					if isPosixFDOrStdinDevicePath(args[i]) {
						out = append(out, windowsFailClosedBlockedAppDesktop("POSIX awk stdin script execution"))
					} else {
						out = append(out, windowsDesktopCandidatesFromString(args[i], true)...)
					}
				}
			case (strings.HasPrefix(tok, "-f") || strings.HasPrefix(tok, "-E")) && len(tok) > 2:
				hasFile = true
				val := tok[2:]
				if isPosixFDOrStdinDevicePath(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX awk stdin script execution"))
				} else {
					out = append(out, windowsDesktopCandidatesFromString(val, true)...)
				}
			case strings.HasPrefix(tok, "--file="), strings.HasPrefix(tok, "--exec="):
				hasFile = true
				_, val, _ := strings.Cut(tok, "=")
				if isPosixFDOrStdinDevicePath(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX awk stdin script execution"))
				} else {
					out = append(out, windowsDesktopCandidatesFromString(val, true)...)
				}
			case tok == "-F" || tok == "-v" || tok == "-W" || tok == "-i" ||
				tok == "--field-separator" || tok == "--assign" || tok == "--include":
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if len(programs) == 0 && !hasFile {
			programs = append(programs, args[i])
			continue
		}
		// Remaining operands are input data filenames (not commands).
		break
	}
	for _, prog := range programs {
		out = append(out, analyzePosixAwkProgram(prog, depth, allowTailFallback)...)
	}
	return out
}

func analyzePosixScriptInterpreterWithFallback(exe string, args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	kind := posixScriptInterpreterKindForExe(exe)
	if kind == posixScriptInterpNone {
		return nil, false
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") &&
		strings.HasPrefix(strings.TrimSpace(args[0]), "-") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 1 {
			args = segs[0].argv
		}
	}
	switch kind {
	case posixScriptInterpAwk:
		return analyzePosixAwkArgs(args, depth, allowTailFallback), true
	case posixScriptInterpPerl:
		return analyzePosixPerlArgs(args, depth, allowTailFallback), true
	case posixScriptInterpSed:
		return analyzePosixSedArgs(args, depth, allowTailFallback), true
	case posixScriptInterpPython:
		return analyzePosixPythonArgs(args), true
	case posixScriptInterpNode:
		return analyzePosixNodeArgs(args), true
	case posixScriptInterpRuby:
		return analyzePosixRubyArgs(args), true
	case posixScriptInterpPHP:
		return analyzePosixPHPArgs(args), true
	case posixScriptInterpExpect:
		return analyzePosixExpectArgs(args, depth, allowTailFallback), true
	case posixScriptInterpTclsh:
		return analyzePosixTclshArgs(args), true
	case posixScriptInterpGdb:
		return analyzePosixGdbArgs(args, depth, allowTailFallback), true
	case posixScriptInterpMake:
		return analyzePosixMakeArgs(args, depth, allowTailFallback), true
	case posixScriptInterpSqlite3:
		return analyzePosixSqlite3Args(args, depth, allowTailFallback), true
	case posixScriptInterpM4:
		return analyzePosixM4Args(args, depth, allowTailFallback), true
	case posixScriptInterpEd:
		return analyzePosixEdArgs(args, depth, allowTailFallback), true
	default:
		return nil, false
	}
}
