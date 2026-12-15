package agentruntimestate

import (
	"bytes"
	"encoding/base64"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	redactedHostPathPlaceholder = "[redacted-path]"
	redactedRunSecretValue      = "[REDACTED]"
)

type hostPathReplacementRule struct {
	pattern     *regexp.Regexp
	replacement string
}

const (
	// hostPathToken matches a single non-whitespace, non-separator path token.
	hostPathToken = `[^\s"'` + "`" + `<>|;,)\]}\\/]+`
	// hostPathSpaceWord matches a continuation word inside a space-bearing
	// directory name (e.g. "My Projects") without bridging across another
	// tilde, drive-letter, or URL-scheme path root.
	hostPathSpaceWord = `[^\s"'` + "`" + `<>|;,)\]}\\/~:]+`
	// hostPathLeadingBoundary preserves a preceding separator so boundary-scoped
	// rules (tilde and Windows UNC paths) do not corrupt unrelated URLs or words.
	hostPathLeadingBoundary = `(^|[\s"'` + "`" + `<>|;,(\[{=:])`
)

var (
	hostPathRules = []hostPathReplacementRule{
		{
			pattern:     regexp.MustCompile(`(?i)\bfile://(?:/+)?(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}/)*` + hostPathToken + `/?`),
			replacement: redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)` + hostPathLeadingBoundary + `\\\\[?.]\\+(?:UNC\\+[A-Za-z0-9._-]+|[A-Za-z]:)[/\\]+(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}[/\\]+)*` + hostPathToken + `[/\\]*`),
			replacement: `${1}` + redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)[A-Za-z]:[/\\]+Users[/\\]+(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}[/\\]+)*` + hostPathToken + `[/\\]*`),
			replacement: redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)/Users/[^/\s"'` + "`" + `<>|;,)\]}]+/Library/Application Support(?:/(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}/)*` + hostPathToken + `)?`),
			replacement: redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)/Library/Application Support/LingerX(?:/(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}/)*` + hostPathToken + `)?`),
			replacement: redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)` + hostPathLeadingBoundary + `(?:~/|~[A-Za-z_][A-Za-z0-9._-]*/)Library/Application Support(?:/(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}/)*` + hostPathToken + `)?`),
			replacement: `${1}` + redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)(?:/Users|/home|/private|/var/folders)/(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}/)*` + hostPathToken + `/?`),
			replacement: redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)` + hostPathLeadingBoundary + `(?:~/|~[A-Za-z_][A-Za-z0-9._-]*/)(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}/)*` + hostPathToken + `/?`),
			replacement: `${1}` + redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(hostPathLeadingBoundary + `\\{2,4}[A-Za-z0-9._-]+\\+(?:` + hostPathToken + `(?:[ ]` + hostPathSpaceWord + `){0,12}[/\\]+)*` + hostPathToken + `[/\\]*`),
			replacement: `${1}` + redactedHostPathPlaceholder,
		},
		{
			pattern:     regexp.MustCompile(`(?i)(?:%2f(?:Users|home|private|var%2ffolders)%2f|[A-Za-z](?:%3a|:)(?:%5c|%2f)+Users(?:%5c|%2f)+)(?:[A-Za-z0-9._~+-]|%[0-9a-f]{2})+`),
			replacement: redactedHostPathPlaceholder,
		},
	}

	routineRunSecretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?is)-----begin [a-z0-9 -]*private key(?: block)?-----[\s\S]*?(?:-----end [a-z0-9 -]*private key(?: block)?-----|$)`),
		regexp.MustCompile(`(?im)(?:[A-Za-z0-9+/=_-]{16,}[ \t]*\r?\n)*(?:^[ \t]*[A-Za-z0-9+/=_-]{4,}[ \t]*\r?\n)*[ \t]*-----end [a-z0-9 -]*private key(?: block)?-----`),
		regexp.MustCompile(`(?i)/hooks/v1/[^\s"'<>)}\]]+`),
		regexp.MustCompile(`(?i)\bwhsec_[A-Za-z0-9+/=_-]{6,}`),
		regexp.MustCompile(`(?i)\bwh_[0-9a-f]{16,32}\b`),
		regexp.MustCompile(`(?i)\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}`),
		regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b`),
		regexp.MustCompile(`(?i)\bakia[a-z0-9_-]{8,}`),
		regexp.MustCompile(`\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b`),
		regexp.MustCompile(`(?i)\b(?:github_pat_[a-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,})`),
		regexp.MustCompile(`(?i)\bxox[abprsec]-[a-z0-9-]{10,}\b`),
		regexp.MustCompile(`(?i)\bxapp-[0-9]+-[a-z0-9-]{10,}\b`),
		regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{20,}\b`),
		regexp.MustCompile(`(?i)\bsk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}`),
		regexp.MustCompile(`(?i)\b(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}`),
		regexp.MustCompile(`\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\b`),
	}

	routineRunBasicAuthPattern = regexp.MustCompile(`(?i)\bbasic[ \t]+([A-Za-z0-9+/]{6,}={0,2})`)
)

// SensitiveSecretPatterns returns a defensive copy of the compiled secret
// redaction patterns shared between routine run logs and Agent-visible text.
func SensitiveSecretPatterns() []*regexp.Regexp {
	out := make([]*regexp.Regexp, len(routineRunSecretPatterns))
	copy(out, routineRunSecretPatterns)
	return out
}

// StripHostPaths redacts local host filesystem paths (case-insensitive macOS,
// Linux, and Windows user/private paths, space-containing directory segments,
// home-relative ~/... paths, Windows UNC \\server\share paths, and file://
// URLs) before returning text to Agents or persisting run summaries.
func StripHostPaths(value string) string {
	out := value
	for _, rule := range hostPathRules {
		out = rule.pattern.ReplaceAllString(out, rule.replacement)
	}
	return out
}

// RedactRoutineRunText strips invalid UTF-8/NUL bytes, local host filesystem
// paths, credentials, API keys, Bearer/Basic tokens, TeamHub tokens, and full
// or truncated PEM private key blocks from routine run summaries, error
// messages, and fire details.
func RedactRoutineRunText(raw string) string {
	if raw == "" {
		return ""
	}
	cleaned := strings.ToValidUTF8(raw, "")
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	cleaned = StripHostPaths(cleaned)
	for _, pat := range routineRunSecretPatterns {
		cleaned = pat.ReplaceAllString(cleaned, redactedRunSecretValue)
	}
	cleaned = routineRunBasicAuthPattern.ReplaceAllStringFunc(cleaned, func(match string) string {
		parts := routineRunBasicAuthPattern.FindStringSubmatch(match)
		if len(parts) < 2 {
			return match
		}
		if isEncodedBasicCredential(parts[1]) {
			return redactedRunSecretValue
		}
		return match
	})
	return cleaned
}

func isEncodedBasicCredential(token string) bool {
	var decoded []byte
	var err error
	if strings.Contains(token, "=") || len(token)%4 == 0 {
		decoded, err = base64.StdEncoding.DecodeString(token)
	} else {
		decoded, err = base64.RawStdEncoding.DecodeString(token)
	}
	if err != nil || len(decoded) < 3 {
		return false
	}
	if !utf8.Valid(decoded) || !bytes.Contains(decoded, []byte(":")) {
		return false
	}
	for _, r := range string(decoded) {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}
