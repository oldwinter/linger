package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// isPosixStdinDevicePath reports whether raw names standard input (`-`,
// `/dev/stdin`, `/dev/fd/0`, `/proc/self/fd/0`, or `/proc/thread-self/fd/0`),
// after canonicalizing redundant slashes, `.`/`..`, and leading zeros.
func isPosixStdinDevicePath(raw string) bool {
	return isPosixStdinDevicePathCanonical(raw)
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
		if isPosixInputRedirToken(tok) {
			return true
		}
	}
	return false
}

// analyzePosixSourceOrProcSub fails closed when `source`/`.` or any shell/
// script interpreter consumes a process substitution `<(...)`, stdin/FD device
// path, or dynamic file path.
func analyzePosixSourceOrProcSub(argv []string, rawSeg string, curPrevPipedOut bool, hasHereDoc bool, hasHereStr bool, hadInputRedir bool) []*permission.Desktop {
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
			if isPosixFDOrStdinDevicePath(a) || strings.ContainsRune(a, '$') || strings.Contains(a, "<(") {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX source/dot target")}
			}
		}
		return nil
	}

	isExecConsumer := isWindowsPosixShellWrapper(head) ||
		base == "dash" || base == "zsh" || base == "ash" || base == "ksh" || base == "mksh" || base == "rbash" ||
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
	if (hadInputRedir || hasPosixInputFileRedir(argv[1:])) && isStdinExecutingCommand(argv) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX redirected stdin execution"))
	}
	if !hasHereStr && isExecConsumer {
		for _, a := range argv[1:] {
			if isPosixNonZeroFDDevicePath(a) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX non-zero fd script execution"))
				break
			}
		}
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

// extractPosixArithMutatedVars extracts variable names mutated by arithmetic
// assignments (`a=1`, `a+=1`, `a++`, `++a`, `a--`, `--a`) in `let` / `((...))`.
func extractPosixArithMutatedVars(expr string) []string {
	var out []string
	n := len(expr)
	for i := 0; i < n; i++ {
		c := expr[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_') {
			continue
		}
		j := i + 1
		for j < n && isASCIIIdentChar(expr[j]) {
			j++
		}
		name := expr[i:j]
		prev := i - 1
		for prev >= 0 && (expr[prev] == ' ' || expr[prev] == '\t') {
			prev--
		}
		preIncDec := prev >= 1 && ((expr[prev] == '+' && expr[prev-1] == '+') || (expr[prev] == '-' && expr[prev-1] == '-'))
		next := j
		for next < n && (expr[next] == ' ' || expr[next] == '\t') {
			next++
		}
		mut := preIncDec
		if !mut && next < n {
			switch expr[next] {
			case '=':
				if next+1 >= n || expr[next+1] != '=' {
					mut = true
				}
			case '+', '-':
				if next+1 < n && (expr[next+1] == expr[next] || expr[next+1] == '=') {
					mut = true
				}
			case '*', '/', '%', '&', '|', '^':
				if next+1 < n && expr[next+1] == '=' {
					mut = true
				}
			case '<', '>':
				if next+2 < n && expr[next+1] == expr[next] && expr[next+2] == '=' {
					mut = true
				}
			}
		}
		if mut && isValidPosixVarName(name) {
			out = append(out, name)
		}
		i = j - 1
	}
	return out
}

// extractPosixVarMutations classifies POSIX segments that mutate variables via
// `printf -v`, `read`, `mapfile`/`readarray`, `unset`, `getopts`,
// `[[ ... =~ ... ]]`, `let`/`((...))`, bash array assignments (`a=(...)`), or
// `NAME+=VALUE` so stale static bindings in `vars` are updated or invalidated.
func extractPosixVarMutations(segArgv []string) (tainted []string, appends map[string]string, mutatedHome bool, isMutOnly bool) {
	if len(segArgv) == 0 {
		return nil, nil, false, false
	}
	firstLow := asciiLowerString(strings.TrimSpace(segArgv[0]))
	switch firstLow {
	case "[[":
		for _, tok := range segArgv[1:] {
			if strings.TrimSpace(tok) == "=~" {
				return []string{"BASH_REMATCH"}, nil, false, true
			}
		}
		return nil, nil, false, false
	case "getopts":
		tainted = []string{"OPTARG", "OPTIND"}
		idx := 1
		if idx < len(segArgv) && strings.TrimSpace(segArgv[idx]) == "--" {
			idx++
		}
		// `getopts optstring name [arg ...]`
		if idx+1 < len(segArgv) {
			target := strings.TrimSpace(segArgv[idx+1])
			if isValidPosixVarName(target) {
				tainted = append(tainted, target)
				if target == "HOME" {
					mutatedHome = true
				}
			}
		}
		return tainted, nil, mutatedHome, true
	case "let":
		for _, arg := range segArgv[1:] {
			for _, v := range extractPosixArithMutatedVars(arg) {
				tainted = append(tainted, v)
				if v == "HOME" {
					mutatedHome = true
				}
			}
		}
		return tainted, nil, mutatedHome, len(tainted) > 0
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
		if idx < len(segArgv) {
			if name, val, ok := extractPosixAssignmentBinding(segArgv[idx]); ok && strings.HasPrefix(val, "(") {
				return []string{name}, nil, name == "HOME", true
			}
			if name, val, ok := extractPosixAppendAssignment(segArgv[idx]); ok && strings.HasPrefix(val, "(") {
				return []string{name}, nil, name == "HOME", true
			}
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
	if strings.HasPrefix(firstLow, "((") {
		for _, v := range extractPosixArithMutatedVars(strings.Join(segArgv, " ")) {
			tainted = append(tainted, v)
			if v == "HOME" {
				mutatedHome = true
			}
		}
		return tainted, nil, mutatedHome, len(tainted) > 0
	}
	// Multi-token bash array assignment (`a=( 1Pass word )`, `b=1 a=( 1Pass )`, `a+=( 1Pass )`).
	for i := 0; i < len(segArgv); i++ {
		_, val, ok := extractPosixAssignmentBinding(segArgv[i])
		if !ok {
			_, val, ok = extractPosixAppendAssignment(segArgv[i])
		}
		if !ok {
			break
		}
		if strings.HasPrefix(val, "(") {
			var arrTainted []string
			for k := 0; k <= i; k++ {
				n, _, okN := extractPosixAssignmentBinding(segArgv[k])
				if !okN {
					n, _, okN = extractPosixAppendAssignment(segArgv[k])
				}
				if okN {
					arrTainted = append(arrTainted, n)
					if n == "HOME" {
						mutatedHome = true
					}
				}
			}
			return arrTainted, nil, mutatedHome, true
		}
	}
	sawAppend := false
	sawArrayElem := false
	for _, tok := range segArgv {
		if _, _, ok := extractPosixAppendAssignment(tok); ok {
			sawAppend = true
			continue
		}
		if _, ok := extractPosixArrayElemAssignName(tok); ok {
			sawArrayElem = true
			continue
		}
		if !isPosixEnvAssignment(tok) {
			return nil, nil, false, false
		}
	}
	if !sawAppend && !sawArrayElem {
		return nil, nil, false, false
	}
	if sawAppend {
		appends = make(map[string]string, len(segArgv))
	}
	for _, tok := range segArgv {
		if name, val, ok := extractPosixAppendAssignment(tok); ok {
			appends[name] = val
			if name == "HOME" {
				mutatedHome = true
			}
		} else if name, ok := extractPosixArrayElemAssignName(tok); ok {
			tainted = append(tainted, name)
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
	return tokenHasBraceExpansionSyntaxLinear(tok)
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
