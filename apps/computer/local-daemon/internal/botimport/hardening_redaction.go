package botimport

import (
	"regexp"
	"strings"
)

const bracketedSecretValuePattern = `\[[ \t]*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|` + "`[^`\\r\\n]{8,}`" + `|[^\s"'\x60,;()\[\]{}<>#]{8,})(?:[ \t]*,[ \t]*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|` + "`[^`\\r\\n]{8,}`" + `|[^\s"'\x60,;()\[\]{}<>#]{8,}))*[ \t]*\]`

var pemEscapedDetector = secretDetector{
	kind:    "pem_private_key_escaped",
	pattern: regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:\\r)?\\n[A-Za-z0-9+/= \t:,.-]{4,})+`),
}

var extraSecretDetectors = []secretDetector{
	{
		kind:    "huggingface_token",
		pattern: regexp.MustCompile(`\bhf_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "groq_api_key",
		pattern: regexp.MustCompile(`\bgsk_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "perplexity_api_key",
		pattern: regexp.MustCompile(`\bpplx-[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "npm_token",
		pattern: regexp.MustCompile(`\bnpm_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "pypi_token",
		pattern: regexp.MustCompile(`\bpypi-[A-Za-z0-9_-]{20,}`),
	},
	{
		kind:    "sendgrid_api_key",
		pattern: regexp.MustCompile(`\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`),
	},
	{
		kind:    "linear_api_key",
		pattern: regexp.MustCompile(`\blin_api_[A-Za-z0-9]{20,}\b`),
	},
	{
		kind:    "slack_webhook",
		pattern: regexp.MustCompile(`https://hooks\.slack\.com/services/T[A-Z0-9]{8,}/B[A-Z0-9]{8,}/[A-Za-z0-9]{16,}`),
	},
	{
		kind:    "discord_webhook",
		pattern: regexp.MustCompile(`https://(?:ptb\.|canary\.)?discord(?:app)?\.com/api/webhooks/\d{16,20}/[A-Za-z0-9_-]{30,}`),
	},
	{
		kind:    "age_secret_key",
		pattern: regexp.MustCompile(`\bAGE-SECRET-KEY-1[A-Z0-9]{40,}\b`),
	},
	{
		kind:    "auth_header_token",
		pattern: regexp.MustCompile(`(?i)\bAuthorization\s*:\s*(?:Token|ApiKey|Api-Key)\s+[A-Za-z0-9._~+/-]{12,}=*`),
	},
	{
		kind:    "inline_secret_assignment",
		pattern: regexp.MustCompile(`(?i)(?:["'](?:[A-Za-z0-9_-]+[_-])?(?:token|secret)["']\s*[:=]|(?:[A-Za-z0-9_-]+[_-])(?:token|secret)\s*[:=]|\b(?:token|secret)\s*=|["']?(?:(?:[A-Za-z0-9_-]*?[_-])?(?:encryption[_-]?key|master[_-]?key|signing[_-]?key|passphrase))["']?\s*[:=])\s*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|` + "`[^`\\r\\n]{8,}`" + `|` + bracketedSecretValuePattern + `|[^\s"'\x60,;]{8,})`),
	},
}

// underscoreAdjacentSecretDetectors catch prefixed tokens preceded or followed
// by underscores or other non-alphanumeric separators where regex \b fails
// because '_' is a word character. They run after inline_secret_assignment so
// adjacent inline assignments are redacted first without fragmenting keys.
var underscoreAdjacentSecretDetectors = []secretDetector{
	{
		kind:    "anthropic_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(sk-ant-[A-Za-z0-9_-]{12,})`),
	},
	{
		kind:    "openai_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(sk-(?:proj-)?[A-Za-z0-9_-]{16,})`),
	},
	{
		kind:    "stripe_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])((?:sk_live_|rk_live_)[A-Za-z0-9_]{12,}|whsec_(?:[A-Za-z0-9_+/-]{12,}=*|[A-Za-z0-9_+/-]{10,11}={1,2}))`),
	},
	{
		kind:    "github_token",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})`),
	},
	{
		kind:    "gitlab_token",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(glpat-[A-Za-z0-9_-]{16,})`),
	},
	{
		kind:    "slack_token",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])((?:xox[bpeaors]|xapp)-[A-Za-z0-9-]{10,})`),
	},
	{
		kind:    "aws_access_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])((?:AKIA|ASIA)[0-9A-Z]{16})(?:$|[^A-Za-z0-9])`),
	},
	{
		kind:    "google_api_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(AIza[0-9A-Za-z_-]{35})`),
	},
	{
		kind:    "huggingface_token",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(hf_[A-Za-z0-9]{20,})`),
	},
	{
		kind:    "groq_api_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(gsk_[A-Za-z0-9]{20,})`),
	},
	{
		kind:    "perplexity_api_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(pplx-[A-Za-z0-9]{20,})`),
	},
	{
		kind:    "npm_token",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(npm_[A-Za-z0-9]{20,})`),
	},
	{
		kind:    "pypi_token",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(pypi-[A-Za-z0-9_-]{20,})`),
	},
	{
		kind:    "sendgrid_api_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})`),
	},
	{
		kind:    "linear_api_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(lin_api_[A-Za-z0-9]{20,})`),
	},
	{
		kind:    "age_secret_key",
		pattern: regexp.MustCompile(`(?:^|[^A-Za-z0-9])(AGE-SECRET-KEY-1[A-Z0-9]{40,})`),
	},
}

type guardedSecretDetector struct {
	secretDetector
	mayMatch         func(string) bool
	validate         func(string) bool
	apply            func(string) (string, int)
	replaceGroup1    bool
	skipMarkdownLink bool
}

var combinedSecretDetectors = buildCombinedSecretDetectors()

// hasMarkdownLinkSuffix reports whether tail begins with an inline Markdown
// link target "(...)" or a full/collapsed reference link label "[ref]" / "[]".
func hasMarkdownLinkSuffix(tail string) bool {
	if len(tail) < 2 {
		return false
	}
	switch tail[0] {
	case '(':
		for i := 1; i < len(tail); i++ {
			switch tail[i] {
			case ')':
				return true
			case '\r', '\n':
				return false
			}
		}
		return false
	case '[':
		for i := 1; i < len(tail); i++ {
			switch tail[i] {
			case ']':
				return true
			case '[', '\r', '\n':
				return false
			}
		}
		return false
	default:
		return false
	}
}

func isMarkdownLinkMatch(s string, start, end int) bool {
	match := s[start:end]
	idx := strings.IndexAny(match, ":=")
	if idx < 0 || idx+1 >= len(match) {
		return false
	}
	rhs := strings.TrimSpace(match[idx+1:])
	if len(rhs) == 0 || rhs[0] != '[' {
		return false
	}
	closeIdx := findClosingBracket(rhs)
	if closeIdx < 0 {
		return false
	}
	var suffix string
	if closeIdx+1 < len(rhs) {
		suffix = rhs[closeIdx+1:]
	} else {
		suffix = s[end:]
	}
	if !hasMarkdownLinkSuffix(suffix) {
		return false
	}
	return isBenignMarkdownLinkLabel(rhs[1:closeIdx])
}

func isASCIIWordByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_'
}

func isBracketedUnquotedByte(c byte) bool {
	switch c {
	case ' ', '\t', '\n', '\r', '\f', '\v',
		'"', '\'', '`', ',', ';', '(', ')', '[', ']', '{', '}', '<', '>', '#':
		return false
	default:
		return true
	}
}

func isBracketedSecretValueSyntax(s string) bool {
	if len(s) < 10 || s[0] != '[' || s[len(s)-1] != ']' {
		return false
	}
	i := 1
	end := len(s) - 1
	for {
		for i < end && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= end {
			return false
		}
		c := s[i]
		if c == '"' || c == '\'' || c == '`' {
			q := c
			i++
			start := i
			for i < end && s[i] != q {
				if s[i] == '\r' || s[i] == '\n' {
					return false
				}
				i++
			}
			if i >= end || i-start < 8 {
				return false
			}
			i++
		} else {
			start := i
			for i < end && isBracketedUnquotedByte(s[i]) {
				i++
			}
			if i-start < 8 {
				return false
			}
		}
		for i < end && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i == end {
			return true
		}
		if s[i] != ',' {
			return false
		}
		i++
	}
}

func matchYAMLTokenLine(line string) (val string, quoted bool, ok bool) {
	s := strings.TrimSuffix(line, "\r")
	i := 0
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	if i < len(s) && s[i] == '-' {
		j := i + 1
		if j < len(s) && (s[j] == ' ' || s[j] == '\t') {
			for j < len(s) && (s[j] == ' ' || s[j] == '\t') {
				j++
			}
			i = j
		}
	}
	if i < len(s) && (s[i] == '"' || s[i] == '\'') {
		i++
	}
	switch {
	case hasPrefixASCIIFold(s[i:], "token"):
		i += 5
	case hasPrefixASCIIFold(s[i:], "secret"):
		i += 6
	default:
		return "", false, false
	}
	if i < len(s) && (s[i] == '"' || s[i] == '\'') {
		i++
	}
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	if i >= len(s) || s[i] != ':' {
		return "", false, false
	}
	i++
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	if i >= len(s) {
		return "", false, false
	}
	c := s[i]
	if c == '"' || c == '\'' || c == '`' {
		q := c
		valStart := i
		i++
		innerStart := i
		for i < len(s) && s[i] != q {
			if s[i] == '\r' || s[i] == '\n' {
				return "", false, false
			}
			i++
		}
		if i >= len(s) || i-innerStart < 8 {
			return "", false, false
		}
		val = s[valStart : i+1]
		quoted = true
		i++
	} else {
		valStart := i
		for i < len(s) && isBracketedUnquotedByte(s[i]) {
			i++
		}
		if i-valStart < 8 {
			return "", false, false
		}
		val = s[valStart:i]
	}
	for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
		i++
	}
	if i < len(s) && s[i] != '#' {
		return "", false, false
	}
	return val, quoted, true
}

// scanYAMLTokenAssignments scans line-oriented YAML token/secret scalar
// assignments without allocating on placeholder fast paths.
func scanYAMLTokenAssignments(current string) (string, int) {
	const replacement = "[REDACTED:inline_secret_assignment]"
	var b strings.Builder
	last := 0
	replaced := 0
	lineStart := 0
	for lineStart <= len(current) {
		nl := strings.IndexByte(current[lineStart:], '\n')
		var lineEnd int
		if nl < 0 {
			lineEnd = len(current)
		} else {
			lineEnd = lineStart + nl
		}
		line := current[lineStart:lineEnd]
		if val, quoted, ok := matchYAMLTokenLine(line); ok {
			if !isPlaceholderOrNonSecretScalar(val, quoted) && (quoted || !lookupLowerASCII(yamlDocSchemaWords, val)) {
				if replaced == 0 {
					b.Grow(len(current))
				}
				b.WriteString(current[last:lineStart])
				b.WriteString(replacement)
				last = lineEnd
				replaced++
			}
		}
		if nl < 0 {
			break
		}
		lineStart = lineEnd + 1
	}
	if replaced == 0 {
		return current, 0
	}
	b.WriteString(current[last:])
	return b.String(), replaced
}

// scanInlineBracketedTokenAssignments scans unquoted token/secret keys paired
// with bracketed values without allocating on placeholder or Markdown link fast
// paths.
func scanInlineBracketedTokenAssignments(current string) (string, int) {
	if strings.IndexByte(current, '[') < 0 || strings.IndexByte(current, ':') < 0 {
		return current, 0
	}
	const replacement = "[REDACTED:inline_secret_assignment]"
	var b strings.Builder
	last := 0
	replaced := 0
	pos := 0
	for pos < len(current) {
		rel := strings.IndexByte(current[pos:], '[')
		if rel < 0 {
			break
		}
		lbrack := pos + rel
		// Walk backward across optional horizontal whitespace to ':'.
		colon := lbrack - 1
		for colon >= last && (current[colon] == ' ' || current[colon] == '\t') {
			colon--
		}
		if colon < last || current[colon] != ':' {
			pos = lbrack + 1
			continue
		}
		keyEnd := colon - 1
		for keyEnd >= last && (current[keyEnd] == ' ' || current[keyEnd] == '\t') {
			keyEnd--
		}
		keyEnd++
		var matchStart int
		switch {
		case keyEnd-last >= 5 && hasSuffixASCIIFold(current[last:keyEnd], "token"):
			matchStart = keyEnd - 5
		case keyEnd-last >= 6 && hasSuffixASCIIFold(current[last:keyEnd], "secret"):
			matchStart = keyEnd - 6
		default:
			pos = lbrack + 1
			continue
		}
		if matchStart > 0 && isASCIIWordByte(current[matchStart-1]) {
			pos = lbrack + 1
			continue
		}
		relClose := findClosingBracket(current[lbrack:])
		if relClose < 0 {
			pos = lbrack + 1
			continue
		}
		matchEnd := lbrack + relClose + 1
		bracketVal := current[lbrack:matchEnd]
		if !isBracketedSecretValueSyntax(bracketVal) {
			pos = lbrack + 1
			continue
		}
		if hasMarkdownLinkSuffix(current[matchEnd:]) && isBenignMarkdownLinkLabel(bracketVal[1:len(bracketVal)-1]) {
			pos = matchEnd
			continue
		}
		if nonSecret, _ := isNonSecretBracketedValue(bracketVal, true); nonSecret {
			pos = matchEnd
			continue
		}
		if replaced == 0 {
			b.Grow(len(current))
		}
		b.WriteString(current[last:matchStart])
		b.WriteString(replacement)
		last = matchEnd
		replaced++
		pos = matchEnd
	}
	if replaced == 0 {
		return current, 0
	}
	b.WriteString(current[last:])
	return b.String(), replaced
}

func applySecretDetector(current string, detector guardedSecretDetector) (string, int) {
	if detector.mayMatch != nil && !detector.mayMatch(current) {
		return current, 0
	}
	if detector.apply != nil {
		return detector.apply(current)
	}
	replacement := "[REDACTED:" + detector.kind + "]"
	if !detector.replaceGroup1 && detector.validate == nil && !detector.skipMarkdownLink {
		matches := detector.pattern.FindAllStringIndex(current, -1)
		if len(matches) == 0 {
			return current, 0
		}
		return detector.pattern.ReplaceAllString(current, replacement), len(matches)
	}
	var matches [][]int
	if detector.replaceGroup1 {
		matches = detector.pattern.FindAllStringSubmatchIndex(current, -1)
	} else {
		matches = detector.pattern.FindAllStringIndex(current, -1)
	}
	if len(matches) == 0 {
		return current, 0
	}
	var b strings.Builder
	last := 0
	replaced := 0
	for _, m := range matches {
		start, end := m[0], m[1]
		if detector.replaceGroup1 && len(m) >= 4 && m[2] >= 0 && m[3] >= 0 {
			start, end = m[2], m[3]
		}
		if detector.skipMarkdownLink && isMarkdownLinkMatch(current, start, end) {
			continue
		}
		if detector.validate != nil && !detector.validate(current[start:end]) {
			continue
		}
		if replaced == 0 {
			b.Grow(len(current))
		}
		b.WriteString(current[last:start])
		b.WriteString(replacement)
		last = end
		replaced++
	}
	if replaced == 0 {
		return current, 0
	}
	b.WriteString(current[last:])
	return b.String(), replaced
}

func containsASCIIFold(s, lowerNeedle string) bool {
	n := len(lowerNeedle)
	if n == 0 || len(s) < n {
		return false
	}
	first := lowerNeedle[0]
	firstUpper := first
	if first >= 'a' && first <= 'z' {
		firstUpper = first - ('a' - 'A')
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		c := s[i]
		if c != first && c != firstUpper {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			b := s[i+j]
			if b >= 'A' && b <= 'Z' {
				b += 'a' - 'A'
			}
			if b != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func detectorPrefilter(kind string) func(string) bool {
	switch kind {
	case "pem_private_key", "pem_private_key_unclosed", "pem_private_key_escaped", "pem_private_key_header":
		return func(s string) bool { return strings.Contains(s, "PRIVATE KEY") }
	case "url_credentials":
		return func(s string) bool { return strings.Contains(s, "://") && strings.IndexByte(s, '@') >= 0 }
	case "anthropic_key":
		return func(s string) bool { return strings.Contains(s, "sk-ant-") }
	case "openai_key":
		return func(s string) bool { return strings.Contains(s, "sk-") }
	case "stripe_key":
		return func(s string) bool {
			return strings.Contains(s, "sk_live_") || strings.Contains(s, "rk_live_") || strings.Contains(s, "whsec_")
		}
	case "github_token":
		return func(s string) bool { return strings.Contains(s, "gh") || strings.Contains(s, "github_pat_") }
	case "gitlab_token":
		return func(s string) bool { return strings.Contains(s, "glpat-") }
	case "slack_token":
		return func(s string) bool { return strings.Contains(s, "xox") || strings.Contains(s, "xapp-") }
	case "aws_access_key":
		return func(s string) bool { return strings.Contains(s, "AKIA") || strings.Contains(s, "ASIA") }
	case "google_api_key":
		return func(s string) bool { return strings.Contains(s, "AIza") }
	case "telegram_bot_token":
		return func(s string) bool { return strings.IndexByte(s, ':') >= 0 }
	case "jwt":
		return func(s string) bool { return strings.Contains(s, "eyJ") }
	case "bearer_token":
		return func(s string) bool { return containsASCIIFold(s, "bearer") }
	case "basic_auth":
		return func(s string) bool { return containsASCIIFold(s, "basic") }
	case "huggingface_token":
		return func(s string) bool { return strings.Contains(s, "hf_") }
	case "groq_api_key":
		return func(s string) bool { return strings.Contains(s, "gsk_") }
	case "perplexity_api_key":
		return func(s string) bool { return strings.Contains(s, "pplx-") }
	case "npm_token":
		return func(s string) bool { return strings.Contains(s, "npm_") }
	case "pypi_token":
		return func(s string) bool { return strings.Contains(s, "pypi-") }
	case "sendgrid_api_key":
		return func(s string) bool { return strings.Contains(s, "SG.") }
	case "linear_api_key":
		return func(s string) bool { return strings.Contains(s, "lin_api_") }
	case "slack_webhook":
		return func(s string) bool { return strings.Contains(s, "hooks.slack.com/services/") }
	case "discord_webhook":
		return func(s string) bool { return strings.Contains(s, "/api/webhooks/") }
	case "age_secret_key":
		return func(s string) bool { return strings.Contains(s, "AGE-SECRET-KEY-1") }
	case "auth_header_token":
		return func(s string) bool { return strings.IndexByte(s, ':') >= 0 && containsASCIIFold(s, "authorization") }
	case "inline_secret_assignment":
		return func(s string) bool { return strings.ContainsAny(s, ":=") }
	default:
		return nil
	}
}

func buildCombinedSecretDetectors() []guardedSecretDetector {
	extraTokens := extraSecretDetectors[:len(extraSecretDetectors)-1]
	extraInline := extraSecretDetectors[len(extraSecretDetectors)-1]

	out := make([]guardedSecretDetector, 0, len(secretDetectors)+len(extraSecretDetectors)+len(underscoreAdjacentSecretDetectors)+3)
	appendDetector := func(det secretDetector, validate func(string) bool) {
		out = append(out, guardedSecretDetector{
			secretDetector: det,
			mayMatch:       detectorPrefilter(det.kind),
			validate:       validate,
		})
	}
	for _, det := range secretDetectors {
		if det.kind == "pem_private_key_header" {
			appendDetector(pemEscapedDetector, nil)
		}
		if det.kind == "inline_secret_assignment" {
			for _, extra := range extraTokens {
				var v func(string) bool
				if extra.kind == "auth_header_token" {
					v = validateAuthHeaderMatch
				}
				appendDetector(extra, v)
			}
			out = append(out, guardedSecretDetector{
				secretDetector:   det,
				mayMatch:         detectorPrefilter(det.kind),
				validate:         validateBaseInlineAssignmentMatch,
				skipMarkdownLink: true,
			})
			out = append(out, guardedSecretDetector{
				secretDetector:   extraInline,
				mayMatch:         detectorPrefilter(extraInline.kind),
				validate:         validateHighConfidenceAssignmentMatch,
				skipMarkdownLink: true,
			})
			out = append(out, guardedSecretDetector{
				secretDetector: secretDetector{kind: "inline_secret_assignment"},
				mayMatch:       func(s string) bool { return strings.IndexByte(s, ':') >= 0 },
				apply:          scanYAMLTokenAssignments,
			})
			out = append(out, guardedSecretDetector{
				secretDetector: secretDetector{kind: "inline_secret_assignment"},
				mayMatch:       func(s string) bool { return strings.IndexByte(s, '[') >= 0 && strings.IndexByte(s, ':') >= 0 },
				apply:          scanInlineBracketedTokenAssignments,
			})
			continue
		}
		appendDetector(det, nil)
	}
	for _, det := range underscoreAdjacentSecretDetectors {
		out = append(out, guardedSecretDetector{
			secretDetector: det,
			mayMatch:       detectorPrefilter(det.kind),
			replaceGroup1:  true,
		})
	}
	return out
}
