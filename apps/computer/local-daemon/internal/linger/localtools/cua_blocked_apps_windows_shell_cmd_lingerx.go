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
	pipedIn     bool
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
	winWrapperWSL
	winWrapperPosixShell
	winWrapperCount
)

func isWindowsPowerShellLauncher(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	if spec := resolveCanonicalWindowsLauncherSpec(trimmed); spec != nil && spec.canonicalName == "PowerShell" {
		return true
	}
	if isWindowsPowerShellAUMID(trimmed) {
		return true
	}
	lowTrim := strings.Join(strings.Fields(asciiLowerString(trimmed)), " ")
	switch lowTrim {
	case "windows powershell", "windows powershell (x86)", "windows powershell ise", "windows powershell ise (x86)", "powershell ise":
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
	return isWindowsTerminalAUMIDOrAlias(raw)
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
	case isWindowsWSLWrapper(raw):
		return winWrapperWSL
	case isWindowsPosixShellWrapper(raw):
		return winWrapperPosixShell
	default:
		return winWrapperNone
	}
}

// splitWindowsShellCommandSegments splits a command string into segments
// separated by exact dialect control operators (`;` only splits in PowerShell,
// never in cmd.exe), respects `^"` escaping in cmd.exe, tracks leading-quoted
// tokens separately from internal quotes (so `start /b C:\"Program Files"\...`
// is never misclassified as a window title), and preserves benign redirections.
func splitWindowsShellCommandSegments(raw string, dialect windowsShellDialect) []windowsShellSegment {
	var psMarks []uint8
	if dialect == winShellDialectPowerShell {
		raw = normalizePowerShellCommandText(raw)
		if strings.ContainsAny(raw, ";|&\r\n") || strings.Contains(raw, "--%") {
			psMarks = computePowerShellBracketMarks(raw)
		}
	}
	var (
		segments         []windowsShellSegment
		argv             []string
		quoted           []bool
		hasQuote         []bool
		cur              strings.Builder
		hasToken         bool
		tokLeadingQuoted bool
		tokHasQuote      bool
		segUnsafe        bool
		inQuote          byte
		psNestDepth      int
		psStopParsing    bool
	)
	segStart := 0
	flushToken := func() {
		if hasToken {
			tokStr := cur.String()
			if dialect == winShellDialectPowerShell && !tokLeadingQuoted && !tokHasQuote && psNestDepth == 0 && tokStr == "--%" {
				psStopParsing = true
			}
			argv = append(argv, tokStr)
			quoted = append(quoted, tokLeadingQuoted)
			hasQuote = append(hasQuote, tokHasQuote)
			cur.Reset()
			hasToken = false
			tokLeadingQuoted = false
			tokHasQuote = false
		}
	}
	flushSegment := func(endIdx int, pipedOut bool) {
		flushToken()
		rawSeg := strings.TrimSpace(raw[segStart:endIdx])
		cleanArgv, cleanQuoted, hasRedir, unsafeRedir := stripBenignWindowsRedirections(argv, quoted, hasQuote)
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
		hasQuote = nil
		segUnsafe = false
		psStopParsing = false
	}

	n := len(raw)
	for i := 0; i < n; i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == inQuote {
				if dialect == winShellDialectPowerShell && i+1 < n && raw[i+1] == inQuote {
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

		// In cmd.exe outside double quotes, `^` escapes the next byte (`^"`,
		// `^&`, `^|`, `a^ssword`, etc.) without entering quote mode or splitting
		// outer segments on escaped separators.
		if dialect == winShellDialectCmd && ch == '^' {
			segUnsafe = true
			if i+1 < n {
				cur.WriteByte(raw[i+1])
				hasToken = true
				i++
			}
			continue
		}

		switch ch {
		case '"':
			if !hasToken {
				tokLeadingQuoted = true
			}
			inQuote = '"'
			hasToken = true
			tokHasQuote = true
		case '\'':
			if dialect == winShellDialectPowerShell {
				if !hasToken {
					tokLeadingQuoted = true
				}
				inQuote = '\''
				hasToken = true
				tokHasQuote = true
			} else {
				cur.WriteByte(ch)
				hasToken = true
			}
		case ' ', '\t':
			flushToken()
		case '\r', '\n':
			if psNestDepth > 0 {
				cur.WriteByte(ch)
				hasToken = true
				continue
			}
			flushSegment(i, false)
			segStart = i + 1
		case ';':
			if dialect == winShellDialectPowerShell && psNestDepth == 0 && !psStopParsing {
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
			if psNestDepth > 0 || psStopParsing {
				cur.WriteByte(ch)
				hasToken = true
				continue
			}
			// In PowerShell, a single `&` at the start of a segment or right after
			// a variable assignment (`$null = & $x ...`) is the call operator, not
			// a command separator; `&&` and mid-statement `&` still split.
			if dialect == winShellDialectPowerShell && !(i+1 < n && raw[i+1] == '&') {
				isPSAssignLHS := !hasToken &&
					((len(argv) == 2 && isPowerShellVarLHS(argv[0]) && argv[1] == "=") ||
						(len(argv) == 1 && strings.HasSuffix(argv[0], "=") && isPowerShellVarLHS(strings.TrimSuffix(argv[0], "="))))
				isPSAssignCur := hasToken && len(argv) == 0 &&
					strings.HasSuffix(cur.String(), "=") && isPowerShellVarLHS(strings.TrimSuffix(cur.String(), "="))
				isPSAfterOpenParen := (hasToken && strings.HasSuffix(cur.String(), "(")) ||
					(!hasToken && len(argv) > 0 && strings.HasSuffix(argv[len(argv)-1], "("))
				if (!hasToken && len(argv) == 0) || isPSAssignLHS || isPSAssignCur || isPSAfterOpenParen {
					if isPSAssignCur {
						flushToken()
					}
					cur.WriteByte(ch)
					hasToken = true
					if !isPSAfterOpenParen {
						flushToken()
					}
					continue
				}
			}
			flushSegment(i, false)
			if i+1 < n && raw[i+1] == '&' {
				i++
			}
			segStart = i + 1
		case '|':
			if psNestDepth > 0 {
				cur.WriteByte(ch)
				hasToken = true
				continue
			}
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
				keepPrefix := s == "*" ||
					(ch == '>' && (s == ">" || (len(s) == 2 && s[1] == '>' && (s[0] == '*' || (s[0] >= '0' && s[0] <= '9'))))) ||
					(len(s) == 1 && s[0] >= '0' && s[0] <= '9')
				if !keepPrefix {
					flushToken()
				}
			}
			cur.WriteByte(ch)
			hasToken = true
		case '%', '!', '^', '(', ')', '{', '}', '`', '$':
			segUnsafe = true
			if psMarks != nil && !psStopParsing {
				switch psMarks[i] {
				case psMarkBraceOpen, psMarkSubExprOpen:
					psNestDepth++
				case psMarkBraceClose, psMarkSubExprClose:
					if psNestDepth > 0 {
						psNestDepth--
					}
				}
			}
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
// in a single token (such as `/d`, `/t:07`, `/x`, `/y`, `/d/c`, `/d/r`, `/d/csftp`).
func consumeWindowsCmdSwitchToken(raw string) (foundCK bool, inlineCmd string, validSwitch bool) {
	s := unescapeWindowsCmdCarets(stripWindowsPairedInlineQuotes(strings.TrimSpace(raw)))
	if len(s) < 2 || s[0] != '/' {
		return false, "", false
	}
	for len(s) > 0 {
		if len(s) < 2 || s[0] != '/' {
			return false, "", false
		}
		low := asciiLowerString(s)
		if strings.HasPrefix(low, "/c") || strings.HasPrefix(low, "/r") || strings.HasPrefix(low, "/k") {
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

func extractWindowsCmdWrappedRestQuoted(args []string, quoted []bool) ([]string, []bool, bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		raw := strings.TrimSpace(args[0])
		if strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, `"/`) || strings.HasPrefix(raw, "--%") {
			pos := 0
			for pos < len(raw) {
				for pos < len(raw) && (raw[pos] == ' ' || raw[pos] == '\t') {
					pos++
				}
				if pos >= len(raw) || (raw[pos] != '/' && raw[pos] != '"' && !strings.HasPrefix(raw[pos:], "--%")) {
					break
				}
				end := pos
				for end < len(raw) && raw[end] != ' ' && raw[end] != '\t' {
					end++
				}
				if isPowerShellStopParsingToken(raw[pos:end]) {
					pos = end
					continue
				}
				foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(raw[pos:end])
				if !valid {
					return nil, nil, false
				}
				if foundCK {
					tail := strings.TrimSpace(raw[end:])
					if strings.HasPrefix(tail, "--% ") || strings.HasPrefix(tail, "--%\t") {
						tail = strings.TrimSpace(tail[3:])
					}
					if inlineCmd != "" {
						if tail != "" {
							return []string{inlineCmd + " " + tail}, nil, true
						}
						return []string{inlineCmd}, nil, true
					}
					if tail == "" {
						return nil, nil, false
					}
					return []string{tail}, nil, true
				}
				pos = end
			}
		}
	}
	idx := 0
	for idx < len(args) {
		if isPowerShellStopParsingToken(args[idx]) {
			idx++
			continue
		}
		foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(args[idx])
		if !valid {
			return nil, nil, false
		}
		if foundCK {
			if inlineCmd != "" {
				rest := make([]string, 0, 1+len(args)-idx-1)
				rest = append(rest, inlineCmd)
				rest = append(rest, args[idx+1:]...)
				var restQ []bool
				if len(quoted) > 0 {
					restQ = make([]bool, 0, len(rest))
					restQ = append(restQ, false)
					restQ = append(restQ, quotedAfter(quoted, idx+1)...)
				}
				return rest, restQ, true
			}
			nextIdx := idx + 1
			for nextIdx < len(args) && isPowerShellStopParsingToken(args[nextIdx]) {
				nextIdx++
			}
			if nextIdx >= len(args) {
				return nil, nil, false
			}
			return args[nextIdx:], quotedAfter(quoted, nextIdx), true
		}
		idx++
	}
	return nil, nil, false
}

func isWindowsCmdIfComparisonOp(low string) bool {
	switch low {
	case "==", "equ", "neq", "lss", "leq", "gtr", "geq":
		return true
	default:
		return false
	}
}

// splitCmdControlDelimiters splits cmd.exe `,`, `=`, and `;` delimiters
// inside a control-flow token (such as `exist,NUL,sftp` or `1==1,sftp`) while
// preserving `==` comparison operators and parenthesized spans intact.
func splitCmdControlDelimiters(s string) []string {
	var parts []string
	var cur strings.Builder
	parenDepth := 0
	flush := func() {
		if cur.Len() > 0 {
			parts = append(parts, cur.String())
			cur.Reset()
		}
	}
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch == '(' {
			parenDepth++
			cur.WriteByte(ch)
			continue
		}
		if ch == ')' {
			if parenDepth > 0 {
				parenDepth--
			}
			cur.WriteByte(ch)
			continue
		}
		if parenDepth == 0 {
			if ch == '=' && i+1 < len(s) && s[i+1] == '=' {
				cur.WriteString("==")
				i++
				continue
			}
			if ch == ',' || ch == ';' || ch == '=' {
				flush()
				continue
			}
		}
		cur.WriteByte(ch)
	}
	flush()
	return parts
}

// splitCmdLeadingBuiltinDelimiter splits cmd.exe non-space token delimiters
// (/, ,, =, ;) attached directly to built-in/wrapper names (e.g. `cmd/c`,
// `cmd/r`, `start/b`, `start,`, `call,`, `call=`, `if/i`, `if,exist,NUL,sftp`,
// `for/l`).
func splitCmdLeadingBuiltinDelimiter(argv []string, quoted []bool) ([]string, []bool) {
	if len(argv) == 0 {
		return argv, quoted
	}
	tok := strings.TrimSpace(argv[0])
	if tok == "" {
		return argv, quoted
	}
	leadQ := len(quoted) > 0 && quoted[0]
	if !leadQ {
		tok = strings.TrimLeft(tok, ",;=")
		if tok == "" {
			return argv[1:], quotedAfter(quoted, 1)
		}
	}
	cleanHead := strings.TrimLeft(tok, "@(")
	leadPrefix := tok[:len(tok)-len(cleanHead)]
	delimPos := strings.IndexAny(cleanHead, "/,=;")
	if delimPos <= 0 {
		return argv, quoted
	}
	head := asciiLowerString(unescapeWindowsCmdTokenCarets(cleanHead[:delimPos], leadQ))
	switch head {
	case "cmd", "cmd.exe", "start", "call", "if", "for", "else":
	default:
		return argv, quoted
	}
	ch := cleanHead[delimPos]
	var extraParts []string
	if ch == '/' {
		restTok := cleanHead[delimPos:]
		if head == "if" || head == "for" || head == "call" || head == "start" || head == "else" {
			extraParts = splitCmdControlDelimiters(restTok)
		} else if restTok != "" {
			extraParts = []string{restTok}
		}
	} else {
		restTok := strings.TrimLeft(cleanHead[delimPos+1:], ",=;")
		if head == "if" || head == "for" || head == "call" || head == "start" || head == "else" {
			extraParts = splitCmdControlDelimiters(restTok)
		} else if restTok != "" {
			extraParts = []string{restTok}
		}
	}
	outArgv := make([]string, 0, len(argv)+len(extraParts))
	outArgv = append(outArgv, leadPrefix+cleanHead[:delimPos])
	outArgv = append(outArgv, extraParts...)
	outArgv = append(outArgv, argv[1:]...)
	var outQuoted []bool
	if len(quoted) > 0 {
		outQuoted = make([]bool, 0, len(outArgv))
		outQuoted = append(outQuoted, quoted[0])
		for range extraParts {
			outQuoted = append(outQuoted, false)
		}
		outQuoted = append(outQuoted, quoted[1:]...)
	}
	return outArgv, outQuoted
}

// splitWindowsCmdIfElseBranches extracts an `else <cmd>` branch when present
// after an `if` prefix (including attached `else(cmd)`, `else,cmd`, `else;cmd`)
// so both then- and else-branches are analyzed.
func splitWindowsCmdIfElseBranches(argv []string, quoted []bool) (thenArgv []string, thenQuoted []bool, elseArgv []string, elseQuoted []bool) {
	parenDepth := 0
	for i := 0; i < len(argv); i++ {
		tok := strings.TrimSpace(argv[i])
		isQ := i < len(quoted) && quoted[i]
		tokUnesc := unescapeWindowsCmdTokenCarets(tok, isQ)
		low := asciiLowerString(tokUnesc)
		if parenDepth == 0 && i > 0 {
			if low == "else" && i+1 < len(argv) {
				return argv[:i], quoted[:min(i, len(quoted))], argv[i+1:], quotedAfter(quoted, i+1)
			}
			if len(low) > 4 && strings.HasPrefix(low, "else") && (low[4] == '(' || low[4] == ',' || low[4] == ';' || low[4] == '=') {
				restTok := tok[4:]
				if restTok[0] != '(' {
					restTok = strings.TrimLeft(restTok, ",;=")
				}
				eArgv := make([]string, 0, len(argv)-i)
				if restTok != "" {
					eArgv = append(eArgv, restTok)
				}
				eArgv = append(eArgv, argv[i+1:]...)
				var eQuoted []bool
				if len(quoted) > 0 {
					eQuoted = make([]bool, 0, len(eArgv))
					if restTok != "" {
						eQuoted = append(eQuoted, false)
					}
					eQuoted = append(eQuoted, quotedAfter(quoted, i+1)...)
				}
				if len(eArgv) > 0 {
					return argv[:i], quoted[:min(i, len(quoted))], eArgv, eQuoted
				}
			}
			// Handle `)else` / `)else(` / `)else,` attached directly to a closing paren
			// such as `if 1==2 (echo ok)else(sftp -D1Password)`.
			if closeElse := strings.Index(low, ")else"); closeElse >= 0 {
				afterElse := closeElse + 5
				if afterElse == len(low) || low[afterElse] == '(' || low[afterElse] == ',' || low[afterElse] == ';' || low[afterElse] == '=' {
					thenHead := append([]string(nil), argv[:i]...)
					if before := tok[:closeElse+1]; before != "" {
						thenHead = append(thenHead, before)
					}
					restTok := tok[afterElse:]
					if restTok != "" && restTok[0] != '(' {
						restTok = strings.TrimLeft(restTok, ",;=")
					}
					eArgv := make([]string, 0, len(argv)-i)
					if restTok != "" {
						eArgv = append(eArgv, restTok)
					}
					eArgv = append(eArgv, argv[i+1:]...)
					if len(eArgv) > 0 {
						return thenHead, nil, eArgv, nil
					}
				}
			}
		}
		parenDepth += strings.Count(tok, "(") - strings.Count(tok, ")")
		if parenDepth < 0 {
			parenDepth = 0
		}
	}
	return argv, quoted, nil, nil
}

// splitAttachedCmdTail extracts a command fragment attached directly after an
// `if` RHS token via `(`, `,`, `;`, or `=` (e.g. `1==1(sftp`, `1==1,sftp`, `1==1=sftp`).
func splitAttachedCmdTail(rhs string) (string, bool) {
	pos := strings.IndexAny(rhs, "(,;=")
	if pos <= 0 {
		return "", false
	}
	tail := rhs[pos:]
	if tail[0] != '(' {
		tail = strings.TrimLeft(tail, ",;=")
	}
	if tail == "" {
		return "", false
	}
	return tail, true
}

// stripWindowsCmdCommandPrefixes strips leading `@`, `call`, grouping `(`,
// `if [not] <cond>`, and `for ... do` wrappers in O(N) time using a single
// advancing index with no quadratic slice copies.
func stripWindowsCmdCommandPrefixes(argv []string, quoted []bool) ([]string, []bool) {
	argv, quoted = splitCmdLeadingBuiltinDelimiter(argv, quoted)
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
	curQuoted := func() bool {
		if hasLeadingOverride {
			return false
		}
		return idx < len(quoted) && quoted[idx]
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
		isQ := curQuoted()
		if !isQ && (tok[0] == ',' || tok[0] == ';' || tok[0] == '=') {
			stripped := strings.TrimLeft(tok, ",;=")
			if stripped == "" {
				advance()
				continue
			}
			leadingOverride = stripped
			hasLeadingOverride = true
			continue
		}
		if strings.HasPrefix(tok, "@") {
			stripped := strings.TrimLeft(tok, "@")
			if stripped == "" {
				advance()
				continue
			}
			leadingOverride = stripped
			hasLeadingOverride = true
			continue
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
		tokUnesc := unescapeWindowsCmdTokenCarets(tok, isQ)
		// Split attached delimiter on nested built-in after stripping @/(/,/;/=/call/if/for.
		if delimPos := strings.IndexAny(tokUnesc, "/,=;"); delimPos > 0 {
			head := asciiLowerString(tokUnesc[:delimPos])
			if head == "cmd" || head == "cmd.exe" || head == "start" || head == "call" || head == "if" || head == "for" {
				remArgv := argv[idx:end]
				remQuoted := quotedAfter(quoted, idx)
				if len(remQuoted) > len(remArgv) {
					remQuoted = remQuoted[:len(remArgv)]
				}
				if hasLeadingOverride || tokUnesc != tok {
					copied := append([]string(nil), remArgv...)
					copied[0] = tokUnesc
					remArgv = copied
				}
				splitArgv, splitQuoted := splitCmdLeadingBuiltinDelimiter(remArgv, remQuoted)
				if len(splitArgv) != len(remArgv) || splitArgv[0] != remArgv[0] {
					argv = splitArgv
					quoted = splitQuoted
					idx = 0
					end = len(argv)
					hasLeadingOverride = false
					leadingOverride = ""
					continue
				}
			}
		}
		low := asciiLowerString(tokUnesc)
		if low == "call" && idx+1 < end {
			advance()
			continue
		}
		if low == "if" && idx+1 < end {
			next := idx + 1
			if next < end && strings.EqualFold(unescapeWindowsCmdTokenCarets(strings.TrimSpace(argv[next]), next < len(quoted) && quoted[next]), "/i") {
				next++
			}
			if next < end && strings.EqualFold(unescapeWindowsCmdTokenCarets(strings.TrimSpace(argv[next]), next < len(quoted) && quoted[next]), "not") {
				next++
			}
			if next < end {
				condTok := unescapeWindowsCmdTokenCarets(strings.TrimSpace(argv[next]), next < len(quoted) && quoted[next])
				condLow := asciiLowerString(condTok)
				switch {
				case (condLow == "errorlevel" || condLow == "cmdextversion" || condLow == "exist" || condLow == "defined") && next+1 < end:
					if attached, ok := splitAttachedCmdTail(strings.TrimSpace(argv[next+1])); ok {
						idx = next + 1
						leadingOverride = attached
						hasLeadingOverride = true
						continue
					}
					if next+2 < end {
						idx = next + 2
						hasLeadingOverride = false
						continue
					}
				case strings.Contains(condTok, "==") && !strings.HasPrefix(condTok, "==") && !strings.HasSuffix(condTok, "=="):
					eqIdx := strings.Index(condTok, "==")
					if attached, ok := splitAttachedCmdTail(condTok[eqIdx+2:]); ok {
						idx = next
						leadingOverride = attached
						hasLeadingOverride = true
						continue
					}
					if next+1 < end {
						idx = next + 1
						hasLeadingOverride = false
						continue
					}
				case strings.HasSuffix(condTok, "==") && len(condTok) > 2 && next+1 < end:
					if attached, ok := splitAttachedCmdTail(strings.TrimSpace(argv[next+1])); ok {
						idx = next + 1
						leadingOverride = attached
						hasLeadingOverride = true
						continue
					}
					if next+2 < end {
						idx = next + 2
						hasLeadingOverride = false
						continue
					}
				case next+1 < end && strings.HasPrefix(strings.TrimSpace(argv[next+1]), "==") && len(strings.TrimSpace(argv[next+1])) > 2:
					rhsTok := strings.TrimSpace(argv[next+1])[2:]
					if attached, ok := splitAttachedCmdTail(rhsTok); ok {
						idx = next + 1
						leadingOverride = attached
						hasLeadingOverride = true
						continue
					}
					if next+2 < end {
						idx = next + 2
						hasLeadingOverride = false
						continue
					}
				case next+2 < end && isWindowsCmdIfComparisonOp(asciiLowerString(unescapeWindowsCmdTokenCarets(strings.TrimSpace(argv[next+1]), next+1 < len(quoted) && quoted[next+1]))):
					if attached, ok := splitAttachedCmdTail(strings.TrimSpace(argv[next+2])); ok {
						idx = next + 2
						leadingOverride = attached
						hasLeadingOverride = true
						continue
					}
					if next+3 < end {
						idx = next + 3
						hasLeadingOverride = false
						continue
					}
				}
			}
		}
		if low == "for" && idx+2 < end {
			doIdx := -1
			doAttached := ""
			inSeen := false
			parenDepth := 0
			for j := idx + 1; j < end; j++ {
				jt := unescapeWindowsCmdTokenCarets(strings.TrimSpace(argv[j]), j < len(quoted) && quoted[j])
				jLow := asciiLowerString(jt)
				if !inSeen {
					if jLow == "in" {
						inSeen = true
						continue
					}
					// Handle attached `in(1)do(cmd)`, `in,(1)do,cmd`, `in=(1)do=cmd`, `in;(1)do;cmd`.
					if len(jLow) > 2 && strings.HasPrefix(jLow, "in") &&
						(jLow[2] == '(' || jLow[2] == ',' || jLow[2] == '=' || jLow[2] == ';') {
						inSeen = true
						jt = strings.TrimLeft(jt[2:], ",;=")
						if jt == "" {
							continue
						}
						jLow = asciiLowerString(jt)
					} else {
						continue
					}
				}
				if parenDepth == 0 {
					if jLow == "do" && j+1 < end {
						doIdx = j
						break
					}
					if len(jLow) > 2 && strings.HasPrefix(jLow, "do") && (jLow[2] == '(' || jLow[2] == ',' || jLow[2] == ';' || jLow[2] == '=') {
						restTok := jt[2:]
						if restTok[0] != '(' {
							restTok = strings.TrimLeft(restTok, ",;=")
						}
						if restTok != "" {
							doIdx = j
							doAttached = restTok
							break
						}
					}
				}
				// Handle `)do` / `),do` / `);do` / `)=do` attached directly to
				// the closing paren of `in (...)`.
				if closeParen := strings.LastIndexByte(jLow, ')'); closeParen >= 0 {
					depthAtClose := parenDepth + strings.Count(jt[:closeParen+1], "(") - strings.Count(jt[:closeParen+1], ")")
					if depthAtClose <= 0 {
						afterClose := strings.TrimLeft(jt[closeParen+1:], ",;=")
						afterLow := asciiLowerString(afterClose)
						if afterLow == "do" && j+1 < end {
							doIdx = j
							break
						}
						if len(afterLow) > 2 && strings.HasPrefix(afterLow, "do") &&
							(afterLow[2] == '(' || afterLow[2] == ',' || afterLow[2] == ';' || afterLow[2] == '=') {
							restTok := afterClose[2:]
							if restTok[0] != '(' {
								restTok = strings.TrimLeft(restTok, ",;=")
							}
							if restTok != "" {
								doIdx = j
								doAttached = restTok
								break
							}
						}
					}
				}
				parenDepth += strings.Count(jt, "(") - strings.Count(jt, ")")
				if parenDepth < 0 {
					parenDepth = 0
				}
			}
			if doIdx > idx {
				if doAttached != "" {
					idx = doIdx
					leadingOverride = doAttached
					hasLeadingOverride = true
				} else {
					idx = doIdx + 1
					hasLeadingOverride = false
				}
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
