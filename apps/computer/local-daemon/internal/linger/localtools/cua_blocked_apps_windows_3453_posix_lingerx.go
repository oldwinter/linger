package localtools

import (
	"strings"
)

const (
	posixTokQuoted uint8 = 1 << iota
	posixTokSingleQuotedOnly
	posixTokActiveDollar
	posixTokUnquotedBrace
	posixTokUnquotedGlob
	posixTokFromUnquotedVar
)

// isPosixNumericFD reports whether s is a non-empty ASCII numeric file
// descriptor (1 to 4 digits, e.g. "0", "3", "10").
func isPosixNumericFD(s string) bool {
	if len(s) == 0 || len(s) > 4 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// isPosixNonZeroFDDevicePath reports whether raw names a non-zero POSIX file
// descriptor device path (`/dev/fd/<n>`, `/proc/self/fd/<n>`,
// `/proc/thread-self/fd/<n>`, or `/proc/<pid>/fd/<n>` with n > 0), after
// canonicalizing redundant slashes, `.`/`..`, and leading zeros.
func isPosixNonZeroFDDevicePath(raw string) bool {
	return isPosixNonZeroFDDevicePathCanonical(raw)
}

func isPosixAllDigits(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// isPosixFDOrStdinDevicePath reports whether raw names stdin or any numeric
// POSIX file descriptor path (`-`, `/dev/stdin`, `/dev/fd/<n>`,
// `/proc/self/fd/<n>`, `/proc/thread-self/fd/<n>`, `/proc/<pid>/fd/<n>`).
func isPosixFDOrStdinDevicePath(raw string) bool {
	return isPosixStdinDevicePath(raw) || isPosixNonZeroFDDevicePath(raw)
}

// cutPosixHereStringToken splits a POSIX here-string token (`<<<`, `0<<<`,
// `3<<<`, `<<<word`, `3<<<word`) into its attached payload (empty if the
// operand is in the next argv element) and matched=true.
func cutPosixHereStringToken(tok string) (attachedPayload string, matched bool) {
	idx := strings.Index(tok, "<<<")
	if idx < 0 {
		return "", false
	}
	if idx > 0 && !isPosixNumericFD(tok[:idx]) {
		return "", false
	}
	return tok[idx+3:], true
}

// isPosixHereDocToken reports whether tok is a POSIX here-doc redirection
// operator (`<<`, `<<-`, `0<<`, `0<<-`, `3<<`, `3<<-`).
func isPosixHereDocToken(tok string) bool {
	idx := strings.Index(tok, "<<")
	if idx < 0 {
		return false
	}
	if idx > 0 && !isPosixNumericFD(tok[:idx]) {
		return false
	}
	rest := tok[idx+2:]
	return rest == "" || rest == "-"
}

// isPosixInputRedirToken reports whether tok is an input file redirection
// (`<`, `<file`, `0<`, `3<`, `3<file`) excluding `<<`, `<<<`, and `<(`.
func isPosixInputRedirToken(tok string) bool {
	idx := strings.IndexByte(tok, '<')
	if idx < 0 {
		return false
	}
	if idx > 0 && !isPosixNumericFD(tok[:idx]) {
		return false
	}
	rest := tok[idx+1:]
	if strings.HasPrefix(rest, "<") || strings.HasPrefix(rest, "(") {
		return false
	}
	return true
}

func isPosixPrlimitResourceValue(tok string) bool {
	if tok == "" || strings.HasPrefix(tok, "-") {
		return false
	}
	low := asciiLowerString(tok)
	if low == "unlimited" {
		return true
	}
	hasDigitOrColon := false
	for i := 0; i < len(low); i++ {
		c := low[i]
		if (c >= '0' && c <= '9') || c == ':' {
			hasDigitOrColon = true
			continue
		}
		if c == 'u' && strings.HasPrefix(low[i:], "unlimited") {
			i += len("unlimited") - 1
			hasDigitOrColon = true
			continue
		}
		return false
	}
	return hasDigitOrColon
}

func isPosixSetarchName(tok string) bool {
	switch asciiLowerString(strings.TrimSpace(tok)) {
	case "linux32", "linux64", "x86_64", "amd64", "i386", "i486", "i586", "i686",
		"aarch64", "arm64", "arm", "armv7l", "armv8l", "ppc", "ppc64", "ppc64le",
		"s390", "s390x", "sparc", "sparc64", "mips", "mips64", "riscv32", "riscv64",
		"uname26", "parisc", "parisc64", "loongarch64":
		return true
	default:
		return false
	}
}

// skipPosixExtraWrapperPrefix skips transparent POSIX command wrappers added
// for issue #3453 (`ionice`, `taskset`, `prlimit`, `setarch`, `linux32`,
// `linux64`, `/usr/bin/time`, `unbuffer`, `chrt`) along with their flags and
// required positional operands (mask/arch/priority).
func skipPosixExtraWrapperPrefix(argv []string, idx int) (int, bool) {
	if idx >= len(argv) {
		return idx, false
	}
	base := asciiLowerString(normalizeWindowsLauncherBase(strings.TrimSpace(argv[idx])))
	switch base {
	case "ionice":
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
			if strings.HasPrefix(t, "--") {
				if (t == "--class" || t == "--classdata" || t == "--pid" || t == "--pgid" || t == "--uid") && idx+1 < len(argv) {
					idx += 2
					continue
				}
				idx++
				continue
			}
			takesNext := false
			for j := 1; j < len(t); j++ {
				if strings.IndexByte("cnpPu", t[j]) >= 0 {
					if j+1 >= len(t) {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				idx++
			}
		}
		return idx, true
	case "taskset":
		idx++
		pidMode := false
		hasInlineList := false
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if t == "-p" || t == "--pid" || (!strings.HasPrefix(t, "--") && strings.ContainsRune(t[1:], 'p')) {
				pidMode = true
			}
			if strings.HasPrefix(t, "--cpu-list=") {
				hasInlineList = true
			}
			idx++
		}
		if !pidMode && !hasInlineList && idx < len(argv) {
			// Skip required bitmask or CPU-list positional before <command>.
			idx++
		}
		return idx, true
	case "prlimit":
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
			if strings.HasPrefix(t, "--") {
				if (t == "--pid" || t == "--output") && idx+1 < len(argv) {
					idx += 2
					continue
				}
				idx++
				continue
			}
			if (t == "-p" || t == "-o") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			if len(t) == 2 && strings.IndexByte("cdefilmnqrstuvxy", t[1]) >= 0 &&
				idx+2 < len(argv) && isPosixPrlimitResourceValue(strings.TrimSpace(argv[idx+1])) {
				idx += 2
				continue
			}
			idx++
		}
		return idx, true
	case "setarch", "linux32", "linux64":
		idx++
		if base == "setarch" && idx < len(argv) {
			first := strings.TrimSpace(argv[idx])
			if first != "" && !strings.HasPrefix(first, "-") && (isPosixSetarchName(first) || idx+1 < len(argv)) {
				idx++
			}
		}
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if (t == "-p" || t == "--pid") && idx+1 < len(argv) {
				idx += 2
				continue
			}
			idx++
		}
		return idx, true
	case "time":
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
			if strings.HasPrefix(t, "--") {
				if (t == "--format" || t == "--output") && idx+1 < len(argv) {
					idx += 2
					continue
				}
				idx++
				continue
			}
			takesNext := false
			for j := 1; j < len(t); j++ {
				if t[j] == 'f' || t[j] == 'o' {
					if j+1 >= len(t) {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				idx++
			}
		}
		return idx, true
	case "unbuffer":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if t == "-p" {
				idx++
				continue
			}
			break
		}
		return idx, true
	case "chrt":
		idx++
		pidMode := false
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if !strings.HasPrefix(t, "-") || t == "-" {
				break
			}
			if strings.HasPrefix(t, "--") {
				if t == "--pid" {
					pidMode = true
				}
				if (t == "--sched-runtime" || t == "--sched-period" || t == "--sched-deadline") && idx+1 < len(argv) {
					idx += 2
					continue
				}
				idx++
				continue
			}
			takesNext := false
			for j := 1; j < len(t); j++ {
				if t[j] == 'p' {
					pidMode = true
				}
				if t[j] == 'T' || t[j] == 'P' || t[j] == 'D' {
					if j+1 >= len(t) {
						takesNext = true
					}
					break
				}
			}
			idx++
			if takesNext && idx < len(argv) {
				idx++
			}
		}
		if !pidMode && idx < len(argv) && isPosixAllDigits(strings.TrimSpace(argv[idx])) {
			idx++
		}
		return idx, true
	default:
		return skipPosix3562WrapperPrefix(argv, idx)
	}
}

type posixVarControlInfo struct {
	wasConditional bool
	forLoopVars    []string
	definedFunc    string
	openedFuncBody bool
	hadInputRedir  bool
	hadFDTarget    bool
}

// stripPosixVarControlPrefixes strips shell control-flow keywords and builtin/
// command prefixes BEFORE variable-mutation and binding extraction so
// `if true; then printf -v a ...`, `builtin printf -v a ...`,
// `for x in 1Pass; do ...`, and `if true; then a=1Pass; fi` all update or
// taint outer `vars` accurately.
func stripPosixVarControlPrefixes(argv []string, flags []uint8) ([]string, []uint8, posixVarControlInfo) {
	var info posixVarControlInfo
	idx := 0
	for idx < len(argv) {
		tok := strings.TrimSpace(argv[idx])
		if tok == "" {
			idx++
			continue
		}
		if !isPosixRedirTokenQuoted(flags, idx) {
			if consumesNext, isInput, isRedir, inlineTarget := matchPosixRedirToken(tok); isRedir {
				target := inlineTarget
				idx++
				if consumesNext && idx < len(argv) {
					target = argv[idx]
					idx++
				}
				if isInput && canonicalizePosixDevicePath(target) != "/dev/null" {
					info.hadInputRedir = true
				}
				if isPosixFDOrStdinDevicePath(target) {
					info.hadFDTarget = true
				}
				continue
			}
		}
		if idx < len(flags) && flags[idx]&posixTokQuoted != 0 {
			break
		}
		if fnName, nextIdx, openedBrace, ok := matchPosixFuncDefHeader(argv, idx); ok {
			info.wasConditional = true
			info.definedFunc = fnName
			if openedBrace {
				info.openedFuncBody = true
			}
			idx = nextIdx
			continue
		}
		low := asciiLowerString(tok)
		switch low {
		case "then", "elif", "else", "do":
			info.wasConditional = true
			idx++
			continue
		case "if", "fi", "while", "until", "done", "!":
			idx++
			continue
		case "coproc":
			idx++
			if idx+1 < len(argv) && isValidPosixVarName(strings.TrimSpace(argv[idx])) {
				nxt := strings.TrimSpace(argv[idx+1])
				nxtLow := asciiLowerString(nxt)
				if nxt == "{" || nxt == "(" || strings.HasPrefix(nxt, "{") || strings.HasPrefix(nxt, "(") ||
					nxtLow == "if" || nxtLow == "for" || nxtLow == "while" || nxtLow == "until" || nxtLow == "case" || nxtLow == "[[" {
					idx++
				}
			}
			if idx < len(argv) {
				t := strings.TrimSpace(argv[idx])
				if t == "{" || t == "(" {
					idx++
				}
			}
			continue
		case "for", "select":
			if idx+1 < len(argv) {
				varCand := strings.TrimSpace(argv[idx+1])
				if isValidPosixVarName(varCand) {
					info.forLoopVars = append(info.forLoopVars, varCand)
				}
			}
			doIdx := -1
			for j := idx + 1; j < len(argv); j++ {
				if strings.EqualFold(strings.TrimSpace(argv[j]), "do") {
					doIdx = j
					break
				}
			}
			if doIdx > idx && doIdx+1 < len(argv) {
				info.wasConditional = true
				idx = doIdx + 1
				continue
			}
			return nil, nil, info
		case "builtin":
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
				idx++
			}
			continue
		case "command":
			idx++
			for idx < len(argv) {
				t := strings.TrimSpace(argv[idx])
				if t == "--" {
					idx++
					break
				}
				if t == "-p" || t == "-v" || t == "-V" {
					idx++
					continue
				}
				break
			}
			continue
		case "time":
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "-p" {
				idx++
			}
			continue
		}
		break
	}
	if idx >= len(argv) {
		return nil, nil, info
	}
	var outFlags []uint8
	if idx < len(flags) {
		outFlags = flags[idx:]
	}
	return argv[idx:], outFlags, info
}

// extractPosixDeclareSpecialMutations handles `declare`/`typeset`/`local`
// namerefs (`-n r=a`) and attribute-transforming flags (`-l`, `-u`, `-c`, `-i`,
// `-a`, `-A`) so nameref writes and transformed variables always taint both
// the alias and target variable in outer tracking state.
func extractPosixDeclareSpecialMutations(segArgv []string) (tainted []string, newNamerefs map[string]string, taintAll bool, mutHome bool, handled bool) {
	if len(segArgv) < 2 {
		return nil, nil, false, false, false
	}
	head := asciiLowerString(strings.TrimSpace(segArgv[0]))
	if head != "declare" && head != "typeset" && head != "local" {
		return nil, nil, false, false, false
	}
	isNameref := false
	isTransformOrArray := false
	idx := 1
	for idx < len(segArgv) {
		t := strings.TrimSpace(segArgv[idx])
		if t == "--" {
			idx++
			break
		}
		if len(t) >= 2 && (t[0] == '-' || t[0] == '+') {
			if t[0] == '-' {
				for j := 1; j < len(t); j++ {
					switch t[j] {
					case 'n':
						isNameref = true
					case 'l', 'u', 'c', 'i', 'a', 'A':
						isTransformOrArray = true
					}
				}
			}
			idx++
			continue
		}
		break
	}
	if !isNameref && !isTransformOrArray {
		return nil, nil, false, false, false
	}
	for j := idx; j < len(segArgv); j++ {
		tok := segArgv[j]
		if name, val, ok := extractPosixAssignmentBinding(tok); ok {
			tainted = append(tainted, name)
			if name == "HOME" {
				mutHome = true
			}
			if isNameref {
				target := strings.TrimSpace(val)
				if bIdx := strings.IndexByte(target, '['); bIdx > 0 {
					target = target[:bIdx]
				}
				if isValidPosixVarName(target) {
					if newNamerefs == nil {
						newNamerefs = make(map[string]string)
					}
					newNamerefs[name] = target
					tainted = append(tainted, target)
					if target == "HOME" {
						mutHome = true
					}
				} else {
					taintAll = true
					mutHome = true
				}
			}
			continue
		}
		if name, _, ok := extractPosixAppendAssignment(tok); ok {
			tainted = append(tainted, name)
			if name == "HOME" {
				mutHome = true
			}
			if isNameref {
				taintAll = true
				mutHome = true
			}
			continue
		}
		varName := tok
		if bIdx := strings.IndexByte(varName, '['); bIdx > 0 {
			varName = varName[:bIdx]
		}
		if isValidPosixVarName(varName) {
			tainted = append(tainted, varName)
			if varName == "HOME" {
				mutHome = true
			}
		} else if isNameref {
			taintAll = true
			mutHome = true
		}
	}
	return tainted, newNamerefs, taintAll, mutHome, true
}

// extractPosixDefaultAssignVarNames finds `${VAR:=...}` or `${VAR=...}`
// side-effecting assignments in rawSeg so outer static bindings for VAR are
// invalidated.
func extractPosixDefaultAssignVarNames(rawSeg string) []string {
	if !strings.Contains(rawSeg, "${") || !strings.ContainsRune(rawSeg, '=') {
		return nil
	}
	var names []string
	for i := 0; i+3 < len(rawSeg); i++ {
		if rawSeg[i] != '$' || rawSeg[i+1] != '{' {
			continue
		}
		j := i + 2
		for j < len(rawSeg) && isASCIIIdentChar(rawSeg[j]) {
			j++
		}
		if j == i+2 || j >= len(rawSeg) {
			continue
		}
		if rawSeg[j] == '=' || (rawSeg[j] == ':' && j+1 < len(rawSeg) && rawSeg[j+1] == '=') {
			name := rawSeg[i+2 : j]
			if isValidPosixVarName(name) {
				names = append(names, name)
			}
		}
	}
	return names
}

// extractPosixArrayElemAssignName extracts the base variable name from a bash
// indexed/associative array element assignment such as `a[0]=1Pass` or
// `a[0]+=word` so stale `$a` bindings are invalidated.
func extractPosixArrayElemAssignName(tok string) (string, bool) {
	lb := strings.IndexByte(tok, '[')
	if lb <= 0 {
		return "", false
	}
	name := tok[:lb]
	if !isValidPosixVarName(name) {
		return "", false
	}
	rb := strings.IndexByte(tok[lb+1:], ']')
	if rb <= 0 {
		return "", false
	}
	after := lb + 1 + rb + 1
	if after < len(tok) && (tok[after] == '=' || strings.HasPrefix(tok[after:], "+=")) {
		return name, true
	}
	return "", false
}

// tokenHasPosixCommandGlob reports whether an executable-position token uses
// shell pathname glob syntax (`*`, `?`, or `[...]`), while exempting POSIX
// `test` commands `[` and `[[` and web URLs (`http://...`, `https://...`).
func tokenHasPosixCommandGlob(tok string) bool {
	s := strings.TrimSpace(tok)
	if s == "" || s == "[" || s == "[[" {
		return false
	}
	if strings.Contains(s, "://") {
		return false
	}
	if strings.ContainsAny(s, "*?") {
		return true
	}
	if lb := strings.IndexByte(s, '['); lb >= 0 {
		rest := s[lb+1:]
		if rb := strings.IndexByte(rest, ']'); rb > 0 {
			return true
		}
	}
	// Bash extglob patterns: `@(...)`, `+(...)`, `*(...)`, `?(...)`, `!(...)`.
	for i := 0; i+2 < len(s); i++ {
		if s[i+1] == '(' && (s[i] == '@' || s[i] == '+' || s[i] == '*' || s[i] == '?' || s[i] == '!') {
			if strings.IndexByte(s[i+2:], ')') >= 0 {
				return true
			}
		}
	}
	return false
}

// findExecHasUnsafePlaceholderForSedOrAwk reports whether `{}` in a
// `find -exec sed ...` or `find -exec awk ...` subcommand lands in a script,
// script-file, or option position rather than strictly as a data filename
// operand after a static inline script.
func findExecHasUnsafePlaceholderForSedOrAwk(kind posixScriptInterpreterKind, args []string) bool {
	hasInlineScript := false
	hasScriptFile := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			for j := i + 1; j < len(args); j++ {
				a := args[j]
				if !hasInlineScript && !hasScriptFile {
					if strings.Contains(a, "{}") {
						return true
					}
					hasInlineScript = true
					continue
				}
				if kind == posixScriptInterpAwk && strings.Contains(a, "{}") && strings.ContainsRune(a, '=') {
					return true
				}
			}
			return !hasInlineScript || hasScriptFile
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			if strings.Contains(tok, "{}") {
				return true
			}
			switch kind {
			case posixScriptInterpSed:
				switch {
				case tok == "--expression":
					if i+1 < len(args) {
						i++
						if strings.Contains(args[i], "{}") {
							return true
						}
						hasInlineScript = true
					}
				case strings.HasPrefix(tok, "--expression="):
					hasInlineScript = true
				case tok == "--file":
					hasScriptFile = true
					if i+1 < len(args) {
						i++
						if strings.Contains(args[i], "{}") {
							return true
						}
					}
				case strings.HasPrefix(tok, "--file="):
					hasScriptFile = true
				case tok == "--line-length":
					if i+1 < len(args) {
						i++
						if strings.Contains(args[i], "{}") {
							return true
						}
					}
				case !strings.HasPrefix(tok, "--"):
					for j := 1; j < len(tok); j++ {
						switch tok[j] {
						case 'e':
							if j+1 >= len(tok) && i+1 < len(args) {
								i++
								if strings.Contains(args[i], "{}") {
									return true
								}
							}
							hasInlineScript = true
							j = len(tok)
						case 'f':
							hasScriptFile = true
							if j+1 >= len(tok) && i+1 < len(args) {
								i++
								if strings.Contains(args[i], "{}") {
									return true
								}
							}
							j = len(tok)
						case 'l':
							if j+1 >= len(tok) && i+1 < len(args) {
								i++
								if strings.Contains(args[i], "{}") {
									return true
								}
							}
							j = len(tok)
						case 'i':
							j = len(tok)
						}
					}
				}
			case posixScriptInterpAwk:
				switch {
				case tok == "-e" || tok == "--source":
					if i+1 < len(args) {
						i++
						if strings.Contains(args[i], "{}") {
							return true
						}
						hasInlineScript = true
					}
				case strings.HasPrefix(tok, "-e") && len(tok) > 2, strings.HasPrefix(tok, "--source="):
					hasInlineScript = true
				case tok == "-f" || tok == "--file" || tok == "-E" || tok == "--exec":
					hasScriptFile = true
					if i+1 < len(args) {
						i++
						if strings.Contains(args[i], "{}") {
							return true
						}
					}
				case (strings.HasPrefix(tok, "-f") || strings.HasPrefix(tok, "-E")) && len(tok) > 2,
					strings.HasPrefix(tok, "--file="), strings.HasPrefix(tok, "--exec="):
					hasScriptFile = true
				case tok == "-l" || tok == "--load" || tok == "-i" || tok == "--include" ||
					tok == "-F" || tok == "-v" || tok == "-W" ||
					tok == "--field-separator" || tok == "--assign":
					if i+1 < len(args) {
						i++
						if strings.Contains(args[i], "{}") {
							return true
						}
					}
				}
			}
			continue
		}
		if !hasInlineScript && !hasScriptFile {
			if strings.Contains(args[i], "{}") {
				return true
			}
			hasInlineScript = true
			continue
		}
		if kind == posixScriptInterpAwk && strings.Contains(args[i], "{}") && strings.ContainsRune(args[i], '=') {
			return true
		}
	}
	return !hasInlineScript || hasScriptFile
}

func isPosixFastBenignPrintCmd(head string) bool {
	return strings.EqualFold(head, "echo") || strings.EqualFold(head, "printf")
}
