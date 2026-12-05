package agentpackage

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

type secretRule struct {
	name     string
	severity string
	pattern  *regexp.Regexp
}

var secretRules = []secretRule{
	{
		name:     "pem_private_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`(?i)-----BEGIN [A-Z0-9 _-]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|PuTTY-User-Key-File-[23]:`),
	},
	{
		name:     "url_credentials",
		severity: "critical",
		pattern:  regexp.MustCompile(`(?i)\b(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|ftps?|sftp|ssh|smtps?|imaps?|ldaps?)://[^/\s:@"'` + "`" + `]+:[^/\s@"'` + "`" + `]+@`),
	},
	{
		name:     "anthropic_api_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{12,}`),
	},
	{
		name:     "openai_api_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}`),
	},
	{
		name:     "stripe_secret_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b(?:sk_live_|rk_live_|whsec_)[A-Za-z0-9_]{12,}`),
	},
	{
		name:     "github_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}`),
	},
	{
		name:     "gitlab_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bglpat-[A-Za-z0-9_-]{16,}`),
	},
	{
		name:     "slack_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b(?:xox[bpeaors]|xapp)-[A-Za-z0-9-]{10,}`),
	},
	{
		name:     "slack_webhook_url",
		severity: "critical",
		pattern:  regexp.MustCompile(`(?i)https?://hooks\.slack\.com/services/[A-Za-z0-9/_-]{12,}`),
	},
	{
		name:     "discord_webhook_url",
		severity: "critical",
		pattern:  regexp.MustCompile(`(?i)https?://(?:canary\.|ptb\.)?discord(?:app)?\.com/api/webhooks/\d{16,}/[A-Za-z0-9_-]{20,}`),
	},
	{
		name:     "aws_access_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`),
	},
	{
		name:     "google_api_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{35}`),
	},
	{
		name:     "google_oauth_credential",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b(?:ya29\.[0-9A-Za-z._-]{20,}|1//[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,})`),
	},
	{
		name:     "telegram_bot_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b\d{8,10}:[A-Za-z0-9_-]{35}\b`),
	},
	{
		name:     "sendgrid_api_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b`),
	},
	{
		name:     "huggingface_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bhf_[A-Za-z0-9]{20,}\b`),
	},
	{
		name:     "npm_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bnpm_[A-Za-z0-9]{20,}\b`),
	},
	{
		name:     "pypi_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\bpypi-[A-Za-z0-9_-]{20,}\b`),
	},
	{
		name:     "linear_api_key",
		severity: "critical",
		pattern:  regexp.MustCompile(`\blin_api_[A-Za-z0-9]{20,}\b`),
	},
	{
		name:     "linger_credential",
		severity: "critical",
		pattern:  regexp.MustCompile(`\b(?:th_agent_|th_run_|th_sess_|th_svc_)[A-Za-z0-9._-]{16,}\b`),
	},
	{
		name:     "jwt_token",
		severity: "critical",
		pattern:  regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`),
	},
	{
		name:     "bearer_token",
		severity: "high",
		pattern:  regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*`),
	},
	{
		name:     "basic_auth_header",
		severity: "high",
		pattern:  regexp.MustCompile(`(?i)\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}`),
	},
	{
		name:     "env_secret_assignment",
		severity: "high",
		pattern:  regexp.MustCompile(`(?i)(?:^|[\s,{(\[;\x60|])["']?(?:[A-Z0-9_-]*?(?:api[_-]?key|api[_-]?token|api[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth[_-]?(?:token|secret)|bot[_-]?token|session[_-]?token|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|signing[_-]?secret|signing[_-]?key|encryption[_-]?key|master[_-]?key|private[_-]?key|secret[_-]?key|secret[_-]?access[_-]?key|password|passwd|pgpassword|bearer[_-]?token))["']?\s*[:=]\s*(?:"([^"\r\n]{8,})"|'([^'\r\n]{8,})'|(\$\{[A-Za-z_][A-Za-z0-9_]*\}|[^\s"'\x60,;)}\]]{8,}))`),
	},
}

var (
	urlExtractorPattern     = regexp.MustCompile(`(?i)(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|ftps?|sftp)://[^\s"'` + "`" + `<>)\]]+`)
	candidateTokenPattern   = regexp.MustCompile(`[A-Za-z0-9+/_-]{24,}=*`)
	base64CandidatePattern  = regexp.MustCompile(`[A-Za-z0-9+/_-]{20,}={0,2}`)
	percentEncodedPattern   = regexp.MustCompile(`[^\s"'` + "`" + `<>)\]]*%[0-9A-Fa-f]{2}[^\s"'` + "`" + `<>)\]]*`)
	inlineEscapePattern     = regexp.MustCompile(`\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|/)`)
	envVarTemplatePattern   = regexp.MustCompile(`^\$(?:[A-Z_][A-Z0-9_]{0,63}|\{(?:[A-Z_][A-Z0-9_]{0,63}|[a-z_][a-z0-9_]{0,63})\})$`)
	bracketTemplatePattern  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.\s-]{0,63}$`)
	multilineBase64Line     = regexp.MustCompile(`^[A-Za-z0-9+/_-]{16,}={0,2}$`)
	uuidPattern             = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	pureHexPattern          = regexp.MustCompile(`(?i)^[0-9a-f]+$`)
	secretQueryKeyFragments = []string{"api_key", "apikey", "token", "secret", "password", "passwd", "auth", "sig", "signature", "access_key", "private_key", "key"}
	exactBenignPlaceholders = map[string]bool{
		"unset": true,
		"none":  true,
		"null":  true,
		"false": true,
		"true":  true,
	}
	benignPlaceholderSubstrings = []string{
		"redacted", "placeholder", "example", "changeme", "your_", "your-",
		"replace_me", "replace-me", "dummy", "sample",
	}
)

// ScanFiles runs the multi-pattern and high-entropy secret scanner across every
// file in deterministic path order. Findings never contain matched secret values.
func ScanFiles(files map[string][]byte) []SecretFinding {
	paths := make([]string, 0, len(files))
	for name := range files {
		paths = append(paths, name)
	}
	slices.Sort(paths)

	findings := make([]SecretFinding, 0)
	for _, file := range paths {
		findings = append(findings, ScanContent(file, string(files[file]))...)
	}
	return findings
}

// ScanContent scans one UTF-8 file line-by-line for credentials, secret URLs,
// private keys, JWTs, bearer/basic headers, env-style assignments, and
// high-entropy opaque secrets. Returned findings strictly omit secret values.
func ScanContent(file, content string) []SecretFinding {
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	findings := make([]SecretFinding, 0)
	seen := make(map[string]struct{})

	record := func(lineNo, col int, rule, severity string, matchLen int) {
		key := fmt.Sprintf("%s:%d:%d:%s", file, lineNo, col, rule)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		findings = append(findings, SecretFinding{
			File:           file,
			Line:           lineNo,
			Column:         col,
			Rule:           rule,
			Severity:       severity,
			MaskedLocation: fmt.Sprintf("%s:%d:%d [redacted %d chars]", file, lineNo, col, matchLen),
		})
	}

	scanLine := func(lineNo int, lineText string, allowEncoded, allowHighEntropy bool) {
		if strings.TrimSpace(lineText) == "" {
			return
		}
		lineHasRuleMatch := false

		// 1. Multi-pattern rules.
		for _, rule := range secretRules {
			if rule.name == "env_secret_assignment" {
				matches := rule.pattern.FindAllStringSubmatchIndex(lineText, -1)
				for _, match := range matches {
					val := extractSubmatch(lineText, match, 1, 2, 3)
					if isBenignPlaceholder(val) {
						continue
					}
					col := match[0] + 1
					record(lineNo, col, rule.name, rule.severity, match[1]-match[0])
					lineHasRuleMatch = true
				}
				continue
			}
			matches := rule.pattern.FindAllStringIndex(lineText, -1)
			for _, match := range matches {
				matched := lineText[match[0]:match[1]]
				if rule.name == "bearer_token" || rule.name == "basic_auth_header" {
					parts := strings.Fields(matched)
					if len(parts) >= 2 && isBenignPlaceholder(parts[1]) {
						continue
					}
				}
				record(lineNo, match[0]+1, rule.name, rule.severity, match[1]-match[0])
				lineHasRuleMatch = true
			}
		}

		// 2. Credential-bearing URL userinfo, query parameters, and #fragment parameters.
		for _, loc := range urlExtractorPattern.FindAllStringIndex(lineText, -1) {
			rawURL := strings.TrimRight(lineText[loc[0]:loc[1]], ".,;:")
			parsed, err := url.Parse(rawURL)
			if err != nil {
				continue
			}
			if parsed.User != nil {
				if _, hasPass := parsed.User.Password(); hasPass {
					record(lineNo, loc[0]+1, "url_credentials", "critical", loc[1]-loc[0])
					lineHasRuleMatch = true
				}
			}
			for key, vals := range parsed.Query() {
				if !isSecretQueryKey(key) {
					continue
				}
				for _, val := range vals {
					trimmed := strings.TrimSpace(val)
					if len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) {
						record(lineNo, loc[0]+1, "url_secret_query_param", "high", len(trimmed))
						lineHasRuleMatch = true
					}
				}
			}
			if strings.Contains(parsed.Fragment, "=") {
				if fragVals, fragErr := url.ParseQuery(parsed.Fragment); fragErr == nil {
					for key, vals := range fragVals {
						if !isSecretQueryKey(key) {
							continue
						}
						for _, val := range vals {
							trimmed := strings.TrimSpace(val)
							if len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) {
								record(lineNo, loc[0]+1, "url_secret_query_param", "high", len(trimmed))
								lineHasRuleMatch = true
							}
						}
					}
				}
			}
		}

		// 3. Percent-encoded, Base64-encoded, and inline Unicode/hex-escaped credentials
		//    (checked against concrete secret rules only, avoiding false positives).
		if allowEncoded {
			for _, loc := range percentEncodedPattern.FindAllStringIndex(lineText, -1) {
				tok := lineText[loc[0]:loc[1]]
				if matchesPercentEncodedSecret(tok) {
					record(lineNo, loc[0]+1, "encoded_secret", "critical", loc[1]-loc[0])
					lineHasRuleMatch = true
				}
			}
			for _, loc := range base64CandidatePattern.FindAllStringIndex(lineText, -1) {
				tok := lineText[loc[0]:loc[1]]
				if decoded, ok := decodePrintableBase64(tok); ok && matchesConcreteSecret(decoded) {
					record(lineNo, loc[0]+1, "encoded_secret", "critical", loc[1]-loc[0])
					lineHasRuleMatch = true
				}
			}
			if inlineEscapePattern.MatchString(lineText) {
				if unescaped, changed := decodeInlineEscapes(lineText); changed && matchesConcreteSecret(unescaped) {
					record(lineNo, 1, "encoded_secret", "critical", len(lineText))
					lineHasRuleMatch = true
				}
			}
		}

		// 4. High-entropy secret detection for opaque unlabeled credentials.
		if allowHighEntropy && !lineHasRuleMatch {
			for _, loc := range candidateTokenPattern.FindAllStringIndex(lineText, -1) {
				token := lineText[loc[0]:loc[1]]
				if isHighEntropySecretCandidate(lineText, loc[0], loc[1], token) {
					record(lineNo, loc[0]+1, "high_entropy_secret", "high", len(token))
				}
			}
		}
	}

	for idx, lineText := range lines {
		scanLine(idx+1, lineText, true, true)
	}

	// 4b. Join consecutive wrapped Base64 lines so line-wrapped encoded secrets
	//     (e.g., 76-column Base64 blocks) cannot evade single-line Base64 detection.
	var b64Buf strings.Builder
	b64StartLine := 0
	b64LineCount := 0
	flushMultilineB64 := func() {
		if b64LineCount >= 2 {
			joined := b64Buf.String()
			if decoded, ok := decodePrintableBase64(joined); ok && matchesConcreteSecret(decoded) {
				record(b64StartLine, 1, "encoded_secret", "critical", len(joined))
			}
		}
		b64Buf.Reset()
		b64StartLine = 0
		b64LineCount = 0
	}
	for idx, lineText := range lines {
		trimmed := strings.TrimSpace(lineText)
		if multilineBase64Line.MatchString(trimmed) && b64Buf.Len()+len(trimmed) <= 256*1024 {
			if b64LineCount == 0 {
				b64StartLine = idx + 1
			}
			b64Buf.WriteString(trimmed)
			b64LineCount++
			continue
		}
		flushMultilineB64()
	}
	flushMultilineB64()

	// 5. Scan decoded JSON strings and key=value pairs so JSON Unicode/backslash
	//    escapes (such as \u0026, \u002d, \u005f, or \/) cannot evade scanning.
	trimmedContent := strings.TrimSpace(strings.TrimPrefix(content, "\uFEFF"))
	if strings.HasPrefix(trimmedContent, "{") || strings.HasPrefix(trimmedContent, "[") {
		var parsed any
		if json.Unmarshal([]byte(trimmedContent), &parsed) == nil {
			for _, decodedLine := range collectDecodedJSONScanLines(parsed) {
				scanLine(1, decodedLine, true, true)
			}
		}
	}

	return findings
}

func matchesConcreteSecret(text string) bool {
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		for _, rule := range secretRules {
			if rule.name == "env_secret_assignment" {
				for _, match := range rule.pattern.FindAllStringSubmatchIndex(line, -1) {
					if val := extractSubmatch(line, match, 1, 2, 3); !isBenignPlaceholder(val) {
						return true
					}
				}
				continue
			}
			for _, match := range rule.pattern.FindAllStringIndex(line, -1) {
				matched := line[match[0]:match[1]]
				if rule.name == "bearer_token" || rule.name == "basic_auth_header" {
					parts := strings.Fields(matched)
					if len(parts) >= 2 && isBenignPlaceholder(parts[1]) {
						continue
					}
				}
				return true
			}
		}
		for _, loc := range urlExtractorPattern.FindAllStringIndex(line, -1) {
			rawURL := strings.TrimRight(line[loc[0]:loc[1]], ".,;:")
			parsed, err := url.Parse(rawURL)
			if err != nil {
				continue
			}
			if parsed.User != nil {
				if _, hasPass := parsed.User.Password(); hasPass {
					return true
				}
			}
			for key, vals := range parsed.Query() {
				if !isSecretQueryKey(key) {
					continue
				}
				for _, val := range vals {
					if trimmed := strings.TrimSpace(val); len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) {
						return true
					}
				}
			}
			if strings.Contains(parsed.Fragment, "=") {
				if fragVals, fragErr := url.ParseQuery(parsed.Fragment); fragErr == nil {
					for key, vals := range fragVals {
						if !isSecretQueryKey(key) {
							continue
						}
						for _, val := range vals {
							if trimmed := strings.TrimSpace(val); len(trimmed) >= 8 && !isBenignPlaceholder(trimmed) {
								return true
							}
						}
					}
				}
			}
		}
	}
	return false
}

func matchesPercentEncodedSecret(token string) bool {
	seen := map[string]struct{}{token: {}}
	frontier := []string{token}
	for range 2 {
		next := make([]string, 0, len(frontier)*2)
		for _, cur := range frontier {
			for _, fn := range []func(string) (string, error){url.QueryUnescape, url.PathUnescape} {
				decoded, err := fn(cur)
				if err != nil || decoded == cur {
					continue
				}
				if _, dup := seen[decoded]; dup {
					continue
				}
				seen[decoded] = struct{}{}
				if matchesConcreteSecret(decoded) {
					return true
				}
				next = append(next, decoded)
			}
		}
		if len(next) == 0 {
			break
		}
		frontier = next
	}
	return false
}

func decodeInlineEscapes(line string) (string, bool) {
	changed := false
	out := inlineEscapePattern.ReplaceAllStringFunc(line, func(seq string) string {
		if seq == `\/` {
			changed = true
			return "/"
		}
		if len(seq) == 6 && seq[1] == 'u' {
			if code, err := strconv.ParseUint(seq[2:], 16, 32); err == nil {
				r := rune(code)
				if r >= 0x20 && r != 0x7f && utf8.ValidRune(r) {
					changed = true
					return string(r)
				}
			}
		}
		if len(seq) == 4 && seq[1] == 'x' {
			if code, err := strconv.ParseUint(seq[2:], 16, 8); err == nil {
				r := rune(code)
				if r >= 0x20 && r != 0x7f {
					changed = true
					return string(r)
				}
			}
		}
		return seq
	})
	return out, changed
}

func decodePrintableBase64(token string) (string, bool) {
	if len(token) < 20 || len(token) > 256*1024 {
		return "", false
	}
	encodings := []*base64.Encoding{
		base64.StdEncoding,
		base64.RawStdEncoding,
		base64.URLEncoding,
		base64.RawURLEncoding,
	}
	for _, enc := range encodings {
		decoded, err := enc.DecodeString(token)
		if err != nil || len(decoded) < 12 || !utf8.Valid(decoded) {
			continue
		}
		printable := true
		for _, r := range string(decoded) {
			if r != '\n' && r != '\r' && r != '\t' && !unicode.IsPrint(r) {
				printable = false
				break
			}
		}
		if printable {
			return string(decoded), true
		}
	}
	return "", false
}

func collectDecodedJSONScanLines(value any) []string {
	var out []string
	var walk func(v any)
	walk = func(v any) {
		switch node := v.(type) {
		case map[string]any:
			keys := make([]string, 0, len(node))
			for k := range node {
				keys = append(keys, k)
			}
			slices.Sort(keys)
			for _, k := range keys {
				child := node[k]
				if strVal, ok := child.(string); ok {
					out = append(out, strings.Split(strings.ReplaceAll(strVal, "\r\n", "\n"), "\n")...)
					if !strings.ContainsAny(strVal, "\r\n") && strings.TrimSpace(k) != "" {
						out = append(out, k+"="+strVal)
					}
					continue
				}
				walk(child)
			}
		case []any:
			for _, child := range node {
				walk(child)
			}
		case string:
			out = append(out, strings.Split(strings.ReplaceAll(node, "\r\n", "\n"), "\n")...)
		}
	}
	walk(value)
	return out
}

func extractSubmatch(s string, loc []int, groups ...int) string {
	for _, g := range groups {
		startIdx := 2 * g
		endIdx := startIdx + 1
		if endIdx < len(loc) && loc[startIdx] >= 0 && loc[endIdx] >= 0 {
			return s[loc[startIdx]:loc[endIdx]]
		}
	}
	return ""
}

func isSecretQueryKey(key string) bool {
	lower := strings.ToLower(strings.TrimSpace(key))
	if lower == "" {
		return false
	}
	for _, frag := range secretQueryKeyFragments {
		if lower == frag || strings.HasSuffix(lower, "_"+frag) || strings.HasSuffix(lower, "-"+frag) {
			return true
		}
	}
	return false
}

func isBenignPlaceholder(value string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return true
	}
	// Environment variable template references like $API_KEY, ${API_KEY}, {{API_KEY}}, <API_KEY>.
	if envVarTemplatePattern.MatchString(trimmed) {
		return true
	}
	for _, pair := range [][2]string{{"{{", "}}"}, {"<", ">"}, {"[", "]"}} {
		if strings.HasPrefix(trimmed, pair[0]) && strings.HasSuffix(trimmed, pair[1]) {
			inner := strings.TrimSpace(trimmed[len(pair[0]) : len(trimmed)-len(pair[1])])
			if inner == "" {
				return true
			}
			if bracketTemplatePattern.MatchString(inner) && !looksLikeHighEntropyToken(inner) && !matchesConcreteSecret(inner) {
				return true
			}
			return false
		}
	}
	lower := strings.ToLower(trimmed)
	if exactBenignPlaceholders[lower] {
		return true
	}
	// Avoid letting a real high-entropy credential bypass detection simply
	// because it happens to contain a placeholder word like "example".
	if !looksLikeHighEntropyToken(trimmed) {
		for _, benign := range benignPlaceholderSubstrings {
			if strings.Contains(lower, benign) {
				return true
			}
		}
	}
	// Repeated single character like "xxxxxxxxxxxx" or "000000000000".
	if allSameRune(trimmed) {
		return true
	}
	return false
}

func looksLikeHighEntropyToken(token string) bool {
	if len(token) < 28 || strings.ContainsAny(token, " \t\r\n") {
		return false
	}
	var hasUpper, hasLower bool
	digitCount := 0
	for _, r := range token {
		switch {
		case unicode.IsUpper(r):
			hasUpper = true
		case unicode.IsLower(r):
			hasLower = true
		case unicode.IsDigit(r):
			digitCount++
		}
	}
	return hasUpper && hasLower && digitCount >= 3 && shannonEntropy(token) >= 4.0
}

func allSameRune(s string) bool {
	var first rune
	for i, r := range s {
		if i == 0 {
			first = r
			continue
		}
		if r != first {
			return false
		}
	}
	return true
}

func isHighEntropySecretCandidate(lineText string, start, end int, token string) bool {
	if len(token) < 28 || isBenignPlaceholder(token) || uuidPattern.MatchString(token) {
		return false
	}
	// Skip URL path segments and file paths that happen to contain long slugs.
	if start > 0 && lineText[start-1] == '/' {
		return false
	}
	if strings.Contains(token, "/") && strings.Count(token, "/") >= 2 {
		// Regular paths rarely look like pure high-entropy base64 without dots/extensions;
		// check if preceded by http:// or https:// on the same line segment.
		prefix := lineText[:start]
		if lastSpace := strings.LastIndexAny(prefix, " \t\"'("); lastSpace >= 0 {
			prefix = prefix[lastSpace+1:]
		}
		if strings.HasPrefix(strings.ToLower(prefix), "http://") || strings.HasPrefix(strings.ToLower(prefix), "https://") {
			return false
		}
	}
	// Require at least 3 character classes (upper, lower, digit) to avoid prose or kebab-case slugs.
	var hasUpper, hasLower, hasDigit bool
	for _, r := range token {
		switch {
		case unicode.IsUpper(r):
			hasUpper = true
		case unicode.IsLower(r):
			hasLower = true
		case unicode.IsDigit(r):
			hasDigit = true
		}
	}
	if !(hasUpper && hasLower && hasDigit) {
		// Allow pure hex only when very long (>= 40 chars) and assigned directly after '=' or ':'.
		if pureHexPattern.MatchString(token) && len(token) >= 40 && isAssignmentContext(lineText[:start]) {
			return shannonEntropy(token) >= 3.6
		}
		return false
	}
	// Avoid false positives on long CamelCase identifiers (e.g. Go/TypeScript symbol names)
	// by checking digit density and entropy threshold.
	digitCount := 0
	for _, r := range token {
		if unicode.IsDigit(r) {
			digitCount++
		}
	}
	if digitCount < 3 {
		return false
	}
	entropy := shannonEntropy(token)
	if isAssignmentContext(lineText[:start]) {
		return entropy >= 4.0
	}
	return len(token) >= 32 && entropy >= 4.4
}

func isAssignmentContext(prefix string) bool {
	trimmed := strings.TrimRight(prefix, " \t\"'`")
	return strings.HasSuffix(trimmed, "=") || strings.HasSuffix(trimmed, ":")
}

func shannonEntropy(s string) float64 {
	if len(s) == 0 {
		return 0
	}
	counts := make(map[byte]int, 64)
	for i := range len(s) {
		counts[s[i]]++
	}
	length := float64(len(s))
	entropy := 0.0
	for _, count := range counts {
		p := float64(count) / length
		entropy -= p * math.Log2(p)
	}
	return entropy
}
