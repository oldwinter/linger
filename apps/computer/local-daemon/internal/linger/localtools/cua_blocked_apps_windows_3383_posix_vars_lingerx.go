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
// assignments (`a=1`, `a+=1`, `a[0]=1`, `a++`, `++a`, `a--`, `--a`) in
// `let` / `((...))` / `$((...))`.
func extractPosixArithMutatedVars(expr string) []string {
	vars, _ := extractPosixArithMutatedVarsDetailed(expr)
	return vars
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
		mf := parsePosixMapfileArgs(segArgv, nil)
		return mf.tainted, nil, mf.mutatedHome, false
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
		case 'c':
			if i+1 < len(raw) {
				i++
				b.WriteByte(raw[i] & 0x1f)
			}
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

type posixMapfileParseResult struct {
	tainted          []string
	mutatedHome      bool
	callbacks        []string
	callbackFlags    []uint8
	hasDynamicOption bool
	hasDynamicTarget bool
}

// extractPosixHereStringsDetailed extracts unquoted `<<<` here-string
// operands from a tokenized POSIX segment while preserving each operand's
// quoting flags so callers can distinguish single-quoted literals from
// double-quoted or unquoted strings that perform command substitution.
func extractPosixHereStringsDetailed(argv []string, quoted []bool, flags []uint8) (cleanArgv []string, cleanQuoted []bool, cleanFlags []uint8, hereStrings []string, hereStringFlags []uint8) {
	hasHere := false
	for i, tok := range argv {
		if i < len(quoted) && quoted[i] {
			continue
		}
		if _, matched := cutPosixHereStringToken(tok); matched {
			hasHere = true
			break
		}
	}
	if !hasHere {
		return argv, quoted, flags, nil, nil
	}
	cleanArgv = make([]string, 0, len(argv))
	if len(quoted) > 0 {
		cleanQuoted = make([]bool, 0, len(quoted))
	}
	if len(flags) > 0 {
		cleanFlags = make([]uint8, 0, len(flags))
	}
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		isQ := i < len(quoted) && quoted[i]
		if !isQ {
			if attached, matched := cutPosixHereStringToken(tok); matched {
				if attached != "" {
					var hf uint8
					if i < len(flags) {
						hf = flags[i]
					}
					hereStrings = append(hereStrings, attached)
					hereStringFlags = append(hereStringFlags, hf)
				} else if i+1 < len(argv) {
					var hf uint8
					if i+1 < len(flags) {
						hf = flags[i+1]
					}
					hereStrings = append(hereStrings, argv[i+1])
					hereStringFlags = append(hereStringFlags, hf)
					i++
				}
				continue
			}
		}
		cleanArgv = append(cleanArgv, tok)
		if len(quoted) > 0 {
			cleanQuoted = append(cleanQuoted, isQ)
		}
		if len(flags) > 0 && i < len(flags) {
			cleanFlags = append(cleanFlags, flags[i])
		}
	}
	return cleanArgv, cleanQuoted, cleanFlags, hereStrings, hereStringFlags
}

// parsePosixMapfileArgs parses bash `mapfile` / `readarray` options and target
// array variables, capturing every `-C <callback>` argument (including attached
// `-C<cb>` and bundled short flags like `-tC <cb>` / `-tC<cb>` while respecting
// `--` end-of-options and option arguments such as `-dC` or `-d' '`).
func parsePosixMapfileArgs(argv []string, flags []uint8) posixMapfileParseResult {
	var res posixMapfileParseResult
	endOfOpts := false
	for i := 1; i < len(argv); i++ {
		rawTok := argv[i]
		if rawTok == "" {
			continue
		}
		var tokFlag uint8
		if i < len(flags) {
			tokFlag = flags[i]
		}
		isQuoted := tokFlag&posixTokQuoted != 0
		isSingleOnly := tokFlag&posixTokSingleQuotedOnly != 0
		if !endOfOpts {
			if rawTok == "--" {
				endOfOpts = true
				continue
			}
			trimmed := strings.TrimSpace(rawTok)
			if !isQuoted && (strings.HasPrefix(trimmed, "<") || strings.HasPrefix(trimmed, ">")) {
				break
			}
			if strings.HasPrefix(rawTok, "-") && rawTok != "-" {
				for j := 1; j < len(rawTok); j++ {
					switch rawTok[j] {
					case 'C':
						var cb string
						cbFlag := tokFlag
						if j+1 < len(rawTok) {
							cb = rawTok[j+1:]
						} else if i+1 < len(argv) {
							i++
							cb = argv[i]
							if i < len(flags) {
								cbFlag = flags[i]
							} else {
								cbFlag = 0
							}
						}
						res.callbacks = append(res.callbacks, cb)
						res.callbackFlags = append(res.callbackFlags, cbFlag)
						j = len(rawTok)
					case 'd', 'n', 'O', 's', 'u', 'c':
						if j+1 >= len(rawTok) && i+1 < len(argv) {
							i++
						}
						j = len(rawTok)
					case 't':
						// No-argument flag; continue scanning bundled short flags.
					case '$', '`':
						if !isSingleOnly {
							res.hasDynamicOption = true
						}
						j = len(rawTok)
					default:
						if !isSingleOnly && rawTok[j] == '{' && tokenHasBraceExpansionSyntax(rawTok) && (len(flags) == 0 || tokFlag&posixTokUnquotedBrace != 0) {
							res.hasDynamicOption = true
							j = len(rawTok)
						}
					}
				}
				continue
			}
			if !isSingleOnly && strings.ContainsAny(rawTok, "$`") {
				res.hasDynamicOption = true
				continue
			}
			if tokenHasBraceExpansionSyntax(rawTok) && (len(flags) == 0 || tokFlag&posixTokUnquotedBrace != 0) {
				res.hasDynamicOption = true
				continue
			}
			endOfOpts = true
		}
		target := strings.TrimSpace(rawTok)
		if isValidPosixVarName(target) {
			res.tainted = append(res.tainted, target)
			if target == "HOME" {
				res.mutatedHome = true
			}
		} else if !isSingleOnly && strings.ContainsAny(target, "$`") {
			res.hasDynamicTarget = true
		}
	}
	if len(res.tainted) == 0 {
		res.tainted = []string{"MAPFILE"}
	}
	return res
}

func isPosixInertMapfileCallbackHead(head string) bool {
	switch head {
	case "echo", "true", "false", ":":
		return true
	default:
		return false
	}
}

// extractPosixShadowedInertFuncDef detects bash function definitions that
// shadow one of the inert mapfile callback builtins (`echo`, `true`, `false`,
// `:`), including compact `echo(){` and non-identifier `:()` forms not matched
// by identifier-only function header checks.
func extractPosixShadowedInertFuncDef(argv []string) string {
	if len(argv) == 0 {
		return ""
	}
	first := strings.TrimSpace(argv[0])
	if first == "function" && len(argv) > 1 {
		cand := strings.TrimSpace(argv[1])
		cand = strings.TrimSuffix(cand, "{")
		cand = strings.TrimSuffix(cand, "()")
		if isPosixInertMapfileCallbackHead(cand) {
			return cand
		}
		return ""
	}
	if idx := strings.Index(first, "()"); idx > 0 {
		cand := first[:idx]
		if isPosixInertMapfileCallbackHead(cand) {
			return cand
		}
	}
	if len(argv) > 1 && strings.HasPrefix(strings.TrimSpace(argv[1]), "()") && isPosixInertMapfileCallbackHead(first) {
		return first
	}
	return ""
}

// analyzePosixMapfileCallback enforces a strict fail-closed positive allowlist
// on bash `mapfile`/`readarray -C <callback>` strings. Because bash executes
// `"<callback> <index> '<line>'"` via `evalstring()`, only non-empty,
// metacharacter-free callbacks whose unshadowed command head is strictly one of
// `echo`, `true`, `false`, or `:` are allowed; everything else fails closed.
func analyzePosixMapfileCallback(cb string, shadowedCmds map[string]bool, aliases map[string]string, forceFailClosed bool) []*permission.Desktop {
	if forceFailClosed {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic or shadowed POSIX mapfile/readarray -C callback")}
	}
	trimmed := strings.Trim(cb, " \t")
	if trimmed == "" {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("empty POSIX mapfile/readarray -C callback")}
	}
	for i := 0; i < len(trimmed); i++ {
		b := trimmed[i]
		if (b < 0x20 && b != '\t') || b == 0x7f {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("non-inert POSIX mapfile/readarray -C callback")}
		}
		switch b {
		case '`', '$', ';', '|', '&', '(', ')', '{', '}', '<', '>', '*', '?', '[', ']', '~', '\\', '\'', '"':
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("non-inert POSIX mapfile/readarray -C callback")}
		}
	}
	headEnd := strings.IndexAny(trimmed, " \t")
	head := trimmed
	if headEnd >= 0 {
		head = trimmed[:headEnd]
	}
	if !isPosixInertMapfileCallbackHead(head) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("non-inert POSIX mapfile/readarray -C callback")}
	}
	if (shadowedCmds != nil && shadowedCmds[head]) || (aliases != nil && aliases[head] != "") {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("shadowed POSIX mapfile/readarray -C callback")}
	}
	return nil
}

// inspectPosixMapfileRedirs fails closed when a `mapfile`/`readarray`
// here-string operand is not single-quoted and contains active command or
// arithmetic substitution syntax (`$(...)` or backticks).
func inspectPosixMapfileRedirs(hereStrings []string, hereStringFlags []uint8) []*permission.Desktop {
	for i, hs := range hereStrings {
		if i < len(hereStringFlags) && hereStringFlags[i]&posixTokSingleQuotedOnly != 0 {
			continue
		}
		if strings.Contains(hs, "$(") || strings.ContainsRune(hs, '`') {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX mapfile here-string command substitution")}
		}
	}
	return nil
}
