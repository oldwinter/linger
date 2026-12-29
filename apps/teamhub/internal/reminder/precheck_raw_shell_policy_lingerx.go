package reminder

import "strings"

// hasUnsafeRawPrecheckProgramInvocation prevents rejected read-only precheck
// programs (git, jq, ls, stat, test, [) from falling through to the legacy
// shell runner after policy parsing fails.
func hasUnsafeRawPrecheckProgramInvocation(command string) bool {
	if hasUnsafeRawGitInvocation(command) {
		return true
	}
	return hasUnsafeRawProgramInSegments(command, 0)
}

func hasUnsafeRawProgramInSegments(command string, depth int) bool {
	if depth > 2 {
		return true
	}
	segments, embedded := splitRawShellSegments(command)
	for _, sub := range embedded {
		if hasUnsafeRawProgramInSegments(sub, depth+1) {
			return true
		}
	}
	for _, seg := range segments {
		tokens := tokenizeRawShellWords(seg)
		if inspectRawCommandTokens(tokens, depth) {
			return true
		}
	}
	return false
}

// splitRawShellSegments splits a shell command on unquoted separators while
// preserving quoted literal operators (for example `printf '%s' 'left | test'`)
// and extracting double-quoted command substitutions (`$(...)` and backticks)
// for recursive inspection.
func splitRawShellSegments(command string) (segments, embedded []string) {
	start := 0
	var quote byte
	for i := 0; i < len(command); {
		ch := command[i]
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			}
			i++
			continue
		}
		if quote == '"' {
			if ch == '\\' && i+1 < len(command) {
				i += 2
				continue
			}
			if ch == '"' {
				quote = 0
				i++
				continue
			}
			if ch == '$' && i+1 < len(command) && command[i+1] == '(' {
				inner, next := extractDollarParenSub(command, i+2)
				embedded = append(embedded, inner)
				i = next
				continue
			}
			if ch == '`' {
				inner, next := extractBacktickSub(command, i+1)
				embedded = append(embedded, inner)
				i = next
				continue
			}
			i++
			continue
		}
		// Unquoted context.
		if ch == '\\' && i+1 < len(command) {
			i += 2
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
			i++
			continue
		}
		// Keep multi-character redirection operators (&>, &>>, >&, <&, >|)
		// intact inside the current segment so redirections like `2>&1 jq` or
		// `&>/dev/null jq` cannot split their target into a bogus command token.
		if (ch == '>' || ch == '<') && i+1 < len(command) && command[i+1] == '&' {
			i += 2
			continue
		}
		if ch == '>' && i+1 < len(command) && command[i+1] == '|' {
			i += 2
			continue
		}
		if ch == '&' && i+1 < len(command) && command[i+1] == '>' {
			i += 2
			if i < len(command) && command[i] == '>' {
				i++
			}
			continue
		}
		switch ch {
		case ';', '&', '|', '(', ')', '{', '}', '`', '\n', '\r':
			if i > start {
				segments = append(segments, command[start:i])
			}
			start = i + 1
		}
		i++
	}
	if start < len(command) {
		segments = append(segments, command[start:])
	}
	return segments, embedded
}

func extractDollarParenSub(command string, start int) (string, int) {
	depth := 1
	var quote byte
	i := start
	for i < len(command) {
		ch := command[i]
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			}
			i++
			continue
		}
		if quote == '"' {
			if ch == '\\' && i+1 < len(command) {
				i += 2
				continue
			}
			if ch == '"' {
				quote = 0
			}
			i++
			continue
		}
		if ch == '\\' && i+1 < len(command) {
			i += 2
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
			i++
			continue
		}
		if ch == '(' {
			depth++
		} else if ch == ')' {
			depth--
			if depth == 0 {
				return command[start:i], i + 1
			}
		}
		i++
	}
	return command[start:], len(command)
}

func extractBacktickSub(command string, start int) (string, int) {
	var b strings.Builder
	i := start
	for i < len(command) {
		ch := command[i]
		if ch == '\\' && i+1 < len(command) {
			b.WriteByte(command[i+1])
			i += 2
			continue
		}
		if ch == '`' {
			return b.String(), i + 1
		}
		b.WriteByte(ch)
		i++
	}
	return b.String(), len(command)
}

func tokenizeRawShellWords(segment string) []string {
	var words []string
	i := 0
	for i < len(segment) {
		for i < len(segment) && (segment[i] == ' ' || segment[i] == '\t') {
			i++
		}
		if i >= len(segment) {
			break
		}
		var b strings.Builder
		var quote byte
		inRedir := false
		for i < len(segment) {
			ch := segment[i]
			if quote == 0 && (ch == ' ' || ch == '\t') {
				break
			}
			if quote != 0 {
				if ch == quote {
					quote = 0
				} else if quote == '"' && ch == '\\' && i+1 < len(segment) {
					i++
					b.WriteByte(segment[i])
				} else {
					b.WriteByte(ch)
				}
				i++
				continue
			}
			if ch == '\'' || ch == '"' {
				quote = ch
				i++
				continue
			}
			if ch == '\\' && i+1 < len(segment) {
				i++
				b.WriteByte(segment[i])
				i++
				continue
			}
			if opLen := matchRawRedirectionOp(segment[i:]); opLen > 0 {
				if inRedir {
					break
				}
				cur := b.String()
				if cur != "" && (segment[i] == '&' || !isAllASCIIDigits(cur)) {
					break
				}
				b.WriteString(segment[i : i+opLen])
				i += opLen
				inRedir = true
				continue
			}
			b.WriteByte(ch)
			i++
		}
		words = append(words, b.String())
	}
	return words
}

func matchRawRedirectionOp(s string) int {
	for _, op := range []string{"&>>", "&>", "<<<", "<<-", ">>", "<<", "<>", ">|", "<&", ">&", "<", ">"} {
		if strings.HasPrefix(s, op) {
			return len(op)
		}
	}
	return 0
}

func isAllASCIIDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func inspectRawCommandTokens(tokens []string, depth int) bool {
	i := 0
	for i < len(tokens) {
		tok := tokens[i]
		if tok == "" {
			i++
			continue
		}
		if isRedir, consumesNext := parseRawRedirectionToken(tok); isRedir {
			if consumesNext {
				i += 2
			} else {
				i++
			}
			continue
		}
		if isRawEnvAssignment(tok) {
			i++
			continue
		}
		// Reject dynamic command names, $'...' ANSI-C quoting, and $IFS splitting.
		if strings.ContainsRune(tok, '$') {
			return true
		}
		lower := strings.TrimSuffix(strings.ToLower(rawCommandBase(tok)), ".exe")
		switch lower {
		case "if", "then", "else", "elif", "do", "while", "until", "!":
			i++
			continue
		case "git", "jq", "ls", "stat", "test", "[":
			return true
		case "eval", "source", ".", "exec", "command", "builtin", "nohup", "time", "nice",
			"timeout", "stdbuf", "setsid", "xargs", "chrt", "ionice", "taskset", "watch",
			"busybox", "csh", "tcsh", "fish", "coproc", "function":
			return true
		case "env":
			i++
			for i < len(tokens) {
				next := tokens[i]
				if next == "" {
					i++
					continue
				}
				if isRedir, consumesNext := parseRawRedirectionToken(next); isRedir {
					if consumesNext {
						i += 2
					} else {
						i++
					}
					continue
				}
				if isRawEnvAssignment(next) {
					i++
					continue
				}
				// Fail closed on any env option (-u, --unset, -C, --chdir, -S,
				// --split-string, -P, -i, -0, --, or unknown flags) while still
				// allowing bare `env > file` dumps and inspecting wrapped commands.
				if strings.HasPrefix(next, "-") {
					return true
				}
				break
			}
			continue
		case "sh", "bash", "dash", "zsh", "ash", "ksh":
			return inspectRawShellInvocation(tokens, i+1, depth)
		case "trap":
			return inspectRawTrapInvocation(tokens, i+1, depth)
		default:
			return false
		}
	}
	return false
}

func inspectRawShellInvocation(tokens []string, startIdx, depth int) bool {
	sawC := false
	j := startIdx
	for j < len(tokens) {
		tok := tokens[j]
		if tok == "" {
			j++
			continue
		}
		if isRedir, consumesNext := parseRawRedirectionToken(tok); isRedir {
			if consumesNext {
				j += 2
			} else {
				j++
			}
			continue
		}
		if tok == "--" || tok == "-" {
			j++
			break
		}
		if strings.HasPrefix(tok, "--") {
			return true
		}
		if (strings.HasPrefix(tok, "-") || strings.HasPrefix(tok, "+")) && len(tok) > 1 {
			flags := tok[1:]
			if strings.ContainsAny(flags, "sO") {
				return true
			}
			if tok[0] == '-' && strings.ContainsRune(flags, 'c') {
				sawC = true
			}
			if strings.HasSuffix(flags, "o") {
				j++
				if j >= len(tokens) {
					return true
				}
			}
			j++
			continue
		}
		break
	}
	for j < len(tokens) {
		if isRedir, consumesNext := parseRawRedirectionToken(tokens[j]); isRedir {
			if consumesNext {
				j += 2
			} else {
				j++
			}
			continue
		}
		break
	}
	if !sawC || j >= len(tokens) {
		return true
	}
	script := tokens[j]
	// Reject extra positional operands after the inline script (for example
	// `sh -c '"$@"' _ jq ...`) so wrapped commands cannot be smuggled in $0/$@.
	for k := j + 1; k < len(tokens); {
		if isRedir, consumesNext := parseRawRedirectionToken(tokens[k]); isRedir {
			if consumesNext {
				k += 2
			} else {
				k++
			}
			continue
		}
		return true
	}
	if hasUnsafeRawGitInvocation(script) {
		return true
	}
	return hasUnsafeRawProgramInSegments(script, depth+1)
}

func inspectRawTrapInvocation(tokens []string, startIdx, depth int) bool {
	j := startIdx
	for j < len(tokens) {
		tok := tokens[j]
		if isRedir, consumesNext := parseRawRedirectionToken(tok); isRedir {
			if consumesNext {
				j += 2
			} else {
				j++
			}
			continue
		}
		if tok == "--" {
			j++
			break
		}
		if tok == "-p" || tok == "-l" {
			return false
		}
		if strings.HasPrefix(tok, "-") && len(tok) > 1 {
			return true
		}
		break
	}
	if j >= len(tokens) || tokens[j] == "" || tokens[j] == "-" {
		return false
	}
	action := tokens[j]
	if hasUnsafeRawGitInvocation(action) {
		return true
	}
	return hasUnsafeRawProgramInSegments(action, depth+1)
}

func parseRawRedirectionToken(tok string) (isRedir, consumesNext bool) {
	if tok == "" {
		return false, false
	}
	if strings.HasPrefix(tok, "&>>") {
		return true, len(tok) == 3
	}
	if strings.HasPrefix(tok, "&>") {
		return true, len(tok) == 2
	}
	pos := 0
	for pos < len(tok) && tok[pos] >= '0' && tok[pos] <= '9' {
		pos++
	}
	rest := tok[pos:]
	for _, op := range []string{"<<<", "<<-", ">>", "<<", "<>", ">|", "<&", ">&", "<", ">"} {
		if strings.HasPrefix(rest, op) {
			return true, len(rest) == len(op)
		}
	}
	return false, false
}

func isRawEnvAssignment(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return false
	}
	name := tok[:eq]
	for idx := 0; idx < len(name); idx++ {
		c := name[idx]
		if idx == 0 {
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_') {
				return false
			}
		} else if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func rawCommandBase(tok string) string {
	normalized := strings.ReplaceAll(tok, `\`, "/")
	if idx := strings.LastIndexByte(normalized, '/'); idx >= 0 {
		return normalized[idx+1:]
	}
	return normalized
}
