package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type windowsShellDialect uint8

const (
	winShellDialectCmd windowsShellDialect = iota
	winShellDialectPowerShell
)

type windowsShellSegment struct {
	argv        []string
	quoted      []bool
	rawText     string
	pipedOut    bool
	hasRedirect bool
	unsafeMeta  bool
}

type windowsWrapperKind uint8

const (
	winWrapperNone windowsWrapperKind = iota
	winWrapperCmd
	winWrapperPowerShell
	winWrapperStart
	winWrapperConhost
	winWrapperWT
	winWrapperPcalua
)

func isWindowsPowerShellLauncher(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	if spec := resolveCanonicalWindowsAppSpec(trimmed); spec != nil && spec.canonicalName == "PowerShell" {
		return true
	}
	base := normalizeWindowsLauncherBase(trimmed)
	switch base {
	case "powershell", "pwsh", "windowspowershell", "powershell_ise", "powershellise":
		return true
	}
	return matchesWindows83LauncherPrefix(base, "powers~")
}

func isWindowsStartWrapper(raw string) bool {
	return normalizeWindowsLauncherBase(unwrapMatchingQuotes(strings.TrimSpace(raw))) == "start"
}

func isWindowsConhostWrapper(raw string) bool {
	base := normalizeWindowsLauncherBase(unwrapMatchingQuotes(strings.TrimSpace(raw)))
	return base == "conhost" || matchesWindows83LauncherPrefix(base, "conhos~")
}

func isWindowsWTWrapper(raw string) bool {
	base := normalizeWindowsLauncherBase(unwrapMatchingQuotes(strings.TrimSpace(raw)))
	return base == "wt" || base == "windowsterminal"
}

func isWindowsPcaluaWrapper(raw string) bool {
	return normalizeWindowsLauncherBase(unwrapMatchingQuotes(strings.TrimSpace(raw))) == "pcalua"
}

func windowsWrapperKindForExe(raw string) windowsWrapperKind {
	switch {
	case isWindowsCmdLauncher(raw):
		return winWrapperCmd
	case isWindowsPowerShellLauncher(raw):
		return winWrapperPowerShell
	case isWindowsStartWrapper(raw):
		return winWrapperStart
	case isWindowsConhostWrapper(raw):
		return winWrapperConhost
	case isWindowsWTWrapper(raw):
		return winWrapperWT
	case isWindowsPcaluaWrapper(raw):
		return winWrapperPcalua
	default:
		return winWrapperNone
	}
}

func unwrapMatchingQuotes(s string) string {
	for {
		s = strings.TrimSpace(s)
		if len(s) < 2 || (s[0] != '"' && s[0] != '\'') || s[len(s)-1] != s[0] {
			return s
		}
		q := s[0]
		closesEarly := false
		for i := 1; i < len(s)-1; i++ {
			if s[i] == q {
				if i+1 < len(s)-1 && s[i+1] == q {
					i++
					continue
				}
				closesEarly = true
				break
			}
		}
		if closesEarly {
			return s
		}
		s = s[1 : len(s)-1]
	}
}

// unwrapCmdOuterCommandQuotes implements cmd.exe /c outer quote stripping
// (including Rule 2 cases such as `""tar" -I1Password -cf NUL a"` and
// `"tar -I1Password -cf "NUL" a"`) while leaving separate quoted tokens such
// as `"echo" "tag=Backup"` intact.
func unwrapCmdOuterCommandQuotes(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if u := unwrapMatchingQuotes(trimmed); u != trimmed {
		return u
	}
	if len(trimmed) < 4 || trimmed[0] != '"' || trimmed[len(trimmed)-1] != '"' {
		return trimmed
	}
	inner := trimmed[1 : len(trimmed)-1]
	if strings.Count(inner, `"`)%2 != 0 {
		return trimmed
	}
	firstInnerQuote := strings.IndexByte(inner, '"')
	if firstInnerQuote == 0 {
		return strings.TrimSpace(inner)
	}
	if firstInnerQuote > 0 {
		prev := inner[firstInnerQuote-1]
		if prev == ' ' || prev == '\t' || prev == '=' || prev == '&' || prev == '|' || prev == ';' {
			return strings.TrimSpace(inner)
		}
	}
	return trimmed
}

func isBenignWindowsRedirectTarget(target string) bool {
	low := strings.ToLower(unwrapMatchingQuotes(strings.TrimSpace(target)))
	return low == "nul" || low == "/dev/null" || low == "$null" || low == "&1" || low == "&2"
}

// stripBenignWindowsRedirections removes harmless redirection clauses such as
// `> NUL`, `2>NUL`, `1>NUL`, `>> NUL`, `< NUL`, and `2>&1` from an argv slice
// while flagging non-NUL redirection targets as unsafe.
func stripBenignWindowsRedirections(argv []string, quoted []bool) (outArgv []string, outQuoted []bool, hasRedirect bool, unsafeRedirect bool) {
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		isQ := i < len(quoted) && quoted[i]
		if isQ {
			outArgv = append(outArgv, tok)
			outQuoted = append(outQuoted, true)
			continue
		}
		redirPos := strings.IndexAny(tok, "<>")
		if redirPos < 0 {
			outArgv = append(outArgv, tok)
			outQuoted = append(outQuoted, false)
			continue
		}
		hasRedirect = true
		prefix := tok[:redirPos]
		// Only recognize empty prefix or fd digit / '*' before '<'/'>'.
		validPrefix := prefix == "" || prefix == "*" || (len(prefix) == 1 && prefix[0] >= '0' && prefix[0] <= '9')
		if !validPrefix {
			unsafeRedirect = true
			outArgv = append(outArgv, tok)
			outQuoted = append(outQuoted, false)
			continue
		}
		rest := tok[redirPos:]
		if strings.HasPrefix(rest, ">>") {
			rest = rest[2:]
		} else {
			rest = rest[1:]
		}
		if rest != "" {
			if !isBenignWindowsRedirectTarget(rest) {
				unsafeRedirect = true
			}
			continue
		}
		if i+1 < len(argv) {
			i++
			if !isBenignWindowsRedirectTarget(argv[i]) {
				unsafeRedirect = true
			}
		} else {
			unsafeRedirect = true
		}
	}
	return outArgv, outQuoted, hasRedirect, unsafeRedirect
}

// splitWindowsShellCommandSegments splits a command string into segments
// separated by shell control operators while respecting dialect quote rules
// and benign redirections (such as `> NUL` and `2>&1`).
func splitWindowsShellCommandSegments(raw string, dialect windowsShellDialect) []windowsShellSegment {
	var (
		segments  []windowsShellSegment
		argv      []string
		quoted    []bool
		cur       strings.Builder
		hasToken  bool
		tokQuoted bool
		segUnsafe bool
		inQuote   byte
	)
	segStart := 0
	flushToken := func() {
		if hasToken {
			argv = append(argv, cur.String())
			quoted = append(quoted, tokQuoted)
			cur.Reset()
			hasToken = false
			tokQuoted = false
		}
	}
	flushSegment := func(endIdx int, pipedOut bool) {
		flushToken()
		rawSeg := strings.TrimSpace(raw[segStart:endIdx])
		cleanArgv, cleanQuoted, hasRedir, unsafeRedir := stripBenignWindowsRedirections(argv, quoted)
		if len(cleanArgv) > 0 || rawSeg != "" {
			segments = append(segments, windowsShellSegment{
				argv:        cleanArgv,
				quoted:      cleanQuoted,
				rawText:     rawSeg,
				pipedOut:    pipedOut,
				hasRedirect: hasRedir,
				unsafeMeta:  segUnsafe || unsafeRedir,
			})
		}
		argv = nil
		quoted = nil
		segUnsafe = false
	}

	n := len(raw)
	for i := 0; i < n; i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == inQuote {
				if i+1 < n && raw[i+1] == inQuote {
					cur.WriteByte(ch)
					hasToken = true
					i++
					continue
				}
				inQuote = 0
				continue
			}
			if dialect == winShellDialectCmd && (ch == '%' || ch == '!' || ch == '`' || ch == '$') {
				segUnsafe = true
			}
			if dialect == winShellDialectPowerShell && inQuote == '"' && (ch == '$' || ch == '`') {
				segUnsafe = true
			}
			cur.WriteByte(ch)
			hasToken = true
			continue
		}

		switch ch {
		case '"':
			inQuote = '"'
			hasToken = true
			tokQuoted = true
		case '\'':
			if dialect == winShellDialectPowerShell {
				inQuote = '\''
				hasToken = true
				tokQuoted = true
			} else {
				cur.WriteByte(ch)
				hasToken = true
			}
		case ' ', '\t':
			flushToken()
		case '\r', '\n', ';':
			flushSegment(i, false)
			segStart = i + 1
		case '&':
			// Keep fd duplication targets like `2>&1` / `>&2` attached to the
			// redirection token instead of splitting on '&'.
			if cur.Len() > 0 && cur.String()[cur.Len()-1] == '>' && i+1 < n && (raw[i+1] == '1' || raw[i+1] == '2') {
				cur.WriteByte(ch)
				hasToken = true
				continue
			}
			flushSegment(i, false)
			if i+1 < n && raw[i+1] == '&' {
				i++
			}
			segStart = i + 1
		case '|':
			if i+1 < n && raw[i+1] == '|' {
				flushSegment(i, false)
				i++
			} else {
				flushSegment(i, true)
			}
			segStart = i + 1
		case '<', '>':
			cur.WriteByte(ch)
			hasToken = true
		case '%', '!', '^', '(', ')', '{', '}', '`', '$':
			segUnsafe = true
			cur.WriteByte(ch)
			hasToken = true
		default:
			cur.WriteByte(ch)
			hasToken = true
		}
	}
	if inQuote != 0 {
		segUnsafe = true
	}
	flushSegment(n, false)
	return segments
}

func isSafeWindowsPrintSegment(seg windowsShellSegment, dialect windowsShellDialect) bool {
	if len(seg.argv) == 0 || seg.pipedOut || seg.hasRedirect || seg.unsafeMeta {
		return false
	}
	exe := strings.ToLower(strings.TrimSpace(seg.argv[0]))
	switch dialect {
	case winShellDialectCmd:
		if exe != "echo" && exe != "@echo" {
			return false
		}
	case winShellDialectPowerShell:
		if exe != "echo" && exe != "write-output" && exe != "write-host" {
			return false
		}
	default:
		return false
	}
	for _, arg := range seg.argv[1:] {
		if strings.ContainsAny(arg, "&|;<>()%!^`$\r\n{}") {
			return false
		}
	}
	return true
}

func isWindowsPowerShellBenignStartupFlag(low string) (matched bool, takesVal bool) {
	if len(low) < 2 || (low[0] != '-' && low[0] != '/') {
		return false, false
	}
	body := low[1:]
	if strings.ContainsRune(body, ':') {
		return false, false
	}
	switch body {
	case "noprofile", "nop", "noninteractive", "noni", "nologo", "nol",
		"sta", "mta", "noexit", "noe", "login", "l":
		return true, false
	case "executionpolicy", "ep", "exec", "windowstyle", "w",
		"inputformat", "if", "outputformat", "of", "workingdirectory", "wd":
		return true, true
	default:
		return false, false
	}
}

func isPowerShellCommandFlag(low string) bool {
	if len(low) < 2 || (low[0] != '-' && low[0] != '/') {
		return false
	}
	return isUnambiguousOptionPrefix(low[1:], "command", 1)
}

func extractWindowsCmdWrappedRest(args []string) ([]string, bool) {
	idx := 0
	for idx < len(args) {
		low := strings.ToLower(strings.TrimSpace(args[idx]))
		if isWindowsCmdWrapperSwitch(low) || low == "/e:on" || low == "/e:off" ||
			low == "/f:on" || low == "/f:off" || low == "/v:on" || low == "/v:off" {
			idx++
			continue
		}
		break
	}
	if idx >= len(args) {
		return nil, false
	}
	rawFlag := strings.TrimSpace(args[idx])
	lowFlag := strings.ToLower(rawFlag)
	if lowFlag == "/c" || lowFlag == "/k" {
		if idx+1 >= len(args) {
			return nil, false
		}
		return args[idx+1:], true
	}
	if len(rawFlag) > 2 && (strings.HasPrefix(lowFlag, "/c") || strings.HasPrefix(lowFlag, "/k")) {
		inline := strings.TrimSpace(rawFlag[2:])
		if inline == "" {
			return nil, false
		}
		rest := make([]string, 0, 1+len(args)-idx-1)
		rest = append(rest, inline)
		rest = append(rest, args[idx+1:]...)
		return rest, true
	}
	return nil, false
}

// extractWindowsPowerShellCommandRest extracts the command tokens passed to
// powershell/pwsh via -Command (or unambiguous prefixes -c/-co/...), or as
// positional arguments following startup flags.
func extractWindowsPowerShellCommandRest(args []string) ([]string, bool) {
	idx := 0
	for idx < len(args) {
		low := strings.ToLower(strings.TrimSpace(args[idx]))
		if low == "" {
			idx++
			continue
		}
		if isPowerShellEncodedCommandFlag(low) || low == "-f" || low == "-file" || low == "/f" || low == "/file" {
			return nil, false
		}
		if isPowerShellCommandFlag(low) {
			if idx+1 >= len(args) || strings.TrimSpace(args[idx+1]) == "-" {
				return nil, false
			}
			return args[idx+1:], true
		}
		if ok, takesVal := isWindowsPowerShellBenignStartupFlag(low); ok {
			idx++
			if takesVal && idx < len(args) {
				idx++
			}
			continue
		}
		if low[0] == '-' || low[0] == '/' {
			return nil, false
		}
		// Positional PowerShell command arguments (no explicit -Command flag).
		return args[idx:], true
	}
	return nil, false
}

// joinPowerShellCommandArgs joins multi-element PowerShell command arguments
// with a single space like real powershell.exe -Command, while preserving any
// single space-containing OpenSSH -o directive value so test-style argv arrays
// keep ProxyCommand values intact.
func joinPowerShellCommandArgs(rest []string) string {
	if len(rest) == 1 {
		return rest[0]
	}
	parts := make([]string, len(rest))
	for i, arg := range rest {
		if i > 0 && strings.TrimSpace(rest[i-1]) == "-o" &&
			strings.ContainsAny(arg, " \t") &&
			!strings.HasPrefix(strings.TrimSpace(arg), `"`) &&
			!strings.HasPrefix(strings.TrimSpace(arg), `'`) {
			if _, ok := extractOpenSSHCommandDirective(arg); ok {
				parts[i] = `"` + arg + `"`
				continue
			}
		}
		parts[i] = arg
	}
	return strings.Join(parts, " ")
}

func stripWindowsCmdCommandPrefixes(argv []string, quoted []bool) ([]string, []bool) {
	for len(argv) > 0 {
		first := strings.TrimSpace(argv[0])
		if strings.HasPrefix(first, "@") && len(first) > 1 {
			stripped := strings.TrimLeft(first, "@")
			if stripped != "" {
				nextArgv := append([]string(nil), argv...)
				nextArgv[0] = stripped
				argv = nextArgv
				continue
			}
		}
		if strings.EqualFold(first, "call") && len(argv) >= 2 {
			argv = argv[1:]
			if len(quoted) > 0 {
				quoted = quoted[1:]
			}
			continue
		}
		break
	}
	return argv, quoted
}

func stripPowerShellInvocationPrefixes(argv []string, quoted []bool) ([]string, []bool) {
	for len(argv) >= 2 {
		tok := strings.TrimSpace(argv[0])
		if tok == "&" || tok == "." {
			argv = argv[1:]
			if len(quoted) > 0 {
				quoted = quoted[1:]
			}
			continue
		}
		break
	}
	return argv, quoted
}

func unwrapPowerShellScriptBlock(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	for strings.HasPrefix(s, "&") || strings.HasPrefix(s, ".") {
		rest := strings.TrimSpace(s[1:])
		if !strings.HasPrefix(rest, "{") {
			break
		}
		s = rest
	}
	if len(s) >= 2 && s[0] == '{' && s[len(s)-1] == '}' {
		inner := strings.TrimSpace(s[1 : len(s)-1])
		if inner != "" {
			return inner, true
		}
	}
	return "", false
}

func isWindowsPowerShellStartProcessCmdlet(raw string) bool {
	switch strings.ToLower(unwrapMatchingQuotes(strings.TrimSpace(raw))) {
	case "start-process", "saps", "start":
		return true
	default:
		return false
	}
}

func appendPowerShellArgListItems(out []string, raw string) []string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return out
	}
	if !strings.ContainsRune(s, ',') {
		if u := unwrapMatchingQuotes(s); u != "" {
			return append(out, u)
		}
		return out
	}
	for _, part := range strings.Split(s, ",") {
		if u := unwrapMatchingQuotes(strings.TrimSpace(part)); u != "" {
			out = append(out, u)
		}
	}
	return out
}

func isWindowsPowerShellStartProcessFlag(low string) bool {
	if !strings.HasPrefix(low, "-") {
		return false
	}
	flagName, _, _ := strings.Cut(low[1:], ":")
	switch flagName {
	case "filepath", "file", "path", "argumentlist", "args", "argument",
		"workingdirectory", "windowstyle", "verb", "credential",
		"redirectstandardinput", "redirectstandardoutput", "redirectstandarderror",
		"wait", "nonewwindow", "passthru", "usenewenvironment", "loaduserprofile":
		return true
	default:
		return false
	}
}

func unwrapWindowsPowerShellStartProcess(args []string) (exe string, argItems []string, ok bool) {
	var positionals []string
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		low := strings.ToLower(tok)
		if isWindowsPowerShellStartProcessFlag(low) {
			flagName, inlineVal, hasColon := strings.Cut(low[1:], ":")
			switch flagName {
			case "filepath", "file", "path":
				if hasColon {
					exe = unwrapMatchingQuotes(inlineVal)
				} else if i+1 < len(args) {
					i++
					exe = unwrapMatchingQuotes(args[i])
				}
			case "argumentlist", "args", "argument":
				if hasColon {
					argItems = appendPowerShellArgListItems(argItems, inlineVal)
				} else if i+1 < len(args) {
					i++
					argItems = appendPowerShellArgListItems(argItems, args[i])
					// Consume trailing comma-separated array items (e.g.
					// `-ArgumentList '-cf', 'NUL', '-I1Password', 'a'`).
					for strings.HasSuffix(strings.TrimSpace(args[i]), ",") && i+1 < len(args) {
						nextLow := strings.ToLower(strings.TrimSpace(args[i+1]))
						if isWindowsPowerShellStartProcessFlag(nextLow) {
							break
						}
						i++
						argItems = appendPowerShellArgListItems(argItems, args[i])
					}
				}
			case "workingdirectory", "windowstyle", "verb", "credential",
				"redirectstandardinput", "redirectstandardoutput", "redirectstandarderror":
				if !hasColon && i+1 < len(args) {
					i++
				}
			}
			continue
		}
		positionals = append(positionals, unwrapMatchingQuotes(tok))
	}
	if exe == "" && len(positionals) > 0 {
		exe = positionals[0]
		positionals = positionals[1:]
	}
	if exe == "" {
		return "", nil, false
	}
	argItems = append(argItems, positionals...)
	return exe, argItems, true
}

func unwrapWindowsStartTarget(args []string, quoted []bool) (exe string, rest []string, ok bool) {
	i := 0
	for i < len(args) {
		low := strings.ToLower(strings.TrimSpace(args[i]))
		if low == "" {
			i++
			continue
		}
		if strings.HasPrefix(low, "/") {
			switch low {
			case "/d", "/node", "/affinity", "/machine":
				i += 2
				continue
			default:
				i++
				continue
			}
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	rawFirst := strings.TrimSpace(args[i])
	wasQuoted := (i < len(quoted) && quoted[i]) ||
		(len(rawFirst) >= 2 && rawFirst[0] == '"' && rawFirst[len(rawFirst)-1] == '"')
	if unwrapMatchingQuotes(rawFirst) == "" {
		i++
	} else if wasQuoted && i+1 < len(args) {
		nextTok := strings.TrimSpace(args[i+1])
		if nextTok != "" && !strings.HasPrefix(nextTok, "/") {
			i++
		}
	} else if i+1 < len(args) &&
		windowsStructuredLauncherKindForExe(rawFirst) == winStructuredLauncherNone &&
		windowsWrapperKindForExe(rawFirst) == winWrapperNone &&
		(windowsStructuredLauncherKindForExe(args[i+1]) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(args[i+1]) != winWrapperNone) {
		i++
	}
	if i >= len(args) {
		return "", nil, false
	}
	return args[i], args[i+1:], true
}

func unwrapWindowsConhostTarget(args []string) (targetExe string, targetRest []string, ok bool) {
	i := 0
	for i < len(args) {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			i++
			continue
		}
		if tok == "--" {
			i++
			break
		}
		low := strings.ToLower(tok)
		if low == "--width" || low == "--height" {
			i += 2
			continue
		}
		if strings.HasPrefix(low, "-") {
			i++
			continue
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	return args[i], args[i+1:], true
}

func unwrapWindowsPcaluaTarget(args []string) (targetExe string, targetArgs []string, ok bool) {
	for i := 0; i < len(args); i++ {
		tok := unwrapMatchingQuotes(strings.TrimSpace(args[i]))
		low := strings.ToLower(tok)
		switch {
		case low == "-a" || low == "/a":
			if i+1 < len(args) {
				i++
				targetExe = unwrapMatchingQuotes(args[i])
			}
		case strings.HasPrefix(low, "-a:") || strings.HasPrefix(low, "/a:") || strings.HasPrefix(low, "-a=") || strings.HasPrefix(low, "/a="):
			targetExe = unwrapMatchingQuotes(tok[3:])
		case low == "-c" || low == "/c":
			if i+1 < len(args) {
				i++
				targetArgs = append(targetArgs, unwrapMatchingQuotes(args[i]))
			}
		case strings.HasPrefix(low, "-c:") || strings.HasPrefix(low, "/c:") || strings.HasPrefix(low, "-c=") || strings.HasPrefix(low, "/c="):
			targetArgs = append(targetArgs, unwrapMatchingQuotes(tok[3:]))
		}
	}
	if strings.TrimSpace(targetExe) == "" {
		return "", nil, false
	}
	return targetExe, targetArgs, true
}

// splitWindowsWTSubcommands splits Windows Terminal (`wt.exe`) command-line
// arguments on unquoted, unescaped `;` separators while keeping `\;` literal.
func splitWindowsWTSubcommands(args []string) [][]string {
	var (
		subcmds [][]string
		curSub  []string
	)
	flushSub := func() {
		if len(curSub) > 0 {
			subcmds = append(subcmds, curSub)
			curSub = nil
		}
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t;") {
		var cur strings.Builder
		hasTok := false
		inQuote := byte(0)
		flushTok := func() {
			if hasTok {
				curSub = append(curSub, cur.String())
				cur.Reset()
				hasTok = false
			}
		}
		raw := args[0]
		for i := 0; i < len(raw); i++ {
			ch := raw[i]
			if inQuote != 0 {
				if ch == inQuote {
					inQuote = 0
					continue
				}
				cur.WriteByte(ch)
				hasTok = true
				continue
			}
			if ch == '\\' && i+1 < len(raw) && raw[i+1] == ';' {
				cur.WriteByte(';')
				hasTok = true
				i++
				continue
			}
			switch ch {
			case '"', '\'':
				inQuote = ch
				hasTok = true
			case ' ', '\t':
				flushTok()
			case ';':
				flushTok()
				flushSub()
			default:
				cur.WriteByte(ch)
				hasTok = true
			}
		}
		flushTok()
		flushSub()
		return subcmds
	}

	for _, elem := range args {
		if strings.TrimSpace(elem) == ";" {
			flushSub()
			continue
		}
		if !strings.ContainsRune(elem, ';') {
			curSub = append(curSub, elem)
			continue
		}
		var cur strings.Builder
		hasTok := false
		inQuote := byte(0)
		for i := 0; i < len(elem); i++ {
			ch := elem[i]
			if inQuote != 0 {
				if ch == inQuote {
					inQuote = 0
					continue
				}
				cur.WriteByte(ch)
				hasTok = true
				continue
			}
			if ch == '\\' && i+1 < len(elem) && elem[i+1] == ';' {
				cur.WriteByte(';')
				hasTok = true
				i++
				continue
			}
			if ch == '"' || ch == '\'' {
				inQuote = ch
				hasTok = true
				continue
			}
			if ch == ';' {
				if hasTok {
					curSub = append(curSub, cur.String())
					cur.Reset()
					hasTok = false
				}
				flushSub()
				continue
			}
			cur.WriteByte(ch)
			hasTok = true
		}
		if hasTok {
			curSub = append(curSub, cur.String())
		}
	}
	flushSub()
	return subcmds
}

func isWindowsWTControlOnlySubcommand(low string) bool {
	switch low {
	case "focus-tab", "ft", "move-focus", "mf", "move-pane", "mp", "swap-pane", "focus-pane", "fp":
		return true
	default:
		return false
	}
}

func isWindowsWTValueFlag(low string) bool {
	switch low {
	case "-d", "--startingdirectory", "-p", "--profile", "-w", "--window",
		"--title", "--tabcolor", "--colorscheme", "-c", "-s", "--size",
		"--pos", "-t", "--target", "--tabswitcher", "--appendcommandline":
		return true
	default:
		return false
	}
}

func analyzeWindowsWTSubcommand(subArgs []string, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	i := 0
	for i < len(subArgs) {
		tok := strings.TrimSpace(subArgs[i])
		if tok == "" {
			i++
			continue
		}
		if tok == "--" {
			i++
			break
		}
		low := strings.ToLower(tok)
		if low == "new-tab" || low == "nt" || low == "split-pane" || low == "sp" {
			i++
			continue
		}
		if isWindowsWTControlOnlySubcommand(low) {
			return nil, true
		}
		if strings.HasPrefix(low, "-") {
			if strings.ContainsRune(low, '=') {
				i++
				continue
			}
			if isWindowsWTValueFlag(low) {
				i += 2
				continue
			}
			i++
			continue
		}
		break
	}
	if i >= len(subArgs) {
		return nil, true
	}
	return analyzeWindowsUnwrappedTarget(subArgs[i], subArgs[i+1:], depth+1)
}

func analyzeWindowsWTArgs(args []string, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	subcmds := splitWindowsWTSubcommands(args)
	if len(subcmds) == 0 {
		return nil, true
	}
	var out []*permission.Desktop
	for _, sub := range subcmds {
		cands, ok := analyzeWindowsWTSubcommand(sub, depth)
		if !ok {
			return nil, false
		}
		out = append(out, cands...)
	}
	return out, true
}

func analyzeWindowsUnwrappedTarget(targetExe string, targetRest []string, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if subCands, handled := analyzeWindowsCommandInvocation(targetExe, targetRest, depth); handled {
		return subCands, true
	}
	out := windowsDesktopCandidatesFromString(targetExe, true)
	if len(targetRest) == 0 {
		return out, true
	}
	if isWindowsIndirectLauncher(targetExe) {
		out = append(out, windowsDesktopCandidatesFromLaunchPayload(map[string]any{"arguments": targetRest}, []string{targetExe})...)
		return out, true
	}
	for _, arg := range targetRest {
		out = append(out, extractWindowsCommandArgCandidatesPlain(arg, false, depth+1)...)
	}
	return out, true
}
