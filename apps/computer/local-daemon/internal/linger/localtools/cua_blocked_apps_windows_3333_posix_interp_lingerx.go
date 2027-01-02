package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func analyzePosixPerlCode(code string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return nil
	}
	var out []*permission.Desktop
	low := asciiLowerString(trimmed)
	n := len(trimmed)

	// Detect dangerous process/COM/IPC modules directly.
	if strings.Contains(low, "win32::process") ||
		strings.Contains(low, "win32::ole") ||
		strings.Contains(low, "ipc::open2") ||
		strings.Contains(low, "ipc::open3") ||
		strings.Contains(low, "ipc::run") {
		out = append(out, windowsFailClosedBlockedAppDesktop("POSIX perl process/COM/IPC execution module"))
	}

	var parenMatches []int
	if strings.ContainsRune(trimmed, '(') {
		parenMatches = computeSimpleParenMatches(trimmed)
	}
	var braceMatches []int
	if strings.Contains(trimmed, "(?") && strings.ContainsRune(trimmed, '{') {
		braceMatches = computeSimpleBraceMatches(trimmed)
	}
	perlRegexAllowed := true
	prevSigilOrSubscript := false
	var braceIsBlock []bool
	inQuote := byte(0)
	for i := 0; i < n; i++ {
		ch := trimmed[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
				perlRegexAllowed = false
				prevSigilOrSubscript = false
			}
			continue
		}
		if ch == '#' {
			for i < n && trimmed[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '/' && perlRegexAllowed {
			body, afterFlags, closed := skipPerlBareRegex(trimmed, i)
			if closed {
				if body != "" {
					out = append(out, inspectPerlRegexCodeAssertions(body, depth, allowTailFallback)...)
					out = append(out, inspectPerlInterpolatedString(body, depth, allowTailFallback)...)
				}
				perlRegexAllowed = false
				prevSigilOrSubscript = false
				i = afterFlags - 1
				continue
			}
			perlRegexAllowed = true
			prevSigilOrSubscript = false
			continue
		}
		if ch == '\'' {
			inQuote = ch
			continue
		}
		if ch == '"' {
			endQ := i + 1
			for endQ < n {
				if trimmed[endQ] == '\\' && endQ+1 < n {
					endQ += 2
					continue
				}
				if trimmed[endQ] == '"' {
					break
				}
				endQ++
			}
			bodyEnd := min(endQ, n)
			out = append(out, inspectPerlInterpolatedString(trimmed[i+1:bodyEnd], depth, allowTailFallback)...)
			perlRegexAllowed = false
			i = endQ
			continue
		}
		if ch == '(' && i+2 < n && trimmed[i+1] == '?' {
			braceIdx := -1
			if trimmed[i+2] == '{' {
				braceIdx = i + 2
			} else if i+3 < n && trimmed[i+2] == '?' && trimmed[i+3] == '{' {
				braceIdx = i + 3
			}
			if braceIdx > 0 {
				closeBrace := -1
				if braceIdx < len(braceMatches) {
					closeBrace = braceMatches[braceIdx]
				}
				if closeBrace <= braceIdx {
					out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX perl regex code assertion"))
					break
				}
				if code := strings.TrimSpace(trimmed[braceIdx+1 : closeBrace]); code != "" {
					out = append(out, analyzePosixPerlCode(code, depth+1, allowTailFallback)...)
				}
				perlRegexAllowed = false
				i = closeBrace
				continue
			}
		}
		if ch == '`' {
			end := i + 1
			for end < n {
				if trimmed[end] == '\\' && end+1 < n {
					end += 2
					continue
				}
				if trimmed[end] == '`' {
					break
				}
				end++
			}
			if end >= n {
				out = append(out, windowsFailClosedBlockedAppDesktop("unterminated POSIX perl backtick execution"))
				break
			}
			inner := trimmed[i+1 : end]
			if strings.ContainsAny(inner, "$@") {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl backtick execution"))
			} else {
				out = append(out, analyzePosixEmbeddedCommand(inner, depth, allowTailFallback)...)
			}
			perlRegexAllowed = false
			i = end
			continue
		}
		// Match Perl execution keywords at identifier boundaries (skipping
		// `$var`, `@arr`, `%hash`, `->method`, `::func`, and `/regex/`).
		if isASCIIIdentChar(ch) && (i == 0 || !isASCIIIdentChar(low[i-1])) {
			end := i + 1
			for end < n && isASCIIIdentChar(low[end]) {
				end++
			}
			prevSig := byte(0)
			if i > 0 {
				prevSig = trimmed[i-1]
			}
			isDirectWord := (prevSig != '$' && prevSig != '@' && prevSig != '%' && prevSig != '/' && prevSig != '>' && prevSig != ':') ||
				isPerlCorePrefix(trimmed, i)
			word := low[i:end]
			if isDirectWord {
				switch word {
				case "q", "qq", "qw", "qr":
					delimPos := skipASCIIHorizSpace(trimmed, end)
					if delimPos < n && !(delimPos+1 < n && trimmed[delimPos] == '=' && trimmed[delimPos+1] == '>') {
						if inner, afterClose, openD, ok := skipPerlDelimitedBody(trimmed, delimPos); ok {
							if word == "qq" || (word == "qr" && openD != '\'') {
								out = append(out, inspectPerlInterpolatedString(inner, depth, allowTailFallback)...)
							}
							if word == "qr" {
								out = append(out, inspectPerlRegexCodeAssertions(inner, depth, allowTailFallback)...)
							}
							perlRegexAllowed = false
							i = afterClose - 1
							continue
						}
					}
				case "m":
					delimPos := skipASCIIHorizSpace(trimmed, end)
					if delimPos < n && !(delimPos+1 < n && trimmed[delimPos] == '=' && trimmed[delimPos+1] == '>') {
						if inner, afterClose, openD, ok := skipPerlDelimitedBody(trimmed, delimPos); ok {
							out = append(out, inspectPerlRegexCodeAssertions(inner, depth, allowTailFallback)...)
							if openD != '\'' {
								out = append(out, inspectPerlInterpolatedString(inner, depth, allowTailFallback)...)
							}
							for afterClose < n && ((trimmed[afterClose] >= 'a' && trimmed[afterClose] <= 'z') || (trimmed[afterClose] >= 'A' && trimmed[afterClose] <= 'Z')) {
								afterClose++
							}
							perlRegexAllowed = false
							i = afterClose - 1
							continue
						}
					}
				case "s", "tr", "y":
					delimPos := skipASCIIHorizSpace(trimmed, end)
					if delimPos < n && !(delimPos+1 < n && trimmed[delimPos] == '=' && trimmed[delimPos+1] == '>') {
						if afterFlags, hasEval, ok := skipPerlSubstOrTrans(trimmed, delimPos, word == "s"); ok {
							if hasEval {
								out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl s///e eval substitution"))
							}
							if word == "s" && afterFlags > delimPos {
								substSlice := trimmed[delimPos:afterFlags]
								out = append(out, inspectPerlRegexCodeAssertions(substSlice, depth, allowTailFallback)...)
								if trimmed[delimPos] != '\'' {
									out = append(out, inspectPerlInterpolatedString(substSlice, depth, allowTailFallback)...)
								}
							}
							perlRegexAllowed = false
							i = afterFlags - 1
							continue
						}
					}
				case "system", "exec", "readpipe":
					argStart, sawGap := skipPerlCallGap(trimmed, end)
					if argStart+1 < n && trimmed[argStart] == '=' && trimmed[argStart+1] == '>' {
						perlRegexAllowed = false
						i = end - 1
						continue
					}
					if argStart < n && trimmed[argStart] == '(' {
						closeIdx := -1
						if argStart < len(parenMatches) {
							closeIdx = parenMatches[argStart]
						}
						if closeIdx <= argStart {
							out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX perl "+word+" call"))
							i = argStart
							perlRegexAllowed = true
							continue
						}
						if folded, ok := foldSimpleQuotedConcat(trimmed[argStart+1:closeIdx], true); ok {
							out = append(out, analyzePosixEmbeddedCommand(folded, depth, allowTailFallback)...)
						} else {
							out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl "+word+" command"))
						}
						perlRegexAllowed = false
						i = closeIdx
						continue
					}
					noSpaceArg := argStart == end && argStart < n && strings.IndexByte(`"'$@`, trimmed[argStart]) >= 0
					if (sawGap && argStart < n && trimmed[argStart] != '/') || noSpaceArg {
						// Parenthesis-less `system "1Password"`, `system"1Password"`, or `exec $x`.
						stmtEnd := argStart
						q := byte(0)
						for stmtEnd < n {
							c := trimmed[stmtEnd]
							if q != 0 {
								if c == '\\' && stmtEnd+1 < n {
									stmtEnd += 2
									continue
								}
								if c == q {
									q = 0
								}
								stmtEnd++
								continue
							}
							if c == '"' || c == '\'' {
								q = c
								stmtEnd++
								continue
							}
							if c == ';' || c == '}' || c == '\n' {
								break
							}
							stmtEnd++
						}
						if folded, ok := foldSimpleQuotedConcat(trimmed[argStart:stmtEnd], true); ok {
							out = append(out, analyzePosixEmbeddedCommand(folded, depth, allowTailFallback)...)
						} else {
							out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl "+word+" command"))
						}
						perlRegexAllowed = true
						i = max(i, stmtEnd-1)
						continue
					}
				case "qx":
					delimPos := end
					for delimPos < n && (trimmed[delimPos] == ' ' || trimmed[delimPos] == '\t' || trimmed[delimPos] == '\r' || trimmed[delimPos] == '\n') {
						delimPos++
					}
					if delimPos < n && !isASCIIIdentChar(trimmed[delimPos]) {
						inner, afterClose, openD, ok := skipPerlDelimitedBody(trimmed, delimPos)
						if !ok {
							out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX perl qx execution"))
						} else {
							if openD != '\'' && strings.ContainsAny(inner, "$@") {
								out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl qx execution"))
							} else {
								out = append(out, analyzePosixEmbeddedCommand(inner, depth, allowTailFallback)...)
							}
							i = afterClose - 1
						}
						perlRegexAllowed = false
						continue
					}
				case "eval":
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl eval execution"))
				case "open":
					argStart, _ := skipPerlCallGap(trimmed, end)
					if argStart+1 < n && trimmed[argStart] == '=' && trimmed[argStart+1] == '>' {
						perlRegexAllowed = false
						i = end - 1
						continue
					}
					out = append(out, analyzePosixPerlOpenCallAt(trimmed, argStart, parenMatches, depth, allowTailFallback)...)
				}
			}
			perlRegexAllowed = isDirectWord && isPerlRegexTriggerKeyword(word)
			prevSigilOrSubscript = prevSig == '$' || prevSig == '@'
			i = end - 1
			continue
		}
		if ch == '{' {
			braceIsBlock = append(braceIsBlock, !prevSigilOrSubscript)
			perlRegexAllowed = true
			prevSigilOrSubscript = false
			continue
		}
		if ch == '}' {
			isBlock := true
			if len(braceIsBlock) > 0 {
				isBlock = braceIsBlock[len(braceIsBlock)-1]
				braceIsBlock = braceIsBlock[:len(braceIsBlock)-1]
			}
			perlRegexAllowed = isBlock
			prevSigilOrSubscript = !isBlock
			continue
		}
		if ch == '\n' {
			perlRegexAllowed = true
			prevSigilOrSubscript = false
		} else if ch != ' ' && ch != '\t' && ch != '\r' {
			perlRegexAllowed = strings.IndexByte("=([,;?:!~&|^+-*%<>./", ch) >= 0
			prevSigilOrSubscript = ch == ']' || (ch == '>' && i > 0 && trimmed[i-1] == '-')
		}
	}
	return out
}

func analyzePosixPerlArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out     []*permission.Desktop
		scripts []string
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) && isPosixFDOrStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX perl stdin script execution"))
			}
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixFDOrStdinDevicePath(tok) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX perl stdin script execution"))
			} else {
				out = append(out, windowsDesktopCandidatesFromString(tok, true)...)
			}
			break
		}
		if strings.HasPrefix(tok, "--") {
			continue
		}
		for j := 1; j < len(tok); j++ {
			ch := tok[j]
			switch ch {
			case 'e', 'E':
				if j+1 < len(tok) {
					scripts = append(scripts, tok[j+1:])
				} else if i+1 < len(args) {
					i++
					scripts = append(scripts, args[i])
				}
				j = len(tok)
			case 'M', 'm':
				mod := ""
				if j+1 < len(tok) {
					mod = tok[j+1:]
				} else if i+1 < len(args) {
					i++
					mod = args[i]
				}
				lowMod := asciiLowerString(mod)
				if strings.Contains(lowMod, "win32::process") || strings.Contains(lowMod, "win32::ole") || strings.Contains(lowMod, "ipc::") {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX perl dangerous module import"))
				}
				j = len(tok)
			case 'I', 'F', 'x', 'd':
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			}
		}
	}
	for _, script := range scripts {
		out = append(out, analyzePosixPerlCode(script, depth, allowTailFallback)...)
	}
	return out
}

func skipSedRegexAddress(s string, start int, delim byte) int {
	for i := start; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
			continue
		}
		if s[i] == delim {
			return i + 1
		}
		if s[i] == '[' {
			i++
			if i < len(s) && s[i] == '^' {
				i++
			}
			if i < len(s) && s[i] == ']' {
				i++
			}
			for i < len(s) && s[i] != ']' {
				if s[i] == '\\' && i+1 < len(s) && s[i+1] == delim {
					i += 2
					continue
				}
				if s[i] == '[' {
					if endIdx, matched := probePosixBracketSubclass(s, i, delim); matched {
						i = endIdx + 1
						continue
					}
				}
				i++
			}
			continue
		}
	}
	return len(s)
}

func skipSedAddressAtom(s string, pos int) (int, bool) {
	pos = skipASCIIHorizSpace(s, pos)
	if pos >= len(s) {
		return pos, false
	}
	ch := s[pos]
	if ch == '$' {
		return pos + 1, true
	}
	if ch >= '0' && ch <= '9' {
		for pos < len(s) && s[pos] >= '0' && s[pos] <= '9' {
			pos++
		}
		if pos < len(s) && s[pos] == '~' {
			pos++
			for pos < len(s) && s[pos] >= '0' && s[pos] <= '9' {
				pos++
			}
		}
		return pos, true
	}
	if ch == '/' {
		next := skipSedRegexAddress(s, pos+1, '/')
		for next < len(s) && (s[next] == 'I' || s[next] == 'i' || s[next] == 'M' || s[next] == 'm') {
			next++
		}
		return next, true
	}
	if ch == '\\' && pos+1 < len(s) {
		delim := s[pos+1]
		next := skipSedRegexAddress(s, pos+2, delim)
		for next < len(s) && (s[next] == 'I' || s[next] == 'i' || s[next] == 'M' || s[next] == 'm') {
			next++
		}
		return next, true
	}
	return pos, false
}

// analyzePosixSedScript parses GNU sed commands in a single O(N) pass,
// catching both `[addr]e [command]` (including bare `e` executing pattern
// space) and `s/pat/repl/e` substitution-execute flags while keeping benign
// `s/foo/bar/g`, `1,5p`, and `/pat/d` scripts zero-FP.
func analyzePosixSedScript(script string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out           []*permission.Desktop
		seenExec      map[string]struct{}
		seenEmptyExec bool
		seenSubstExec bool
	)
	n := len(script)
	for i := 0; i < n; {
		for i < n && (script[i] == ' ' || script[i] == '\t' || script[i] == '\r' || script[i] == '\n' || script[i] == ';' || script[i] == '{' || script[i] == '}') {
			i++
		}
		if i >= n {
			break
		}
		if script[i] == '#' {
			for i < n && script[i] != '\n' {
				i++
			}
			continue
		}
		// Skip optional address or address1,address2 range + `!` negation.
		if next, ok := skipSedAddressAtom(script, i); ok {
			i = skipASCIIHorizSpace(script, next)
			if i < n && script[i] == ',' {
				i = skipASCIIHorizSpace(script, i+1)
				if i < n && (script[i] == '+' || script[i] == '~') {
					i++
				}
				if next2, ok2 := skipSedAddressAtom(script, i); ok2 {
					i = next2
				}
			}
			for {
				i = skipASCIIHorizSpace(script, i)
				if i < n && script[i] == '!' {
					i++
					continue
				}
				break
			}
		}
		if i >= n {
			break
		}
		cmd := script[i]
		i++
		switch cmd {
		case 'e':
			start := i
			hasCont := false
			for i < n && script[i] != '\n' {
				if script[i] == '\\' && i+1 < n && (script[i+1] == '\n' || (script[i+1] == '\r' && i+2 < n && script[i+2] == '\n')) {
					hasCont = true
					break
				}
				i++
			}
			var execCmd string
			if !hasCont {
				execCmd = strings.TrimSpace(script[start:i])
			} else {
				i = start
				var cmdBuf strings.Builder
				for i < n {
					if script[i] == '\\' && i+1 < n && script[i+1] == '\n' {
						i += 2
						continue
					}
					if script[i] == '\\' && i+2 < n && script[i+1] == '\r' && script[i+2] == '\n' {
						i += 3
						continue
					}
					if script[i] == '\n' {
						break
					}
					cmdBuf.WriteByte(script[i])
					i++
				}
				execCmd = strings.TrimSpace(cmdBuf.String())
			}
			if execCmd == "" {
				if !seenEmptyExec {
					seenEmptyExec = true
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX sed e pattern-space execution"))
				}
			} else {
				if seenExec == nil {
					seenExec = make(map[string]struct{}, 8)
				}
				if _, dup := seenExec[execCmd]; !dup {
					seenExec[execCmd] = struct{}{}
					out = append(out, analyzePosixEmbeddedCommand(execCmd, depth, allowTailFallback)...)
				}
			}
		case 's', 'y':
			if i >= n {
				break
			}
			delim := script[i]
			i++
			if cmd == 's' {
				i = skipSedRegexAddress(script, i, delim)
			} else {
				// `y/src/dst/` uses literal character sets, never `[...]` regex classes.
				for i < n {
					if script[i] == '\\' && i+1 < n {
						i += 2
						continue
					}
					if script[i] == delim {
						i++
						break
					}
					i++
				}
			}
			replStart := i
			for i < n {
				if script[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if script[i] == delim {
					break
				}
				i++
			}
			repl := script[replStart:i]
			if i < n && script[i] == delim {
				i++
			}
			if cmd == 'y' {
				break
			}
			flagStart := i
			flagEnd := i
			for i < n && isASCIIIdentChar(script[i]) {
				if script[i] == 'w' || script[i] == 'W' {
					for i < n && script[i] != '\n' {
						i++
					}
					break
				}
				i++
				flagEnd = i
			}
			if strings.ContainsRune(script[flagStart:flagEnd], 'e') {
				if trimmedRepl := strings.TrimSpace(repl); trimmedRepl != "" {
					if seenExec == nil {
						seenExec = make(map[string]struct{}, 8)
					}
					if _, dup := seenExec[trimmedRepl]; !dup {
						seenExec[trimmedRepl] = struct{}{}
						out = append(out, analyzePosixEmbeddedCommand(trimmedRepl, depth, allowTailFallback)...)
					}
				}
				if !seenSubstExec {
					seenSubstExec = true
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX sed s///e command execution"))
				}
			}
		case 'a', 'i', 'c':
			for i < n && script[i] != '\n' {
				if script[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				i++
			}
		case 'r', 'R', 'w', 'W':
			for i < n && script[i] != '\n' {
				i++
			}
		case 'b', 't', 'T', ':':
			for i < n && script[i] != ';' && script[i] != '\n' && script[i] != '}' {
				i++
			}
		}
	}
	return out
}

func matchPosixSedLongOpt(tok, full string, minLen int) (val string, hasEq bool, matched bool) {
	if !strings.HasPrefix(tok, "--") {
		return "", false, false
	}
	flagPart, inlineVal, eq := strings.Cut(tok, "=")
	if !isUnambiguousOptionPrefix(flagPart, full, minLen) {
		return "", false, false
	}
	return inlineVal, eq, true
}

func analyzePosixSedArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out          []*permission.Desktop
		scripts      []string
		hasFile      bool
		sawBareDashI bool
	)
	inspectSedFile := func(raw string) {
		val := decodePosixAnsiCFragments(raw)
		if isPosixFDOrStdinDevicePath(val) {
			out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sed stdin script execution"))
		} else {
			out = append(out, windowsDesktopCandidatesFromString(val, true)...)
		}
	}
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if len(scripts) == 0 && !hasFile && i+1 < len(args) {
				scripts = append(scripts, decodePosixAnsiCFragments(args[i+1]))
			}
			break
		}
		if strings.HasPrefix(tok, "--") {
			sawBareDashI = false
			if val, hasEq, ok := matchPosixSedLongOpt(tok, "--expression", 3); ok {
				if hasEq {
					scripts = append(scripts, decodePosixAnsiCFragments(val))
				} else if i+1 < len(args) {
					i++
					scripts = append(scripts, decodePosixAnsiCFragments(args[i]))
				}
			} else if val, hasEq, ok := matchPosixSedLongOpt(tok, "--file", 4); ok {
				hasFile = true
				if hasEq {
					inspectSedFile(val)
				} else if i+1 < len(args) {
					i++
					inspectSedFile(args[i])
				}
			} else if _, hasEq, ok := matchPosixSedLongOpt(tok, "--line-length", 3); ok && !hasEq {
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			sawBareDashI = false
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'e':
					if j+1 < len(tok) {
						scripts = append(scripts, decodePosixAnsiCFragments(tok[j+1:]))
					} else if i+1 < len(args) {
						i++
						scripts = append(scripts, decodePosixAnsiCFragments(args[i]))
					}
					j = len(tok)
				case 'f':
					hasFile = true
					var val string
					if j+1 < len(tok) {
						val = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						val = args[i]
					}
					inspectSedFile(val)
					j = len(tok)
				case 'l':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				case 'i':
					if j+1 >= len(tok) {
						sawBareDashI = true
					}
					j = len(tok)
				}
			}
			continue
		}
		if len(scripts) == 0 && !hasFile {
			if sawBareDashI && strings.HasPrefix(tok, ".") && !strings.ContainsRune(tok, '/') {
				// BSD `sed -i .bak <script> <file>` backup extension operand.
				sawBareDashI = false
				continue
			}
			sawBareDashI = false
			scripts = append(scripts, decodePosixAnsiCFragments(args[i]))
			continue
		}
		sawBareDashI = false
	}
	if len(scripts) > 0 {
		out = append(out, analyzePosixSedScript(strings.Join(scripts, "\n"), depth, allowTailFallback)...)
	}
	return out
}
