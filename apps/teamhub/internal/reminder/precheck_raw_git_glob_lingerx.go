package reminder

import "strings"

const (
	maxRawGitInspectDepth = 2
	maxRawBraceExpansions = 32
)

// hasGlobbedOrBracedRawGitCommand provides defense-in-depth inside
// hasUnsafeRawGitInvocation by detecting globbed, braced, or obfuscated git
// executable paths (such as /usr/bin/g[i]t, /usr/bin/g?t, /usr/bin/g*t,
// /{usr,bin}/git, and /usr/bin/g{i,o}t) in command position, including across
// chains, substitutions, wrappers, and nested shell -c scripts.
func hasGlobbedOrBracedRawGitCommand(command string, depth int) bool {
	if depth > maxRawGitInspectDepth {
		return true
	}
	segments, embedded := splitLooseRawShellSegmentsForGit(command)
	for _, sub := range embedded {
		if hasGlobbedOrBracedRawGitCommand(sub, depth+1) {
			return true
		}
	}
	for _, seg := range segments {
		words, ok := tokenizeRawShellWords(seg)
		if !ok {
			return true
		}
		if inspectRawGitWords(words, depth) {
			return true
		}
	}
	return false
}

func splitLooseRawShellSegmentsForGit(command string) (segments, embedded []string) {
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
		if ch == '\\' && i+1 < len(command) {
			i += 2
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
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
		// Keep brace expansions glued inside a word (e.g. /usr/bin/g{i,o}t,
		// /{usr,bin}/git) intact; only split on standalone brace-group tokens.
		if ch == '{' || ch == '}' {
			prevSep := i == 0 || command[i-1] == ' ' || command[i-1] == '\t' || command[i-1] == ';' || command[i-1] == '\n'
			nextSep := i+1 >= len(command) || command[i+1] == ' ' || command[i+1] == '\t' || command[i+1] == ';' || command[i+1] == '\n'
			if prevSep && nextSep {
				if i > start {
					segments = append(segments, command[start:i])
				}
				start = i + 1
			}
			i++
			continue
		}
		switch ch {
		case ';', '&', '|', '(', ')', '\n', '\r':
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

func inspectRawGitWords(words []rawShellWord, depth int) bool {
	i := 0
	for i < len(words) {
		tok := words[i].value
		raw := words[i].raw
		if tok == "" && raw == "" {
			i++
			continue
		}
		if isRedir, consumesNext := parseRawRedirectionToken(raw); isRedir {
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
		if rawTokenCouldMatchProgram(raw, "git") || rawTokenCouldMatchProgram(tok, "git") {
			return true
		}
		if isRawShellOrEvalToken(raw, tok) {
			for j := i + 1; j < len(words); j++ {
				if hasGlobbedOrBracedRawGitCommand(words[j].value, depth+1) {
					return true
				}
			}
			return false
		}
		if isRawWrapperOrKeywordToken(raw, tok) {
			for j := i + 1; j < len(words); j++ {
				if rawTokenCouldMatchProgram(words[j].raw, "git") || rawTokenCouldMatchProgram(words[j].value, "git") {
					return true
				}
				if hasGlobbedOrBracedRawGitCommand(words[j].value, depth+1) {
					return true
				}
			}
			return false
		}
		return false
	}
	return false
}

func isRawShellOrEvalToken(raw, tok string) bool {
	for _, shell := range []string{"sh", "bash", "dash", "zsh", "ash", "ksh", "csh", "tcsh", "fish", "eval", "trap"} {
		if rawTokenCouldMatchProgram(raw, shell) || rawTokenCouldMatchProgram(tok, shell) {
			return true
		}
	}
	return false
}

func isRawWrapperOrKeywordToken(raw, tok string) bool {
	lower := strings.TrimSuffix(strings.ToLower(rawCommandBase(tok)), ".exe")
	switch lower {
	case "if", "then", "else", "elif", "do", "while", "until", "!",
		"env", "command", "builtin", "exec", "nohup", "time", "nice",
		"timeout", "stdbuf", "setsid", "xargs", "chrt", "ionice", "taskset", "watch", "busybox", "coproc":
		return true
	}
	for _, wrapper := range []string{"env", "nohup", "nice", "timeout", "stdbuf", "setsid", "xargs", "chrt", "ionice", "taskset", "watch", "busybox"} {
		if rawTokenCouldMatchProgram(raw, wrapper) || rawTokenCouldMatchProgram(tok, wrapper) {
			return true
		}
	}
	return false
}

func rawTokenCouldMatchProgram(token, target string) bool {
	if token == "" {
		return false
	}
	alts, ok := expandBraceAlternatives(token, maxRawBraceExpansions)
	if !ok {
		return true
	}
	for _, alt := range alts {
		candidates := []string{
			strings.NewReplacer("'", "", "\"", "", "\\", "").Replace(alt),
			strings.NewReplacer("'", "", "\"", "").Replace(strings.ReplaceAll(alt, `\`, "/")),
		}
		for _, cand := range candidates {
			base := strings.TrimSuffix(strings.ToLower(rawCommandBase(cand)), ".exe")
			if base == "" {
				continue
			}
			if shellGlobCouldMatch(base, target) {
				return true
			}
		}
	}
	return false
}

func expandBraceAlternatives(s string, maxOut int) ([]string, bool) {
	if maxOut <= 0 {
		return nil, false
	}
	openIdx := strings.IndexByte(s, '{')
	if openIdx < 0 {
		return []string{s}, true
	}
	depth := 0
	closeIdx := -1
	var parts []string
	partStart := openIdx + 1
	for i := openIdx; i < len(s); i++ {
		switch s[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				closeIdx = i
				parts = append(parts, s[partStart:i])
			}
		case ',':
			if depth == 1 {
				parts = append(parts, s[partStart:i])
				partStart = i + 1
			}
		}
		if closeIdx >= 0 {
			break
		}
	}
	if closeIdx < 0 {
		return nil, false
	}
	prefix := s[:openIdx]
	suffix := s[closeIdx+1:]
	if len(parts) == 1 {
		inner := parts[0]
		if strings.Contains(inner, "..") {
			return expandBraceAlternatives(prefix+"*"+suffix, maxOut)
		}
		return expandBraceAlternatives(prefix+inner+suffix, maxOut)
	}
	var out []string
	for _, part := range parts {
		sub, ok := expandBraceAlternatives(prefix+part+suffix, maxOut-len(out))
		if !ok {
			return nil, false
		}
		out = append(out, sub...)
		if len(out) > maxOut {
			return nil, false
		}
	}
	return out, true
}

// shellGlobCouldMatch evaluates whether a lowercased POSIX shell glob pattern
// can match target using O(len(pattern)*len(target)) dynamic programming.
func shellGlobCouldMatch(pattern, target string) bool {
	dp := make([]bool, len(target)+1)
	dp[0] = true

	for i := 0; i < len(pattern); {
		next := make([]bool, len(target)+1)
		switch pattern[i] {
		case '*':
			for j := 0; j <= len(target); j++ {
				if dp[j] || (j > 0 && next[j-1]) {
					next[j] = true
				}
			}
			i++
		case '?':
			for j := 1; j <= len(target); j++ {
				next[j] = dp[j-1]
			}
			i++
		case '[':
			endIdx, hasClose := findGlobBracketEnd(pattern, i+1)
			if !hasClose {
				for j := 1; j <= len(target); j++ {
					next[j] = dp[j-1] && target[j-1] == '['
				}
				i++
			} else {
				classExpr := pattern[i+1 : endIdx]
				for j := 1; j <= len(target); j++ {
					next[j] = dp[j-1] && matchGlobBracketClass(classExpr, target[j-1])
				}
				i = endIdx + 1
			}
		default:
			ch := pattern[i]
			for j := 1; j <= len(target); j++ {
				next[j] = dp[j-1] && target[j-1] == ch
			}
			i++
		}
		dp = next
	}
	return dp[len(target)]
}

func findGlobBracketEnd(pattern string, start int) (int, bool) {
	i := start
	if i < len(pattern) && (pattern[i] == '!' || pattern[i] == '^') {
		i++
	}
	if i < len(pattern) && pattern[i] == ']' {
		i++
	}
	for i < len(pattern) {
		if pattern[i] == '[' && i+1 < len(pattern) && pattern[i+1] == ':' {
			endClass := strings.Index(pattern[i+2:], ":]")
			if endClass >= 0 {
				i += 2 + endClass + 2
				continue
			}
		}
		if pattern[i] == ']' {
			return i, true
		}
		i++
	}
	return -1, false
}

func matchGlobBracketClass(classExpr string, ch byte) bool {
	if classExpr == "" {
		return false
	}
	negated := false
	i := 0
	if classExpr[0] == '!' || classExpr[0] == '^' {
		negated = true
		i = 1
	}
	matched := false
	for i < len(classExpr) {
		if classExpr[i] == '[' && i+1 < len(classExpr) && classExpr[i+1] == ':' {
			endClass := strings.Index(classExpr[i+2:], ":]")
			if endClass >= 0 {
				className := classExpr[i+2 : i+2+endClass]
				if matchPOSIXCharClass(className, ch) {
					matched = true
				}
				i += 2 + endClass + 2
				continue
			}
		}
		if i+2 < len(classExpr) && classExpr[i+1] == '-' {
			lo, hi := classExpr[i], classExpr[i+2]
			if lo <= hi && ch >= lo && ch <= hi {
				matched = true
			}
			i += 3
			continue
		}
		if classExpr[i] == ch {
			matched = true
		}
		i++
	}
	if negated {
		return !matched
	}
	return matched
}

func matchPOSIXCharClass(name string, ch byte) bool {
	isLetter := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
	isDigit := ch >= '0' && ch <= '9'
	switch name {
	case "alpha", "lower", "upper":
		// Match letters case-insensitively to cover case-insensitive filesystems.
		return isLetter
	case "alnum":
		return isLetter || isDigit
	case "word":
		return isLetter || isDigit || ch == '_'
	case "digit":
		return isDigit
	case "xdigit":
		return isDigit || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')
	case "ascii", "graph", "print":
		return ch >= 0x21 && ch <= 0x7e
	default:
		// Fail closed on unrecognized POSIX character classes.
		return true
	}
}
