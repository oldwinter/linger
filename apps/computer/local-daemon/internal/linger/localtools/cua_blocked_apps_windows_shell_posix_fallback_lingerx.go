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
	aumid := ""
	if strings.ContainsRune(trimmed[:min(len(trimmed), 20)], ':') {
		aumid = permission.ExtractWindowsShellAppsFolderAUMID(trimmed)
	}
	if aumid == "" && !strings.ContainsAny(trimmed, " \t") {
		aumid = trimmed
	}
	aumid = strings.TrimSpace(aumid)
	const wtPrefix = "microsoft.windowsterminal"
	if len(aumid) >= len(wtPrefix) && strings.EqualFold(aumid[:len(wtPrefix)], wtPrefix) {
		return true
	}
	if len(trimmed) <= 64 && !strings.ContainsAny(trimmed, `/\:`) {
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
	case "bash", "rbash", "sh", "dash", "zsh", "ksh", "mksh", "ash", "git-bash", "gitbash":
		return true
	default:
		return false
	}
}

// unwrapWindowsWSLTarget parses wsl.exe startup flags (both single-string and
// multi-arg forms). When -e/--exec is present, the target executable and args
// are returned directly; otherwise (including after `--`), wsl executes the
// remaining tokens through the default Linux POSIX shell.
func unwrapWindowsWSLTarget(args []string) (exe string, rest []string, posixCmd string, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		raw := strings.TrimSpace(args[0])
		pos := 0
		for pos < len(raw) {
			for pos < len(raw) && (raw[pos] == ' ' || raw[pos] == '\t') {
				pos++
			}
			if pos >= len(raw) {
				return "", nil, "", false
			}
			end := pos
			for end < len(raw) && raw[end] != ' ' && raw[end] != '\t' {
				end++
			}
			tok := stripWindowsPairedInlineQuotes(raw[pos:end])
			low := asciiLowerString(tok)
			if tok == "--" {
				tail := strings.TrimSpace(raw[end:])
				if tail == "" {
					return "", nil, "", false
				}
				return "", nil, tail, true
			}
			if low == "-e" || low == "--exec" {
				tail := strings.TrimSpace(raw[end:])
				if tail == "" {
					return "", nil, "", false
				}
				segs := splitPosixShellSegments(tail)
				if len(segs) == 1 && len(segs[0].argv) > 0 && !segs[0].unsafe {
					return segs[0].argv[0], segs[0].argv[1:], "", true
				}
				return "", nil, tail, true
			}
			if low == "-d" || low == "--distribution" || low == "-u" || low == "--user" ||
				low == "--cd" || low == "--shell-type" {
				pos = end
				for pos < len(raw) && (raw[pos] == ' ' || raw[pos] == '\t') {
					pos++
				}
				if pos >= len(raw) {
					return "", nil, "", false
				}
				if raw[pos] == '"' || raw[pos] == '\'' {
					q := raw[pos]
					pos++
					for pos < len(raw) && raw[pos] != q {
						pos++
					}
					if pos < len(raw) {
						pos++
					}
				} else {
					for pos < len(raw) && raw[pos] != ' ' && raw[pos] != '\t' {
						pos++
					}
				}
				continue
			}
			if strings.HasPrefix(low, "--distribution=") || strings.HasPrefix(low, "--user=") ||
				strings.HasPrefix(low, "--cd=") || strings.HasPrefix(low, "--shell-type=") ||
				low == "--system" || low == "--no-launch" || low == "--debug-shell" ||
				low == "-v" || low == "--version" || low == "-h" || low == "--help" {
				pos = end
				continue
			}
			if strings.HasPrefix(low, "-") {
				return "", nil, "", false
			}
			return "", nil, strings.TrimSpace(raw[pos:]), true
		}
		return "", nil, "", false
	}
	for i := 0; i < len(args); i++ {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[i]))
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				return "", nil, strings.Join(args[i+1:], " "), true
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
			return "", nil, strings.Join(args[i:], " "), true
		}
	}
	return "", nil, "", false
}

func extractPosixCCommand(cmdArgs []string) string {
	script := cmdArgs[0]
	if len(cmdArgs) > 1 {
		if hasPosixPositionalRef(script) || (len(cmdArgs) >= 3 && strings.ContainsAny(script, " \t")) {
			return substitutePosixPositionalArgs(script, cmdArgs[1], cmdArgs[2:])
		}
		return unwrapMatchingQuotes(strings.Join(cmdArgs, " "))
	}
	return script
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
	sawC := false
	for i := 0; i < len(args); i++ {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[i]))
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 >= len(args) {
				return "", "", nil, false
			}
			if sawC {
				return extractPosixCCommand(args[i+1:]), "", nil, true
			}
			return "", args[i+1], args[i+2:], true
		}
		low := asciiLowerString(tok)
		if low == "--login" || low == "--noprofile" || low == "--norc" || low == "--posix" || low == "--restricted" ||
			low == "--no-rcs" || low == "--norcs" || low == "--no-globalrcs" || low == "--sh" || low == "--interactive" || low == "--stdin" {
			continue
		}
		if low == "-o" || low == "+o" || low == "-O" || low == "+O" {
			if i+1 >= len(args) {
				return "", "", nil, false
			}
			i++
			continue
		}
		if len(tok) >= 2 && (tok[0] == '-' || tok[0] == '+') && tok[1] != '-' {
			isPlus := tok[0] == '+'
			hasC := false
			hasOptArg := false
			validShort := true
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'c':
					if isPlus {
						validShort = false
					} else {
						hasC = true
					}
				case 'o', 'O':
					hasOptArg = true
				case 'l', 'i', 'e', 'u', 'x', 'v', 'f', 'h', 'm', 's', 'r', 'p', 'a', 'b', 'B', 'C', 'H', 'k', 'n', 't', 'E', 'P', 'T', 'd', 'g', 'y', 'X', 'Z':
				default:
					validShort = false
				}
			}
			if !validShort {
				return "", "", nil, false
			}
			if hasOptArg && i+1 < len(args) {
				i++
			}
			if hasC {
				sawC = true
			}
			continue
		}
		if strings.HasPrefix(low, "-") {
			return "", "", nil, false
		}
		if !sawC {
			if attached, matched := cutPosixHereStringToken(tok); matched {
				if attached != "" {
					return attached, "", nil, true
				}
				if i+1 < len(args) {
					return args[i+1], "", nil, true
				}
				return "", "", nil, false
			}
		}
		if sawC {
			return extractPosixCCommand(args[i:]), "", nil, true
		}
		return "", args[i], args[i+1:], true
	}
	return "", "", nil, false
}

type posixShellSegment struct {
	argv              []string
	quoted            []bool
	tokFlags          []uint8
	rawText           string
	hereDocs          []posixHereDoc
	hasTopHereDoc     bool
	hereDocFailClosed bool
	pipedOut          bool
	conditional       bool
	backgrounded      bool
	unsafe            bool
}

func splitPosixShellSegments(raw string) []posixShellSegment {
	var (
		segments         []posixShellSegment
		allArgv          []string
		allQuoted        []bool
		allFlags         []uint8
		segArgvStart     int
		cur              strings.Builder
		tokStart         = -1
		tokRawStart      = -1
		useBuilder       bool
		hasTok           bool
		tokQuoted        bool
		tokEscaped       bool
		tokNonSingle     bool
		tokFlagBits      uint8
		segUnsaf         bool
		segConditional   bool
		segHasTopHereDoc bool
		segAtCmdHead     = true
		inQuote          byte
		hdState          = posixHereDocLineState{
			lineFirstHDSegIdx: -1,
			scanBudget:        2*len(raw) + 64,
		}
	)
	segStart := 0
	markTokRaw := func(idx int) {
		if !hasTok {
			tokRawStart = idx
		}
	}
	appendTokByte := func(idx int, b byte) {
		markTokRaw(idx)
		if useBuilder {
			cur.WriteByte(b)
		} else if !hasTok {
			tokStart = idx
		}
		hasTok = true
		tokNonSingle = true
	}
	toBuilder := func(upTo int) {
		if !useBuilder {
			if tokStart >= 0 && upTo > tokStart {
				cur.WriteString(raw[tokStart:upTo])
			}
			useBuilder = true
		}
	}
	flushTok := func(endIdx int) {
		if hasTok {
			var tokVal string
			if !useBuilder && tokStart >= 0 {
				tokVal = raw[tokStart:endIdx]
			} else {
				tokVal = cur.String()
				cur.Reset()
			}
			rawTok := ""
			if tokRawStart >= 0 && tokRawStart <= endIdx && endIdx <= len(raw) {
				rawTok = raw[tokRawStart:endIdx]
			}
			atCmdHead := segAtCmdHead
			prevTok := ""
			if len(allArgv) > segArgvStart {
				prevTok = allArgv[len(allArgv)-1]
			}
			allArgv = append(allArgv, tokVal)
			flags := tokFlagBits
			if tokQuoted {
				flags |= posixTokQuoted
				if !tokNonSingle {
					flags |= posixTokSingleQuotedOnly
				}
			}
			allQuoted = append(allQuoted, tokQuoted)
			allFlags = append(allFlags, flags)
			hdState.onToken(tokVal, rawTok, tokQuoted, tokEscaped, atCmdHead, prevTok)
			if segAtCmdHead && (tokQuoted || !isPosixControlHeadPrefixToken(tokVal)) {
				segAtCmdHead = false
			}
			hasTok = false
			tokQuoted = false
			tokEscaped = false
			tokNonSingle = false
			tokFlagBits = 0
			tokStart = -1
			tokRawStart = -1
			useBuilder = false
		}
	}
	flushSeg := func(endIdx int, pipedOut bool, nextCond bool, backgrounded bool) {
		flushTok(endIdx)
		rawSeg := strings.TrimSpace(raw[segStart:endIdx])
		var segArgv []string
		var segQuoted []bool
		var segFlags []uint8
		if len(allArgv) > segArgvStart {
			segArgv = allArgv[segArgvStart:len(allArgv):len(allArgv)]
			segQuoted = allQuoted[segArgvStart:len(allQuoted):len(allQuoted)]
			segFlags = allFlags[segArgvStart:len(allFlags):len(allFlags)]
			segArgvStart = len(allArgv)
		}
		if len(segArgv) > 0 || rawSeg != "" {
			segments = append(segments, posixShellSegment{
				argv:          segArgv,
				quoted:        segQuoted,
				tokFlags:      segFlags,
				rawText:       rawSeg,
				hasTopHereDoc: segHasTopHereDoc,
				pipedOut:      pipedOut,
				conditional:   segConditional,
				backgrounded:  backgrounded,
				unsafe:        segUnsaf,
			})
			hdState.onSegmentFlushed(pipedOut)
		}
		segUnsaf = false
		segHasTopHereDoc = false
		segAtCmdHead = true
		segConditional = nextCond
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
				hdState.markDelimInvalid()
				cur.WriteByte(raw[i+1])
				hasTok = true
				i++
				continue
			}
			if ch == '"' {
				inQuote = 0
				continue
			}
			if ch == '$' {
				if endIdx, ok := isBenignPosixHomeVar(raw, i); ok {
					cur.WriteString(raw[i : endIdx+1])
					hasTok = true
					i = endIdx
					continue
				}
				hdState.onDoubleQuoteDollar(raw, i)
				segUnsaf = true
				tokFlagBits |= posixTokActiveDollar
			} else if ch == '`' {
				hdState.onDoubleQuoteBacktick()
				segUnsaf = true
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		if ch == '\\' && i+1 < n {
			if raw[i+1] == '\n' {
				hdState.markDelimInvalid()
				i++
				continue
			}
			if raw[i+1] == '\r' && i+2 < n && raw[i+2] == '\n' {
				hdState.markDelimInvalid()
				i += 2
				continue
			}
			markTokRaw(i)
			toBuilder(i)
			cur.WriteByte(raw[i+1])
			hasTok = true
			tokEscaped = true
			tokNonSingle = true
			i++
			continue
		}
		if ch == '#' && isPosixCommentStart(raw, i, hasTok) {
			if hasTok {
				flushTok(i)
			}
			for i+1 < n && raw[i+1] != '\n' {
				i++
			}
			continue
		}
		// Decode POSIX ANSI-C `$'...'` literals (e.g. `$'-D1Password'`).
		// Like `'...'`, ANSI-C quoting suppresses outer `$` and brace expansion.
		if ch == '$' && i+1 < n && raw[i+1] == '\'' {
			hdState.markDelimInvalid()
			if decoded, endQ, ok := decodePosixAnsiCQuoted(raw, i); ok {
				if !hasTok {
					tokFlagBits |= posixTokLeadingQuoted
					tokRawStart = i
				}
				toBuilder(i)
				cur.WriteString(decoded)
				hasTok = true
				tokQuoted = true
				tokEscaped = true
				i = endQ
				continue
			}
			segUnsaf = true
			tokFlagBits |= posixTokActiveDollar
		}
		// Only read-only `$HOME` / `${HOME}` data references remain benign; all
		// other parameter expansions (`$1`, `$VAR`, `$@`) mark the segment unsafe.
		if ch == '$' {
			if endIdx, ok := isBenignPosixHomeVar(raw, i); ok {
				markTokRaw(i)
				if useBuilder {
					cur.WriteString(raw[i : endIdx+1])
				} else if !hasTok {
					tokStart = i
				}
				hasTok = true
				tokNonSingle = true
				i = endIdx
				continue
			}
			segUnsaf = true
			tokFlagBits |= posixTokActiveDollar
			appendTokByte(i, ch)
			continue
		}
		switch ch {
		case '\'':
			if !hasTok {
				tokFlagBits |= posixTokLeadingQuoted
				tokRawStart = i
			}
			toBuilder(i)
			inQuote = ch
			hasTok = true
			tokQuoted = true
		case '"':
			if !hasTok {
				tokFlagBits |= posixTokLeadingQuoted
				tokRawStart = i
			}
			toBuilder(i)
			inQuote = ch
			hasTok = true
			tokQuoted = true
			tokNonSingle = true
		case ' ', '\t':
			flushTok(i)
		case ';':
			flushSeg(i, false, false, false)
			hdState.onControlSep()
			segStart = i + 1
		case '\r', '\n':
			flushSeg(i, false, false, false)
			if ch == '\r' && i+1 < n && raw[i+1] == '\n' {
				i++
				ch = '\n'
			}
			if ch == '\n' {
				if nextPos, ok := hdState.onNewline(raw, i+1, segments); ok {
					segStart = nextPos
					i = nextPos - 1
					continue
				}
			} else {
				hdState.onBareCR(segments)
			}
			segStart = i + 1
		case '&':
			curEndsWithRedir := (useBuilder && cur.Len() > 0 && (cur.String()[cur.Len()-1] == '>' || cur.String()[cur.Len()-1] == '<')) ||
				(!useBuilder && hasTok && tokStart >= 0 && i > tokStart && (raw[i-1] == '>' || raw[i-1] == '<'))
			if curEndsWithRedir {
				if useBuilder {
					cur.WriteByte(ch)
				}
				hasTok = true
				tokNonSingle = true
				continue
			}
			// Bash `&>` / `&>>` combined stdout+stderr redirection.
			if i+1 < n && raw[i+1] == '>' {
				if hasTok {
					flushTok(i)
				}
				tokStart = i
				tokRawStart = i
				hasTok = true
				tokNonSingle = true
				continue
			}
			isAndAnd := i+1 < n && raw[i+1] == '&'
			flushSeg(i, false, isAndAnd, !isAndAnd)
			hdState.onControlSep()
			if isAndAnd {
				i++
			}
			segStart = i + 1
		case '|':
			// POSIX `>|` noclobber redirection (not a pipe).
			curEndsWithGT := (useBuilder && cur.Len() > 0 && cur.String()[cur.Len()-1] == '>') ||
				(!useBuilder && hasTok && tokStart >= 0 && i > tokStart && raw[i-1] == '>')
			if curEndsWithGT {
				if useBuilder {
					cur.WriteByte(ch)
				}
				hasTok = true
				tokNonSingle = true
				continue
			}
			if i+1 < n && raw[i+1] == '|' {
				flushSeg(i, false, true, false)
				i++
			} else {
				flushSeg(i, true, false, false)
			}
			hdState.onControlSep()
			segStart = i + 1
		case '<', '>':
			if ch == '<' && i+2 < n && raw[i+1] == '<' && raw[i+2] == '<' {
				curIsFD := (useBuilder && isPosixNumericFD(cur.String())) || (!useBuilder && hasTok && tokStart >= 0 && isPosixNumericFD(raw[tokStart:i]))
				if hasTok && !curIsFD {
					flushTok(i)
				}
				markTokRaw(i)
				toBuilder(i)
				cur.WriteString("<<<")
				hasTok = true
				tokNonSingle = true
				flushTok(i + 3)
				i += 2
				continue
			}
			if ch == '<' && i+1 < n && raw[i+1] == '<' {
				curIsFD := !hdState.awaitingDelim && ((useBuilder && isPosixNumericFD(cur.String())) || (!useBuilder && hasTok && tokStart >= 0 && isPosixNumericFD(raw[tokStart:i])))
				fdStr := ""
				if curIsFD {
					if useBuilder {
						fdStr = cur.String()
					} else if tokStart >= 0 {
						fdStr = raw[tokStart:i]
					}
				} else if hasTok {
					flushTok(i)
				}
				markTokRaw(i)
				isZeroFD := fdStr == "" || strings.TrimLeft(fdStr, "0") == ""
				toBuilder(i)
				stripTabs := i+2 < n && raw[i+2] == '-'
				if stripTabs {
					cur.WriteString("<<-")
					hasTok = true
					tokNonSingle = true
					flushTok(i + 3)
					i += 2
				} else {
					cur.WriteString("<<")
					hasTok = true
					tokNonSingle = true
					flushTok(i + 2)
					i++
				}
				if hdState.startOperator(stripTabs, isZeroFD, len(segments)) {
					segHasTopHereDoc = true
				}
				continue
			}
			if i+1 < n && raw[i+1] == '(' {
				segUnsaf = true
			}
			if hasTok {
				var curTok string
				if useBuilder {
					curTok = cur.String()
				} else if tokStart >= 0 {
					curTok = raw[tokStart:i]
				}
				keepAttached := isPosixNumericFD(curTok) ||
					curTok == "&" || curTok == ">" || curTok == "<" ||
					strings.HasSuffix(curTok, ">") || strings.HasSuffix(curTok, "<")
				if !keepAttached {
					if endB, ok := isPosixBashVarFDPrefix(curTok); ok && endB == len(curTok) {
						keepAttached = true
					}
				}
				if !keepAttached {
					flushTok(i)
				}
			}
			appendTokByte(i, ch)
		case '`', '(', ')', '{', '}':
			segUnsaf = true
			hdState.onMetaChar(raw, i)
			if ch == '{' && (i == 0 || raw[i-1] != '$') {
				tokFlagBits |= posixTokUnquotedBrace
			}
			if ch == '(' && i > 0 && (raw[i-1] == '@' || raw[i-1] == '+' || raw[i-1] == '*' || raw[i-1] == '?' || raw[i-1] == '!') {
				tokFlagBits |= posixTokUnquotedGlob
			}
			appendTokByte(i, ch)
		case '*', '?', '[', ']':
			if ch == '[' || ch == ']' {
				hdState.onMetaChar(raw, i)
			}
			if ch != ']' {
				tokFlagBits |= posixTokUnquotedGlob
			}
			appendTokByte(i, ch)
		default:
			appendTokByte(i, ch)
		}
	}
	if inQuote != 0 {
		segUnsaf = true
	}
	flushSeg(n, false, false, false)
	hdState.onEOF(segments)
	return segments
}

// extractPosixCommandSubstitutions extracts balanced `$(...)` and backtick
// command substitutions outside single quotes (including inside double quotes).
func extractPosixCommandSubstitutions(raw string) []string {
	return extractPosixCommandSubstitutionsLinear(raw)
}

func isPosixBashFuncEnvName(name string) bool {
	if !strings.HasPrefix(name, "BASH_FUNC_") || !strings.HasSuffix(name, "%%") || len(name) <= len("BASH_FUNC_%%") {
		return false
	}
	return !strings.ContainsAny(name, " \t\r\n=")
}

func isPosixEnvAssignment(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return false
	}
	if isPosixBashFuncEnvName(tok[:eq]) {
		return true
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
