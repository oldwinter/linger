package localtools

import (
	"strings"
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
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	fields := strings.Fields(strings.ToLower(trimmed))
	joined := strings.Join(fields, " ")
	if joined == "windows terminal" || joined == "windows terminal preview" {
		return true
	}
	base := normalizeWindowsLauncherBase(trimmed)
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

// unwrapCmdOuterCommandQuotes implements cmd.exe /c Rule 2 outer quote
// stripping (including `""tar" -I1Password -cf NUL a"`, `"sf"tp" -D1Password"`,
// and `"tar -I1Password -cf "NUL" a"`) while leaving separate quoted tokens
// such as `"echo" "tag=Backup"` intact.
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
	firstInner := strings.IndexByte(inner, '"')
	lastInner := strings.LastIndexByte(inner, '"')
	// Leave separate quoted tokens like `"echo" "tag=Backup"` untouched.
	if firstInner > 0 && lastInner > firstInner &&
		(inner[firstInner+1] == ' ' || inner[firstInner+1] == '\t') &&
		(inner[lastInner-1] == ' ' || inner[lastInner-1] == '\t') {
		return trimmed
	}
	return strings.TrimSpace(inner)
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
// separated by exact dialect control operators (`;` only splits in PowerShell,
// never in cmd.exe), respects `^"` escaping in cmd.exe, and preserves benign
// redirections such as `> NUL` and `2>&1`.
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

		// In cmd.exe outside quotes, `^"` escapes the double quote so it does
		// not enter quote mode (e.g., `echo ^" & sftp -F "NUL" -D1Password`).
		if dialect == winShellDialectCmd && ch == '^' && i+1 < n && raw[i+1] == '"' {
			segUnsafe = true
			cur.WriteByte('"')
			hasToken = true
			i++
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
		case '\r', '\n':
			flushSegment(i, false)
			segStart = i + 1
		case ';':
			if dialect == winShellDialectPowerShell {
				flushSegment(i, false)
				segStart = i + 1
			} else {
				cur.WriteByte(ch)
				hasToken = true
			}
		case '&':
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
			if cur.Len() > 0 {
				s := cur.String()
				keepPrefix := s == "*" || s == ">" || (len(s) == 1 && s[0] >= '0' && s[0] <= '9')
				if !keepPrefix {
					flushToken()
				}
			}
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
	if len(seg.argv) == 0 || seg.pipedOut || seg.unsafeMeta {
		return false
	}
	// Redirections on print commands are only safe when benign (e.g. > NUL or 2>&1,
	// where unsafeMeta remained false); non-NUL redirections already set unsafeMeta.
	exe := strings.ToLower(strings.TrimSpace(seg.argv[0]))
	switch dialect {
	case winShellDialectCmd:
		if exe != "echo" && exe != "@echo" && exe != "findstr" && exe != "findstr.exe" {
			return false
		}
		for _, arg := range seg.argv[1:] {
			if strings.ContainsAny(arg, "&|<>()%!^`$\r\n{}") {
				return false
			}
		}
		return true
	case winShellDialectPowerShell:
		if exe != "echo" && exe != "write-output" && exe != "write-host" {
			return false
		}
		for _, arg := range seg.argv[1:] {
			if strings.ContainsAny(arg, "&|;<>()%!^`$\r\n{}") {
				return false
			}
		}
		return true
	default:
		return false
	}
}

// consumeWindowsCmdSwitchToken consumes one or more attached cmd.exe switches
// in a single token (such as `/d`, `/t:07`, `/x`, `/y`, `/d/c`, `/d/csftp`).
func consumeWindowsCmdSwitchToken(raw string) (foundCK bool, inlineCmd string, validSwitch bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 2 || s[0] != '/' {
		return false, "", false
	}
	for len(s) > 0 {
		if len(s) < 2 || s[0] != '/' {
			return false, "", false
		}
		low := strings.ToLower(s)
		if strings.HasPrefix(low, "/c") || strings.HasPrefix(low, "/k") {
			return true, strings.TrimSpace(s[2:]), true
		}
		switch {
		case strings.HasPrefix(low, "/e:on"), strings.HasPrefix(low, "/f:on"), strings.HasPrefix(low, "/v:on"):
			s = s[5:]
		case strings.HasPrefix(low, "/e:off"), strings.HasPrefix(low, "/f:off"), strings.HasPrefix(low, "/v:off"):
			s = s[6:]
		case strings.HasPrefix(low, "/t:"):
			end := 3
			for end < len(s) && s[end] != '/' {
				end++
			}
			if end == 3 {
				return false, "", false
			}
			s = s[end:]
		case strings.HasPrefix(low, "/q"), strings.HasPrefix(low, "/d"), strings.HasPrefix(low, "/a"),
			strings.HasPrefix(low, "/u"), strings.HasPrefix(low, "/s"), strings.HasPrefix(low, "/x"),
			strings.HasPrefix(low, "/y"):
			s = s[2:]
		default:
			return false, "", false
		}
	}
	return false, "", true
}

func extractWindowsCmdWrappedRest(args []string) ([]string, bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		raw := strings.TrimSpace(args[0])
		if strings.HasPrefix(raw, "/") {
			pos := 0
			for pos < len(raw) {
				for pos < len(raw) && (raw[pos] == ' ' || raw[pos] == '\t') {
					pos++
				}
				if pos >= len(raw) || raw[pos] != '/' {
					break
				}
				end := pos
				for end < len(raw) && raw[end] != ' ' && raw[end] != '\t' {
					end++
				}
				foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(raw[pos:end])
				if !valid {
					return nil, false
				}
				if foundCK {
					tail := strings.TrimSpace(raw[end:])
					if inlineCmd != "" {
						if tail != "" {
							return []string{inlineCmd + " " + tail}, true
						}
						return []string{inlineCmd}, true
					}
					if tail == "" {
						return nil, false
					}
					return []string{tail}, true
				}
				pos = end
			}
		}
	}
	idx := 0
	for idx < len(args) {
		foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(args[idx])
		if !valid {
			return nil, false
		}
		if foundCK {
			if inlineCmd != "" {
				rest := make([]string, 0, 1+len(args)-idx-1)
				rest = append(rest, inlineCmd)
				rest = append(rest, args[idx+1:]...)
				return rest, true
			}
			if idx+1 >= len(args) {
				return nil, false
			}
			return args[idx+1:], true
		}
		idx++
	}
	return nil, false
}

func isWindowsCmdIfComparisonOp(low string) bool {
	switch low {
	case "==", "equ", "neq", "lss", "leq", "gtr", "geq":
		return true
	default:
		return false
	}
}

// stripWindowsCmdCommandPrefixes strips leading `@`, `call`, grouping `(`,
// `if [not] <cond>`, and `for ... do` wrappers in O(N) time using a single
// advancing index with no quadratic slice copies.
func stripWindowsCmdCommandPrefixes(argv []string, quoted []bool) ([]string, []bool) {
	idx := 0
	end := len(argv)
	leadingOverride := ""
	hasLeadingOverride := false
	stripTrailingParen := 0
	curTok := func() string {
		if hasLeadingOverride {
			return leadingOverride
		}
		return argv[idx]
	}
	advance := func() {
		idx++
		hasLeadingOverride = false
		leadingOverride = ""
	}
	for idx < end {
		tok := strings.TrimSpace(curTok())
		if tok == "" {
			advance()
			continue
		}
		if strings.HasPrefix(tok, "@") && len(tok) > 1 {
			stripped := strings.TrimLeft(tok, "@")
			if stripped != "" {
				leadingOverride = stripped
				hasLeadingOverride = true
				continue
			}
		}
		if tok == "(" {
			advance()
			if end > idx && strings.TrimSpace(argv[end-1]) == ")" {
				end--
			} else if end > idx && strings.HasSuffix(strings.TrimSpace(argv[end-1]), ")") {
				stripTrailingParen++
			}
			continue
		}
		if strings.HasPrefix(tok, "(") && len(tok) > 1 {
			leadingOverride = strings.TrimLeft(tok, "(")
			hasLeadingOverride = true
			if end > idx && strings.TrimSpace(argv[end-1]) == ")" {
				end--
			} else if end > idx && strings.HasSuffix(strings.TrimSpace(argv[end-1]), ")") {
				stripTrailingParen++
			}
			continue
		}
		low := strings.ToLower(tok)
		if low == "call" && idx+1 < end {
			advance()
			continue
		}
		if low == "if" && idx+2 < end {
			next := idx + 1
			if next < end && strings.EqualFold(strings.TrimSpace(argv[next]), "/i") {
				next++
			}
			if next < end && strings.EqualFold(strings.TrimSpace(argv[next]), "not") {
				next++
			}
			if next < end {
				condLow := strings.ToLower(strings.TrimSpace(argv[next]))
				switch {
				case (condLow == "errorlevel" || condLow == "exist" || condLow == "defined") && next+2 < end:
					idx = next + 2
					hasLeadingOverride = false
					continue
				case strings.Contains(argv[next], "==") && next+1 < end:
					idx = next + 1
					hasLeadingOverride = false
					continue
				case next+3 < end && isWindowsCmdIfComparisonOp(strings.ToLower(strings.TrimSpace(argv[next+1]))):
					idx = next + 3
					hasLeadingOverride = false
					continue
				}
			}
		}
		if low == "for" && idx+4 < end {
			doIdx := -1
			for j := idx + 1; j < end-1; j++ {
				if strings.EqualFold(strings.TrimSpace(argv[j]), "do") {
					doIdx = j
					break
				}
			}
			if doIdx > idx {
				idx = doIdx + 1
				hasLeadingOverride = false
				continue
			}
		}
		break
	}
	if idx >= end {
		return nil, nil
	}
	outArgv := argv[idx:end]
	var outQuoted []bool
	if idx < len(quoted) {
		qEnd := min(end, len(quoted))
		outQuoted = quoted[idx:qEnd]
	}
	if hasLeadingOverride || stripTrailingParen > 0 {
		copied := append([]string(nil), outArgv...)
		if hasLeadingOverride {
			copied[0] = leadingOverride
		}
		if stripTrailingParen > 0 && len(copied) > 0 {
			last := copied[len(copied)-1]
			for stripTrailingParen > 0 && strings.HasSuffix(last, ")") {
				last = last[:len(last)-1]
				stripTrailingParen--
			}
			copied[len(copied)-1] = last
		}
		outArgv = copied
	}
	return outArgv, outQuoted
}

func isWindowsStartSwitch(low string) (known bool, takesVal bool) {
	if !strings.HasPrefix(low, "/") {
		return false, false
	}
	switch low {
	case "/d", "/node", "/affinity", "/machine":
		return true, true
	case "/b", "/i", "/min", "/max", "/separate", "/shared", "/low", "/normal",
		"/high", "/realtime", "/abovenormal", "/belownormal", "/wait", "/w":
		return true, false
	default:
		if strings.HasPrefix(low, "/d") && len(low) > 2 {
			return true, false
		}
		return false, false
	}
}

// unwrapWindowsStartTarget parses cmd.exe `start ["title"] [/switches...]
// [command [args...]]`, supporting a quoted window title before or between
// switches and failing closed on unknown switches.
func unwrapWindowsStartTarget(args []string, quoted []bool) (exe string, rest []string, ok bool) {
	i := 0
	sawTitle := false
	for i < len(args) {
		rawTok := strings.TrimSpace(args[i])
		if rawTok == "" {
			if !sawTitle && i+1 < len(args) {
				sawTitle = true
				i++
				continue
			}
			i++
			continue
		}
		wasQuoted := (i < len(quoted) && quoted[i]) ||
			(len(rawTok) >= 2 && rawTok[0] == '"' && rawTok[len(rawTok)-1] == '"')
		low := strings.ToLower(rawTok)
		if !wasQuoted && strings.HasPrefix(low, "/") {
			known, takesVal := isWindowsStartSwitch(low)
			if !known {
				return "", nil, false
			}
			i++
			if takesVal && i < len(args) {
				i++
			}
			continue
		}
		if !sawTitle && i+1 < len(args) {
			unwrapped := unwrapMatchingQuotes(rawTok)
			if unwrapped == "" || wasQuoted {
				sawTitle = true
				i++
				continue
			}
			if windowsStructuredLauncherKindForExe(rawTok) == winStructuredLauncherNone &&
				windowsWrapperKindForExe(rawTok) == winWrapperNone &&
				(windowsStructuredLauncherKindForExe(args[i+1]) != winStructuredLauncherNone ||
					windowsWrapperKindForExe(args[i+1]) != winWrapperNone) {
				sawTitle = true
				i++
				continue
			}
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	if strings.HasPrefix(strings.TrimSpace(args[i]), "/") {
		return "", nil, false
	}
	return args[i], args[i+1:], true
}

func unwrapWindowsConhostTarget(args []string) (targetExe string, targetRest []string, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return "", nil, false
		}
	}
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
		switch low {
		case "0xffffffff", "-forcev1", "--headless", "--signal", "--inheritcursor", "--textmeasurement":
			i++
			continue
		case "--width", "--height":
			i += 2
			continue
		}
		if strings.HasPrefix(low, "--width=") || strings.HasPrefix(low, "--height=") || strings.HasPrefix(low, "--signal=") {
			i++
			continue
		}
		if strings.HasPrefix(low, "-") {
			return "", nil, false
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	return args[i], args[i+1:], true
}

func unwrapWindowsPcaluaTarget(args []string) (targetExe string, targetArgs []string, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return "", nil, false
		}
	}
	for i := 0; i < len(args); i++ {
		tok := unwrapMatchingQuotes(strings.TrimSpace(args[i]))
		low := strings.ToLower(tok)
		switch {
		case low == "-m" || low == "/m":
			continue
		case low == "-a" || low == "/a":
			if i+1 >= len(args) {
				return "", nil, false
			}
			i++
			targetExe = unwrapMatchingQuotes(args[i])
		case strings.HasPrefix(low, "-a:") || strings.HasPrefix(low, "/a:") || strings.HasPrefix(low, "-a=") || strings.HasPrefix(low, "/a="):
			targetExe = unwrapMatchingQuotes(tok[3:])
		case low == "-c" || low == "/c":
			// Collect ALL remaining tokens after -c (stopping only if -a appears
			// later and has not yet been seen).
			for j := i + 1; j < len(args); j++ {
				jLow := strings.ToLower(unwrapMatchingQuotes(strings.TrimSpace(args[j])))
				if targetExe == "" && (jLow == "-a" || jLow == "/a" || strings.HasPrefix(jLow, "-a:") || strings.HasPrefix(jLow, "/a:") || strings.HasPrefix(jLow, "-a=") || strings.HasPrefix(jLow, "/a=")) {
					i = j - 1
					break
				}
				targetArgs = append(targetArgs, unwrapMatchingQuotes(args[j]))
				i = j
			}
		case strings.HasPrefix(low, "-c:") || strings.HasPrefix(low, "/c:") || strings.HasPrefix(low, "-c=") || strings.HasPrefix(low, "/c="):
			targetArgs = append(targetArgs, unwrapMatchingQuotes(tok[3:]))
		default:
			if strings.HasPrefix(low, "-") || strings.HasPrefix(low, "/") {
				return "", nil, false
			}
		}
	}
	if strings.TrimSpace(targetExe) == "" || strings.HasPrefix(strings.TrimSpace(targetExe), "-") {
		return "", nil, false
	}
	return targetExe, targetArgs, true
}
