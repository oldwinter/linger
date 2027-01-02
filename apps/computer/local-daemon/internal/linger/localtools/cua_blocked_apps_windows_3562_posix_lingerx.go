package localtools

import (
	"path"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const posixTokLeadingQuoted uint8 = 1 << 6

// canonicalizePosixDevicePath folds redundant slashes, `.` and `..` segments
// (e.g. `//dev/fd/3`, `/dev/./fd/3`, `/dev/./stdin`, `/proc/self/./fd/03`)
// while preserving bare `-`.
func canonicalizePosixDevicePath(raw string) string {
	s := asciiLowerString(unwrapMatchingQuotes(strings.TrimSpace(raw)))
	if s == "" || s == "-" {
		return s
	}
	if strings.HasPrefix(s, "/") {
		return path.Clean(s)
	}
	return s
}

func extractPosixFDPathNumber(raw string) (fdDigits string, ok bool) {
	s := canonicalizePosixDevicePath(raw)
	if !strings.HasPrefix(s, "/") {
		return "", false
	}
	var fdPart string
	switch {
	case strings.HasPrefix(s, "/dev/fd/"):
		fdPart = s[len("/dev/fd/"):]
	case strings.HasPrefix(s, "/proc/self/fd/"):
		fdPart = s[len("/proc/self/fd/"):]
	case strings.HasPrefix(s, "/proc/thread-self/fd/"):
		fdPart = s[len("/proc/thread-self/fd/"):]
	case strings.HasPrefix(s, "/proc/"):
		rest := s[len("/proc/"):]
		pidEnd := strings.IndexByte(rest, '/')
		if pidEnd <= 0 || !isPosixAllDigits(rest[:pidEnd]) {
			return "", false
		}
		tail := rest[pidEnd:]
		if !strings.HasPrefix(tail, "/fd/") {
			return "", false
		}
		fdPart = tail[len("/fd/"):]
	default:
		return "", false
	}
	if len(fdPart) == 0 || len(fdPart) > 32 || !isPosixAllDigits(fdPart) {
		return "", false
	}
	trimmed := strings.TrimLeft(fdPart, "0")
	if trimmed == "" {
		return "0", true
	}
	if len(trimmed) > 5 {
		return "", false
	}
	return trimmed, true
}

func isPosixStdinDevicePathCanonical(raw string) bool {
	s := canonicalizePosixDevicePath(raw)
	if s == "-" || s == "/dev/stdin" {
		return true
	}
	fd, ok := extractPosixFDPathNumber(s)
	return ok && fd == "0"
}

func isPosixNonZeroFDDevicePathCanonical(raw string) bool {
	fd, ok := extractPosixFDPathNumber(raw)
	return ok && fd != "0"
}

func isPosixBashVarFDPrefix(tok string) (afterBrace int, ok bool) {
	if len(tok) < 4 || tok[0] != '{' {
		return 0, false
	}
	rb := strings.IndexByte(tok[1:], '}')
	if rb <= 0 {
		return 0, false
	}
	inner := tok[1 : 1+rb]
	if lb := strings.IndexByte(inner, '['); lb > 0 && strings.HasSuffix(inner, "]") {
		inner = inner[:lb]
	}
	if !isValidPosixVarName(inner) {
		return 0, false
	}
	return 1 + rb + 1, true
}

// matchPosixRedirToken parses POSIX redirection tokens including `[n]>`,
// `[n]>>`, `[n]>|`, `[n]>&`, `&>`, `&>>`, `[n]<`, `[n]<>`, `[n]<&`, and bash
// `{var}>...` / `{var}<...` redirections (attached or space-separated).
// Here-strings (`<<<`), here-docs (`<<`, `<<-`), and process substitutions
// (`<(`, `>(`) return isRedir=false so their specialized handlers preserve them.
func matchPosixRedirToken(tok string) (consumesNext bool, isInput bool, isRedir bool, target string) {
	if tok == "" {
		return false, false, false, ""
	}
	pos := 0
	var hasPrefix bool
	if afterBrace, ok := isPosixBashVarFDPrefix(tok); ok {
		pos = afterBrace
		hasPrefix = true
	} else {
		for pos < len(tok) && tok[pos] >= '0' && tok[pos] <= '9' {
			pos++
		}
		if pos > 4 {
			return false, false, false, ""
		}
		hasPrefix = pos > 0
	}
	if pos >= len(tok) {
		return false, false, false, ""
	}
	rem := tok[pos:]
	switch {
	case !hasPrefix && strings.HasPrefix(rem, "&>>"):
		target = rem[3:]
		return target == "", false, true, target
	case !hasPrefix && strings.HasPrefix(rem, "&>"):
		target = rem[2:]
		return target == "", false, true, target
	case strings.HasPrefix(rem, "<<<"), strings.HasPrefix(rem, "<<"),
		strings.HasPrefix(rem, "<("), strings.HasPrefix(rem, ">("):
		return false, false, false, ""
	case strings.HasPrefix(rem, ">>"), strings.HasPrefix(rem, ">|"), strings.HasPrefix(rem, ">&"):
		target = rem[2:]
		return target == "", false, true, target
	case strings.HasPrefix(rem, "<>"), strings.HasPrefix(rem, "<&"):
		target = rem[2:]
		return target == "", true, true, target
	case strings.HasPrefix(rem, ">"):
		target = rem[1:]
		return target == "", false, true, target
	case strings.HasPrefix(rem, "<"):
		target = rem[1:]
		return target == "", true, true, target
	default:
		return false, false, false, ""
	}
}

// isPosixRedirTokenQuoted reports whether tok's leading character was quoted
// so literal strings like `">/dev/null"` are never mistaken for redirections,
// whereas `2>"/dev/null"` (unquoted operator, quoted operand) still matches.
func isPosixRedirTokenQuoted(flags []uint8, idx int) bool {
	if idx >= len(flags) {
		return false
	}
	return flags[idx]&posixTokLeadingQuoted != 0 || flags[idx]&posixTokSingleQuotedOnly != 0
}

// skipLeadingPosixRedirsAll skips any leading POSIX redirection clauses
// (including `[n]>`, `[n]>>`, `[n]>|`, `[n]>&`, `&>`, `&>>`, `[n]<`, `[n]<>`,
// `[n]<&`, `{var}>...`, `<<`, `<<-`, `<<<`).
func skipLeadingPosixRedirsAll(argv []string, flags []uint8) ([]string, []uint8) {
	idx := 0
	for idx < len(argv) {
		if isPosixRedirTokenQuoted(flags, idx) {
			break
		}
		tok := argv[idx]
		if attached, matched := cutPosixHereStringToken(tok); matched {
			idx++
			if attached == "" && idx < len(argv) {
				idx++
			}
			continue
		}
		if isPosixHereDocToken(tok) {
			idx++
			if idx < len(argv) {
				idx++
			}
			continue
		}
		if consumesNext, _, isRedir, _ := matchPosixRedirToken(tok); isRedir {
			idx++
			if consumesNext && idx < len(argv) {
				idx++
			}
			continue
		}
		break
	}
	if idx >= len(argv) {
		return nil, nil
	}
	var outFlags []uint8
	if idx < len(flags) {
		outFlags = flags[idx:]
	}
	return argv[idx:], outFlags
}

type posixRedirStripResult struct {
	argv          []string
	quoted        []bool
	flags         []uint8
	hadInputRedir bool
	hadFDTarget   bool
}

// stripPosixNonHereRedirections removes unquoted POSIX redirection clauses
// anywhere in a simple command segment while recording whether any input
// redirection or FD device target was present, leaving `<<<`, `<<`, `<(`, `>(`
// and `[[`/`[` test expressions intact.
func stripPosixNonHereRedirections(argv []string, quoted []bool, flags []uint8) posixRedirStripResult {
	res := posixRedirStripResult{argv: argv, quoted: quoted, flags: flags}
	if len(argv) == 0 {
		return res
	}
	firstTrim := strings.TrimSpace(argv[0])
	if firstTrim == "[[" || firstTrim == "[" || firstTrim == "test" {
		return res
	}
	hasAny := false
	for i, tok := range argv {
		if isPosixRedirTokenQuoted(flags, i) {
			continue
		}
		if _, _, ok, _ := matchPosixRedirToken(tok); ok {
			hasAny = true
			break
		}
	}
	if !hasAny {
		return res
	}
	outArgv := make([]string, 0, len(argv))
	var outQuoted []bool
	if len(quoted) > 0 {
		outQuoted = make([]bool, 0, len(quoted))
	}
	var outFlags []uint8
	if len(flags) > 0 {
		outFlags = make([]uint8, 0, len(flags))
	}
	for i := 0; i < len(argv); i++ {
		if !isPosixRedirTokenQuoted(flags, i) {
			if consumesNext, isInput, isRedir, target := matchPosixRedirToken(argv[i]); isRedir {
				if consumesNext && i+1 < len(argv) {
					target = argv[i+1]
					i++
				}
				if isInput {
					res.hadInputRedir = true
				}
				if isPosixFDOrStdinDevicePath(target) {
					res.hadFDTarget = true
				}
				continue
			}
		}
		outArgv = append(outArgv, argv[i])
		if len(quoted) > 0 && i < len(quoted) {
			outQuoted = append(outQuoted, quoted[i])
		}
		if len(flags) > 0 && i < len(flags) {
			outFlags = append(outFlags, flags[i])
		}
	}
	res.argv = outArgv
	res.quoted = outQuoted
	res.flags = outFlags
	return res
}

type posixEnvBinding struct {
	name string
	val  string
}

// expandPosixEnvArgsWithBindings extends expandPosixEnvArgs by returning every
// `NAME=VALUE` assignment encountered (including inside `-S` / `--split-string`)
// so high-risk runtime env vars (`BASH_ENV`, `LD_PRELOAD`, `GIT_*`, etc.) are
// never discarded when unwrapping `env`.
func expandPosixEnvArgsWithBindings(args []string) (cmdArgv []string, bindings []posixEnvBinding, hasDynamic bool) {
	cur := append([]string(nil), args...)
	for steps := 0; steps < 8 && len(cur) > 0; steps++ {
		idx := 0
		expanded := false
		for idx < len(cur) {
			t := strings.TrimSpace(cur[idx])
			if t == "" {
				idx++
				continue
			}
			if t == "--" {
				idx++
				return cur[idx:], bindings, hasDynamic
			}
			if t == "-" {
				idx++
				continue
			}
			if name, val, ok := extractPosixAssignmentBinding(cur[idx]); ok {
				bindings = append(bindings, posixEnvBinding{name: name, val: val})
				idx++
				continue
			}
			if !strings.HasPrefix(t, "-") {
				return cur[idx:], bindings, hasDynamic
			}
			if strings.HasPrefix(t, "--") {
				switch {
				case t == "--split-string":
					if idx+1 >= len(cur) {
						return nil, bindings, true
					}
					splitToks, dyn := splitPosixEnvSplitString(cur[idx+1])
					hasDynamic = hasDynamic || dyn
					next := make([]string, 0, len(splitToks)+len(cur)-idx-2)
					next = append(next, splitToks...)
					next = append(next, cur[idx+2:]...)
					cur = next
					expanded = true
				case strings.HasPrefix(t, "--split-string="):
					splitToks, dyn := splitPosixEnvSplitString(strings.TrimPrefix(t, "--split-string="))
					hasDynamic = hasDynamic || dyn
					next := make([]string, 0, len(splitToks)+len(cur)-idx-1)
					next = append(next, splitToks...)
					next = append(next, cur[idx+1:]...)
					cur = next
					expanded = true
				case t == "--unset" || t == "--chdir" || t == "--argv0" ||
					t == "--block-signal" || t == "--default-signal" || t == "--ignore-signal":
					if idx+1 < len(cur) {
						idx += 2
					} else {
						idx++
					}
					continue
				default:
					idx++
					continue
				}
				if expanded {
					break
				}
				continue
			}
			j := 1
			for j < len(t) {
				switch t[j] {
				case 'i', '0', 'v':
					j++
				case 'u', 'C', 'a':
					if j+1 >= len(t) && idx+1 < len(cur) {
						idx++
					}
					j = len(t)
				case 'S':
					var payload string
					var restAfter []string
					if j+1 < len(t) {
						payload = t[j+1:]
						restAfter = cur[idx+1:]
					} else if idx+1 < len(cur) {
						payload = cur[idx+1]
						restAfter = cur[idx+2:]
					} else {
						return nil, bindings, true
					}
					splitToks, dyn := splitPosixEnvSplitString(payload)
					hasDynamic = hasDynamic || dyn
					next := make([]string, 0, len(splitToks)+len(restAfter))
					next = append(next, splitToks...)
					next = append(next, restAfter...)
					cur = next
					expanded = true
					j = len(t)
				default:
					j++
				}
			}
			if expanded {
				break
			}
			idx++
		}
		if !expanded {
			return nil, bindings, hasDynamic
		}
	}
	return cur, bindings, hasDynamic
}

func isHighRiskPosixRuntimeEnvVar(name string) bool {
	if isPosixBashFuncEnvName(name) {
		return true
	}
	switch name {
	case "BASH_ENV", "ENV", "ZDOTDIR", "PERL5OPT", "RUBYOPT", "NODE_OPTIONS",
		"PYTHONSTARTUP", "VIMINIT", "EXINIT", "GVIMINIT",
		"LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "LD_DYNAMIC_WEAK",
		"DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "DYLD_FALLBACK_LIBRARY_PATH",
		"PROMPT_COMMAND", "PS4":
		return true
	default:
		return false
	}
}

func inspectPosixNodeOptionsEnv(val string) []*permission.Desktop {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return nil
	}
	if hasPosixDollarRef(trimmed) || isPosixFDOrStdinDevicePath(trimmed) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX NODE_OPTIONS runtime injection")}
	}
	segs := splitPosixShellSegments(trimmed)
	for _, seg := range segs {
		for i := 0; i < len(seg.argv); i++ {
			tok := strings.TrimSpace(seg.argv[i])
			low := asciiLowerString(tok)
			switch {
			case low == "-r" || low == "--require" || low == "--import" ||
				low == "-e" || low == "--eval" || low == "-p" || low == "--print" ||
				low == "--loader" || low == "--experimental-loader" ||
				low == "--inspect" || low == "--inspect-brk":
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX NODE_OPTIONS code-loading option " + tok)}
			case strings.HasPrefix(low, "--require=") || strings.HasPrefix(low, "--import=") ||
				strings.HasPrefix(low, "--eval=") || strings.HasPrefix(low, "--print=") ||
				strings.HasPrefix(low, "--loader=") || strings.HasPrefix(low, "--experimental-loader=") ||
				strings.HasPrefix(low, "--inspect=") || strings.HasPrefix(low, "--inspect-brk="):
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX NODE_OPTIONS code-loading option")}
			}
		}
	}
	return nil
}

// inspectPosixRuntimeEnvBindings checks high-risk runtime environment variables
// (`BASH_ENV`, `ENV`, `ZDOTDIR`, `PERL5OPT`, `RUBYOPT`, `NODE_OPTIONS`,
// `PYTHONSTARTUP`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `PROMPT_COMMAND`,
// `PS4`) plus any FD device path references across inline, `env`-passed, and
// active shell bindings.
func inspectPosixRuntimeEnvBindings(bindings []posixEnvBinding, targetExe string, depth int, allowTailFallback bool) (out []*permission.Desktop, hasFDRef bool) {
	if len(bindings) == 0 {
		return nil, false
	}
	var gitBindings []posixEnvBinding
	for _, b := range bindings {
		val := strings.TrimSpace(b.val)
		if isPosixFDOrStdinDevicePath(val) {
			hasFDRef = true
		}
		if strings.HasPrefix(b.name, "GIT_") {
			gitBindings = append(gitBindings, b)
		}
		if isPosixBashFuncEnvName(b.name) {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX exported bash function env var "+b.name))
			continue
		}
		switch b.name {
		case "BASH_ENV", "ENV", "ZDOTDIR", "PYTHONSTARTUP":
			if val != "" && canonicalizePosixDevicePath(val) != "/dev/null" {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX runtime startup env var "+b.name))
			}
		case "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "LD_DYNAMIC_WEAK",
			"DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "DYLD_FALLBACK_LIBRARY_PATH":
			if val != "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX dynamic library preload env var "+b.name))
			}
		case "VIMINIT", "EXINIT", "GVIMINIT":
			if val != "" {
				if hasPosixDollarRef(val) || isPosixFDOrStdinDevicePath(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX "+b.name+" execution"))
				} else {
					out = append(out, analyzePosixVimExScript(val, depth, allowTailFallback)...)
				}
			}
		case "PROMPT_COMMAND":
			if val != "" {
				if hasPosixDollarRef(val) || isPosixFDOrStdinDevicePath(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX PROMPT_COMMAND execution"))
				} else {
					out = append(out, analyzePosixEmbeddedCommand(val, depth, allowTailFallback)...)
				}
			}
		case "PS4":
			if strings.Contains(val, "$(") || strings.ContainsRune(val, '`') || isPosixFDOrStdinDevicePath(val) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX PS4 command substitution"))
			}
		case "NODE_OPTIONS":
			out = append(out, inspectPosixNodeOptionsEnv(val)...)
		case "PERL5OPT":
			if val != "" {
				if hasPosixDollarRef(val) || isPosixFDOrStdinDevicePath(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX PERL5OPT execution"))
				} else {
					segs := splitPosixShellSegments(val)
					for _, s := range segs {
						for _, tok := range s.argv {
							if strings.HasPrefix(tok, "-M") || strings.HasPrefix(tok, "-m") ||
								strings.HasPrefix(tok, "-e") || strings.HasPrefix(tok, "-E") ||
								strings.HasPrefix(tok, "-d") {
								out = append(out, windowsFailClosedBlockedAppDesktop("POSIX PERL5OPT code-execution flag"))
								break
							}
						}
						out = append(out, analyzePosixPerlArgs(s.argv, depth+1, allowTailFallback)...)
					}
				}
			}
		case "RUBYOPT":
			if val != "" {
				if hasPosixDollarRef(val) || isPosixFDOrStdinDevicePath(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX RUBYOPT execution"))
				} else {
					segs := splitPosixShellSegments(val)
					for _, s := range segs {
						for _, tok := range s.argv {
							if strings.HasPrefix(tok, "-r") || strings.HasPrefix(tok, "-e") {
								out = append(out, windowsFailClosedBlockedAppDesktop("POSIX RUBYOPT code-execution flag"))
								break
							}
						}
						out = append(out, analyzePosixRubyArgs(s.argv)...)
					}
				}
			}
		}
	}
	if len(gitBindings) > 0 && (targetExe == "" ||
		isPosixGitCommand(targetExe) ||
		isPosixExecConsumerCommand(targetExe) ||
		windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone ||
		isPosixXargsCommand(targetExe)) {
		out = append(out, inspectPosixGitEnvBindings(gitBindings, depth, allowTailFallback)...)
	}
	return out, hasFDRef
}

func isPosixExecConsumerCommand(head string) bool {
	base := normalizeWindowsLauncherBase(head)
	return isWindowsPosixShellWrapper(head) ||
		base == "dash" || base == "zsh" || base == "ash" || base == "ksh" || base == "mksh" || base == "rbash" ||
		isPosixScriptInterpreter(head) ||
		isPosixExternalWrapper(head) ||
		isPosixGitCommand(head) ||
		isPosixExecTool3603(head) ||
		isWindowsCmdLauncher(head) ||
		isWindowsPowerShellLauncher(head) ||
		isWindowsWSLWrapper(head) ||
		isWindowsIndirectLauncher(head)
}

func anyArgHasNonZeroFDDevicePath(args []string) bool {
	for _, a := range args {
		if isPosixNonZeroFDDevicePath(a) {
			return true
		}
		if _, val, hasEq := strings.Cut(a, "="); hasEq && isPosixNonZeroFDDevicePath(val) {
			return true
		}
	}
	return false
}

// isPosixFuncDefHeader checks whether argv[idx:] starts a POSIX/bash function
// definition (`name() {`, `name () {`, `function name {`, `function name() {`)
// and returns the defined function name, next token index after the header and
// opening `{`/`(`, whether an opening `{` was consumed, and matched=true.

type posixPrefixStripResult struct {
	argv        []string
	flags       []uint8
	envBindings []posixEnvBinding
	extraCands  []*permission.Desktop
}

func stripPosixEnvAndPrefixes(argv []string) []string {
	res := stripPosixEnvAndPrefixesDetailed(argv, nil, 0, false, false)
	return res.argv
}

// stripPosixEnvAndPrefixesDetailed unwraps leading redirections, inline
// `VAR=VAL` assignments, `env` (including `-S`), shell control prefixes, and
// transparent POSIX wrappers (`timeout`, `nice`, `nohup`, `strace`, `ltrace`,
// `rlwrap`, `fakeroot`, `unshare`, `nsenter`, `doas`, `pkexec`, `chroot`, etc.)
// while collecting every stripped `VAR=VAL` binding and wrapper extra-execution
// candidate so chained wrappers can never silently drop env injections.
func stripPosixEnvAndPrefixesDetailed(argv []string, flags []uint8, depth int, allowTailFallback, inspectExtras bool) posixPrefixStripResult {
	var res posixPrefixStripResult
	idx := 0
	for idx < len(argv) {
		tok := strings.TrimSpace(argv[idx])
		if tok == "" {
			idx++
			continue
		}
		if !isPosixRedirTokenQuoted(flags, idx) {
			if consumesNext, _, isRedir, _ := matchPosixRedirToken(tok); isRedir {
				idx++
				if consumesNext && idx < len(argv) {
					idx++
				}
				continue
			}
		}
		if isPosixEnvAssignment(tok) {
			if inspectExtras {
				if name, val, ok := extractPosixAssignmentBinding(argv[idx]); ok {
					res.envBindings = append(res.envBindings, posixEnvBinding{name: name, val: val})
				}
			}
			idx++
			continue
		}
		low := asciiLowerString(tok)
		base := normalizeWindowsLauncherBase(tok)
		if base == "env" {
			expanded, envPairs, dyn := expandPosixEnvArgsWithBindings(argv[idx+1:])
			if inspectExtras && len(envPairs) > 0 {
				res.envBindings = append(res.envBindings, envPairs...)
			}
			if dyn {
				res.argv = append([]string{"$env_split_dynamic"}, expanded...)
				if inspectExtras {
					res.extraCands = append(res.extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX env -S command expansion"))
				}
				return res
			}
			if len(flags) == len(argv) && len(expanded) <= len(argv[idx+1:]) && !hasEnvSplitStringFlag(argv[idx+1:]) {
				flags = flags[len(flags)-len(expanded):]
			} else {
				flags = nil
			}
			argv = expanded
			idx = 0
			continue
		}
		if base == "nohup" {
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
				idx++
			}
			continue
		}
		switch low {
		case "!", "if", "then", "elif", "else", "fi", "while", "until", "do", "done":
			idx++
			continue
		case "coproc":
			idx++
			if idx+1 < len(argv) && isValidPosixVarName(strings.TrimSpace(argv[idx])) {
				nxt := strings.TrimSpace(argv[idx+1])
				if nxt == "{" || nxt == "(" || strings.HasPrefix(nxt, "{") || strings.HasPrefix(nxt, "(") {
					idx++
				}
			}
			if idx < len(argv) && (strings.TrimSpace(argv[idx]) == "{" || strings.TrimSpace(argv[idx]) == "(") {
				idx++
			}
			continue
		case "for", "select":
			doIdx := -1
			for j := idx + 1; j < len(argv)-1; j++ {
				if strings.EqualFold(strings.TrimSpace(argv[j]), "do") {
					doIdx = j
					break
				}
			}
			if doIdx > idx {
				idx = doIdx + 1
				continue
			}
			return res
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
		case "exec":
			idx = skipPosixExecPrefix(argv, idx)
			continue
		case "builtin":
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
				idx++
			}
			continue
		}
		if nextIdx, wrapEnv, wrapCands, matched := parsePosix3562WrapperPrefix(argv, idx, depth, allowTailFallback, inspectExtras); matched {
			if inspectExtras {
				if len(wrapEnv) > 0 {
					res.envBindings = append(res.envBindings, wrapEnv...)
				}
				if len(wrapCands) > 0 {
					res.extraCands = append(res.extraCands, wrapCands...)
				}
			}
			idx = nextIdx
			continue
		}
		if nextIdx, matched := skipPosixExternalWrapperPrefix(argv, idx); matched {
			idx = nextIdx
			continue
		}
		break
	}
	if idx >= len(argv) {
		return res
	}
	res.argv = argv[idx:]
	if idx < len(flags) {
		res.flags = flags[idx:]
	}
	return res
}

func hasEnvSplitStringFlag(args []string) bool {
	for _, a := range args {
		t := strings.TrimSpace(a)
		if t == "--" {
			return false
		}
		if t == "-S" || strings.HasPrefix(t, "-S") || strings.HasPrefix(t, "--split-string") {
			return true
		}
	}
	return false
}
