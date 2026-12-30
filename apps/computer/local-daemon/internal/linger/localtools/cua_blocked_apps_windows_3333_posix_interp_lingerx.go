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
			}
			continue
		}
		if ch == '#' {
			for i < n && trimmed[i] != '\n' {
				i++
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQuote = ch
			continue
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
						if _, afterClose, _, ok := skipPerlDelimitedBody(trimmed, delimPos); ok {
							i = afterClose - 1
							continue
						}
					}
				case "m":
					delimPos := skipASCIIHorizSpace(trimmed, end)
					if delimPos < n && !(delimPos+1 < n && trimmed[delimPos] == '=' && trimmed[delimPos+1] == '>') {
						if _, afterClose, _, ok := skipPerlDelimitedBody(trimmed, delimPos); ok {
							for afterClose < n && ((trimmed[afterClose] >= 'a' && trimmed[afterClose] <= 'z') || (trimmed[afterClose] >= 'A' && trimmed[afterClose] <= 'Z')) {
								afterClose++
							}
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
							i = afterFlags - 1
							continue
						}
					}
				case "system", "exec", "readpipe":
					argStart := skipASCIIHorizSpace(trimmed, end)
					if argStart < n && trimmed[argStart] == '(' {
						closeIdx := findBalancedParensSimple(trimmed, argStart)
						if closeIdx <= argStart {
							out = append(out, windowsFailClosedBlockedAppDesktop("unbalanced POSIX perl "+word+" call"))
						} else if folded, ok := foldSimpleQuotedConcat(trimmed[argStart+1:closeIdx], true); ok {
							out = append(out, analyzePosixEmbeddedCommand(folded, depth, allowTailFallback)...)
						} else {
							out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl "+word+" command"))
						}
						i = max(i, closeIdx)
						continue
					}
					noSpaceArg := argStart == end && argStart < n && strings.IndexByte(`"'$@`, trimmed[argStart]) >= 0
					if (argStart > end && argStart < n && trimmed[argStart] != '/') || noSpaceArg {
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
						i = max(i, stmtEnd-1)
						continue
					}
				case "qx":
					delimPos := skipASCIIHorizSpace(trimmed, end)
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
						continue
					}
				case "eval":
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX perl eval execution"))
				case "open":
					argStart := skipASCIIHorizSpace(trimmed, end)
					out = append(out, analyzePosixPerlOpenCall(trimmed[argStart:], depth, allowTailFallback)...)
				}
			}
			i = end - 1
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
			if i+1 < len(args) && isPosixStdinDevicePath(args[i+1]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("POSIX perl stdin script execution"))
			}
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			if isPosixStdinDevicePath(tok) {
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
	var out []*permission.Desktop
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
			lineEnd := i
			for lineEnd < n && script[lineEnd] != '\n' {
				lineEnd++
			}
			execCmd := strings.TrimSpace(script[i:lineEnd])
			if execCmd == "" {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX sed e pattern-space execution"))
			} else {
				out = append(out, analyzePosixEmbeddedCommand(execCmd, depth, allowTailFallback)...)
			}
			i = lineEnd
		case 's', 'y':
			if i >= n {
				break
			}
			delim := script[i]
			i++
			i = skipSedRegexAddress(script, i, delim)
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
			flagStart := i
			for i < n && isASCIIIdentChar(script[i]) {
				if script[i] == 'w' || script[i] == 'W' {
					for i < n && script[i] != '\n' {
						i++
					}
					break
				}
				i++
			}
			if cmd == 's' && strings.ContainsRune(script[flagStart:i], 'e') {
				if strings.TrimSpace(repl) != "" {
					out = append(out, analyzePosixEmbeddedCommand(repl, depth, allowTailFallback)...)
				}
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX sed s///e command execution"))
			}
		case 'a', 'i', 'c', 'r', 'R', 'w', 'W':
			for i < n && script[i] != '\n' {
				if script[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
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

func analyzePosixSedArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out     []*permission.Desktop
		scripts []string
		hasFile bool
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if len(scripts) == 0 && !hasFile && i+1 < len(args) {
				scripts = append(scripts, args[i+1])
			}
			break
		}
		if strings.HasPrefix(tok, "--") {
			switch {
			case tok == "--expression":
				if i+1 < len(args) {
					i++
					scripts = append(scripts, args[i])
				}
			case strings.HasPrefix(tok, "--expression="):
				scripts = append(scripts, strings.TrimPrefix(tok, "--expression="))
			case tok == "--file":
				hasFile = true
				if i+1 < len(args) {
					i++
					if isPosixStdinDevicePath(args[i]) {
						out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sed stdin script execution"))
					} else {
						out = append(out, windowsDesktopCandidatesFromString(args[i], true)...)
					}
				}
			case strings.HasPrefix(tok, "--file="):
				hasFile = true
				val := strings.TrimPrefix(tok, "--file=")
				if isPosixStdinDevicePath(val) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sed stdin script execution"))
				} else {
					out = append(out, windowsDesktopCandidatesFromString(val, true)...)
				}
			case tok == "--line-length":
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'e':
					if j+1 < len(tok) {
						scripts = append(scripts, tok[j+1:])
					} else if i+1 < len(args) {
						i++
						scripts = append(scripts, args[i])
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
					if isPosixStdinDevicePath(val) {
						out = append(out, windowsFailClosedBlockedAppDesktop("POSIX sed stdin script execution"))
					} else {
						out = append(out, windowsDesktopCandidatesFromString(val, true)...)
					}
					j = len(tok)
				case 'l':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				case 'i':
					j = len(tok)
				}
			}
			continue
		}
		if len(scripts) == 0 && !hasFile {
			scripts = append(scripts, args[i])
			continue
		}
		break
	}
	for _, script := range scripts {
		out = append(out, analyzePosixSedScript(script, depth, allowTailFallback)...)
	}
	return out
}
