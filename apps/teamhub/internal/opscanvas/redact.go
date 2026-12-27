package opscanvas

import (
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	redactedPlaceholder     = "[REDACTED]"
	redactedPathTag         = "[REDACTED PATH]"
	redactedPrivateKeyTag   = "[REDACTED PRIVATE KEY]"
	redactedKeyLabel        = "[REDACTED API KEY]"
	redactedGitHubTag       = "[REDACTED GITHUB TOKEN]"
	redactedGitLabTag       = "[REDACTED GITLAB TOKEN]"
	redactedSlackTag        = "[REDACTED SLACK TOKEN]"
	redactedSlackWebhookTag = "[REDACTED SLACK WEBHOOK]"
	redactedStripeTag       = "[REDACTED STRIPE KEY]"
	redactedAWSTag          = "[REDACTED AWS KEY]"
	redactedGoogleLabel     = "[REDACTED GOOGLE API KEY]"
	redactedGoogleOAuthTag  = "[REDACTED GOOGLE OAUTH TOKEN]"
	redactedJWTTag          = "[REDACTED JWT]"
	redactedTOTPURITag      = "[REDACTED TOTP URI]"
)

var (
	slackWebhookURLPattern = regexp.MustCompile(`https?://hooks\.slack(?:-gov)?\.com/services/[A-Za-z0-9/_-]+`)
	// Export-only local path scrubbing patterns strip macOS/Linux/Windows
	// absolute paths (including quoted paths with spaces and @/#/& prefixes),
	// home directory paths, and UNC shares.
	exportDoubleQuotedPathPattern = regexp.MustCompile(`"(?:[A-Za-z]:[\\/][^"\r\n]+|\\\\[A-Za-z0-9._-]+\\[^"\r\n]+|~[A-Za-z0-9._-]*/[^"\r\n]+|/(?:Users|home|tmp|var|etc|opt|root|private|Volumes|mnt|srv|proc|sys|usr|Library|Applications|workspace|workspaces|data|app|Documents|Desktop)(?:/[^"\r\n]*)?)"`)
	exportSingleQuotedPathPattern = regexp.MustCompile(`'(?:[A-Za-z]:[\\/][^'\r\n]+|\\\\[A-Za-z0-9._-]+\\[^'\r\n]+|~[A-Za-z0-9._-]*/[^'\r\n]+|/(?:Users|home|tmp|var|etc|opt|root|private|Volumes|mnt|srv|proc|sys|usr|Library|Applications|workspace|workspaces|data|app|Documents|Desktop)(?:/[^'\r\n]*)?)'`)
	exportWindowsPathPattern      = regexp.MustCompile(`(?:[A-Za-z]:[\\/][^\s"'<>)\],;]+|\\\\[A-Za-z0-9._-]+\\[^\s"'<>)\],;]+)`)
	exportHomePathPattern         = regexp.MustCompile(`(^|[\s"'(\[:=,;@&#?+])(~[A-Za-z0-9._-]*/[^\s"'<>)\],;]+)`)
	exportUnixPathPattern         = regexp.MustCompile(`(^|[\s"'(\[:=,;@&#?+])(/(?:Users|home|tmp|var|etc|opt|root|private|Volumes|mnt|srv|proc|sys|usr|Library|Applications|workspace|workspaces|data|app|Documents|Desktop)(?:/[^\s"'<>)\],;]*)*|/[A-Za-z0-9._~-]+/[A-Za-z0-9._~/@+-]+(?:/[A-Za-z0-9._~/@+-]*)*)`)
)

type redactSpan struct {
	start, end int
	label      string
}

// RedactText strips secrets, API keys, GitHub/GitLab/Slack tokens, Slack
// incoming webhooks, Google OAuth access tokens, AWS SigV4 signatures,
// Bearer/Basic credentials, JWTs, Cookie/Set-Cookie/Authorization headers,
// PEM private key blocks (complete or truncated), credentialed URLs, otpauth
// URIs, and loopback capability prefixes.
func RedactText(input string) string {
	if input == "" {
		return ""
	}
	input = slackWebhookURLPattern.ReplaceAllString(input, redactedSlackWebhookTag)
	var spans []redactSpan
	for i := 0; i < len(input); {
		if input[i] == '-' {
			if n := privateKeyEnd(input[i:]); n > 0 {
				spans = append(spans, redactSpan{start: i, end: i + n, label: redactedPrivateKeyTag})
				i += n
				continue
			}
		}
		if input[i] == '-' || input[i] == '+' {
			i++
			continue
		}
		if !isRedactWordByte(input[i]) {
			if input[i] == '%' && i+2 < len(input) && isHexByte(input[i+1]) && isHexByte(input[i+2]) {
				i += 3
				continue
			}
			if strings.HasPrefix(input[i:], "/p/") {
				if hexStart, hexEnd, ok := matchCapabilityPrefixHex(input, i+3); ok {
					spans = append(spans, redactSpan{start: hexStart, end: hexEnd, label: redactedPlaceholder})
					i = hexEnd
					continue
				}
			}
			i++
			continue
		}
		start := i
		for i < len(input) && isRedactWordByte(input[i]) {
			i++
		}
		atom := input[start:i]
		if label := secretTokenLabel(atom); label != "" {
			trimmedLen := len(strings.TrimRight(atom, "."))
			spans = append(spans, redactSpan{start: start, end: start + trimmedLen, label: label})
		}
		if strings.EqualFold(atom, "Bearer") || strings.EqualFold(atom, "Basic") {
			at := skipHorizontalSpace(input, i)
			if at > i && at < len(input) {
				end := valueEnd(input, at)
				if slashes, _, ok := quotePrefix(input, at); ok {
					openEnd := at + slashes + 1
					if openEnd < len(input) && !strings.ContainsRune(" \t\r\n,;<>)}]", rune(input[openEnd])) {
						valStart, valEnd, closed := quotedValue(input, at)
						if !closed || strings.ContainsAny(input[valStart:valEnd], "\r\n") {
							valEnd = valueEnd(input, valStart)
						}
						at, end = valStart, valEnd
					}
				}
				if end > at && !strings.HasPrefix(input[at:], "[REDACTED") {
					spans = append(spans, redactSpan{start: at, end: end, label: redactedPlaceholder})
				}
			}
		}
		if isCredentialFieldName(atom) {
			at := skipHorizontalSpace(input, i)
			if slashes, q, ok := quotePrefix(input, at); ok {
				if slashes > 0 {
					at += slashes + 1
				} else if start > 0 && input[start-1] == q {
					at++
				}
			}
			at = skipBracketSuffixes(input, skipHorizontalSpace(input, at))
			if at < len(input) && (input[at] == ':' || input[at] == '=') {
				at = skipHorizontalSpace(input, at+1)
				end := valueEnd(input, at)
				if _, _, ok := quotePrefix(input, at); ok {
					at, end, _ = quotedValue(input, at)
				} else if isLineSpanningHeader(atom) {
					var enclosing byte
					if start > 0 && (input[start-1] == '\'' || input[start-1] == '"') {
						enclosing = input[start-1]
					}
					end = at
					for end < len(input) && input[end] != '\n' && input[end] != '\r' && (enclosing == 0 || input[end] != enclosing) {
						end++
					}
				}
				if end > at && !strings.HasPrefix(input[at:], "[REDACTED") {
					spans = append(spans, redactSpan{start: at, end: end, label: redactedPlaceholder})
				}
			}
		}
		if strings.HasPrefix(input[i:], "://") {
			at := i + 3
			end := at
			for end < len(input) && !strings.ContainsRune("/\r\n\t ?#\"'<>}", rune(input[end])) {
				end++
			}
			if separator := strings.LastIndexByte(input[at:end], '@'); separator > 0 {
				spans = append(spans, redactSpan{start: at, end: at + separator, label: redactedPlaceholder})
			}
			if strings.EqualFold(atom, "otpauth") {
				uriEnd := end
				for uriEnd < len(input) && !strings.ContainsRune(" \t\r\n\"'<>)}", rune(input[uriEnd])) {
					uriEnd++
				}
				if uriEnd > at {
					spans = append(spans, redactSpan{start: start, end: uriEnd, label: redactedTOTPURITag})
					i = uriEnd
					continue
				}
			}
		}
	}
	if len(spans) == 0 {
		return input
	}
	sort.Slice(spans, func(i, j int) bool {
		if spans[i].start == spans[j].start {
			return spans[i].end > spans[j].end
		}
		return spans[i].start < spans[j].start
	})
	var out strings.Builder
	previous := 0
	for i := 0; i < len(spans); i++ {
		span := spans[i]
		for i+1 < len(spans) && spans[i+1].start < span.end {
			i++
			if spans[i].end > span.end {
				span.end = spans[i].end
			}
		}
		out.WriteString(input[previous:span.start])
		out.WriteString(span.label)
		previous = span.end
	}
	out.WriteString(input[previous:])
	return out.String()
}

// SanitizeSingleLine redacts credentials, strips control characters, collapses
// all whitespace to single spaces, and truncates safely to maxRunes.
func SanitizeSingleLine(input string, maxRunes int) string {
	redacted := RedactText(input)
	var b strings.Builder
	b.Grow(len(redacted))
	prevSpace := true
	for _, r := range redacted {
		if r == 0 || unicode.IsControl(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		if unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	cleaned := strings.TrimSpace(b.String())
	if maxRunes > 0 && utf8.RuneCountInString(cleaned) > maxRunes {
		return truncateRunes(cleaned, maxRunes)
	}
	return cleaned
}

// SanitizeMultiline redacts credentials, normalizes line endings, strips unsafe
// control characters while keeping newlines, and truncates safely to maxRunes.
func SanitizeMultiline(input string, maxRunes int) string {
	redacted := RedactText(strings.ReplaceAll(input, "\r\n", "\n"))
	var b strings.Builder
	b.Grow(len(redacted))
	for _, r := range redacted {
		if r == 0 || (unicode.IsControl(r) && r != '\n' && r != '\t') {
			continue
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimSpace(b.String())
	if maxRunes > 0 && utf8.RuneCountInString(cleaned) > maxRunes {
		return truncateRunes(cleaned, maxRunes)
	}
	return cleaned
}

// RedactExportText applies full secret redaction PLUS strict scrubbing of local
// filesystem absolute paths, home-directory paths, and Windows/UNC paths so
// exported .canvas files never disclose host directory layouts or usernames.
func RedactExportText(input string) string {
	if input == "" {
		return ""
	}
	out := RedactText(input)
	out = exportDoubleQuotedPathPattern.ReplaceAllString(out, `"`+redactedPathTag+`"`)
	out = exportSingleQuotedPathPattern.ReplaceAllString(out, `'`+redactedPathTag+`'`)
	out = exportWindowsPathPattern.ReplaceAllString(out, redactedPathTag)
	out = exportHomePathPattern.ReplaceAllString(out, "${1}"+redactedPathTag)
	out = exportUnixPathPattern.ReplaceAllString(out, "${1}"+redactedPathTag)
	return out
}

// SanitizeExportSingleLine applies export-grade secret and local-path redaction
// before normalizing whitespace and bounding rune count.
func SanitizeExportSingleLine(input string, maxRunes int) string {
	return SanitizeSingleLine(RedactExportText(input), maxRunes)
}

// SanitizeExportMultiline applies export-grade secret and local-path redaction
// while preserving line breaks for JSON Canvas text cards.
func SanitizeExportMultiline(input string, maxRunes int) string {
	return SanitizeMultiline(RedactExportText(input), maxRunes)
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	if maxRunes <= 3 {
		runes := []rune(s)
		return string(runes[:maxRunes])
	}
	runes := []rune(s)
	return strings.TrimSpace(string(runes[:maxRunes-3])) + "..."
}

func isLineSpanningHeader(atom string) bool {
	normalized := strings.ToLower(strings.ReplaceAll(atom, "_", "-"))
	switch normalized {
	case "authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "x-auth-token":
		return true
	default:
		return false
	}
}

func isCredentialFieldName(name string) bool {
	normalized := strings.ToLower(strings.NewReplacer("-", "_", ".", "_").Replace(name))
	switch normalized {
	case "auth", "authorization", "proxy_authorization", "cookie", "set_cookie",
		"password", "passwd", "secret", "token", "credentials", "credential",
		"database_url", "db_url", "redis_url", "private_key", "gateway_key",
		"magpie_key", "caller_key", "callerkey", "totp_secret", "totp_input",
		"totp_code", "vault_master_key", "master_key_base64", "x_api_key",
		"x_auth_token", "session_cookie", "session_token", "access_token",
		"refresh_token", "id_token", "api_key", "apikey", "client_secret",
		"x_amz_signature", "x_amz_credential", "x_amz_security_token":
		return true
	}
	prefixed := "_" + normalized
	for _, suffix := range []string{
		"_api_key", "_apikey", "_secret", "_secret_key", "_secret_access_key",
		"_access_key", "_token", "_pass", "_passwd", "_password", "_private_key",
		"_gateway_key", "_magpie_key", "_caller_key", "_callerkey", "_totp_secret",
		"_master_key", "_cookie",
	} {
		if strings.HasSuffix(prefixed, suffix) {
			return true
		}
	}
	return false
}

func privateKeyEnd(s string) int {
	const begin = "-----BEGIN "
	if len(s) < len(begin) || !strings.EqualFold(s[:len(begin)], begin) {
		return 0
	}
	kind, body, found := strings.Cut(s[len(begin):], "-----")
	if !found || strings.ContainsAny(kind, "\r\n") {
		return 0
	}
	kind = strings.ToUpper(kind)
	if !strings.HasSuffix(kind, "PRIVATE KEY") && !strings.HasSuffix(kind, "PRIVATE KEY BLOCK") {
		return 0
	}
	footer := "-----END " + kind + "-----"
	for len(body) >= len(footer) {
		at := strings.Index(body, "-----")
		if at < 0 {
			break
		}
		body = body[at:]
		if len(body) >= len(footer) && strings.EqualFold(body[:len(footer)], footer) {
			return len(s) - len(body) + len(footer)
		}
		body = body[1:]
	}
	return len(s)
}

func secretTokenLabel(token string) string {
	token = strings.TrimRight(token, ".")
	if (strings.HasPrefix(token, "sk-") || strings.HasPrefix(token, "pk-") || strings.HasPrefix(token, "rk-")) && len(token) >= 16 {
		return redactedKeyLabel
	}
	if (strings.HasPrefix(token, "AKIA") || strings.HasPrefix(token, "ASIA")) && len(token) == 20 {
		return redactedAWSTag
	}
	if strings.HasPrefix(token, "AIza") && len(token) == 39 {
		return redactedGoogleLabel
	}
	if strings.HasPrefix(token, "ya29.") && len(token) >= 16 {
		return redactedGoogleOAuthTag
	}
	if strings.HasPrefix(token, "github_pat_") && len(token) >= 20 {
		return redactedGitHubTag
	}
	for _, prefix := range []string{"ghp_", "gho_", "ghu_", "ghs_", "ghr_"} {
		if strings.HasPrefix(token, prefix) && len(token) >= 20 {
			return redactedGitHubTag
		}
	}
	if strings.HasPrefix(token, "glpat-") && len(token) >= 20 {
		return redactedGitLabTag
	}
	for _, prefix := range []string{"xoxb-", "xoxp-", "xoxo-", "xoxr-", "xoxa-", "xoxs-", "xoxe-", "xapp-"} {
		if strings.HasPrefix(token, prefix) && len(token) >= 15 {
			return redactedSlackTag
		}
	}
	if (strings.HasPrefix(token, "sk_live_") || strings.HasPrefix(token, "sk_test_") || strings.HasPrefix(token, "rk_live_") || strings.HasPrefix(token, "rk_test_") || strings.HasPrefix(token, "whsec_")) && len(token) >= 20 {
		return redactedStripeTag
	}
	if (strings.HasPrefix(token, "hf_") || strings.HasPrefix(token, "npm_") || strings.HasPrefix(token, "pat_")) && len(token) >= 20 {
		return redactedKeyLabel
	}
	if parts := strings.Split(token, "."); len(parts) == 3 && strings.HasPrefix(parts[0], "ey") && len(parts[0]) >= 10 && len(parts[1]) >= 8 && len(parts[2]) >= 8 {
		return redactedJWTTag
	}
	return ""
}

func quotePrefix(s string, at int) (slashes int, quote byte, ok bool) {
	i := at
	for i < len(s) && s[i] == '\\' {
		i++
	}
	if i < len(s) && (s[i] == '"' || s[i] == '\'') {
		return i - at, s[i], true
	}
	return 0, 0, false
}

func closingQuoteSlashes(openSlashes, seen int) bool {
	if seen < openSlashes {
		return false
	}
	if openSlashes == 0 {
		return seen%2 == 0
	}
	if openSlashes <= 31 {
		if openSlashes&(openSlashes+1) == 0 {
			return seen%(2*(openSlashes+1)) == openSlashes
		}
		return seen%(2*openSlashes) == openSlashes
	}
	return seen == openSlashes
}

func quotedValue(s string, at int) (int, int, bool) {
	openSlashes, quote, ok := quotePrefix(s, at)
	if !ok {
		return at, at, false
	}
	at += openSlashes + 1
	slashes := 0
	for end := at; end < len(s); end++ {
		if s[end] == '\\' {
			slashes++
			continue
		}
		if s[end] == quote && closingQuoteSlashes(openSlashes, slashes) {
			return at, end - openSlashes, true
		}
		slashes = 0
	}
	return at, len(s), false
}

func matchOpenBracket(s string, at int) int {
	if at < len(s) && s[at] == '[' {
		return 1
	}
	if at+2 < len(s) && s[at] == '%' && s[at+1] == '5' && (s[at+2] == 'B' || s[at+2] == 'b') {
		return 3
	}
	return 0
}

func matchCloseBracket(s string, at int) int {
	if at < len(s) && s[at] == ']' {
		return 1
	}
	if at+2 < len(s) && s[at] == '%' && s[at+1] == '5' && (s[at+2] == 'D' || s[at+2] == 'd') {
		return 3
	}
	return 0
}

func skipBracketSuffixes(s string, at int) int {
	if n := matchCloseBracket(s, at); n > 0 {
		at = skipHorizontalSpace(s, at+n)
	}
	for {
		openLen := matchOpenBracket(s, at)
		if openLen == 0 {
			break
		}
		next := at + openLen
		for next < len(s) && s[next] >= '0' && s[next] <= '9' {
			next++
		}
		closeLen := matchCloseBracket(s, next)
		if closeLen == 0 {
			break
		}
		at = skipHorizontalSpace(s, next+closeLen)
	}
	return at
}

func isHexByte(c byte) bool {
	return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func isCapabilityTokenContByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
}

func matchCapabilityPrefixHex(s string, start int) (int, int, bool) {
	end := start
	for end < len(s) && isHexByte(s[end]) {
		end++
	}
	if end-start < 16 {
		return 0, 0, false
	}
	if end < len(s) && isCapabilityTokenContByte(s[end]) {
		return 0, 0, false
	}
	return start, end, true
}

func isRedactWordByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.'
}

func skipHorizontalSpace(s string, at int) int {
	for at < len(s) && (s[at] == ' ' || s[at] == '\t') {
		at++
	}
	return at
}

func valueEnd(s string, at int) int {
	for at < len(s) && !strings.ContainsRune(" \t\r\n,;\"'<>)}]&", rune(s[at])) {
		at++
	}
	return at
}
