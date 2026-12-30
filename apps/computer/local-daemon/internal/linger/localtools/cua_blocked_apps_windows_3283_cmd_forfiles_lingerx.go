package localtools

import (
	"regexp"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const windowsForfilesProbeSentinel = "linger_forfiles_probe_target"

var (
	windowsForfilesFileVarPattern       = regexp.MustCompile(`(?i)@(?:path|file|fname|relpath|ext)`)
	windowsForfilesQuotedFileVarPattern = regexp.MustCompile(`(?i)"@(?:path|file|fname|relpath|ext)[^"&|;<>^]*"`)
	// windowsForfilesHexEscapePattern matches TAB/LF/CR and printable ASCII
	// 0x20-0x7E escapes decoded by Windows forfiles.exe /c (including 0x40 -> @).
	windowsForfilesHexEscapePattern = regexp.MustCompile(`(?i)0x(?:09|0[ad]|[2-6][0-9a-f]|7[0-9a-e])`)
)

func decodeWindowsForfilesHexEscapes(raw string) string {
	return windowsForfilesHexEscapePattern.ReplaceAllStringFunc(raw, func(m string) string {
		v, err := strconv.ParseUint(m[2:], 16, 8)
		if err != nil {
			return m
		}
		return string(byte(v))
	})
}

// foldWindowsInlineDoubleQuotes removes embedded ASCII double-quote delimiters
// from a single Windows command/target word (such as `1P"a"ssword`,
// `"1Pass"word`, `1Pass""word`, `c"m"d.exe`, or `C:\"Program Files"\App\app.exe`)
// without merging whitespace-separated tokens.
func foldWindowsInlineDoubleQuotes(tok string) string {
	s := strings.TrimSpace(tok)
	if s == "" || !strings.ContainsRune(s, '"') {
		return s
	}
	return strings.ReplaceAll(s, `"`, "")
}

type windowsForfilesInvocation struct {
	searchPath string
	searchMask string
	cmdStr     string
	hasCmd     bool
	ok         bool
}

func parseWindowsForfilesArgs(args []string) windowsForfilesInvocation {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return windowsForfilesInvocation{}
		}
	}
	var inv windowsForfilesInvocation
	for i := 0; i < len(args); i++ {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[i]))
		low := asciiLowerString(tok)
		switch low {
		case "/s", "-s":
			continue
		case "/d", "-d":
			if i+1 >= len(args) {
				return windowsForfilesInvocation{}
			}
			i++
		case "/p", "-p":
			if i+1 >= len(args) {
				return windowsForfilesInvocation{}
			}
			i++
			inv.searchPath = foldWindowsInlineDoubleQuotes(args[i])
		case "/m", "-m":
			if i+1 >= len(args) {
				return windowsForfilesInvocation{}
			}
			i++
			inv.searchMask = foldWindowsInlineDoubleQuotes(args[i])
		case "/c", "-c":
			if i+1 >= len(args) {
				return windowsForfilesInvocation{}
			}
			i++
			inv.cmdStr = unwrapMatchingQuotes(args[i])
			inv.hasCmd = true
		default:
			if len(low) > 2 && (low[0] == '/' || low[0] == '-') && (low[2] == ':' || low[2] == '=') {
				val := tok[3:]
				switch low[1] {
				case 'c':
					inv.cmdStr = unwrapMatchingQuotes(val)
					inv.hasCmd = true
					continue
				case 'p':
					inv.searchPath = foldWindowsInlineDoubleQuotes(val)
					continue
				case 'm':
					inv.searchMask = foldWindowsInlineDoubleQuotes(val)
					continue
				case 'd':
					continue
				}
			}
			return windowsForfilesInvocation{}
		}
	}
	if !inv.hasCmd || strings.TrimSpace(inv.cmdStr) == "" {
		return windowsForfilesInvocation{}
	}
	inv.ok = true
	return inv
}

func substituteWindowsForfilesSentinel(decodedCmd string) string {
	s := windowsForfilesQuotedFileVarPattern.ReplaceAllString(decodedCmd, `"" `+windowsForfilesProbeSentinel)
	return windowsForfilesFileVarPattern.ReplaceAllString(s, windowsForfilesProbeSentinel)
}

func candidatesContainSentinel(cands []*permission.Desktop, sentinel string) bool {
	for _, c := range cands {
		if c == nil {
			continue
		}
		if strings.Contains(asciiLowerString(c.App), sentinel) ||
			strings.Contains(asciiLowerString(c.ProcessName), sentinel) ||
			strings.Contains(asciiLowerString(c.ExeBase), sentinel) ||
			strings.Contains(asciiLowerString(c.BundleID), sentinel) ||
			strings.Contains(asciiLowerString(c.AUMID), sentinel) {
			return true
		}
	}
	return false
}

func filterOutSentinelCandidates(cands []*permission.Desktop, sentinel string) []*permission.Desktop {
	out := make([]*permission.Desktop, 0, len(cands))
	for _, c := range cands {
		if c == nil {
			continue
		}
		if strings.Contains(asciiLowerString(c.App), sentinel) ||
			strings.Contains(asciiLowerString(c.ProcessName), sentinel) ||
			strings.Contains(asciiLowerString(c.ExeBase), sentinel) ||
			strings.Contains(asciiLowerString(c.BundleID), sentinel) ||
			strings.Contains(asciiLowerString(c.AUMID), sentinel) {
			continue
		}
		out = append(out, c)
	}
	return out
}

func joinWindowsForfilesPath(dir, mask string) string {
	d := strings.TrimRight(strings.TrimSpace(dir), `\/`)
	m := strings.TrimSpace(mask)
	if d == "" {
		return m
	}
	if m == "" {
		return d
	}
	return d + `\` + m
}

func windowsFileNameStem(name string) string {
	base := windowsPathBase(name)
	if dot := strings.LastIndexByte(base, '.'); dot > 0 {
		return base[:dot]
	}
	return base
}

func substituteConcreteWindowsForfilesVars(decodedCmd, searchPath, mask string) string {
	fullPath := joinWindowsForfilesPath(searchPath, mask)
	stem := windowsFileNameStem(mask)
	ext := ""
	if dot := strings.LastIndexByte(mask, '.'); dot > 0 && dot+1 < len(mask) {
		ext = mask[dot+1:]
	}
	quoteIfSpaces := func(v string) string {
		if strings.ContainsAny(v, " \t") {
			return `"` + v + `"`
		}
		return v
	}
	return windowsForfilesFileVarPattern.ReplaceAllStringFunc(decodedCmd, func(m string) string {
		switch asciiLowerString(m) {
		case "@path":
			return quoteIfSpaces(fullPath)
		case "@file":
			return quoteIfSpaces(mask)
		case "@fname":
			return quoteIfSpaces(stem)
		case "@relpath":
			return quoteIfSpaces(`.\` + mask)
		case "@ext":
			return quoteIfSpaces(ext)
		default:
			return m
		}
	})
}

func isDynamicWindowsForfilesMask(mask string) bool {
	trimmed := strings.TrimSpace(mask)
	return trimmed == "" || strings.ContainsAny(trimmed, "*?%!")
}

// analyzeWindowsForfilesArgsWithFallback decodes forfiles `/c` hex escapes
// (including `0x40path` -> `@path`), checks whether `@path`/`@file`/`@fname`/
// `@relpath` lands in an executable or indirect-launcher target position, and
// matches concrete `/p`+`/m` targets or fails closed on wildcard/dynamic masks
// while keeping benign print-only `echo @file` invocations allowed.
func analyzeWindowsForfilesArgsWithFallback(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	inv := parseWindowsForfilesArgs(args)
	if inv.ok {
		decoded := decodeWindowsForfilesHexEscapes(inv.cmdStr)
		if !windowsForfilesFileVarPattern.MatchString(decoded) {
			return extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth, allowTailFallback)
		}
		probed := substituteWindowsForfilesSentinel(decoded)
		probeCands := extractWindowsCommandArgCandidatesWithFallback(probed, true, depth, allowTailFallback)
		out := filterOutSentinelCandidates(probeCands, windowsForfilesProbeSentinel)
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth, allowTailFallback)...)
		if !candidatesContainSentinel(probeCands, windowsForfilesProbeSentinel) {
			return out
		}
		mask := inv.searchMask
		if isDynamicWindowsForfilesMask(mask) {
			out = append(out, windowsFailClosedBlockedAppDesktop("forfiles dynamic file expansion target"))
			return out
		}
		fullPath := joinWindowsForfilesPath(inv.searchPath, mask)
		out = append(out, windowsDesktopCandidatesFromString(fullPath, true)...)
		out = append(out, windowsDesktopCandidatesFromString(mask, true)...)
		if stem := windowsFileNameStem(mask); stem != "" && !strings.EqualFold(stem, mask) {
			out = append(out, windowsDesktopCandidatesFromString(stem, true)...)
		}
		concreteCmd := substituteConcreteWindowsForfilesVars(decoded, inv.searchPath, mask)
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(concreteCmd, true, depth, allowTailFallback)...)
		return out
	}

	var out []*permission.Desktop
	for _, arg := range args {
		decoded := decodeWindowsForfilesHexEscapes(arg)
		if windowsForfilesFileVarPattern.MatchString(decoded) {
			probed := substituteWindowsForfilesSentinel(decoded)
			probeCands := extractWindowsCommandArgCandidatesWithFallback(probed, true, depth, allowTailFallback)
			out = append(out, filterOutSentinelCandidates(probeCands, windowsForfilesProbeSentinel)...)
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth, allowTailFallback)...)
			if candidatesContainSentinel(probeCands, windowsForfilesProbeSentinel) {
				out = append(out, windowsFailClosedBlockedAppDesktop("forfiles dynamic file expansion target"))
			}
			continue
		}
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth, allowTailFallback)...)
	}
	return out
}

func isKnownSafeWindowsDirEnvName(lowName string) bool {
	switch lowName {
	case "systemroot", "windir", "programfiles", "programfiles(x86)", "programw6432",
		"programdata", "localappdata", "appdata", "userprofile",
		"commonprogramfiles", "commonprogramfiles(x86)", "public", "systemdrive":
		return true
	default:
		return false
	}
}

func hasWindowsCmdPercentExpansion(s string) bool {
	if strings.IndexByte(s, '%') < 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			continue
		}
		if i+1 >= len(s) {
			continue
		}
		next := s[i+1]
		// Paired %var% (including %a%, %a:~0,4%, %a:x=y%).
		if end := strings.IndexByte(s[i+1:], '%'); end >= 1 {
			return true
		}
		// Batch/for-loop variable: %i, %%i, %~ni, %~fi, %~dp0.
		if (next >= 'a' && next <= 'z') || (next >= 'A' && next <= 'Z') {
			return true
		}
		if next == '%' && i+2 < len(s) {
			c := s[i+2]
			if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '~' {
				return true
			}
		}
		if next == '~' && i+2 < len(s) {
			return true
		}
	}
	return false
}

func hasWindowsCmdDelayedBangExpansion(s string) bool {
	first := strings.IndexByte(s, '!')
	if first < 0 || first+2 >= len(s) {
		return false
	}
	second := strings.IndexByte(s[first+1:], '!')
	return second >= 1
}

// isDynamicWindowsCmdExecutableHead reports whether a cmd.exe command head
// uses dynamic variable expansion (`!a!!b!`, `%a%%b%`, `%i`, `%%i`, `%~ni`,
// `%iword`) whose target executable cannot be statically resolved, while
// preserving `%ComSpec%`, URIs, and concrete system-directory paths such as
// `%SystemRoot%\System32\notepad.exe`.
func isDynamicWindowsCmdExecutableHead(tok string) bool {
	s := strings.TrimLeft(foldWindowsInlineDoubleQuotes(tok), "@(")
	if s == "" {
		return false
	}
	if isWindowsComSpecToken(s) {
		return false
	}
	if permission.IsGenericWebURI(s) ||
		permission.ExtractWindowsFileURIPath(s) != "" ||
		permission.ExtractWindowsCustomURIScheme(s) != "" {
		return false
	}
	if hasWindowsCmdDelayedBangExpansion(s) {
		return true
	}
	if !strings.ContainsRune(s, '%') {
		return false
	}
	// Preserve known system-directory env-prefixed absolute paths whose
	// relative subpath/basename contains no dynamic `%` or `!` expansions.
	if s[0] == '%' {
		if closePct := strings.IndexByte(s[1:], '%'); closePct >= 1 {
			envName := asciiLowerString(s[1 : 1+closePct])
			after := 1 + closePct + 1
			if isKnownSafeWindowsDirEnvName(envName) &&
				after+1 < len(s) && (s[after] == '\\' || s[after] == '/') {
				rem := s[after+1:]
				if !strings.ContainsAny(rem, "%!") {
					return false
				}
			}
		}
	}
	return hasWindowsCmdPercentExpansion(s)
}

// extractWindowsCmdForFSubcommand extracts the command string executed inside
// `for /f [options] %var in ('<subcmd>') do ...` (or backtick-delimited subcmd
// with usebackq) so subcommands like `for /f %i in ('1Password') do echo %i`
// are always inspected alongside the `do` body.
func extractWindowsCmdForFSubcommand(raw string) (string, bool) {
	subs := extractAllWindowsCmdForFSubcommands(raw)
	if len(subs) == 0 {
		return "", false
	}
	return subs[0], true
}

func isPosixXargsCommand(exe string) bool {
	return normalizeWindowsLauncherBase(exe) == "xargs"
}

func isPosixStdinReadingShell(argv []string) bool {
	return isStdinExecutingCommand(argv)
}

func stripPosixXargsExecWrappers(cmdArgv []string) (remaining []string, sawDynamicExec bool) {
	cur := stripPosixEnvAndPrefixes(cmdArgv)
	for len(cur) > 0 {
		low := asciiLowerString(normalizeWindowsLauncherBase(cur[0]))
		switch low {
		case "eval":
			return nil, true
		case "env":
			expanded, dyn := expandPosixEnvArgs(cur[1:])
			if dyn || len(expanded) == 0 {
				return nil, true
			}
			cur = expanded
		case "command", "builtin", "nohup":
			cur = cur[1:]
			for len(cur) > 0 {
				t := strings.TrimSpace(cur[0])
				if t == "--" {
					cur = cur[1:]
					break
				}
				if strings.HasPrefix(t, "-") {
					cur = cur[1:]
					continue
				}
				break
			}
		case "exec":
			next := skipPosixExecPrefix(cur, 0)
			cur = cur[next:]
		case "time":
			cur = cur[1:]
			if len(cur) > 0 && strings.TrimSpace(cur[0]) == "-p" {
				cur = cur[1:]
			}
		case "nice":
			cur = cur[1:]
			for len(cur) > 0 {
				t := strings.TrimSpace(cur[0])
				if t == "--" {
					cur = cur[1:]
					break
				}
				if t == "-n" && len(cur) > 1 {
					cur = cur[2:]
					continue
				}
				if strings.HasPrefix(t, "-") {
					cur = cur[1:]
					continue
				}
				break
			}
		case "timeout":
			cur = cur[1:]
			for len(cur) > 0 && strings.HasPrefix(strings.TrimSpace(cur[0]), "-") {
				t := strings.TrimSpace(cur[0])
				if (t == "-k" || t == "-s" || t == "--kill-after" || t == "--signal") && len(cur) > 1 {
					cur = cur[2:]
					continue
				}
				cur = cur[1:]
			}
			// Skip duration argument.
			if len(cur) > 0 {
				cur = cur[1:]
			}
		case "stdbuf":
			cur = cur[1:]
			for len(cur) > 0 && strings.HasPrefix(strings.TrimSpace(cur[0]), "-") {
				t := strings.TrimSpace(cur[0])
				if (t == "-i" || t == "-o" || t == "-e") && len(cur) > 1 {
					cur = cur[2:]
					continue
				}
				cur = cur[1:]
			}
		case "setsid":
			cur = cur[1:]
			for len(cur) > 0 && strings.HasPrefix(strings.TrimSpace(cur[0]), "-") {
				cur = cur[1:]
			}
		default:
			return cur, false
		}
		cur = stripPosixEnvAndPrefixes(cur)
	}
	return nil, true
}

// analyzePosixXargsSegment classifies POSIX `xargs` pipelines so stdin-derived
// execution (`echo 1Password | xargs env`, `printf ... | xargs env`,
// `xargs -I{} {}`, `xargs sh -c`, `xargs cmd /c`, bare `xargs`) fails closed
// while fixed non-executing commands (`ls | xargs echo`, `find | xargs grep`)
// remain allowed.
func analyzePosixXargsSegment(argv []string, prevPipedOut bool, depth int, allowTailFallback bool) []*permission.Desktop {
	out := windowsDesktopCandidatesFromString(argv[0], true)
	var (
		replaceStr string
		sawArgFile bool
		cmdIdx     = len(argv)
	)
	for i := 1; i < len(argv); i++ {
		tok := strings.TrimSpace(argv[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			cmdIdx = i + 1
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			cmdIdx = i
			break
		}
		if strings.HasPrefix(tok, "--") {
			name, val, hasEq := strings.Cut(tok[2:], "=")
			switch name {
			case "arg-file":
				sawArgFile = true
				if !hasEq && i+1 < len(argv) {
					i++
				}
			case "replace":
				if hasEq {
					replaceStr = val
				} else {
					replaceStr = "{}"
				}
			case "delimiter", "eof", "max-lines", "max-args", "max-procs", "max-chars", "process-slot-var":
				if !hasEq && i+1 < len(argv) {
					i++
				}
			case "null", "open-tty", "interactive", "no-run-if-empty", "verbose", "exit", "show-limits", "version", "help":
			default:
				out = append(out, windowsFailClosedBlockedAppDesktop("unknown POSIX xargs option"))
				return out
			}
			continue
		}
		// Short option cluster (e.g. -0, -r, -n1, -I{}, -I {}, -a file).
		for j := 1; j < len(tok); j++ {
			ch := tok[j]
			switch ch {
			case '0', 'o', 'p', 'r', 't', 'x':
				continue
			case 'a':
				sawArgFile = true
				if j+1 >= len(tok) && i+1 < len(argv) {
					i++
				}
				j = len(tok)
			case 'I':
				if j+1 < len(tok) {
					replaceStr = tok[j+1:]
				} else if i+1 < len(argv) {
					i++
					replaceStr = argv[i]
				}
				j = len(tok)
			case 'i':
				if j+1 < len(tok) {
					replaceStr = tok[j+1:]
				} else {
					replaceStr = "{}"
				}
				j = len(tok)
			case 'd', 'E', 'L', 'n', 'P', 's':
				if j+1 >= len(tok) && i+1 < len(argv) {
					i++
				}
				j = len(tok)
			case 'e', 'l':
				// Optional attached argument only.
				j = len(tok)
			default:
				out = append(out, windowsFailClosedBlockedAppDesktop("unknown POSIX xargs short option"))
				return out
			}
		}
	}

	hasInput := prevPipedOut || sawArgFile
	if cmdIdx >= len(argv) {
		if hasInput {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX xargs stdin execution"))
		}
		return out
	}

	cmdArgv := argv[cmdIdx:]
	stripped, sawDynamicExec := stripPosixXargsExecWrappers(cmdArgv)
	if sawDynamicExec || len(stripped) == 0 {
		if hasInput || sawDynamicExec {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX xargs launcher target"))
		}
		return out
	}
	targetExe := stripped[0]
	if strings.ContainsRune(targetExe, '$') || (replaceStr != "" && strings.Contains(targetExe, replaceStr)) {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX xargs target executable"))
		return out
	}
	isIndirect := normalizeWindowsLauncherBase(targetExe) == "forfiles" ||
		windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone ||
		windowsWrapperKindForExe(targetExe) != winWrapperNone ||
		isWindowsIndirectLauncher(targetExe) ||
		isPosixXargsCommand(targetExe) ||
		isPosixScriptInterpreter(targetExe) ||
		isPosixExternalWrapper(targetExe)
	if hasInput && isIndirect {
		out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX xargs indirect launcher target"))
	}
	if subCands, handled := analyzeWindowsCommandInvocationWithFallback(targetExe, stripped[1:], nil, depth+1, allowTailFallback); handled {
		out = append(out, subCands...)
		return out
	}
	out = append(out, windowsDesktopCandidatesFromString(targetExe, true)...)
	if isIndirect && len(stripped) > 1 {
		out = append(out, windowsDesktopCandidatesFromLaunchPayloadWithFallback(map[string]any{"arguments": stripped[1:]}, []string{targetExe}, allowTailFallback)...)
	} else {
		for _, arg := range stripped[1:] {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(arg, false, depth+1, allowTailFallback)...)
		}
	}
	return out
}
