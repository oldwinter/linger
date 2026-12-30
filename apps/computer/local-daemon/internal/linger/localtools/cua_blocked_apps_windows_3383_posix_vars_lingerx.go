package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// isPosixStdinDevicePath reports whether raw names standard input (`-`,
// `/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`, or `/proc/thread-self/fd/0`).
func isPosixStdinDevicePath(raw string) bool {
	s := asciiLowerString(unwrapMatchingQuotes(strings.TrimSpace(raw)))
	switch s {
	case "-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0", "/proc/thread-self/fd/0":
		return true
	default:
		return false
	}
}

// extractPosixHereDocMarker removes unquoted `<<` / `<<-` / `0<<` / `0<<-`
// here-doc redirection tokens and their delimiter word from argv, reporting
// whether a here-doc feeds stdin to this command.
func extractPosixHereDocMarker(argv []string, quoted []bool) (cleanArgv []string, cleanQuoted []bool, hasHereDoc bool) {
	found := false
	for i, tok := range argv {
		if i < len(quoted) && quoted[i] {
			continue
		}
		if tok == "<<" || tok == "<<-" || tok == "0<<" || tok == "0<<-" {
			found = true
			break
		}
	}
	if !found {
		return argv, quoted, false
	}
	cleanArgv = make([]string, 0, len(argv))
	if len(quoted) > 0 {
		cleanQuoted = make([]bool, 0, len(quoted))
	}
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		isQ := i < len(quoted) && quoted[i]
		if !isQ && (tok == "<<" || tok == "<<-" || tok == "0<<" || tok == "0<<-") {
			hasHereDoc = true
			if i+1 < len(argv) {
				i++
			}
			continue
		}
		cleanArgv = append(cleanArgv, tok)
		if len(quoted) > 0 {
			cleanQuoted = append(cleanQuoted, isQ)
		}
	}
	return cleanArgv, cleanQuoted, hasHereDoc
}

func hasPosixProcessSubArg(argv []string) bool {
	for _, tok := range argv {
		if strings.Contains(tok, "<(") {
			return true
		}
	}
	return false
}

func hasPosixInputFileRedir(argv []string) bool {
	for _, tok := range argv {
		if tok == "<" || tok == "0<" || (strings.HasPrefix(tok, "<") && !strings.HasPrefix(tok, "<<") && !strings.HasPrefix(tok, "<(")) ||
			(strings.HasPrefix(tok, "0<") && !strings.HasPrefix(tok, "0<<")) {
			return true
		}
	}
	return false
}

// analyzePosixSourceOrProcSub fails closed when `source`/`.` or any shell/
// script interpreter consumes a process substitution `<(...)`, stdin device
// path, or dynamic file path.
func analyzePosixSourceOrProcSub(argv []string, rawSeg string, curPrevPipedOut bool, hasHereDoc bool, hasHereStr bool) []*permission.Desktop {
	if len(argv) == 0 {
		return nil
	}
	var out []*permission.Desktop
	head := strings.TrimSpace(argv[0])
	base := normalizeWindowsLauncherBase(head)
	rawHasProcSub := strings.Contains(rawSeg, "<(")

	if head == "source" || head == "." {
		if rawHasProcSub || hasHereDoc || hasHereStr || curPrevPipedOut {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX source/dot execution")}
		}
		for _, a := range argv[1:] {
			if isPosixStdinDevicePath(a) || strings.ContainsRune(a, '$') || strings.Contains(a, "<(") {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX source/dot target")}
			}
		}
		return nil
	}

	isExecConsumer := isWindowsPosixShellWrapper(head) ||
		base == "dash" || base == "zsh" || base == "ash" || base == "ksh" ||
		isPosixScriptInterpreter(head) ||
		isWindowsCmdLauncher(head) ||
		isWindowsPowerShellLauncher(head) ||
		isWindowsWSLWrapper(head)
	if isExecConsumer && rawHasProcSub && hasPosixProcessSubArg(argv[1:]) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX process substitution execution"))
	}
	if hasHereDoc && isStdinExecutingCommand(argv) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX here-doc stdin execution"))
	}
	if hasPosixInputFileRedir(argv[1:]) && isStdinExecutingCommand(argv) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX redirected stdin execution"))
	}
	return out
}

// extractPosixAppendAssignment parses bash `NAME+=VALUE` append assignments.
func extractPosixAppendAssignment(tok string) (name string, val string, ok bool) {
	idx := strings.Index(tok, "+=")
	if idx <= 0 {
		return "", "", false
	}
	name = tok[:idx]
	if !isValidPosixVarName(name) {
		return "", "", false
	}
	return name, tok[idx+2:], true
}

// extractPosixVarMutations classifies POSIX segments that mutate variables via
// `printf -v`, `read`, `mapfile`/`readarray`, `unset`, or `NAME+=VALUE` so
// stale static bindings in `vars` are updated or invalidated.
func extractPosixVarMutations(segArgv []string) (tainted []string, appends map[string]string, mutatedHome bool, isMutOnly bool) {
	if len(segArgv) == 0 {
		return nil, nil, false, false
	}
	firstLow := asciiLowerString(strings.TrimSpace(segArgv[0]))
	switch firstLow {
	case "printf":
		if len(segArgv) < 2 {
			return nil, nil, false, false
		}
		t := strings.TrimSpace(segArgv[1])
		var targetVar string
		if t == "-v" && len(segArgv) >= 3 {
			targetVar = strings.TrimSpace(segArgv[2])
		} else if strings.HasPrefix(t, "-v") && len(t) > 2 {
			targetVar = strings.TrimSpace(t[2:])
		}
		if idx := strings.IndexByte(targetVar, '['); idx > 0 {
			targetVar = targetVar[:idx]
		}
		if isValidPosixVarName(targetVar) {
			return []string{targetVar}, nil, targetVar == "HOME", true
		}
		return nil, nil, false, false
	case "read":
		for i := 1; i < len(segArgv); i++ {
			t := strings.TrimSpace(segArgv[i])
			if t == "" || t == "--" {
				continue
			}
			if strings.HasPrefix(t, "<") || strings.HasPrefix(t, ">") {
				break
			}
			if strings.HasPrefix(t, "-") && t != "-" {
				for j := 1; j < len(t); j++ {
					switch t[j] {
					case 'a':
						var arrName string
						if j+1 < len(t) {
							arrName = t[j+1:]
						} else if i+1 < len(segArgv) {
							i++
							arrName = strings.TrimSpace(segArgv[i])
						}
						if isValidPosixVarName(arrName) {
							tainted = append(tainted, arrName)
							if arrName == "HOME" {
								mutatedHome = true
							}
						}
						j = len(t)
					case 'd', 'i', 'n', 'N', 'p', 't', 'u':
						if j+1 >= len(t) && i+1 < len(segArgv) {
							i++
						}
						j = len(t)
					}
				}
				continue
			}
			if isValidPosixVarName(t) {
				tainted = append(tainted, t)
				if t == "HOME" {
					mutatedHome = true
				}
			}
		}
		if len(tainted) == 0 {
			tainted = []string{"REPLY"}
		}
		return tainted, nil, mutatedHome, true
	case "mapfile", "readarray":
		for i := 1; i < len(segArgv); i++ {
			t := strings.TrimSpace(segArgv[i])
			if t == "" || t == "--" {
				continue
			}
			if strings.HasPrefix(t, "<") || strings.HasPrefix(t, ">") {
				break
			}
			if strings.HasPrefix(t, "-") && t != "-" {
				for j := 1; j < len(t); j++ {
					switch t[j] {
					case 'd', 'n', 'O', 's', 'u', 'C', 'c':
						if j+1 >= len(t) && i+1 < len(segArgv) {
							i++
						}
						j = len(t)
					}
				}
				continue
			}
			if isValidPosixVarName(t) {
				tainted = append(tainted, t)
				if t == "HOME" {
					mutatedHome = true
				}
			}
		}
		if len(tainted) == 0 {
			tainted = []string{"MAPFILE"}
		}
		return tainted, nil, mutatedHome, true
	case "unset":
		for i := 1; i < len(segArgv); i++ {
			t := strings.TrimSpace(segArgv[i])
			if t == "" || t == "--" || strings.HasPrefix(t, "-") {
				continue
			}
			if isValidPosixVarName(t) {
				tainted = append(tainted, t)
				if t == "HOME" {
					mutatedHome = true
				}
			}
		}
		return tainted, nil, mutatedHome, len(tainted) > 0
	case "export", "local", "declare", "typeset", "readonly":
		idx := 1
		for idx < len(segArgv) {
			t := strings.TrimSpace(segArgv[idx])
			if t == "--" {
				idx++
				break
			}
			if len(t) >= 2 && (t[0] == '-' || t[0] == '+') {
				idx++
				continue
			}
			break
		}
		sawAppend := false
		for j := idx; j < len(segArgv); j++ {
			if name, val, ok := extractPosixAppendAssignment(segArgv[j]); ok {
				sawAppend = true
				if appends == nil {
					appends = make(map[string]string)
				}
				appends[name] = val
				if name == "HOME" {
					mutatedHome = true
				}
			} else if name, _, ok := extractPosixAssignmentBinding(segArgv[j]); ok {
				tainted = append(tainted, name)
				if name == "HOME" {
					mutatedHome = true
				}
			} else if !isValidPosixVarName(segArgv[j]) {
				return nil, nil, mutatedHome, false
			}
		}
		if sawAppend {
			return tainted, appends, mutatedHome, true
		}
		return nil, nil, false, false
	}
	sawAppend := false
	for _, tok := range segArgv {
		if _, _, ok := extractPosixAppendAssignment(tok); ok {
			sawAppend = true
			continue
		}
		if !isPosixEnvAssignment(tok) {
			return nil, nil, false, false
		}
	}
	if !sawAppend {
		return nil, nil, false, false
	}
	appends = make(map[string]string, len(segArgv))
	for _, tok := range segArgv {
		if name, val, ok := extractPosixAppendAssignment(tok); ok {
			appends[name] = val
			if name == "HOME" {
				mutatedHome = true
			}
		} else if name, _, ok := extractPosixAssignmentBinding(tok); ok {
			tainted = append(tainted, name)
			if name == "HOME" {
				mutatedHome = true
			}
		}
	}
	return tainted, appends, mutatedHome, true
}

// tokenHasBraceExpansionSyntax reports whether a token contains bash brace
// expansion syntax (`{a,b}`, `{1P,}`, `{a..z}`) outside `${...}` parameter
// expansions.
func tokenHasBraceExpansionSyntax(tok string) bool {
	if !strings.ContainsRune(tok, '{') || !strings.ContainsRune(tok, '}') {
		return false
	}
	for i := 0; i < len(tok); i++ {
		if tok[i] != '{' {
			continue
		}
		if i > 0 && tok[i-1] == '$' {
			continue
		}
		depth := 1
		hasCommaOrSeq := false
		for j := i + 1; j < len(tok) && depth > 0; j++ {
			switch tok[j] {
			case '{':
				depth++
			case '}':
				depth--
				if depth == 0 && hasCommaOrSeq {
					return true
				}
			case ',':
				if depth == 1 {
					hasCommaOrSeq = true
				}
			case '.':
				if depth == 1 && j+1 < len(tok) && tok[j+1] == '.' {
					hasCommaOrSeq = true
				}
			}
		}
	}
	return false
}

// rawSegHeadHasUnquotedBraceExpansion reports whether the executable word of
// a raw POSIX segment (after optional leading grouping tokens or `VAR=VAL`
// environment assignments) contains an unquoted bash brace expansion
// (`{1P,}assword`, `1{P,p}assword`) while allowing quoted literals and
// non-command arguments such as `echo {a,b}`.
func rawSegHeadHasUnquotedBraceExpansion(rawSeg string) bool {
	s := strings.TrimSpace(rawSeg)
	if !strings.ContainsRune(s, '{') {
		return false
	}
	for {
		s = strings.TrimSpace(s)
		if strings.HasPrefix(s, "{ ") || strings.HasPrefix(s, "{\t") || strings.HasPrefix(s, "( ") || strings.HasPrefix(s, "(\t") {
			s = s[2:]
			continue
		}
		// Scan the next word respecting quotes and backslash escapes.
		inQuote := byte(0)
		braceDepth := 0
		hasUnquotedBraceExpand := false
		end := len(s)
		for i := 0; i < len(s); i++ {
			ch := s[i]
			if inQuote == '\'' {
				if ch == '\'' {
					inQuote = 0
				}
				continue
			}
			if inQuote == '"' {
				if ch == '\\' && i+1 < len(s) {
					i++
					continue
				}
				if ch == '"' {
					inQuote = 0
				}
				continue
			}
			if ch == '\\' && i+1 < len(s) {
				i++
				continue
			}
			if ch == '\'' || ch == '"' {
				inQuote = ch
				continue
			}
			if (ch == ' ' || ch == '\t') && braceDepth == 0 {
				end = i
				break
			}
			switch ch {
			case '{':
				if i == 0 || s[i-1] != '$' {
					braceDepth++
				}
			case '}':
				if braceDepth > 0 {
					braceDepth--
					if braceDepth == 0 && hasUnquotedBraceExpand {
						return true
					}
				}
			case ',':
				if braceDepth == 1 {
					hasUnquotedBraceExpand = true
				}
			case '.':
				if braceDepth == 1 && i+1 < len(s) && s[i+1] == '.' {
					hasUnquotedBraceExpand = true
				}
			}
		}
		word := s[:end]
		if end < len(s) && isPosixEnvAssignment(word) {
			s = s[end:]
			continue
		}
		return false
	}
}

// decodePosixAnsiCQuoted decodes a POSIX ANSI-C $'...' literal starting at
// raw[start] == '$' followed by a single quote, returning the decoded string
// and the index of the closing single quote.
func decodePosixAnsiCQuoted(raw string, start int) (string, int, bool) {
	if start+2 >= len(raw) || raw[start] != '$' || raw[start+1] != '\'' {
		return "", start, false
	}
	var b strings.Builder
	for i := start + 2; i < len(raw); i++ {
		ch := raw[i]
		if ch == '\'' {
			return b.String(), i, true
		}
		if ch != '\\' || i+1 >= len(raw) {
			b.WriteByte(ch)
			continue
		}
		i++
		switch raw[i] {
		case '\\', '\'', '"', '?':
			b.WriteByte(raw[i])
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case 't':
			b.WriteByte('\t')
		case 'a':
			b.WriteByte('\a')
		case 'b':
			b.WriteByte('\b')
		case 'f':
			b.WriteByte('\f')
		case 'v':
			b.WriteByte('\v')
		case 'e', 'E':
			b.WriteByte(0x1b)
		case 'x':
			val := byte(0)
			digits := 0
			for digits < 2 && i+1 < len(raw) {
				d, ok := hexNibble(raw[i+1])
				if !ok {
					break
				}
				val = val*16 + d
				i++
				digits++
			}
			if digits > 0 {
				b.WriteByte(val)
			}
		case 'u', 'U':
			maxD := 4
			if raw[i] == 'U' {
				maxD = 8
			}
			val := rune(0)
			digits := 0
			for digits < maxD && i+1 < len(raw) {
				d, ok := hexNibble(raw[i+1])
				if !ok {
					break
				}
				val = val*16 + rune(d)
				i++
				digits++
			}
			if digits > 0 {
				b.WriteRune(val)
			}
		case '0', '1', '2', '3', '4', '5', '6', '7':
			val := raw[i] - '0'
			for digits := 1; digits < 3 && i+1 < len(raw); digits++ {
				if raw[i+1] < '0' || raw[i+1] > '7' {
					break
				}
				val = val*8 + (raw[i+1] - '0')
				i++
			}
			b.WriteByte(val)
		default:
			b.WriteByte(raw[i])
		}
	}
	return "", start, false
}

func hexNibble(c byte) (byte, bool) {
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
