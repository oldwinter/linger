package reminder

import (
	"strconv"
	"strings"
)

const (
	maxLegacyDDBlockSizeBytes = 1 << 20
	maxLegacyDDBlockCount     = 4096
)

type rawShellWord struct {
	raw              string
	value            string
	hasQuoteOrEscape bool
	hasUnquotedMeta  bool
}

// hasUnsafeRawPrecheckProgramInvocation fails closed on raw shell commands
// that did not pass structured parsePrecheckClauses validation. When WorkDir
// isolation is inactive, only a minimal set of pure, non-filesystem legacy
// commands without shell expansion, globbing, subshells, brace groups,
// command substitution, or file redirections is permitted.
func hasUnsafeRawPrecheckProgramInvocation(command string) bool {
	if hasUnsafeRawGitInvocation(command) {
		return true
	}
	segments, ok := splitStrictRawShellSegments(command)
	if !ok || len(segments) == 0 {
		return true
	}
	for _, seg := range segments {
		words, wordOK := tokenizeRawShellWords(seg)
		if !wordOK || inspectRawCommandTokens(words) {
			return true
		}
	}
	return false
}

// splitStrictRawShellSegments splits a legacy shell command on unquoted
// `;`, `&&`, `||`, `|`, and line breaks while rejecting subshells, brace
// groups/expansions, command/variable substitutions, input redirections,
// backgrounding `&`, comments, control characters, and unterminated quotes.
// A single trailing `;` (with optional horizontal whitespace) after a complete
// command is permitted for legacy shell compatibility; leading, doubled, or
// empty `;` clauses and trailing `&&`/`||`/`|` remain rejected.
func splitStrictRawShellSegments(command string) ([]string, bool) {
	if strings.TrimSpace(command) == "" {
		return nil, false
	}
	var segments []string
	start := 0
	var quote byte
	var lastSep byte
	atWordStart := true

	appendSegment := func(end int) bool {
		seg := command[start:end]
		if strings.TrimSpace(seg) == "" {
			return false
		}
		segments = append(segments, seg)
		return true
	}

	for i := 0; i < len(command); {
		ch := command[i]
		if isUnsafeRawControlByte(ch) {
			return nil, false
		}
		if quote == '\'' {
			if ch == '\'' {
				quote = 0
			}
			i++
			continue
		}
		if quote == '"' {
			if ch == '\\' {
				if i+1 >= len(command) || isUnsafeRawControlByte(command[i+1]) {
					return nil, false
				}
				i += 2
				continue
			}
			if ch == '"' {
				quote = 0
				i++
				continue
			}
			if ch == '$' || ch == '`' {
				return nil, false
			}
			i++
			continue
		}

		// Unquoted context.
		if ch == '\\' {
			if i+1 >= len(command) || isUnsafeRawControlByte(command[i+1]) {
				return nil, false
			}
			atWordStart = false
			i += 2
			continue
		}
		if ch == '\'' || ch == '"' {
			quote = ch
			atWordStart = false
			i++
			continue
		}
		switch ch {
		case '(', ')', '{', '}', '`', '$', '<':
			return nil, false
		case '#':
			if atWordStart {
				return nil, false
			}
			i++
			continue
		case '>':
			if i+1 < len(command) {
				if command[i+1] == '&' {
					atWordStart = false
					i += 2
					continue
				}
				if command[i+1] == '|' {
					return nil, false
				}
			}
			atWordStart = false
			i++
			continue
		case ';', '\n', '\r':
			if !appendSegment(i) {
				return nil, false
			}
			lastSep = ch
			start = i + 1
			atWordStart = true
			i++
			continue
		case '&':
			if i+1 < len(command) && command[i+1] == '&' {
				if !appendSegment(i) {
					return nil, false
				}
				lastSep = '&'
				start = i + 2
				atWordStart = true
				i += 2
				continue
			}
			return nil, false
		case '|':
			if !appendSegment(i) {
				return nil, false
			}
			lastSep = '|'
			if i+1 < len(command) && command[i+1] == '|' {
				start = i + 2
				i += 2
			} else {
				start = i + 1
				i++
			}
			atWordStart = true
			continue
		case ' ', '\t':
			atWordStart = true
			i++
			continue
		default:
			atWordStart = false
			i++
		}
	}
	if quote != 0 {
		return nil, false
	}
	tail := command[start:]
	if strings.TrimSpace(tail) == "" {
		if lastSep == ';' && len(segments) > 0 && isHorizontalWhitespaceOnly(tail) {
			return segments, true
		}
		return nil, false
	}
	if !appendSegment(len(command)) {
		return nil, false
	}
	return segments, true
}

func isHorizontalWhitespaceOnly(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] != ' ' && s[i] != '\t' {
			return false
		}
	}
	return true
}

func isUnsafeRawControlByte(b byte) bool {
	return b == 0x7f || (b < 0x20 && b != '\t' && b != '\n' && b != '\r')
}

func tokenizeRawShellWords(segment string) ([]rawShellWord, bool) {
	var words []rawShellWord
	i := 0
	for i < len(segment) {
		for i < len(segment) && (segment[i] == ' ' || segment[i] == '\t') {
			i++
		}
		if i >= len(segment) {
			break
		}
		wordStart := i
		var b strings.Builder
		var quote byte
		inRedir := false
		hasQuoteOrEscape := false
		hasUnquotedMeta := false

		for i < len(segment) {
			ch := segment[i]
			if quote == 0 && (ch == ' ' || ch == '\t') {
				break
			}
			if quote != 0 {
				if ch == quote {
					quote = 0
				} else if quote == '"' && ch == '\\' {
					if i+1 >= len(segment) {
						return nil, false
					}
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
				hasQuoteOrEscape = true
				i++
				continue
			}
			if ch == '\\' {
				if i+1 >= len(segment) {
					return nil, false
				}
				hasQuoteOrEscape = true
				i++
				b.WriteByte(segment[i])
				i++
				continue
			}
			if ch == '<' || ch == '>' || ch == '&' {
				if opLen := matchRawRedirectionOp(segment[i:]); opLen > 0 {
					if inRedir {
						break
					}
					cur := b.String()
					if i > wordStart {
						// Reject quoted/escaped numeric fd smuggling glued directly
						// to a redirection operator (e.g. "2">/tmp/file, '1'>&2).
						if hasQuoteOrEscape && isAllASCIIDigits(cur) {
							return nil, false
						}
						if hasQuoteOrEscape || segment[i] == '&' || !isAllASCIIDigits(cur) {
							break
						}
					}
					hasUnquotedMeta = true
					b.WriteString(segment[i : i+opLen])
					i += opLen
					inRedir = true
					continue
				}
			}
			if isUnquotedShellMetaByte(ch) {
				hasUnquotedMeta = true
			}
			b.WriteByte(ch)
			i++
		}
		if quote != 0 {
			return nil, false
		}
		words = append(words, rawShellWord{
			raw:              segment[wordStart:i],
			value:            b.String(),
			hasQuoteOrEscape: hasQuoteOrEscape,
			hasUnquotedMeta:  hasUnquotedMeta,
		})
	}
	return words, true
}

func isUnquotedShellMetaByte(ch byte) bool {
	if isUnsafeRawControlByte(ch) {
		return true
	}
	switch ch {
	case '*', '?', '[', ']', '{', '}', '~', '$', '`', '<', '>', '(', ')', '#':
		return true
	default:
		return false
	}
}

func matchRawRedirectionOp(s string) int {
	if len(s) == 0 {
		return 0
	}
	switch s[0] {
	case '&':
		if len(s) >= 2 && s[1] == '>' {
			if len(s) >= 3 && s[2] == '>' {
				return 3
			}
			return 2
		}
	case '<':
		if len(s) >= 3 && s[1] == '<' && (s[2] == '<' || s[2] == '-') {
			return 3
		}
		if len(s) >= 2 && (s[1] == '<' || s[1] == '>' || s[1] == '&') {
			return 2
		}
		return 1
	case '>':
		if len(s) >= 2 && (s[1] == '>' || s[1] == '|' || s[1] == '&') {
			return 2
		}
		return 1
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

func inspectRawCommandTokens(words []rawShellWord) bool {
	if len(words) == 0 {
		return true
	}
	argv := make([]rawShellWord, 0, len(words))
	for _, w := range words {
		if isRedir, _ := parseRawRedirectionToken(w.raw); isRedir {
			if !isAllowedLegacyRedirToken(w) {
				return true
			}
			continue
		}
		if w.raw == "" && !w.hasQuoteOrEscape {
			continue
		}
		argv = append(argv, w)
	}
	if len(argv) == 0 {
		return true
	}

	cmdWord := argv[0]
	if hasUnsafeRawCommandToken(cmdWord) {
		return true
	}

	lower := strings.TrimSuffix(strings.ToLower(rawCommandBase(cmdWord.value)), ".exe")
	if isExplicitlyBlockedRawCommand(lower) {
		return true
	}

	args := argv[1:]
	switch cmdWord.value {
	case "true", "false":
		return len(args) != 0
	case "exit":
		return !isSafeLegacyExitArgs(args)
	case "sleep":
		return !isSafeLegacySleepArgs(args)
	case "printf":
		return !isSafeLegacyPrintfArgs(args)
	case "tr":
		return !isSafeLegacyTrArgs(args)
	case "dd":
		return !isSafeLegacyDDArgs(args)
	default:
		// Fail closed on every unknown command in legacy raw-shell mode.
		return true
	}
}

func isAllowedLegacyRedirToken(w rawShellWord) bool {
	if w.hasQuoteOrEscape {
		return false
	}
	switch w.raw {
	case ">&2", "1>&2", "2>&1", "2>/dev/null":
		return true
	default:
		return false
	}
}

func hasUnsafeRawCommandToken(w rawShellWord) bool {
	if w.raw == "" || w.value == "" || w.hasQuoteOrEscape || w.hasUnquotedMeta {
		return true
	}
	if isRawEnvAssignment(w.raw) {
		return true
	}
	for i := 0; i < len(w.raw); i++ {
		ch := w.raw[i]
		if isUnsafeRawControlByte(ch) {
			return true
		}
		switch ch {
		case '*', '?', '[', ']', '{', '}', '~', '$', '`', '\\', '\'', '"', '<', '>', '/', '=', '(', ')', '#', '&', '|', ';', ':', '^', '%', '!':
			return true
		}
	}
	return false
}

func isExplicitlyBlockedRawCommand(lower string) bool {
	switch lower {
	case "git", "gh", "teamhub", "jq", "ls", "stat", "test", "[", "[[", "]]":
		return true
	case "if", "then", "else", "elif", "fi", "for", "in", "do", "done",
		"while", "until", "case", "esac", "select", "!",
		".", "source", "eval", "exec", "command", "builtin", "alias", "unalias",
		"function", "read", "mapfile", "readarray", "trap", "coproc",
		"export", "set", "unset", "declare", "typeset", "local", "readonly",
		"cd", "pushd", "popd", "pwd", "hash", "fc", "enable":
		return true
	case "sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "pdksh",
		"csh", "tcsh", "fish", "rbash", "rksh", "pwsh", "powershell", "cmd", "wsl":
		return true
	case "env", "nohup", "time", "nice", "timeout", "stdbuf", "setsid",
		"xargs", "chrt", "ionice", "taskset", "watch", "busybox",
		"sudo", "su", "doas", "pkexec", "script", "expect", "parallel":
		return true
	case "find", "awk", "gawk", "mawk", "nawk", "sed", "gsed",
		"perl", "python", "python2", "python3", "ruby", "node", "nodejs", "php", "lua",
		"cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg",
		"curl", "wget", "nc", "ncat", "netcat", "socat", "ssh", "scp", "rsync",
		"tar", "zip", "unzip", "base64", "od", "xxd", "hexdump", "strings",
		"cut", "sort", "uniq", "wc", "diff", "cmp", "cp", "mv", "rm", "ln",
		"touch", "chmod", "chown", "mkdir", "rmdir", "tee", "printenv",
		"id", "whoami", "uname", "ps", "lsof", "osascript":
		return true
	default:
		return false
	}
}

func isSafeLegacyExitArgs(args []rawShellWord) bool {
	if len(args) == 0 {
		return true
	}
	if len(args) > 1 {
		return false
	}
	a := args[0]
	if a.hasQuoteOrEscape || a.hasUnquotedMeta || !isAllASCIIDigits(a.value) {
		return false
	}
	code, err := strconv.Atoi(a.value)
	return err == nil && code >= 0 && code <= 255
}

func isSafeLegacySleepArgs(args []rawShellWord) bool {
	if len(args) != 1 {
		return false
	}
	a := args[0]
	if a.hasQuoteOrEscape || a.hasUnquotedMeta || a.value == "" {
		return false
	}
	s := a.value
	if last := s[len(s)-1]; last == 's' || last == 'm' || last == 'h' {
		s = s[:len(s)-1]
	}
	if s == "" {
		return false
	}
	digits := 0
	dots := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch >= '0' && ch <= '9' {
			digits++
		} else if ch == '.' {
			dots++
			if dots > 1 {
				return false
			}
		} else {
			return false
		}
	}
	return digits > 0
}

func isSafeLegacyPrintfArgs(args []rawShellWord) bool {
	if len(args) == 0 {
		return false
	}
	if strings.HasPrefix(args[0].value, "-") {
		return false
	}
	for _, a := range args {
		if a.hasUnquotedMeta {
			return false
		}
	}
	return true
}

func isSafeLegacyTrArgs(args []rawShellWord) bool {
	if len(args) == 0 || len(args) > 3 {
		return false
	}
	idx := 0
	for idx < len(args) && strings.HasPrefix(args[idx].value, "-") && len(args[idx].value) > 1 {
		if args[idx].hasQuoteOrEscape || args[idx].hasUnquotedMeta {
			return false
		}
		for j := 1; j < len(args[idx].value); j++ {
			switch args[idx].value[j] {
			case 'c', 'C', 'd', 's', 't':
			default:
				return false
			}
		}
		idx++
	}
	rest := args[idx:]
	if len(rest) == 0 || len(rest) > 2 {
		return false
	}
	for _, a := range rest {
		if a.hasUnquotedMeta {
			return false
		}
	}
	return true
}

func isSafeLegacyDDArgs(args []rawShellWord) bool {
	if len(args) < 2 || len(args) > 4 {
		return false
	}
	seenZeroInput := false
	seenCount := false
	for _, a := range args {
		if a.hasQuoteOrEscape || a.hasUnquotedMeta {
			return false
		}
		switch {
		case a.value == "if=/dev/zero":
			seenZeroInput = true
		case a.value == "status=none":
		case strings.HasPrefix(a.value, "bs="):
			val := strings.TrimPrefix(a.value, "bs=")
			if !isAllASCIIDigits(val) {
				return false
			}
			n, err := strconv.Atoi(val)
			if err != nil || n <= 0 || n > maxLegacyDDBlockSizeBytes {
				return false
			}
		case strings.HasPrefix(a.value, "count="):
			val := strings.TrimPrefix(a.value, "count=")
			if !isAllASCIIDigits(val) {
				return false
			}
			n, err := strconv.Atoi(val)
			if err != nil || n <= 0 || n > maxLegacyDDBlockCount {
				return false
			}
			seenCount = true
		default:
			return false
		}
	}
	return seenZeroInput && seenCount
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
	if len(rest) > 0 && (rest[0] == '<' || rest[0] == '>') {
		if opLen := matchRawRedirectionOp(rest); opLen > 0 {
			return true, len(rest) == opLen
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
