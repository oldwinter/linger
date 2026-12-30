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
		if low == "--login" || low == "--noprofile" || low == "--norc" || low == "--posix" || low == "--restricted" {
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
				case 'l', 'i', 'e', 'u', 'x', 'v', 'f', 'h', 'm', 's', 'r', 'p', 'a', 'b', 'B', 'C', 'H', 'k', 'n', 't', 'E', 'P', 'T':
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
			if tok == "<<<" || tok == "0<<<" {
				if i+1 < len(args) {
					return args[i+1], "", nil, true
				}
				return "", "", nil, false
			}
			if rest, ok := strings.CutPrefix(tok, "0<<<"); ok && rest != "" {
				return rest, "", nil, true
			}
			if rest, ok := strings.CutPrefix(tok, "<<<"); ok && rest != "" {
				return rest, "", nil, true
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
	argv     []string
	quoted   []bool
	rawText  string
	pipedOut bool
	unsafe   bool
}

func splitPosixShellSegments(raw string) []posixShellSegment {
	var (
		segments     []posixShellSegment
		allArgv      []string
		allQuoted    []bool
		segArgvStart int
		cur          strings.Builder
		tokStart     = -1
		useBuilder   bool
		hasTok       bool
		tokQuoted    bool
		segUnsaf     bool
		inQuote      byte
	)
	segStart := 0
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
			if !useBuilder && tokStart >= 0 {
				allArgv = append(allArgv, raw[tokStart:endIdx])
			} else {
				allArgv = append(allArgv, cur.String())
				cur.Reset()
			}
			allQuoted = append(allQuoted, tokQuoted)
			hasTok = false
			tokQuoted = false
			tokStart = -1
			useBuilder = false
		}
	}
	flushSeg := func(endIdx int, pipedOut bool) {
		flushTok(endIdx)
		rawSeg := strings.TrimSpace(raw[segStart:endIdx])
		var segArgv []string
		var segQuoted []bool
		if len(allArgv) > segArgvStart {
			segArgv = allArgv[segArgvStart:len(allArgv):len(allArgv)]
			segQuoted = allQuoted[segArgvStart:len(allQuoted):len(allQuoted)]
			segArgvStart = len(allArgv)
		}
		if len(segArgv) > 0 || rawSeg != "" {
			segments = append(segments, posixShellSegment{
				argv:     segArgv,
				quoted:   segQuoted,
				rawText:  rawSeg,
				pipedOut: pipedOut,
				unsafe:   segUnsaf,
			})
		}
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
			if ch == '$' {
				if endIdx, ok := isBenignPosixHomeVar(raw, i); ok {
					cur.WriteString(raw[i : endIdx+1])
					hasTok = true
					i = endIdx
					continue
				}
				segUnsaf = true
			} else if ch == '`' {
				segUnsaf = true
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		if ch == '\\' && i+1 < n {
			toBuilder(i)
			cur.WriteByte(raw[i+1])
			hasTok = true
			i++
			continue
		}
		// Decode POSIX ANSI-C `$'...'` literals (e.g. `$'-D1Password'`).
		if ch == '$' && i+1 < n && raw[i+1] == '\'' {
			if decoded, endQ, ok := decodePosixAnsiCQuoted(raw, i); ok {
				toBuilder(i)
				cur.WriteString(decoded)
				hasTok = true
				i = endQ
				continue
			}
			segUnsaf = true
		}
		// Only read-only `$HOME` / `${HOME}` data references remain benign; all
		// other parameter expansions (`$1`, `$VAR`, `$@`) mark the segment unsafe.
		if ch == '$' {
			if endIdx, ok := isBenignPosixHomeVar(raw, i); ok {
				if useBuilder {
					cur.WriteString(raw[i : endIdx+1])
				} else if !hasTok {
					tokStart = i
				}
				hasTok = true
				i = endIdx
				continue
			}
			segUnsaf = true
			if useBuilder {
				cur.WriteByte(ch)
			} else if !hasTok {
				tokStart = i
			}
			hasTok = true
			continue
		}
		switch ch {
		case '\'', '"':
			toBuilder(i)
			inQuote = ch
			hasTok = true
			tokQuoted = true
		case ' ', '\t':
			flushTok(i)
		case '\r', '\n', ';':
			flushSeg(i, false)
			segStart = i + 1
		case '&':
			curEndsWithGT := (useBuilder && cur.Len() > 0 && cur.String()[cur.Len()-1] == '>') ||
				(!useBuilder && hasTok && tokStart >= 0 && i > tokStart && raw[i-1] == '>')
			if curEndsWithGT && i+1 < n && (raw[i+1] == '1' || raw[i+1] == '2') {
				if useBuilder {
					cur.WriteByte(ch)
				}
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
		case '<', '>':
			if ch == '<' && i+2 < n && raw[i+1] == '<' && raw[i+2] == '<' {
				curIsZero := (useBuilder && cur.String() == "0") || (!useBuilder && hasTok && tokStart >= 0 && raw[tokStart:i] == "0")
				if hasTok && !curIsZero {
					flushTok(i)
				}
				toBuilder(i)
				cur.WriteString("<<<")
				hasTok = true
				flushTok(i + 3)
				i += 2
				continue
			}
			if ch == '<' && i+1 < n && raw[i+1] == '<' {
				curIsZero := (useBuilder && cur.String() == "0") || (!useBuilder && hasTok && tokStart >= 0 && raw[tokStart:i] == "0")
				if hasTok && !curIsZero {
					flushTok(i)
				}
				toBuilder(i)
				if i+2 < n && raw[i+2] == '-' {
					cur.WriteString("<<-")
					hasTok = true
					flushTok(i + 3)
					i += 2
				} else {
					cur.WriteString("<<")
					hasTok = true
					flushTok(i + 2)
					i++
				}
				continue
			}
			if i+1 < n && raw[i+1] == '(' {
				segUnsaf = true
			}
			if useBuilder {
				cur.WriteByte(ch)
			} else if !hasTok {
				tokStart = i
			}
			hasTok = true
		case '`', '(', ')', '{', '}':
			segUnsaf = true
			if useBuilder {
				cur.WriteByte(ch)
			} else if !hasTok {
				tokStart = i
			}
			hasTok = true
		default:
			if useBuilder {
				cur.WriteByte(ch)
			} else if !hasTok {
				tokStart = i
			}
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
	if !strings.ContainsAny(raw, "$`<>") {
		return nil
	}
	var out []string
	inSingle := false
	inDouble := false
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
		if ch == '"' {
			inDouble = !inDouble
			continue
		}
		if !inDouble && ch == '\'' {
			inSingle = true
			continue
		}
		isProcSub := !inDouble && (ch == '<' || ch == '>')
		if (ch == '$' || isProcSub) && i+1 < len(raw) && raw[i+1] == '(' {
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
		base := normalizeWindowsLauncherBase(tok)
		if base == "env" {
			expanded, dyn := expandPosixEnvArgs(argv[idx+1:])
			if dyn {
				return append([]string{"$env_split_dynamic"}, expanded...)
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
		case "time":
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "-p" {
				idx++
			}
			continue
		case "for":
			// Skip `for <var> [in <words...>] [do]` up to `do` if present in this segment.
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
			return nil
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
		if nextIdx, matched := skipPosixExternalWrapperPrefix(argv, idx); matched {
			idx = nextIdx
			continue
		}
		break
	}
	if idx >= len(argv) {
		return nil
	}
	return argv[idx:]
}

func analyzePosixShellCommandStringWithFallback(raw string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || strings.TrimSpace(raw) == "" {
		return nil, false
	}
	var out []*permission.Desktop
	for _, sub := range extractPosixCommandSubstitutions(raw) {
		if subCands, ok := analyzePosixShellCommandStringWithFallback(sub, depth+1, allowTailFallback); ok {
			out = append(out, subCands...)
		} else {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(sub, true, 0, allowTailFallback)...)
		}
	}
	segs := splitPosixShellSegments(raw)
	if len(segs) == 0 {
		return out, len(out) > 0
	}
	type posixSegDedupKey struct {
		rawText string
		flags   uint8
	}
	vars := make(map[string]string)
	homeMutated := false
	prevPipedOut := false
	var seenSeg map[posixSegDedupKey]struct{}
	if len(segs) > 8 {
		seenSeg = make(map[posixSegDedupKey]struct{}, min(len(segs), 64))
	}
	for _, seg := range segs {
		curPrevPipedOut := prevPipedOut
		prevPipedOut = seg.pipedOut
		var dedupKey posixSegDedupKey
		if seenSeg != nil && seg.rawText != "" {
			var flags uint8
			if curPrevPipedOut {
				flags |= 1
			}
			if seg.pipedOut {
				flags |= 2
			}
			if seg.unsafe {
				flags |= 4
			}
			dedupKey = posixSegDedupKey{rawText: seg.rawText, flags: flags}
			if _, dup := seenSeg[dedupKey]; dup {
				continue
			}
		}
		groupArgv, groupQuoted := stripPosixGroupingTokens(seg.argv, seg.quoted)
		if len(groupArgv) == 0 {
			continue
		}
		if tainted, appends, mutHome, isMutOnly := extractPosixVarMutations(groupArgv); isMutOnly {
			if mutHome {
				homeMutated = true
			}
			for _, k := range tainted {
				delete(vars, k)
			}
			for k, v := range appends {
				subV, _ := substitutePosixVarsInToken(v, vars)
				if prev, exists := vars[k]; exists && !strings.ContainsAny(subV, "$`") {
					vars[k] = prev + subV
				} else {
					delete(vars, k)
				}
			}
			if seenSeg != nil {
				clear(seenSeg)
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
		}
		segArgv, _ := substitutePosixSegmentVars(groupArgv, groupQuoted, vars)
		var hereStrings []string
		segArgv, groupQuoted, hereStrings = extractPosixHereStrings(segArgv, groupQuoted)
		var hasHereDoc bool
		segArgv, groupQuoted, hasHereDoc = extractPosixHereDocMarker(segArgv, groupQuoted)
		if len(segArgv) == 0 {
			continue
		}
		if bindings, mutHome, isBindingOnly := extractPosixSegmentVarBindings(segArgv); isBindingOnly {
			if mutHome {
				homeMutated = true
			}
			for k, v := range bindings {
				if strings.ContainsAny(v, "$`") {
					delete(vars, k)
				} else {
					vars[k] = v
				}
			}
			if seenSeg != nil {
				clear(seenSeg)
			}
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
		}
		if seenSeg != nil && dedupKey.rawText != "" {
			seenSeg[dedupKey] = struct{}{}
		}
		// Record inline leading `VAR=VAL` bindings for this segment as well.
		segVars := vars
		segHomeMutated := homeMutated
		hasInlineBind := false
		for _, tok := range segArgv {
			if name, val, ok := extractPosixAssignmentBinding(tok); ok {
				if !hasInlineBind {
					segVars = make(map[string]string, len(vars)+2)
					for k, v := range vars {
						segVars[k] = v
					}
					hasInlineBind = true
				}
				segVars[name] = val
				if name == "HOME" {
					segHomeMutated = true
				}
			} else {
				break
			}
		}
		argv := stripPosixEnvAndPrefixes(segArgv)
		if hasInlineBind && len(argv) > 0 {
			argv, _ = substitutePosixSegmentVars(argv, nil, segVars)
		}
		if len(argv) == 0 {
			if seg.unsafe && seg.rawText != "" {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
		}
		if strings.EqualFold(argv[0], "eval") && len(argv) > 1 {
			evalStr := strings.Join(argv[1:], " ")
			if strings.ContainsRune(evalStr, '$') {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(evalStr, true, 0, allowTailFallback)...)
			}
			if evalCands, ok := analyzePosixShellCommandStringWithFallback(evalStr, depth+1, allowTailFallback); ok {
				out = append(out, evalCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(evalStr, true, 0, allowTailFallback)...)
			}
			continue
		}
		if isPosixXargsCommand(argv[0]) {
			out = append(out, analyzePosixXargsSegment(argv, curPrevPipedOut || len(hereStrings) > 0 || hasHereDoc, depth, allowTailFallback)...)
			continue
		}
		if srcCands := analyzePosixSourceOrProcSub(argv, seg.rawText, curPrevPipedOut, hasHereDoc, len(hereStrings) > 0); len(srcCands) > 0 {
			out = append(out, srcCands...)
		}
		if len(hereStrings) > 0 {
			out = append(out, analyzePosixHereStringsForCommand(argv, hereStrings, segHomeMutated, depth, allowTailFallback)...)
		}
		if curPrevPipedOut && isPosixStdinReadingShell(argv) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX piped shell stdin execution"))
		}
		// Executable-position `$VAR` or unquoted bash brace expansion fails closed.
		exeHasDollar := strings.ContainsRune(argv[0], '$')
		exeHasBrace := tokenHasBraceExpansionSyntax(argv[0]) && rawSegHeadHasUnquotedBraceExpansion(seg.rawText)
		exeUnsafe := seg.unsafe || exeHasDollar || exeHasBrace || (segHomeMutated && strings.ContainsRune(seg.rawText, '$'))
		if !exeUnsafe && !seg.pipedOut && (strings.EqualFold(argv[0], "echo") || strings.EqualFold(argv[0], "printf")) {
			continue
		}
		if exeHasDollar {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX shell variable target"))
		}
		if exeHasBrace {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX brace expansion command target"))
		}
		if windowsStructuredLauncherKindForExe(argv[0]) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(argv[0]) != winWrapperNone ||
			isWindowsIndirectLauncher(argv[0]) ||
			(seg.unsafe && (isPosixScriptInterpreter(argv[0]) || isPosixExternalWrapper(argv[0]))) {
			for _, a := range argv[1:] {
				if hasUnsafePosixVarInLauncherArg(a, segHomeMutated) || tokenHasBraceExpansionSyntax(a) {
					out = append(out, windowsFailClosedBlockedAppDesktop("unresolved POSIX variable or brace expansion in launcher argument"))
					break
				}
			}
		}
		if subCands, handled := analyzeWindowsCommandInvocationWithFallback(argv[0], argv[1:], nil, depth+1, allowTailFallback); handled {
			out = append(out, subCands...)
			if exeUnsafe {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
			continue
		}
		out = append(out, windowsDesktopCandidatesFromString(argv[0], true)...)
		if isWindowsIndirectLauncher(argv[0]) && len(argv) > 1 {
			out = append(out, windowsDesktopCandidatesFromLaunchPayloadWithFallback(map[string]any{"arguments": argv[1:]}, []string{argv[0]}, allowTailFallback)...)
			if exeUnsafe {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			}
		} else if exeUnsafe {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
		} else {
			for _, arg := range argv[1:] {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(arg, false, depth+1, allowTailFallback)...)
			}
		}
	}
	return out, true
}
