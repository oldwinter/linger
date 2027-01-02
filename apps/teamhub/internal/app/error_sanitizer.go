package app

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	ansiEscapePattern = regexp.MustCompile(
		"\x1b(?:\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|\\[[0-?]*[ -/]*[@-~]|[@-Z\\\\-_])|\u009b[0-?]*[ -/]*[@-~]|\u009d[^\x07\x1b\u009c]*(?:\x07|\x1b\\\\|\u009c)|\ufffd(?:\\[[0-?]*[ -.]*[@-~]|[0-9;?]+[ -.]*[@-~])",
	)
	corruptedC1ResetPattern            = regexp.MustCompile("\ufffd[A-Za-z]($|[\\s\"'/\\\\(\\[\\]{}:;,.-])")
	computerMessageURLQueryPattern     = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^\s?#"'\)\]}]+)\?[^\s"'<>)\]}]*`)
	computerMessageURLUserinfoPattern  = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://)[^\s/@"'<>]+@`)
	computerMessageBearerPattern       = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[^\s,;\"'<>)\]}]+`)
	computerMessageTokenPattern        = regexp.MustCompile(`\b(?:(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}|(?:gh[pousr]|glpat)[-_][A-Za-z0-9_-]{16,}|github_pat_[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{35}|AKIA[A-Z0-9]{16})\b`)
	computerMessageSecretAssignPattern = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;\"'<>)\]}]+)`)
	computerMessageFileURLPattern      = regexp.MustCompile(`(?i)\bfile://[^\s"'<>)\]},;]+`)
	computerMessageWinPipePattern      = regexp.MustCompile(`(?i)\\\\?[.?]\\pipe\\[^\s"'<>)\]}]+`)
	computerMessageUNCPathPattern      = regexp.MustCompile(`(?i)(^|[\s"'(\[=,:])\\\\[^\s\\"'<>)\]},;]+\\[^\s"'<>)\]},;]+`)
	computerMessageWinPathSingleQuoted = regexp.MustCompile(`(?i)'(?:\\\\\?\\)?[A-Za-z]:(?:\\|/)[^']*'`)
	computerMessageWinPathDoubleQuoted = regexp.MustCompile(`(?i)"(?:\\\\\?\\)?[A-Za-z]:(?:\\|/)[^"]*"`)
	computerMessageWinPathPattern      = regexp.MustCompile(`(?i)(^|[\s"'(\[=,:])(?:\\\\\?\\)?[A-Za-z]:(?:\\|/)[^\s"'<>)\]},;:]+(?: +[^\s"'<>)\]},;:/\\]+(?:\\|/)[^\s"'<>)\]},;:]+)*`)
	computerMessageUnixPathSingleQuote = regexp.MustCompile(`'/(?:home|Users|root|tmp|var|private|run|etc|opt|proc|dev|Library|Volumes|Applications|srv|mnt|data-ssd)(?:/[^']*)?'`)
	computerMessageUnixPathDoubleQuote = regexp.MustCompile(`"/(?:home|Users|root|tmp|var|private|run|etc|opt|proc|dev|Library|Volumes|Applications|srv|mnt|data-ssd)(?:/[^"]*)?"`)
	computerMessageUnixPathPattern     = regexp.MustCompile(`(^|[\s"'(\[=,:])/(?:home|Users|root|tmp|var|private|run|etc|opt|proc|dev|Library|Volumes|Applications|srv|mnt|data-ssd)(?:/[^\s"'<>)\]},;:]*(?: +[^\s"'<>)\]},;:/]+/[^\s"'<>)\]},;:]+)*|\b)`)
	computerMessageHomeRelSingleQuoted = regexp.MustCompile(`'~[/\\][^']*'`)
	computerMessageHomeRelDoubleQuoted = regexp.MustCompile(`"~[/\\][^"]*"`)
	computerMessageHomeRelPathPattern  = regexp.MustCompile(`(^|[\s"'(\[=,:])~[/\\][^\s"'<>)\]},;:]+(?: +[^\s"'<>)\]},;:/\\]+[/\\][^\s"'<>)\]},;:]+)*`)
	computerMessageDialSocketPattern   = regexp.MustCompile(`(?i)\b(?:dial|connect|listen)\s+(?:unix|unixpacket|unixgram|tcp[46]?|udp[46]?|ip[46]?)\s+[^\s,;\"'<>)\]}]+`)
	computerMessageSockPathPattern     = regexp.MustCompile(`(?i)(^|[\s"'(\[=,:])(?:[A-Za-z]:)?[^\s"'<>)\]}]*\.sock\b`)
	computerMessageSyscallTailPattern  = regexp.MustCompile(`(?i)\b(?:connect|dial|listen|bind|accept|read|write|open|stat|unlink|mkdir|rename):\s+(?:E[A-Z0-9_]+|no such file or directory|connection refused|connection reset by peer|connection timed out|permission denied|broken pipe|network is unreachable|host is down|no route to host|operation timed out|i/o timeout|address already in use|not a socket|file exists|is a directory|not a directory|invalid argument)\b`)
	computerMessageErrnoTokenPattern   = regexp.MustCompile(`\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOENT|ENOTSOCK|EPIPE|ETIMEDOUT|EACCES|EPERM|EADDRINUSE|EHOSTUNREACH|ENETUNREACH|EISDIR|ENOTDIR)\b`)
	computerMessageStackTracePattern   = regexp.MustCompile(`(?i)\bgoroutine\s+\d+\b|\b[A-Za-z0-9_.-]+\.go:\d+\b|\bpanic:\s*|\bruntime error:\s*|\bTraceback\s+\(most recent call last\):|\bFile\s+"[^"\r\n]+",\s+line\s+\d+\b|\bstack\s+at\s+\S+|\bat\s+(?:async\s+)?<anonymous>(?:\s*\([^)\r\n]*\))?|\bat\s+(?:(?:async\s+)?[A-Za-z0-9_$.<>-]+\s+\([^)\r\n]+:\d+:\d+\)|(?:file://|/|~[/\\]|[A-Za-z]:[/\\])[^\s)\r\n]+:\d+:\d+)`)
	voiceErrorUnsafePathOrStackPattern = regexp.MustCompile(`(?i)(?:^|[\s"'(\[=,:])(?:(?:/(?:home|Users|root|tmp|var|private|run|etc|opt|proc|dev|Library|Volumes|Applications|srv|mnt|data-ssd)(?:/[^\s"'<>)\]}]*|\b))|(?:~[/\\]|[A-Za-z]:[/\\]|\\\\[^\s\\"'<>)\]},;]+\\)[^\s"'<>)\]}]+)|\b(?:file|unix|unixpacket|unixgram|ipc)://`)
	redactedOnlyMessagePattern         = regexp.MustCompile(`^(?:\[REDACTED(?:\s+[A-Z]+)?\]|[\s"'()\[\]{}:;,.-])+$`)
)

type scrubMaskRule struct {
	re        *regexp.Regexp
	keepGroup int
}

var scrubMaskRules = []scrubMaskRule{
	{computerMessageURLQueryPattern, 1},
	{computerMessageURLUserinfoPattern, 1},
	{computerMessageBearerPattern, 1},
	{computerMessageSecretAssignPattern, 2},
	{computerMessageTokenPattern, 0},
	{computerMessageStackTracePattern, 0},
	{computerMessageDialSocketPattern, 0},
	{computerMessageWinPipePattern, 0},
	{computerMessageSockPathPattern, 1},
	{computerMessageFileURLPattern, 0},
	{computerMessageUNCPathPattern, 1},
	{computerMessageWinPathSingleQuoted, 0},
	{computerMessageWinPathDoubleQuoted, 0},
	{computerMessageWinPathPattern, 1},
	{computerMessageUnixPathSingleQuote, 0},
	{computerMessageUnixPathDoubleQuote, 0},
	{computerMessageUnixPathPattern, 1},
	{computerMessageHomeRelSingleQuoted, 0},
	{computerMessageHomeRelDoubleQuoted, 0},
	{computerMessageHomeRelPathPattern, 1},
	{computerMessageSyscallTailPattern, 0},
	{computerMessageErrnoTokenPattern, 0},
}

// splitANSIGaps strips ANSI CSI/OSC/ESC, C1 CSI/OSC, and U+FFFD-corrupted C1
// sequences into both concatenated (cleaned) and space-separated (spaced) forms
// while tracking a 1-to-1 byte map from spaced back to cleaned.
func splitANSIGaps(message string) (string, string, []int) {
	if !strings.ContainsAny(message, "\x1b\u009b\u009d\ufffd") && utf8.ValidString(message) {
		return message, message, nil
	}
	valid := strings.ToValidUTF8(message, "\ufffd")
	isGap := make([]bool, len(valid))
	for _, m := range ansiEscapePattern.FindAllStringIndex(valid, -1) {
		for i := m[0]; i < m[1]; i++ {
			isGap[i] = true
		}
	}
	for _, m := range corruptedC1ResetPattern.FindAllStringSubmatchIndex(valid, -1) {
		if !isGap[m[0]] {
			for i := m[0]; i < m[2]; i++ {
				isGap[i] = true
			}
		}
	}
	const repl = "\ufffd"
	for off := 0; off < len(valid); {
		idx := strings.Index(valid[off:], repl)
		if idx < 0 {
			break
		}
		start := off + idx
		for i := start; i < start+len(repl); i++ {
			isGap[i] = true
		}
		off = start + len(repl)
	}
	var cleanBuf, spaceBuf strings.Builder
	cleanBuf.Grow(len(valid))
	spaceBuf.Grow(len(valid))
	spacedToClean := make([]int, 0, len(valid))
	cleanIdx := 0
	for i := 0; i < len(valid); i++ {
		if !isGap[i] {
			cleanBuf.WriteByte(valid[i])
			spaceBuf.WriteByte(valid[i])
			spacedToClean = append(spacedToClean, cleanIdx)
			cleanIdx++
		} else if i == 0 || !isGap[i-1] {
			spaceBuf.WriteByte(' ')
			spacedToClean = append(spacedToClean, -1)
		}
	}
	return cleanBuf.String(), spaceBuf.String(), spacedToClean
}

// stripANSIEscapes removes ANSI CSI/OSC/ESC sequences, C1 CSI/OSC, and U+FFFD
// corrupted C1 CSI/SGR sequences (from raw 0x9B bytes decoded as UTF-8) so
// terminal styling cannot break regex anchors or reach browser UI text.
func stripANSIEscapes(message string) string {
	cleaned, _, _ := splitANSIGaps(message)
	return cleaned
}

func stripANSIEscapesToSpace(message string) string {
	_, spaced, _ := splitANSIGaps(message)
	return spaced
}

func markRedactedBytes(text string) []bool {
	mask := make([]bool, len(text))
	for _, rule := range scrubMaskRules {
		if rule.keepGroup == 0 {
			for _, m := range rule.re.FindAllStringIndex(text, -1) {
				for i := m[0]; i < m[1]; i++ {
					mask[i] = true
				}
			}
			continue
		}
		endSlot := rule.keepGroup*2 + 1
		for _, m := range rule.re.FindAllStringSubmatchIndex(text, -1) {
			start := m[0]
			if endSlot < len(m) && m[endSlot] >= start {
				start = m[endSlot]
			}
			for i := start; i < m[1]; i++ {
				mask[i] = true
			}
		}
	}
	return mask
}

func scrubNormalizedComputerMessage(cleaned string) string {
	scrubbed := computerMessageURLQueryPattern.ReplaceAllString(cleaned, "${1}?[REDACTED]")
	scrubbed = computerMessageURLUserinfoPattern.ReplaceAllString(scrubbed, "${1}[REDACTED]@")
	scrubbed = computerMessageBearerPattern.ReplaceAllString(scrubbed, "${1} [REDACTED]")
	scrubbed = computerMessageSecretAssignPattern.ReplaceAllString(scrubbed, "${1}${2}[REDACTED]")
	scrubbed = computerMessageTokenPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	scrubbed = computerMessageStackTracePattern.ReplaceAllString(scrubbed, "[REDACTED]")
	scrubbed = computerMessageDialSocketPattern.ReplaceAllString(scrubbed, "[REDACTED SOCKET]")
	scrubbed = computerMessageWinPipePattern.ReplaceAllString(scrubbed, "[REDACTED PIPE]")
	scrubbed = computerMessageSockPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED SOCKET]")
	scrubbed = computerMessageFileURLPattern.ReplaceAllString(scrubbed, "[REDACTED PATH]")
	scrubbed = computerMessageUNCPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageWinPathSingleQuoted.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageWinPathDoubleQuoted.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageWinPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageUnixPathSingleQuote.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageUnixPathDoubleQuote.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageUnixPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageHomeRelSingleQuoted.ReplaceAllString(scrubbed, "'[REDACTED PATH]'")
	scrubbed = computerMessageHomeRelDoubleQuoted.ReplaceAllString(scrubbed, `"[REDACTED PATH]"`)
	scrubbed = computerMessageHomeRelPathPattern.ReplaceAllString(scrubbed, "${1}[REDACTED PATH]")
	scrubbed = computerMessageSyscallTailPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	scrubbed = computerMessageErrnoTokenPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	return strings.Join(strings.Fields(scrubbed), " ")
}

// scrubComputerMessage removes ANSI escapes, corrupted C1 sequences, secrets,
// URL query strings and userinfo, stack frames, sockets, named pipes,
// syscall/errno tails, file:// URLs, UNC paths, Windows drive paths, and Unix
// host/temp paths while preserving benign system binary paths such as /bin/ps.
// When ANSI/U+FFFD sequences are present, both concatenated and space-separated
// passes are checked by exact byte coverage; if neither pass covers all
// redacted non-space bytes found by the other, it fails closed to "[REDACTED]".
func scrubComputerMessage(message string) string {
	cleaned, spaced, spacedToClean := splitANSIGaps(message)
	scrubbedCleaned := scrubNormalizedComputerMessage(cleaned)
	if spaced == cleaned {
		return scrubbedCleaned
	}
	scrubbedSpaced := scrubNormalizedComputerMessage(spaced)
	cleanMask := markRedactedBytes(cleaned)
	rawSpacedMask := markRedactedBytes(spaced)
	spacedMask := make([]bool, len(cleaned))
	for sIdx, redacted := range rawSpacedMask {
		if !redacted {
			continue
		}
		if cIdx := spacedToClean[sIdx]; cIdx >= 0 {
			spacedMask[cIdx] = true
		}
	}
	cleanCoversAll := true
	spacedCoversAll := true
	for i, r := range cleaned {
		if unicode.IsSpace(r) {
			continue
		}
		end := i + utf8.RuneLen(r)
		for b := i; b < end; b++ {
			if spacedMask[b] && !cleanMask[b] {
				cleanCoversAll = false
			}
			if cleanMask[b] && !spacedMask[b] {
				spacedCoversAll = false
			}
		}
	}
	if cleanCoversAll {
		return scrubbedCleaned
	}
	if spacedCoversAll {
		return scrubbedSpaced
	}
	return "[REDACTED]"
}

func matchesRawSocketOrSyscall(cleaned string) bool {
	return computerMessageDialSocketPattern.MatchString(cleaned) ||
		computerMessageSockPathPattern.MatchString(cleaned) ||
		computerMessageWinPipePattern.MatchString(cleaned) ||
		computerMessageSyscallTailPattern.MatchString(cleaned) ||
		computerMessageErrnoTokenPattern.MatchString(cleaned)
}

func hasRawSocketOrSyscallDetail(message string) bool {
	cleaned := stripANSIEscapes(message)
	if matchesRawSocketOrSyscall(cleaned) {
		return true
	}
	spaced := stripANSIEscapesToSpace(message)
	return spaced != cleaned && matchesRawSocketOrSyscall(spaced)
}

func isUnsafeLocalDiagnosticCandidate(candidate string) bool {
	return matchesRawSocketOrSyscall(candidate) ||
		computerMessageStackTracePattern.MatchString(candidate) ||
		voiceErrorUnsafePathOrStackPattern.MatchString(candidate) ||
		computerMessageURLUserinfoPattern.MatchString(candidate) ||
		computerMessageBearerPattern.MatchString(candidate) ||
		computerMessageTokenPattern.MatchString(candidate)
}

// sanitizeLocalDiagnosticDetail strips ANSI/corrupted-C1 escapes and rejects
// host paths (including bare Unix system roots), Unix sockets, Windows named
// pipes, URL credentials, bearer/secret tokens, raw syscall/errno tails, and
// stack traces from local ASR/TTS/model/refusal diagnostic details while
// preserving clean human-readable messages.
func sanitizeLocalDiagnosticDetail(message string) string {
	cleaned := strings.TrimSpace(stripANSIEscapes(message))
	if cleaned == "" || isUnsafeLocalDiagnosticCandidate(cleaned) {
		return ""
	}
	spaced := strings.TrimSpace(stripANSIEscapesToSpace(message))
	if spaced != cleaned && isUnsafeLocalDiagnosticCandidate(spaced) {
		return ""
	}
	scrubbed := scrubNormalizedComputerMessage(cleaned)
	if scrubbed == "" || redactedOnlyMessagePattern.MatchString(scrubbed) {
		return ""
	}
	return scrubbed
}

func sanitizeOptionalLocalDiagnosticDetail(raw *string, maxRunes int) *string {
	if raw == nil {
		return nil
	}
	sanitized := clipLocalModelString(sanitizeLocalDiagnosticDetail(*raw), maxRunes)
	if sanitized == "" {
		return nil
	}
	return &sanitized
}

// sanitizeVoiceModelErrorMessage strips host paths, Unix sockets, Windows named
// pipes, ANSI escapes, URL credentials, raw syscall/errno tails, and stack
// frames from ASR/TTS model errors while preserving benign human-readable text.
func sanitizeVoiceModelErrorMessage(message string) string {
	return sanitizeLocalDiagnosticDetail(message)
}

// safeComputerMessage strips ANSI escapes, scrubs secrets/paths, rejects raw
// socket/errno transport diagnostics and stack traces, and drops overlong or
// placeholder-only text.
func safeComputerMessage(message string) string {
	cleanedInput := stripANSIEscapes(message)
	spacedInput := stripANSIEscapesToSpace(message)
	if matchesRawSocketOrSyscall(cleanedInput) ||
		computerMessageStackTracePattern.MatchString(cleanedInput) ||
		(spacedInput != cleanedInput && (matchesRawSocketOrSyscall(spacedInput) || computerMessageStackTracePattern.MatchString(spacedInput))) {
		return ""
	}
	cleaned := scrubComputerMessage(message)
	if cleaned == "" || len(cleaned) > maxComputerMessageLength || redactedOnlyMessagePattern.MatchString(cleaned) {
		return ""
	}
	return cleaned
}
