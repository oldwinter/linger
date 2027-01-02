package app

import (
	"regexp"
	"strings"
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

// stripANSIEscapes removes ANSI CSI/OSC/ESC sequences, C1 CSI/OSC, and U+FFFD
// corrupted C1 CSI/SGR sequences (from raw 0x9B bytes decoded as UTF-8) so
// terminal styling cannot break regex anchors or reach browser UI text.
func stripANSIEscapes(message string) string {
	valid := strings.ToValidUTF8(message, "\ufffd")
	cleaned := ansiEscapePattern.ReplaceAllString(valid, "")
	cleaned = corruptedC1ResetPattern.ReplaceAllString(cleaned, "$1")
	return strings.ReplaceAll(cleaned, "\ufffd", "")
}

func stripANSIEscapesToSpace(message string) string {
	valid := strings.ToValidUTF8(message, "\ufffd")
	spaced := ansiEscapePattern.ReplaceAllString(valid, " ")
	spaced = corruptedC1ResetPattern.ReplaceAllString(spaced, " $1")
	return strings.ReplaceAll(spaced, "\ufffd", " ")
}

func scrubNormalizedComputerMessage(cleaned string) string {
	scrubbed := computerMessageURLQueryPattern.ReplaceAllString(cleaned, "${1}?[REDACTED]")
	scrubbed = computerMessageURLUserinfoPattern.ReplaceAllString(scrubbed, "${1}[REDACTED]@")
	scrubbed = computerMessageBearerPattern.ReplaceAllString(scrubbed, "${1} [REDACTED]")
	scrubbed = computerMessageSecretAssignPattern.ReplaceAllString(scrubbed, "${1}${2}[REDACTED]")
	scrubbed = computerMessageTokenPattern.ReplaceAllString(scrubbed, "[REDACTED]")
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
// URL query strings and userinfo, sockets, named pipes, syscall/errno tails,
// file:// URLs, UNC paths, Windows drive paths, and Unix host/temp paths while
// preserving benign system binary paths such as /bin/ps.
func scrubComputerMessage(message string) string {
	cleaned := stripANSIEscapes(message)
	scrubbed := scrubNormalizedComputerMessage(cleaned)
	spaced := stripANSIEscapesToSpace(message)
	if spaced != cleaned && scrubbed == strings.Join(strings.Fields(cleaned), " ") {
		if spacedScrubbed := scrubNormalizedComputerMessage(spaced); spacedScrubbed != strings.Join(strings.Fields(spaced), " ") {
			return spacedScrubbed
		}
	}
	return scrubbed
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
