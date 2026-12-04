package agentpackage

import (
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode"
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
		pattern:  regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----`),
	},
	{
		name:     "url_credentials",
		severity: "critical",
		pattern:  regexp.MustCompile(`(?i)\b(?:https?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|ftps?|ssh)://[^/\s:@"'` + "`" + `]+:[^/\s@"'` + "`" + `]+@`),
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
		pattern:  regexp.MustCompile(`https?://hooks\.slack\.com/services/[A-Za-z0-9/_-]{12,}`),
	},
	{
		name:     "discord_webhook_url",
		severity: "critical",
		pattern:  regexp.MustCompile(`https?://(?:canary\.|ptb\.)?discord(?:app)?\.com/api/webhooks/\d{16,}/[A-Za-z0-9_-]{20,}`),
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
		pattern:  regexp.MustCompile(`\b(?:th_agent_|th_sess_|th_svc_)[A-Za-z0-9_-]{16,}\b`),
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
		pattern:  regexp.MustCompile(`(?i)(?:^|[\s,{])["']?(?:[A-Z0-9_-]*?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bot[_-]?token|session[_-]?token|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|signing[_-]?secret|private[_-]?key|secret[_-]?key|secret[_-]?access[_-]?key|password|passwd|pgpassword|bearer[_-]?token))["']?\s*[:=]\s*(?:"([^"\r\n]{8,})"|'([^'\r\n]{8,})'|([^\s"'\x60,;)}\]]{8,}))`),
	},
}

var (
	urlExtractorPattern         = regexp.MustCompile(`https?://[^\s"'` + "`" + `<>)\]]+`)
	candidateTokenPattern       = regexp.MustCompile(`[A-Za-z0-9+/_-]{24,}=*`)
	uuidPattern                 = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	pureHexPattern              = regexp.MustCompile(`(?i)^[0-9a-f]+$`)
	secretQueryKeyFragments     = []string{"api_key", "apikey", "token", "secret", "password", "passwd", "auth", "sig", "signature", "access_key", "private_key", "key"}
	benignPlaceholderSubstrings = []string{
		"redacted", "placeholder", "example", "changeme", "your_", "your-",
		"replace_me", "replace-me", "dummy", "sample", "unset", "none", "null", "false", "true",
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

	for idx, lineText := range lines {
		lineNo := idx + 1
		if strings.TrimSpace(lineText) == "" {
			continue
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

		// 2. Credential-bearing URL query parameters (e.g. ?api_key=... or &token=...).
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
		}

		// 3. High-entropy secret detection for opaque unlabeled credentials.
		if !lineHasRuleMatch {
			for _, loc := range candidateTokenPattern.FindAllStringIndex(lineText, -1) {
				token := lineText[loc[0]:loc[1]]
				if isHighEntropySecretCandidate(lineText, loc[0], loc[1], token) {
					record(lineNo, loc[0]+1, "high_entropy_secret", "high", len(token))
				}
			}
		}
	}

	return findings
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
	if strings.HasPrefix(trimmed, "$") ||
		(strings.HasPrefix(trimmed, "{{") && strings.HasSuffix(trimmed, "}}")) ||
		(strings.HasPrefix(trimmed, "<") && strings.HasSuffix(trimmed, ">")) ||
		(strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]")) {
		return true
	}
	lower := strings.ToLower(trimmed)
	for _, benign := range benignPlaceholderSubstrings {
		if strings.Contains(lower, benign) {
			return true
		}
	}
	// Repeated single character like "xxxxxxxxxxxx" or "000000000000".
	if allSameRune(trimmed) {
		return true
	}
	return false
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
