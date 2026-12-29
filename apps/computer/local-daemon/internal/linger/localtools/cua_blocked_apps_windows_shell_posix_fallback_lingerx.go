package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// asciiLowerString folds only ASCII 'A'-'Z' to 'a'-'z', guaranteeing the
// returned string has the exact same UTF-8 byte length as s so byte offsets
// remain valid on every Unicode input (e.g. U+023A).
func asciiLowerString(s string) string {
	hasUpper := false
	for i := 0; i < len(s); i++ {
		if s[i] >= 'A' && s[i] <= 'Z' {
			hasUpper = true
			break
		}
	}
	if !hasUpper {
		return s
	}
	b := make([]byte, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b[i] = c
	}
	return string(b)
}

// stripWindowsPairedInlineQuotes removes paired double quotes from an option,
// flag, or subcommand head (before the first '=', ':', or whitespace) so tokens
// such as `"--in"line`, `"new-"tab`, `"--head"less`, `"-"a`, `"-No"Profile`,
// `"-Co"mmand`, and `"--us"=1Password` normalize cleanly.
func stripWindowsPairedInlineQuotes(tok string) string {
	s := strings.TrimSpace(tok)
	if s == "" || !strings.ContainsRune(s, '"') {
		return s
	}
	if s == `""` {
		return ""
	}
	cut := strings.IndexAny(s, "=: \t")
	head := s
	tail := ""
	if cut >= 0 {
		head = s[:cut]
		tail = s[cut:]
	}
	if strings.Count(head, `"`)%2 == 0 {
		head = strings.ReplaceAll(head, `"`, "")
		return head + tail
	}
	// Handle tokens whose paired quote spans across a delimiter, e.g. `"-o"ProxyCommand=1Password`
	// or `"--us"=1Password` (already even in head) vs `"-a:foo"`.
	if strings.Count(s, `"`)%2 == 0 && !strings.ContainsAny(s, " \t") {
		return strings.ReplaceAll(s, `"`, "")
	}
	return unwrapMatchingQuotes(s)
}

func isWindowsTerminalAUMIDOrAlias(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	if spec := resolveCanonicalWindowsLauncherSpec(trimmed); spec != nil && spec.canonicalName == "Windows Terminal" {
		return true
	}
	aumid := permission.ExtractWindowsShellAppsFolderAUMID(trimmed)
	if aumid == "" && !strings.ContainsAny(trimmed, " \t") {
		aumid = trimmed
	}
	if aumid != "" && strings.HasPrefix(asciiLowerString(strings.TrimSpace(aumid)), "microsoft.windowsterminal") {
		return true
	}
	if !strings.ContainsAny(trimmed, `/\:`) {
		fields := strings.Fields(asciiLowerString(trimmed))
		switch strings.Join(fields, " ") {
		case "windows terminal", "windows terminal preview", "terminal":
			return true
		}
	}
	base := normalizeWindowsLauncherBase(trimmed)
	return base == "wt" || base == "windowsterminal" || base == "windowsterminalpreview"
}

func isWindowsWSLWrapper(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	return normalizeWindowsLauncherBase(trimmed) == "wsl"
}

func isWindowsPosixShellWrapper(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	switch normalizeWindowsLauncherBase(trimmed) {
	case "bash", "sh", "git-bash", "gitbash":
		return true
	default:
		return false
	}
}

func unwrapWindowsWSLTarget(args []string) (exe string, rest []string, posixCmd string, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return "", nil, "", false
		}
	}
	for i := 0; i < len(args); i++ {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[i]))
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				return args[i+1], args[i+2:], "", true
			}
			return "", nil, "", false
		}
		low := asciiLowerString(tok)
		switch {
		case low == "-e" || low == "--exec":
			if i+1 < len(args) {
				return args[i+1], args[i+2:], "", true
			}
			return "", nil, "", false
		case low == "-d" || low == "--distribution" || low == "-u" || low == "--user" ||
			low == "--cd" || low == "--shell-type":
			if i+1 >= len(args) {
				return "", nil, "", false
			}
			i++
			continue
		case strings.HasPrefix(low, "--distribution=") || strings.HasPrefix(low, "--user=") ||
			strings.HasPrefix(low, "--cd=") || strings.HasPrefix(low, "--shell-type="):
			continue
		case low == "--system" || low == "--no-launch" || low == "--debug-shell" ||
			low == "-v" || low == "--version" || low == "-h" || low == "--help":
			continue
		case strings.HasPrefix(low, "-"):
			return "", nil, "", false
		default:
			if len(args[i:]) == 1 && strings.ContainsAny(args[i], " \t;|&") {
				return "", nil, args[i], true
			}
			return args[i], args[i+1:], "", true
		}
	}
	return "", nil, "", false
}

func unwrapWindowsPosixShellTarget(args []string) (posixCmd string, directExe string, directRest []string, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return "", "", nil, false
		}
	}
	for i := 0; i < len(args); i++ {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[i]))
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				return "", args[i+1], args[i+2:], true
			}
			return "", "", nil, false
		}
		low := asciiLowerString(tok)
		if low == "--login" || low == "--noprofile" || low == "--norc" || low == "--posix" || low == "--restricted" {
			continue
		}
		if low == "-o" || low == "+o" {
			if i+1 >= len(args) {
				return "", "", nil, false
			}
			i++
			continue
		}
		if len(tok) >= 2 && tok[0] == '-' && tok[1] != '-' {
			hasC := false
			hasO := false
			validShort := true
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'c':
					hasC = true
				case 'o':
					hasO = true
				case 'l', 'i', 'e', 'u', 'x', 'v', 'f', 'h', 'm', 's', 'r', 'p', 'a', 'b':
				default:
					validShort = false
				}
			}
			if !validShort {
				return "", "", nil, false
			}
			if hasO && i+1 < len(args) {
				i++
			}
			if hasC {
				if i+1 >= len(args) {
					return "", "", nil, false
				}
				cmdStr := strings.Join(args[i+1:], " ")
				if len(args[i+1:]) > 1 {
					cmdStr = unwrapMatchingQuotes(cmdStr)
				}
				return cmdStr, "", nil, true
			}
			continue
		}
		if strings.HasPrefix(low, "-") {
			return "", "", nil, false
		}
		return "", args[i], args[i+1:], true
	}
	return "", "", nil, false
}

type posixShellSegment struct {
	argv     []string
	rawText  string
	pipedOut bool
	unsafe   bool
}

func splitPosixShellSegments(raw string) []posixShellSegment {
	var (
		segments []posixShellSegment
		argv     []string
		cur      strings.Builder
		hasTok   bool
		segUnsaf bool
		inQuote  byte
	)
	segStart := 0
	flushTok := func() {
		if hasTok {
			argv = append(argv, cur.String())
			cur.Reset()
			hasTok = false
		}
	}
	flushSeg := func(endIdx int, pipedOut bool) {
		flushTok()
		rawSeg := strings.TrimSpace(raw[segStart:endIdx])
		if len(argv) > 0 || rawSeg != "" {
			segments = append(segments, posixShellSegment{
				argv:     argv,
				rawText:  rawSeg,
				pipedOut: pipedOut,
				unsafe:   segUnsaf,
			})
		}
		argv = nil
		segUnsaf = false
	}

	n := len(raw)
	for i := 0; i < n; i++ {
		ch := raw[i]
		if inQuote == '\'' {
			if ch == '\'' {
				inQuote = 0
				continue
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		if inQuote == '"' {
			if ch == '\\' && i+1 < n {
				cur.WriteByte(raw[i+1])
				hasTok = true
				i++
				continue
			}
			if ch == '"' {
				inQuote = 0
				continue
			}
			if ch == '$' || ch == '`' {
				segUnsaf = true
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		if ch == '\\' && i+1 < n {
			cur.WriteByte(raw[i+1])
			hasTok = true
			i++
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
			hasTok = true
		case ' ', '\t':
			flushTok()
		case '\r', '\n', ';':
			flushSeg(i, false)
			segStart = i + 1
		case '&':
			if cur.Len() > 0 && cur.String()[cur.Len()-1] == '>' && i+1 < n && (raw[i+1] == '1' || raw[i+1] == '2') {
				cur.WriteByte(ch)
				hasTok = true
				continue
			}
			flushSeg(i, false)
			if i+1 < n && raw[i+1] == '&' {
				i++
			}
			segStart = i + 1
		case '|':
			if i+1 < n && raw[i+1] == '|' {
				flushSeg(i, false)
				i++
			} else {
				flushSeg(i, true)
			}
			segStart = i + 1
		case '$', '`', '(', ')', '{', '}':
			segUnsaf = true
			cur.WriteByte(ch)
			hasTok = true
		default:
			cur.WriteByte(ch)
			hasTok = true
		}
	}
	if inQuote != 0 {
		segUnsaf = true
	}
	flushSeg(n, false)
	return segments
}

// extractPosixCommandSubstitutions extracts balanced `$(...)` and backtick
// command substitutions outside single quotes (including inside double quotes).
func extractPosixCommandSubstitutions(raw string) []string {
	var out []string
	inSingle := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		if ch == '\\' && i+1 < len(raw) {
			i++
			continue
		}
		if ch == '\'' {
			inSingle = true
			continue
		}
		if ch == '$' && i+1 < len(raw) && raw[i+1] == '(' {
			depth := 1
			start := i + 2
			j := start
			subQuote := byte(0)
			for j < len(raw) && depth > 0 {
				c := raw[j]
				if subQuote != 0 {
					if c == '\\' && subQuote == '"' && j+1 < len(raw) {
						j += 2
						continue
					}
					if c == subQuote {
						subQuote = 0
					}
					j++
					continue
				}
				switch c {
				case '\'', '"':
					subQuote = c
				case '(':
					depth++
				case ')':
					depth--
				}
				j++
			}
			if depth == 0 {
				if inner := strings.TrimSpace(raw[start : j-1]); inner != "" {
					out = append(out, inner)
				}
				i = j - 1
			}
			continue
		}
		if ch == '`' {
			start := i + 1
			j := start
			for j < len(raw) {
				if raw[j] == '\\' && j+1 < len(raw) {
					j += 2
					continue
				}
				if raw[j] == '`' {
					break
				}
				j++
			}
			if j < len(raw) {
				if inner := strings.TrimSpace(raw[start:j]); inner != "" {
					out = append(out, inner)
				}
				i = j
			}
		}
	}
	return out
}

func isPosixEnvAssignment(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return false
	}
	for i := 0; i < eq; i++ {
		c := tok[i]
		valid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || (i > 0 && c >= '0' && c <= '9')
		if !valid {
			return false
		}
	}
	return true
}

func stripPosixEnvAndPrefixes(argv []string) []string {
	idx := 0
	for idx < len(argv) {
		tok := strings.TrimSpace(argv[idx])
		if tok == "" {
			idx++
			continue
		}
		if isPosixEnvAssignment(tok) {
			idx++
			continue
		}
		low := asciiLowerString(tok)
		switch low {
		case "env":
			idx++
			for idx < len(argv) {
				t := strings.TrimSpace(argv[idx])
				if t == "--" {
					idx++
					break
				}
				if t == "-u" && idx+1 < len(argv) {
					idx += 2
					continue
				}
				if strings.HasPrefix(t, "-") || isPosixEnvAssignment(t) {
					idx++
					continue
				}
				break
			}
			continue
		case "exec", "command", "nohup":
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
				idx++
			}
			continue
		}
		break
	}
	if idx >= len(argv) {
		return nil
	}
	return argv[idx:]
}

func analyzePosixShellCommandString(raw string, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || strings.TrimSpace(raw) == "" {
		return nil, false
	}
	var out []*permission.Desktop
	for _, sub := range extractPosixCommandSubstitutions(raw) {
		if subCands, ok := analyzePosixShellCommandString(sub, depth+1); ok {
			out = append(out, subCands...)
		} else {
			out = append(out, extractWindowsCommandArgCandidatesPlain(sub, true, 0)...)
		}
	}
	segs := splitPosixShellSegments(raw)
	if len(segs) == 0 {
		return out, len(out) > 0
	}
	for _, seg := range segs {
		argv := stripPosixEnvAndPrefixes(seg.argv)
		if len(argv) == 0 {
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0)...)
			}
			continue
		}
		if strings.EqualFold(argv[0], "eval") && len(argv) > 1 {
			evalStr := strings.Join(argv[1:], " ")
			if evalCands, ok := analyzePosixShellCommandString(evalStr, depth+1); ok {
				out = append(out, evalCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlain(evalStr, true, 0)...)
			}
			continue
		}
		if !seg.unsafe && !seg.pipedOut && (strings.EqualFold(argv[0], "echo") || strings.EqualFold(argv[0], "printf")) {
			continue
		}
		if subCands, handled := analyzeWindowsCommandInvocation(argv[0], argv[1:], depth+1); handled {
			out = append(out, subCands...)
			if seg.unsafe {
				out = append(out, extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0)...)
			}
			continue
		}
		out = append(out, windowsDesktopCandidatesFromString(argv[0], true)...)
		if seg.unsafe {
			out = append(out, extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0)...)
		} else {
			for _, arg := range argv[1:] {
				out = append(out, extractWindowsCommandArgCandidatesPlain(arg, false, depth+1)...)
			}
		}
	}
	return out, true
}

func isWindowsPowerShellIEXCmdlet(raw string) bool {
	low := asciiLowerString(stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(raw))))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		if low[:idx] != "microsoft.powershell.utility" {
			return false
		}
		low = low[idx+1:]
	}
	return low == "iex" || low == "invoke-expression"
}

func extractWindowsPowerShellIEXArg(args []string) (string, bool) {
	if len(args) == 0 {
		return "", false
	}
	idx := 0
	for idx < len(args) {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[idx]))
		low := asciiLowerString(tok)
		if matched, inlineVal, hasColon := matchPowerShellCommandFlag(tok); matched {
			if hasColon && inlineVal != "" {
				rest := append([]string{inlineVal}, args[idx+1:]...)
				return unwrapMatchingQuotes(strings.Join(rest, " ")), true
			}
			idx++
			continue
		}
		if strings.HasPrefix(low, "-") {
			idx++
			continue
		}
		break
	}
	if idx >= len(args) {
		return "", false
	}
	joined := strings.TrimSpace(strings.Join(args[idx:], " "))
	unwrapped := unwrapMatchingQuotes(joined)
	if unwrapped == "" {
		return "", false
	}
	return unwrapped, true
}

// extractPowerShellSubexpressions extracts balanced `$(...)` subexpressions
// outside single-quoted literals (PowerShell expands `$(...)` inside double quotes).
func extractPowerShellSubexpressions(raw string) []string {
	var out []string
	inSingle := false
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inSingle {
			if ch == '\'' {
				if i+1 < len(raw) && raw[i+1] == '\'' {
					i++
					continue
				}
				inSingle = false
			}
			continue
		}
		if ch == '\'' {
			inSingle = true
			continue
		}
		if ch == '$' && i+1 < len(raw) && raw[i+1] == '(' {
			depth := 1
			start := i + 2
			j := start
			subQuote := byte(0)
			for j < len(raw) && depth > 0 {
				c := raw[j]
				if subQuote != 0 {
					if c == subQuote {
						if j+1 < len(raw) && raw[j+1] == subQuote {
							j += 2
							continue
						}
						subQuote = 0
					}
					j++
					continue
				}
				switch c {
				case '\'', '"':
					subQuote = c
				case '(':
					depth++
				case ')':
					depth--
				}
				j++
			}
			if depth == 0 {
				if inner := strings.TrimSpace(raw[start : j-1]); inner != "" {
					out = append(out, inner)
				}
				i = j - 1
			}
		}
	}
	return out
}

// extractPowerShellConditionParens extracts balanced top-level `(...)`
// condition expressions following `if`, `elseif`, `while`, `for`, or `switch`.
func extractPowerShellConditionParens(raw string) []string {
	s := strings.TrimSpace(raw)
	low := asciiLowerString(s)
	matchedKw := ""
	for _, kw := range []string{"elseif", "switch", "while", "for", "if"} {
		if strings.HasPrefix(low, kw) {
			after := len(kw)
			if after < len(s) && (s[after] == '(' || s[after] == ' ' || s[after] == '\t') {
				matchedKw = kw
				break
			}
		}
	}
	if matchedKw == "" {
		return nil
	}
	pos := len(matchedKw)
	for pos < len(s) && (s[pos] == ' ' || s[pos] == '\t') {
		pos++
	}
	if pos >= len(s) || s[pos] != '(' {
		return nil
	}
	depth := 1
	start := pos + 1
	inQuote := byte(0)
	for j := start; j < len(s); j++ {
		c := s[j]
		if inQuote != 0 {
			if c == inQuote {
				if j+1 < len(s) && s[j+1] == inQuote {
					j += 2
					continue
				}
				inQuote = 0
			}
			continue
		}
		switch c {
		case '\'', '"':
			inQuote = c
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				inner := strings.TrimSpace(s[start:j])
				if inner != "" {
					return []string{inner}
				}
				return nil
			}
		}
	}
	return nil
}

func isPowerShellVarLHS(tok string) bool {
	s := strings.TrimSpace(tok)
	for strings.HasPrefix(s, "[") {
		end := strings.IndexByte(s, ']')
		if end <= 0 {
			return false
		}
		s = strings.TrimSpace(s[end+1:])
	}
	return len(s) >= 2 && s[0] == '$'
}

// stripPowerShellAssignmentPrefix strips leading `$var =`, `$null =`,
// `[void]$x =`, or `$x=cmd` prefixes from PowerShell argv slices.
func stripPowerShellAssignmentPrefix(argv []string, quoted []bool) ([]string, []bool, bool) {
	if len(argv) == 0 {
		return argv, quoted, false
	}
	first := strings.TrimSpace(argv[0])
	if len(argv) >= 3 && isPowerShellVarLHS(first) && strings.TrimSpace(argv[1]) == "=" {
		return argv[2:], quotedAfter(quoted, 2), true
	}
	if eq := strings.IndexByte(first, '='); eq > 1 && isPowerShellVarLHS(first[:eq]) {
		rhs := strings.TrimSpace(first[eq+1:])
		if rhs == "" {
			if len(argv) >= 2 {
				return argv[1:], quotedAfter(quoted, 1), true
			}
			return nil, nil, true
		}
		out := make([]string, 0, len(argv))
		out = append(out, rhs)
		out = append(out, argv[1:]...)
		var outQ []bool
		if len(quoted) > 0 {
			outQ = make([]bool, 0, len(quoted))
			outQ = append(outQ, false)
			outQ = append(outQ, quoted[1:]...)
		}
		return out, outQ, true
	}
	return argv, quoted, false
}

// extractWindowsTailSliceFallbackCandidates enforces Pillar 3: whenever
// structured dispatch returns handled=false, hits an unknown flag, unsafeMeta,
// or depth overflow, NEVER disconnect an indirect launcher or wrapper from its
// following arguments. Instead scan every position i in the ordered token
// stream and run structured analysis on the complete tail slice tokens[i:].
func extractWindowsTailSliceFallbackCandidates(tokens []string, quoted []bool, depth int) []*permission.Desktop {
	if len(tokens) == 0 || depth > 4 {
		return nil
	}
	var out []*permission.Desktop
	for i := 0; i < len(tokens); i++ {
		rawTok := strings.TrimSpace(tokens[i])
		if rawTok == "" {
			continue
		}
		tok := stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(rawTok))
		cleaned := strings.TrimLeft(tok, "@(")
		if foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(cleaned); valid && foundCK && inlineCmd != "" {
			cleaned = strings.TrimLeft(inlineCmd, "@(")
		}
		if cleaned == "" {
			continue
		}
		tail := tokens[i+1:]
		tailQuoted := quotedAfter(quoted, i+1)

		if kind := windowsStructuredLauncherKindForExe(cleaned); kind != winStructuredLauncherNone {
			if cands, ok := analyzeWindowsStructuredLauncherArgs(kind, tail, 0); ok {
				out = append(out, cands...)
			}
			// Handle `pcalua -unknown -a sftp -c -D1Password` where `-c` belongs to
			// pcalua rather than sftp's `-c <cipher>` flag.
			if i > 0 && len(tail) >= 2 {
				prevLow := asciiLowerString(stripWindowsPairedInlineQuotes(strings.TrimSpace(tokens[i-1])))
				firstTailLow := asciiLowerString(stripWindowsPairedInlineQuotes(strings.TrimSpace(tail[0])))
				if (prevLow == "-a" || prevLow == "/a") && (firstTailLow == "-c" || firstTailLow == "/c") {
					if cands, ok := analyzeWindowsStructuredLauncherArgs(kind, tail[1:], 0); ok {
						out = append(out, cands...)
					}
				}
			}
			continue
		}
		if isWindowsPowerShellStartProcessCmdlet(cleaned) {
			rawTail := strings.Join(tokens[i:], " ")
			if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(rawTail, tail, tailQuoted); ok {
				if cands, handled := analyzeWindowsUnwrappedTargetQuoted(targetExe, targetArgs, nil, 0); handled {
					out = append(out, cands...)
				}
			}
			continue
		}
		if isWindowsPowerShellIEXCmdlet(cleaned) {
			if expr, ok := extractWindowsPowerShellIEXArg(tail); ok {
				out = append(out, extractWindowsPowerShellCommandCandidates(expr, depth+1)...)
			}
			continue
		}
		if wk := windowsWrapperKindForExe(cleaned); wk != winWrapperNone {
			// Skip redundant `cmd /c ...` recursion inside a flat chain because
			// the loop visits the inner command directly in O(N) time; still
			// dispatch other wrappers (pcalua, conhost, wt, powershell, start,
			// wsl, bash) and single-arg `cmd "/c ..."`.
			if i > 0 {
				if wk == winWrapperCmd && len(tail) >= 2 {
					if foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(tail[0]); valid && foundCK && inlineCmd == "" {
						continue
					}
				}
				if cands, handled := analyzeWindowsCommandInvocationQuoted(cleaned, tail, tailQuoted, 0); handled {
					out = append(out, cands...)
				}
			}
		}
	}
	return out
}

func extractWindowsTailSliceFallbackFromString(raw string) []*permission.Desktop {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []*permission.Desktop
	for _, block := range extractPowerShellEmbeddedScriptBlocks(raw) {
		out = append(out, extractWindowsTailSliceFallbackFromString(block)...)
	}
	for _, sub := range extractPowerShellSubexpressions(raw) {
		out = append(out, extractWindowsTailSliceFallbackFromString(sub)...)
	}
	for _, sub := range extractPosixCommandSubstitutions(raw) {
		out = append(out, extractWindowsTailSliceFallbackFromString(sub)...)
	}
	segs := splitWindowsShellCommandSegments(raw, winShellDialectPowerShell)
	for _, seg := range segs {
		if len(seg.argv) < 2 {
			continue
		}
		if isSafeWindowsPrintSegment(seg, winShellDialectCmd) || isSafeWindowsPrintSegment(seg, winShellDialectPowerShell) {
			continue
		}
		argv, quoted := stripWindowsCmdCommandPrefixes(seg.argv, seg.quoted)
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
		argv, quoted, _ = stripPowerShellAssignmentPrefix(argv, quoted)
		out = append(out, extractWindowsTailSliceFallbackCandidates(argv, quoted, 0)...)
	}
	return out
}
