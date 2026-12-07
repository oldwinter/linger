package lifealchemy

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/studio"
)

const (
	tokenRedacted = "[redacted]"
	tokenPath     = "[path]"
	tokenEmail    = "[email]"
	tokenPhone    = "[phone]"
	tokenIP       = "[ip]"
	tokenLink     = "[link]"
	tokenDomain   = "[domain]"
	tokenHandle   = "@[name]"
	tokenCode     = "[code]"
	tokenTitle    = "[title]"
	tokenAmount   = "[amount]"
	tokenRef      = "[ref]"
	tokenID       = "[id]"
)

var (
	// Permanent secret, credential, path, and direct-identifier patterns.
	// Matches are stripped BEFORE persistence and are NEVER restored even when
	// callers request redact=false.
	fileURLPattern      = regexp.MustCompile(`(?i)\bfile://[^\s,;'"()\[\]]+`)
	extraUnixPathRegexp = regexp.MustCompile(`(?m)(^|[\s("'\[=:])(?:/(?:usr|srv|mnt|Volumes|root|proc|sys|dev|run|bin|sbin)(?:/[^\s,;'"()\[\]]+)+|\.{1,2}/[^\s,;'"()\[\]]+)`)
	uncPathPattern      = regexp.MustCompile(`\\\\[A-Za-z0-9._-]+\\[^\s,;'"()\[\]]+`)
	extendedSecretRegex = regexp.MustCompile(`(?i)\b(?:sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{8,}|(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|hf_[A-Za-z0-9]{12,}|npm_[A-Za-z0-9]{12,}|pypi-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{12,}|SG\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|sq0[a-z]{3}-[A-Za-z0-9_-]{12,}|EAAG[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9_-]{16,}|[0-9]{8,10}:AA[A-Za-z0-9_-]{24,})`)
	authHeaderRegexp    = regexp.MustCompile(`(?i)\b(authorization|cookie|set-cookie|x-api-key|client[_-]?secret|private[_-]?key|refresh[_-]?token|session[_-]?token|db[_-]?password|dsn)\s*[:=]\s*[^\s,;'"()\[\]]+(?:\s+[A-Za-z0-9._~+/=-]{8,})?`)
	longHexSecretRegexp = regexp.MustCompile(`\b[0-9a-fA-F]{32,}\b`)
	emailPattern        = regexp.MustCompile(`(?i)\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b`)
	ipv4Pattern         = regexp.MustCompile(`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d{1,5})?\b`)
	ipv6Pattern         = regexp.MustCompile(`(?i)\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b`)
	phonePattern        = regexp.MustCompile(`(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]?\d{4}|\b1[3-9]\d[\s.-]?\d{4}[\s.-]?\d{4}\b|\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b)`)

	// Editorial masking patterns applied only when redact=true (default) so
	// ticket stubs and slow flashbacks can be shared cleanly on screenshots.
	httpURLPattern     = regexp.MustCompile(`(?i)\bhttps?://[^\s,;'"()\[\]<>]+`)
	bareDomainPattern  = regexp.MustCompile(`(?i)\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:internal|local|corp|lan|home|com|org|net|io|dev|app|ai|co|cn|jp|uk|de|fr|edu|gov)\b(?:/[^\s,;'"()\[\]<>]*)?`)
	mentionPattern     = regexp.MustCompile(`(^|[\s(\[，。、；：])@[A-Za-z0-9_.\-\p{Han}]{1,40}`)
	backtickSpanRegexp = regexp.MustCompile("`[^`]{1,120}`")
	quotedTextRegexp   = regexp.MustCompile(`(?:"[^"\n]{2,80}"|“[^”\n]{2,80}”|「[^」\n]{2,80}」|《[^》\n]{2,80}》)`)
	currencyPattern    = regexp.MustCompile(`(?i)(?:[$¥€£]\s*\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?\s*(?:usd|cny|rmb|eur|gbp|jpy)\b)`)
	issueRefPattern    = regexp.MustCompile(`(?i)(?:\b(?:PR|MR|ISSUE|TICKET)\s*#?\d+\b|\b[A-Z]{2,8}-\d{1,6}\b|#\d{2,6}\b)`)
	longDigitsPattern  = regexp.MustCompile(`\b\d{5,}\b`)
	placeholderMarker  = regexp.MustCompile(`\[(?:redacted|path|email|phone|ip)\]`)
)

// ScrubPermanent strips all credentials, tokens, PEM blocks, JWTs, URLs with
// credentials, filesystem paths, emails, phone numbers, IP addresses, and
// Bidi/control characters. As a fail-closed backstop it re-scans the cleaned
// text with agentpackage.ScanContent and replaces the whole string with
// "[redacted]" if any secret pattern still fires.
//
// Scrubbed secrets and paths are never stored and can never be restored.
func ScrubPermanent(raw string, maxRunes int) (string, int) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", 0
	}

	// Pass 1: apply studio.SanitizeText over a generous ceiling before truncating
	// so late tokens inside an excerpt are still replaced cleanly.
	preLimit := maxRunes
	if preLimit > 0 && preLimit < 2048 {
		preLimit = 2048
	}
	baseCount := countMarkers(trimmed)
	cleaned := studio.SanitizeText(trimmed, preLimit)
	count := max(0, countMarkers(cleaned)-baseCount)

	cleaned, n := replaceCount(fileURLPattern, cleaned, tokenPath)
	count += n
	cleaned, n = replaceCount(uncPathPattern, cleaned, tokenPath)
	count += n
	cleaned, n = replaceCountWithGroup(extraUnixPathRegexp, cleaned, "${1}"+tokenPath)
	count += n
	cleaned, n = replaceCount(extendedSecretRegex, cleaned, tokenRedacted)
	count += n
	cleaned, n = replaceCountWithGroup(authHeaderRegexp, cleaned, "${1}="+tokenRedacted)
	count += n
	cleaned, n = replaceCount(longHexSecretRegexp, cleaned, tokenRedacted)
	count += n
	cleaned, n = replaceCount(emailPattern, cleaned, tokenEmail)
	count += n
	cleaned, n = replaceCount(ipv4Pattern, cleaned, tokenIP)
	count += n
	cleaned, n = replaceCount(ipv6Pattern, cleaned, tokenIP)
	count += n
	cleaned, n = replaceCount(phonePattern, cleaned, tokenPhone)
	count += n

	cleaned = collapseSpaces(cleaned)

	// Fail-closed backstop: if the repository's adversarial secret scanner still
	// flags anything in the scrubbed line, drop the line completely.
	if findings := agentpackage.ScanContent("life_alchemy.txt", cleaned); len(findings) > 0 {
		return tokenRedacted, count + len(findings)
	}

	cleaned = truncateRunes(cleaned, maxRunes)

	// Re-verify post-truncation in case slicing created an unexpected fragment.
	if findings := agentpackage.ScanContent("life_alchemy.txt", cleaned); len(findings) > 0 {
		return tokenRedacted, count + len(findings)
	}
	return cleaned, count
}

// RedactForShare applies strong editorial redaction suitable for public
// sharing and screenshots (default redact=true). It always runs ScrubPermanent
// first so secrets and paths can never pass through.
func RedactForShare(raw string, maxRunes int) (string, int) {
	cleaned, count := ScrubPermanent(raw, max(maxRunes, 1024))
	if cleaned == "" {
		return "", count
	}
	if cleaned == tokenRedacted {
		return tokenRedacted, count
	}

	var n int
	cleaned, n = replaceCount(httpURLPattern, cleaned, tokenLink)
	count += n
	cleaned, n = replaceCount(bareDomainPattern, cleaned, tokenDomain)
	count += n
	cleaned, n = replaceCountWithGroup(mentionPattern, cleaned, "${1}"+tokenHandle)
	count += n
	cleaned, n = replaceCount(backtickSpanRegexp, cleaned, tokenCode)
	count += n
	cleaned, n = replaceCount(quotedTextRegexp, cleaned, tokenTitle)
	count += n
	cleaned, n = replaceCount(currencyPattern, cleaned, tokenAmount)
	count += n
	cleaned, n = replaceCount(issueRefPattern, cleaned, tokenRef)
	count += n
	cleaned, n = replaceCount(longDigitsPattern, cleaned, tokenID)
	count += n

	cleaned = collapseSpaces(cleaned)
	if findings := agentpackage.ScanContent("life_alchemy_share.txt", cleaned); len(findings) > 0 {
		return tokenRedacted, count + len(findings)
	}
	return truncateRunes(cleaned, maxRunes), count
}

// ValidateAndScrubUserText validates explicit user-written annotations
// (flipped_note or flashback note_excerpt). It rejects obvious secrets with
// ErrSensitiveInput (HTTP 422) and permanently strips filesystem paths, emails,
// phone numbers, IP addresses, and control/Bidi characters before persistence.
func ValidateAndScrubUserText(raw string, maxRunes int) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, '\x00') {
		return "", ErrInvalidInput
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	for _, r := range trimmed {
		if r != '\n' && r != '\r' && r != '\t' && unicode.IsControl(r) {
			return "", ErrInvalidInput
		}
	}
	if utf8.RuneCountInString(trimmed) > maxRunes {
		return "", ErrInvalidInput
	}
	if findings := agentpackage.ScanContent("user_note.txt", trimmed); len(findings) > 0 {
		return "", ErrSensitiveInput
	}
	if extendedSecretRegex.MatchString(trimmed) || authHeaderRegexp.MatchString(trimmed) {
		return "", ErrSensitiveInput
	}
	scrubbed, _ := ScrubPermanent(trimmed, maxRunes)
	return scrubbed, nil
}

func countMarkers(s string) int {
	return len(placeholderMarker.FindAllStringIndex(s, -1))
}

func replaceCount(re *regexp.Regexp, src, repl string) (string, int) {
	matches := re.FindAllStringIndex(src, -1)
	if len(matches) == 0 {
		return src, 0
	}
	return re.ReplaceAllString(src, repl), len(matches)
}

func replaceCountWithGroup(re *regexp.Regexp, src, repl string) (string, int) {
	matches := re.FindAllStringIndex(src, -1)
	if len(matches) == 0 {
		return src, 0
	}
	return re.ReplaceAllString(src, repl), len(matches)
}

func collapseSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	if maxRunes == 1 {
		return string(runes[:1])
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
}

func firstProseLine(raw string) string {
	cleaned := strings.ReplaceAll(raw, "\r\n", "\n")
	// Skip optional YAML frontmatter on daily/weekly reports.
	if strings.HasPrefix(cleaned, "---\n") {
		if end := strings.Index(cleaned[4:], "\n---\n"); end >= 0 {
			cleaned = cleaned[4+end+5:]
		}
	}
	for _, line := range strings.Split(cleaned, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || line == "---" || strings.HasPrefix(line, "```") {
			continue
		}
		line = strings.TrimLeft(line, "-*+•> ")
		line = strings.TrimSpace(line)
		if line != "" {
			return line
		}
	}
	return strings.TrimSpace(cleaned)
}
