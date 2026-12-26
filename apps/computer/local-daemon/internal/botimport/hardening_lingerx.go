package botimport

import (
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const maxSymlinkResolutionHops = 40

var extraSensitiveDirNames = map[string]bool{
	".docker": true,
	".azure":  true,
	".gcloud": true,
	".pki":    true,
}

var windowsReservedDeviceNames = map[string]bool{
	"con":  true,
	"prn":  true,
	"aux":  true,
	"nul":  true,
	"com1": true,
	"com2": true,
	"com3": true,
	"com4": true,
	"com5": true,
	"com6": true,
	"com7": true,
	"com8": true,
	"com9": true,
	"lpt1": true,
	"lpt2": true,
	"lpt3": true,
	"lpt4": true,
	"lpt5": true,
	"lpt6": true,
	"lpt7": true,
	"lpt8": true,
	"lpt9": true,
}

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
	{
		kind:    "inline_secret_assignment",
		pattern: regexp.MustCompile(`(?im)^[ \t]*(?:-[ \t]+)?["']?(?:token|secret)["']?[ \t]*:[ \t]*(?:"[^"\r\n]{8,}"|'[^'\r\n]{8,}'|` + "`[^`\\r\\n]{8,}`" + `|` + bracketedSecretValuePattern + `|[^\s"'\x60,;()\[\]{}<>#]{8,})[ \t]*(?:#[^\r\n]*)?\r?$`),
	},
	{
		kind:    "inline_secret_assignment",
		pattern: regexp.MustCompile(`(?i)\b["']?(?:token|secret)["']?[ \t]*:[ \t]*` + bracketedSecretValuePattern),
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
	replaceGroup1    bool
	skipMarkdownLink bool
}

var combinedSecretDetectors = buildCombinedSecretDetectors()

var nonSecretConstants = map[string]bool{
	"true":      true,
	"false":     true,
	"null":      true,
	"none":      true,
	"nil":       true,
	"undefined": true,
	"required":  true,
	"optional":  true,
	"disabled":  true,
	"enabled":   true,
	"string":    true,
	"number":    true,
	"boolean":   true,
}

var yamlDocSchemaWords = map[string]bool{
	"documentation":   true,
	"verification":    true,
	"authentication":  true,
	"authorization":   true,
	"configuration":   true,
	"description":     true,
	"explanation":     true,
	"confidential":    true,
	"confidentiality": true,
	"information":     true,
	"environment":     true,
	"production":      true,
	"development":     true,
	"unspecified":     true,
	"unavailable":     true,
	"recommended":     true,
	"deprecated":      true,
	"inherited":       true,
	"automatic":       true,
	"generated":       true,
	"encrypted":       true,
	"plaintext":       true,
	"anonymous":       true,
	"unchanged":       true,
}

var pascalPlaceholderWords = map[string]bool{
	"my":          true,
	"your":        true,
	"the":         true,
	"this":        true,
	"new":         true,
	"old":         true,
	"example":     true,
	"sample":      true,
	"demo":        true,
	"test":        true,
	"fake":        true,
	"dummy":       true,
	"mock":        true,
	"placeholder": true,
	"default":     true,
	"custom":      true,
	"api":         true,
	"app":         true,
	"auth":        true,
	"access":      true,
	"bot":         true,
	"client":      true,
	"user":        true,
	"service":     true,
	"bearer":      true,
	"oauth":       true,
	"jwt":         true,
	"session":     true,
	"signing":     true,
	"master":      true,
	"private":     true,
	"public":      true,
	"encryption":  true,
	"webhook":     true,
	"secret":      true,
	"token":       true,
	"key":         true,
	"keys":        true,
	"pass":        true,
	"password":    true,
	"passwd":      true,
	"passphrase":  true,
	"credential":  true,
	"credentials": true,
	"value":       true,
	"val":         true,
	"here":        true,
	"string":      true,
	"text":        true,
	"id":          true,
}

func isPascalCasePlaceholder(val string) bool {
	if len(val) < 2 || val[0] < 'A' || val[0] > 'Z' {
		return false
	}
	hasLower := false
	words := make([]string, 0, 4)
	start := 0
	for i := range len(val) {
		c := val[i]
		switch {
		case c >= 'A' && c <= 'Z':
			if i > start {
				words = append(words, strings.ToLower(val[start:i]))
				start = i
			}
		case c >= 'a' && c <= 'z':
			hasLower = true
		default:
			return false
		}
	}
	if !hasLower {
		return false
	}
	words = append(words, strings.ToLower(val[start:]))
	if len(words) < 2 {
		return false
	}
	for _, w := range words {
		if !pascalPlaceholderWords[w] {
			return false
		}
	}
	return true
}

func findClosingBracket(s string) int {
	if len(s) == 0 || s[0] != '[' {
		return -1
	}
	var quote byte
	for i := 1; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '"' || c == '\'' || c == '`' {
			quote = c
			continue
		}
		if c == ']' {
			return i
		}
	}
	return -1
}

func splitBracketedItems(trimmed string) ([]string, bool) {
	if len(trimmed) < 2 || trimmed[0] != '[' || trimmed[len(trimmed)-1] != ']' {
		return nil, false
	}
	inner := strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	if inner == "" {
		return nil, true
	}
	var items []string
	var quote byte
	start := 0
	for i := range len(inner) {
		c := inner[i]
		if quote != 0 {
			if c == quote {
				quote = 0
			}
			continue
		}
		if c == '"' || c == '\'' || c == '`' {
			quote = c
			continue
		}
		if c == ',' {
			if part := strings.TrimSpace(inner[start:i]); part != "" {
				items = append(items, part)
			}
			start = i + 1
		}
	}
	if part := strings.TrimSpace(inner[start:]); part != "" {
		items = append(items, part)
	}
	return items, true
}

func isQuotedScalar(raw string) bool {
	if len(raw) < 2 {
		return false
	}
	q := raw[0]
	return (q == '"' || q == '\'' || q == '`') && raw[len(raw)-1] == q
}

func isPlaceholderOrNonSecretValue(rawVal string, quoted bool) bool {
	trimmed := strings.TrimSpace(rawVal)
	if strings.Contains(trimmed, "[REDACTED:") {
		return true
	}
	if !quoted {
		if items, ok := splitBracketedItems(trimmed); ok {
			if len(items) == 0 {
				return true
			}
			for _, item := range items {
				if !isPlaceholderOrNonSecretValue(item, isQuotedScalar(item)) {
					return false
				}
			}
			return true
		}
		if trimmed == "" || strings.HasPrefix(trimmed, "$") || strings.ContainsAny(trimmed, "()[]{}<>") {
			return true
		}
		lowerRef := strings.ToLower(trimmed)
		for _, prefix := range []string{"process.env.", "env.", "os.", "config.", "cfg.", "ctx.", "req.", "opts.", "self.", "this."} {
			if strings.HasPrefix(lowerRef, prefix) {
				return true
			}
		}
	}
	val := trimmed
	if quoted && len(val) >= 2 {
		val = val[1 : len(val)-1]
	}
	if len(val) < 8 || strings.Contains(val, "[REDACTED:") {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(val))
	if nonSecretConstants[lower] {
		return true
	}
	for _, marker := range []string{
		"placeholder", "example", "sample", "dummy",
		"changeme", "change_me", "change-me",
		"replaceme", "replace_me", "replace-me",
		"insert_here", "insert-here", "redacted",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	if strings.HasPrefix(lower, "your_") || strings.HasPrefix(lower, "your-") ||
		strings.HasPrefix(lower, "todo_") || strings.HasPrefix(lower, "todo-") ||
		strings.HasSuffix(lower, "_todo") || strings.HasSuffix(lower, "-todo") {
		return true
	}
	return isPascalCasePlaceholder(val)
}

func isShortPlainWord(val string) bool {
	if len(val) >= 20 {
		return false
	}
	var upperCount, lowerCount int
	for i := range len(val) {
		c := val[i]
		switch {
		case c >= 'a' && c <= 'z':
			lowerCount++
		case c >= 'A' && c <= 'Z':
			upperCount++
		default:
			return false
		}
	}
	return !(upperCount >= 2 && lowerCount >= 2)
}

func validateAuthHeaderMatch(match string) bool {
	fields := strings.Fields(match)
	if len(fields) == 0 {
		return false
	}
	val := fields[len(fields)-1]
	if isPlaceholderOrNonSecretValue(val, false) {
		return false
	}
	return !isShortPlainWord(val)
}

func extractAssignmentValue(match string) (val string, quoted bool, ok bool) {
	cleaned := strings.TrimRight(match, "\r")
	idx := strings.IndexAny(cleaned, ":=")
	if idx < 0 || idx+1 >= len(cleaned) {
		return "", false, false
	}
	rhs := strings.TrimSpace(cleaned[idx+1:])
	if rhs == "" {
		return "", false, false
	}
	quote := rhs[0]
	if quote == '"' || quote == '\'' || quote == '`' {
		end := strings.IndexByte(rhs[1:], quote)
		if end < 0 {
			return "", false, false
		}
		return rhs[:end+2], true, true
	}
	if quote == '[' {
		if end := findClosingBracket(rhs); end >= 0 {
			return rhs[:end+1], false, true
		}
	}
	if commentIdx := strings.Index(rhs, " #"); commentIdx >= 0 {
		rhs = strings.TrimSpace(rhs[:commentIdx])
	} else if commentIdx := strings.Index(rhs, "\t#"); commentIdx >= 0 {
		rhs = strings.TrimSpace(rhs[:commentIdx])
	}
	return rhs, false, rhs != ""
}

func validateHighConfidenceAssignmentMatch(match string) bool {
	val, quoted, ok := extractAssignmentValue(match)
	if !ok {
		return false
	}
	return !isPlaceholderOrNonSecretValue(val, quoted)
}

func validateYAMLAssignmentMatch(match string) bool {
	val, quoted, ok := extractAssignmentValue(match)
	if !ok {
		return false
	}
	if isPlaceholderOrNonSecretValue(val, quoted) {
		return false
	}
	if !quoted {
		if items, ok := splitBracketedItems(strings.TrimSpace(val)); ok {
			for _, item := range items {
				itemQuoted := isQuotedScalar(item)
				if isPlaceholderOrNonSecretValue(item, itemQuoted) {
					continue
				}
				if !itemQuoted && yamlDocSchemaWords[strings.ToLower(item)] {
					continue
				}
				return true
			}
			return false
		}
		if yamlDocSchemaWords[strings.ToLower(val)] {
			return false
		}
	}
	return true
}

func applySecretDetector(current string, detector guardedSecretDetector) (string, int) {
	if detector.mayMatch != nil && !detector.mayMatch(current) {
		return current, 0
	}
	replacement := "[REDACTED:" + detector.kind + "]"
	if !detector.replaceGroup1 && detector.validate == nil && !detector.skipMarkdownLink {
		matches := detector.pattern.FindAllStringIndex(current, -1)
		if len(matches) == 0 {
			return current, 0
		}
		return detector.pattern.ReplaceAllString(current, replacement), len(matches)
	}
	submatches := detector.pattern.FindAllStringSubmatchIndex(current, -1)
	if len(submatches) == 0 {
		return current, 0
	}
	var b strings.Builder
	last := 0
	replaced := 0
	for _, m := range submatches {
		start, end := m[0], m[1]
		if detector.replaceGroup1 && len(m) >= 4 && m[2] >= 0 && m[3] >= 0 {
			start, end = m[2], m[3]
		}
		if detector.skipMarkdownLink && end < len(current) && current[end] == '(' {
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
	extraTokens := extraSecretDetectors[:len(extraSecretDetectors)-3]
	extraInline := extraSecretDetectors[len(extraSecretDetectors)-3:]

	out := make([]guardedSecretDetector, 0, len(secretDetectors)+len(extraSecretDetectors)+len(underscoreAdjacentSecretDetectors)+1)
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
			appendDetector(det, nil)
			appendDetector(extraInline[0], validateHighConfidenceAssignmentMatch)
			appendDetector(extraInline[1], validateYAMLAssignmentMatch)
			out = append(out, guardedSecretDetector{
				secretDetector:   extraInline[2],
				mayMatch:         detectorPrefilter(extraInline[2].kind),
				validate:         validateYAMLAssignmentMatch,
				skipMarkdownLink: true,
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

func isASCII(s string) bool {
	for i := range len(s) {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func hasControlOrNUL(s string) bool {
	for i := range len(s) {
		b := s[i]
		if b < 0x20 || b == 0x7f {
			return true
		}
	}
	return false
}

func hasWindowsDriveOrUNC(s string) bool {
	if strings.HasPrefix(s, `\\`) || strings.HasPrefix(s, "//") {
		return true
	}
	if len(s) >= 2 && s[1] == ':' {
		c := s[0]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') {
			return true
		}
	}
	return false
}

// normalizeSensitiveToken applies NFKC normalization, removes invisible
// Unicode format runes (zero-width spaces, BOM, bidi overrides), lowercases,
// and folds Turkish dotted-I decomposition so obfuscated filenames cannot
// bypass sensitive-path rules.
func normalizeSensitiveToken(raw string) string {
	if isASCII(raw) {
		return strings.ToLower(strings.TrimSpace(raw))
	}
	nfkc := norm.NFKC.String(raw)
	var b strings.Builder
	b.Grow(len(nfkc))
	for _, r := range nfkc {
		if unicode.Is(unicode.Cf, r) {
			continue
		}
		b.WriteRune(r)
	}
	lower := strings.ToLower(strings.TrimSpace(b.String()))
	// Go lowercases U+0130 ('İ') to "i\u0307"; fold combining dot above after 'i'.
	return strings.ReplaceAll(lower, "i\u0307", "i")
}

func stripNTFSStreamAndTrailingDots(seg string) string {
	base := seg
	if idx := strings.IndexByte(base, ':'); idx >= 0 {
		base = base[:idx]
	}
	if base == "." || base == ".." {
		return base
	}
	return strings.TrimRight(base, ". ")
}

func isWindowsReservedDeviceName(seg string) bool {
	if seg == "" {
		return false
	}
	stem := normalizeSensitiveToken(seg)
	if stem == "" {
		return false
	}
	if idx := strings.IndexByte(stem, ':'); idx >= 0 {
		stem = stem[:idx]
	}
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		stem = stem[:dot]
	}
	stem = strings.TrimRight(stem, " .")
	return windowsReservedDeviceNames[stem]
}

func isSensitiveDirectoryNameHardened(name string) bool {
	if hasControlOrNUL(name) {
		return true
	}
	lower := stripNTFSStreamAndTrailingDots(normalizeSensitiveToken(name))
	if lower == "" {
		return false
	}
	if sensitiveDirNames[lower] || extraSensitiveDirNames[lower] || isWindowsReservedDeviceName(lower) {
		return true
	}
	return strings.Contains(lower, "secret") ||
		strings.Contains(lower, "credential") ||
		strings.Contains(lower, "token") ||
		strings.Contains(lower, "keychain")
}

func isExtraSensitiveBaseName(lower string) bool {
	if lower == ".envrc" || lower == ".pgpass" || lower == ".htpasswd" || lower == ".my.cnf" {
		return true
	}
	if strings.HasPrefix(lower, ".env-") || strings.HasPrefix(lower, ".env_") || strings.HasPrefix(lower, ".env~") {
		return true
	}
	return isWindowsReservedDeviceName(lower)
}

func isSensitivePathHardened(relPath string) bool {
	if relPath == "" {
		return false
	}
	if hasControlOrNUL(relPath) {
		return true
	}
	if hasWindowsDriveOrUNC(relPath) {
		return true
	}
	slashed := strings.ReplaceAll(relPath, "\\", "/")
	if hasWindowsDriveOrUNC(slashed) {
		return true
	}
	if !isASCII(slashed) {
		nfkcSlashed := strings.ReplaceAll(norm.NFKC.String(slashed), "\\", "/")
		if hasWindowsDriveOrUNC(nfkcSlashed) {
			return true
		}
	}

	rawParts := strings.Split(slashed, "/")
	lastNonEmpty := -1
	for i := len(rawParts) - 1; i >= 0; i-- {
		if strings.TrimSpace(rawParts[i]) != "" {
			lastNonEmpty = i
			break
		}
	}
	if lastNonEmpty < 0 {
		return false
	}

	for i, part := range rawParts {
		normPart := normalizeSensitiveToken(part)
		if normPart == "" || normPart == "." {
			continue
		}
		if normPart == ".." {
			return true
		}
		if strings.Contains(normPart, "::$data") {
			return true
		}
		cleaned := stripNTFSStreamAndTrailingDots(normPart)
		if cleaned == ".." {
			return true
		}
		if isSensitiveDirectoryNameHardened(cleaned) || isWindowsReservedDeviceName(cleaned) {
			return true
		}
		if i == lastNonEmpty {
			if isSensitiveBaseName(cleaned) || isExtraSensitiveBaseName(cleaned) {
				return true
			}
			if cleaned != normPart && (isSensitiveBaseName(normPart) || isExtraSensitiveBaseName(normPart)) {
				return true
			}
		}
	}
	return false
}

func escapesRootHardened(rel string) bool {
	if rel == "" {
		return false
	}
	if hasControlOrNUL(rel) || filepath.IsAbs(rel) || hasWindowsDriveOrUNC(rel) {
		return true
	}
	slashed := strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(slashed, "/") || hasWindowsDriveOrUNC(slashed) {
		return true
	}
	cleaned := path.Clean(slashed)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return true
	}
	if isASCII(slashed) {
		return false
	}
	nfkcCleaned := path.Clean(strings.ReplaceAll(norm.NFKC.String(slashed), "\\", "/"))
	return nfkcCleaned == ".." || strings.HasPrefix(nfkcCleaned, "../")
}

// sanitizeReadError removes filesystem host paths from OS path errors while
// preserving sentinel errors (ErrNotExist, ErrPermission, package sentinels).
func sanitizeReadError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, ErrSensitivePathBlocked),
		errors.Is(err, ErrSymlinkEscapeBlocked),
		errors.Is(err, ErrHardlinkBlocked),
		errors.Is(err, ErrFileTooLarge),
		errors.Is(err, ErrBinaryFile):
		return err
	case isSymlinkLoopErr(err) ||
		strings.Contains(strings.ToLower(err.Error()), "too many links") ||
		strings.Contains(strings.ToLower(err.Error()), "path escapes from parent"):
		return ErrSymlinkEscapeBlocked
	}
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		if pathErr.Err != nil {
			return fmt.Errorf("%s failed: %w", pathErr.Op, pathErr.Err)
		}
		return fmt.Errorf("%s failed", pathErr.Op)
	}
	var linkErr *os.LinkError
	if errors.As(err, &linkErr) {
		if linkErr.Err != nil {
			return fmt.Errorf("%s failed: %w", linkErr.Op, linkErr.Err)
		}
		return fmt.Errorf("%s failed", linkErr.Op)
	}
	return err
}

func pathWithinAnyRoot(roots []string, candidate string) (string, string, bool) {
	cleaned := filepath.Clean(candidate)
	for _, root := range roots {
		rel, err := filepath.Rel(root, cleaned)
		if err == nil && !escapesRoot(rel) {
			return root, rel, true
		}
	}
	return "", "", false
}

// inspectFailedAncestorSymlink walks parent components of cur under matchedRoot
// to detect an ancestor symlink pointing outside root or into a sensitive path
// when the leaf itself does not exist.
func inspectFailedAncestorSymlink(roots []string, matchedRoot, rel string, visited map[string]bool) (nextPath string, classified error, resolved bool) {
	parts := strings.Split(filepath.ToSlash(rel), "/")
	if len(parts) < 2 {
		return "", nil, false
	}
	prefix := matchedRoot
	for i := range len(parts) - 1 {
		prefix = filepath.Join(prefix, parts[i])
		aInfo, aErr := os.Lstat(prefix)
		if aErr != nil {
			return "", nil, false //nolint:nilerr // missing ancestor stops scan so caller handles original error
		}
		if aInfo.Mode()&os.ModeSymlink == 0 {
			continue
		}
		if visited[prefix] {
			return "", ErrSymlinkEscapeBlocked, true
		}
		visited[prefix] = true
		linkTarget, rerr := os.Readlink(prefix)
		if rerr != nil {
			return "", sanitizeReadError(rerr), true
		}
		var resolvedPrefix string
		if filepath.IsAbs(linkTarget) {
			resolvedPrefix = filepath.Clean(linkTarget)
		} else {
			resolvedPrefix = filepath.Clean(filepath.Join(filepath.Dir(prefix), linkTarget))
		}
		pRel, inside := "", false
		if _, r, ok := pathWithinAnyRoot(roots, resolvedPrefix); ok {
			pRel, inside = r, true
		}
		if !inside {
			return "", ErrSymlinkEscapeBlocked, true
		}
		if pRel != "." && (IsSensitivePath(pRel) || IsSensitivePath(filepath.Base(resolvedPrefix))) {
			return "", ErrSensitivePathBlocked, true
		}
		remaining := filepath.Join(parts[i+1:]...)
		next := filepath.Clean(filepath.Join(resolvedPrefix, remaining))
		_, nextRel, nextInside := pathWithinAnyRoot(roots, next)
		if !nextInside || nextRel == "." {
			return "", ErrSymlinkEscapeBlocked, true
		}
		if IsSensitivePath(nextRel) || IsSensitivePath(filepath.Base(next)) {
			return "", ErrSensitivePathBlocked, true
		}
		return next, nil, true
	}
	return "", nil, false
}

// classifyFailedSymlinkRead inspects a failed symlink or path resolution under
// rootDir/realRoot to classify escaping symlinks, symlink cycles, and dangling
// symlinks to sensitive paths without leaking host filesystem paths.
func classifyFailedSymlinkRead(rootDir, realRoot, targetPath string, cause error) error {
	if isSymlinkLoopErr(cause) || strings.Contains(strings.ToLower(cause.Error()), "too many links") {
		return ErrSymlinkEscapeBlocked
	}
	roots := []string{filepath.Clean(realRoot)}
	if cleanRoot := filepath.Clean(rootDir); cleanRoot != roots[0] {
		roots = append(roots, cleanRoot)
	}

	cur := filepath.Clean(targetPath)
	visited := make(map[string]bool, 8)
	for hops := 0; hops <= maxSymlinkResolutionHops; hops++ {
		info, lerr := os.Lstat(cur)
		if lerr != nil {
			matchedRoot, rel, inside := pathWithinAnyRoot(roots, cur)
			if !inside || rel == "." {
				return ErrSymlinkEscapeBlocked
			}
			if IsSensitivePath(rel) || IsSensitivePath(filepath.Base(cur)) {
				return ErrSensitivePathBlocked
			}
			if hops == maxSymlinkResolutionHops {
				return sanitizeReadError(cause)
			}
			if next, classified, ok := inspectFailedAncestorSymlink(roots, matchedRoot, rel, visited); ok {
				if classified != nil {
					return classified
				}
				cur = next
				continue
			}
			return sanitizeReadError(cause)
		}
		if info.Mode()&os.ModeSymlink == 0 {
			if !info.Mode().IsRegular() {
				return ErrSensitivePathBlocked
			}
			return sanitizeReadError(cause)
		}
		if hops == maxSymlinkResolutionHops || visited[cur] {
			return ErrSymlinkEscapeBlocked
		}
		visited[cur] = true

		linkTarget, rerr := os.Readlink(cur)
		if rerr != nil {
			return sanitizeReadError(rerr)
		}
		var next string
		if filepath.IsAbs(linkTarget) {
			next = filepath.Clean(linkTarget)
		} else {
			next = filepath.Clean(filepath.Join(filepath.Dir(cur), linkTarget))
		}
		_, rel, inside := pathWithinAnyRoot(roots, next)
		if !inside || rel == "." {
			return ErrSymlinkEscapeBlocked
		}
		if IsSensitivePath(rel) || IsSensitivePath(filepath.Base(next)) {
			return ErrSensitivePathBlocked
		}
		cur = next
	}
	return ErrSymlinkEscapeBlocked
}

func boundedReadLimit(maxBytes int64) int64 {
	if maxBytes == math.MaxInt64 {
		return math.MaxInt64
	}
	return maxBytes + 1
}

// openAndVerifyConfinedRegularFile opens realRel under realRoot by walking
// every intermediate directory segment individually via os.Root.Lstat +
// os.Root.OpenRoot + os.SameFile so no TOCTOU swap of an intermediate
// directory to an in-root symlink can bypass IsSensitivePath.
func openAndVerifyConfinedRegularFile(realRoot, realRel string, maxBytes int64) (*os.Root, *os.File, os.FileInfo, error) {
	relSlash := filepath.ToSlash(realRel)
	segments := strings.Split(relSlash, "/")
	if len(segments) == 0 {
		return nil, nil, nil, ErrSymlinkEscapeBlocked
	}
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." {
			return nil, nil, nil, ErrSymlinkEscapeBlocked
		}
	}

	curRoot, err := os.OpenRoot(realRoot)
	if err != nil {
		return nil, nil, nil, sanitizeReadError(err)
	}

	for _, dirSeg := range segments[:len(segments)-1] {
		segInfo, lerr := curRoot.Lstat(dirSeg)
		if lerr != nil {
			_ = curRoot.Close()
			return nil, nil, nil, sanitizeReadError(lerr)
		}
		if segInfo.Mode()&os.ModeSymlink != 0 {
			_ = curRoot.Close()
			return nil, nil, nil, ErrSymlinkEscapeBlocked
		}
		if !segInfo.IsDir() {
			_ = curRoot.Close()
			return nil, nil, nil, ErrSensitivePathBlocked
		}
		nextRoot, oerr := curRoot.OpenRoot(dirSeg)
		if oerr != nil {
			_ = curRoot.Close()
			return nil, nil, nil, sanitizeReadError(oerr)
		}
		nextInfo, serr := nextRoot.Stat(".")
		if serr != nil {
			_ = nextRoot.Close()
			_ = curRoot.Close()
			return nil, nil, nil, sanitizeReadError(serr)
		}
		if !os.SameFile(segInfo, nextInfo) {
			_ = nextRoot.Close()
			_ = curRoot.Close()
			return nil, nil, nil, ErrSymlinkEscapeBlocked
		}
		_ = curRoot.Close()
		curRoot = nextRoot
	}

	leaf := segments[len(segments)-1]
	// Pre-open Lstat rejects FIFOs, sockets, devices, directories, and
	// race-swapped symlinks without risking a blocking open(2) call.
	linfo, err := curRoot.Lstat(leaf)
	if err != nil {
		_ = curRoot.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		_ = curRoot.Close()
		return nil, nil, nil, ErrSymlinkEscapeBlocked
	}
	if !linfo.Mode().IsRegular() {
		_ = curRoot.Close()
		return nil, nil, nil, ErrSensitivePathBlocked
	}
	if hasMultipleHardLinks(linfo) {
		_ = curRoot.Close()
		return nil, nil, nil, ErrHardlinkBlocked
	}
	if linfo.Size() > maxBytes {
		_ = curRoot.Close()
		return nil, nil, nil, ErrFileTooLarge
	}

	file, err := openRootFileNonBlocking(curRoot, leaf)
	if err != nil {
		_ = curRoot.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, sanitizeReadError(err)
	}
	if !info.Mode().IsRegular() || !os.SameFile(linfo, info) {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, ErrSensitivePathBlocked
	}
	if hasMultipleHardLinks(info) {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, ErrHardlinkBlocked
	}
	if info.Size() > maxBytes {
		_ = file.Close()
		_ = curRoot.Close()
		return nil, nil, nil, ErrFileTooLarge
	}
	return curRoot, file, info, nil
}

func validateHomeDirectory(rawHome string) (string, error) {
	homeDir := strings.TrimSpace(rawHome)
	if homeDir == "" {
		return "", errors.New("home directory is required")
	}
	if hasControlOrNUL(homeDir) {
		return "", errors.New("home directory contains invalid control characters")
	}
	realHome, err := filepath.EvalSymlinks(homeDir)
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", sanitizeReadError(err))
	}
	realHome = filepath.Clean(realHome)
	info, err := os.Stat(realHome)
	if err != nil {
		return "", fmt.Errorf("stat home directory: %w", sanitizeReadError(err))
	}
	if !info.IsDir() {
		return "", errors.New("home directory must be a directory")
	}
	return realHome, nil
}

func dedupeSourceKinds(sources []SourceKind) []SourceKind {
	seen := make(map[SourceKind]bool, len(sources))
	out := make([]SourceKind, 0, len(sources))
	for _, src := range sources {
		if seen[src] {
			continue
		}
		seen[src] = true
		out = append(out, src)
	}
	return out
}

func canonicalCollisionKey(slashRel string) string {
	if isASCII(slashRel) {
		return strings.ToLower(slashRel)
	}
	return strings.ToLower(norm.NFC.String(slashRel))
}

func sanitizeDisplayText(s string) string {
	clean, _ := sanitizeUntrustedText(s)
	return clean
}

func stripNULAndInvalidUTF8(s string) string {
	if strings.IndexByte(s, 0) >= 0 {
		s = strings.ReplaceAll(s, "\x00", "")
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "")
	}
	return s
}

func replaceNULAndInvalidUTF8WithSpace(s string) string {
	if strings.IndexByte(s, 0) >= 0 {
		s = strings.ReplaceAll(s, "\x00", " ")
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, " ")
	}
	return s
}

// sanitizeUntrustedText redacts secrets BEFORE stripping NUL/invalid UTF-8 so
// word boundaries adjacent to NUL or invalid UTF-8 bytes are preserved, then
// strips NUL/invalid UTF-8 and runs a second redaction pass so removing bad
// bytes can never assemble or expose a raw secret.
func sanitizeUntrustedText(s string) (string, int) {
	first := RedactSecrets(s)
	cleaned := first.Text
	if strings.IndexByte(cleaned, 0) < 0 && utf8.ValidString(cleaned) {
		return cleaned, first.Count
	}
	// Guard against tokens bounded by invalid UTF-8 bytes that might not split
	// on regex word boundaries before normalization.
	spaced := replaceNULAndInvalidUTF8WithSpace(cleaned)
	mid := RedactSecrets(spaced)
	if mid.Count > 0 {
		cleaned = mid.Text
	} else {
		cleaned = stripNULAndInvalidUTF8(cleaned)
	}
	second := RedactSecrets(cleaned)
	return second.Text, first.Count + mid.Count + second.Count
}

func sanitizePathSegments(slashRel string) string {
	parts := strings.Split(slashRel, "/")
	changed := false
	for i, part := range parts {
		if part == "" {
			continue
		}
		cleaned, _ := sanitizeUntrustedText(part)
		if cleaned != part {
			parts[i] = cleaned
			changed = true
		}
	}
	if !changed {
		return slashRel
	}
	return strings.Join(parts, "/")
}

func isSafeImportedRelativePath(rel string) bool {
	if rel == "" || hasControlOrNUL(rel) || !utf8.ValidString(rel) {
		return false
	}
	if escapesRoot(rel) || hasWindowsDriveOrUNC(rel) {
		return false
	}
	slashed := strings.ReplaceAll(rel, "\\", "/")
	for _, seg := range strings.Split(slashed, "/") {
		normSeg := normalizeSensitiveToken(seg)
		if normSeg == ".." {
			return false
		}
	}
	return true
}

func appendUniqueBoundedWarning(warnings []string, msg string, limit int) []string {
	clean := sanitizeDisplayText(msg)
	if slices.Contains(warnings, clean) {
		return warnings
	}
	if len(warnings) >= limit {
		return warnings
	}
	return append(warnings, clean)
}

// sanitizeCandidateForApply redacts and cleans a local copy of the selected
// candidate so caller-supplied or round-tripped ImportPreview structs can never
// smuggle raw secrets, NUL bytes, invalid UTF-8, or path traversals past the
// ApplyImport boundary, without mutating opts.Preview.
func sanitizeCandidateForApply(selected ImportCandidate) ImportCandidate {
	cand := selected
	extraRedactions := 0

	var n int
	cand.ID, n = sanitizeUntrustedText(cand.ID)
	extraRedactions += n

	cleanSource, srcN := sanitizeUntrustedText(string(cand.Source))
	cand.Source = SourceKind(cleanSource)
	extraRedactions += srcN

	cand.Name, n = sanitizeUntrustedText(cand.Name)
	extraRedactions += n

	cand.Description, n = sanitizeUntrustedText(cand.Description)
	extraRedactions += n

	cand.CompiledInstructions, n = sanitizeUntrustedText(cand.CompiledInstructions)
	extraRedactions += n

	cand.MemorySeed, n = sanitizeUntrustedText(cand.MemorySeed)
	extraRedactions += n

	if len(selected.Files) > 0 {
		cleanFiles := make([]ImportedFilePreview, 0, len(selected.Files))
		for _, f := range selected.Files {
			if !isSafeImportedRelativePath(f.RelativePath) {
				continue
			}
			fCopy := f
			fCopy.RelativePath = sanitizePathSegments(fCopy.RelativePath)
			fCopy.PreviewSnippet, n = sanitizeUntrustedText(fCopy.PreviewSnippet)
			extraRedactions += n
			fCopy.Content, n = sanitizeUntrustedText(fCopy.Content)
			extraRedactions += n
			cleanFiles = append(cleanFiles, fCopy)
		}
		cand.Files = cleanFiles
	} else {
		cand.Files = slices.Clone(selected.Files)
	}

	if len(selected.SkippedSensitiveFiles) > 0 {
		cleanSkipped := make([]string, len(selected.SkippedSensitiveFiles))
		for i, s := range selected.SkippedSensitiveFiles {
			cleanSkipped[i] = sanitizePathSegments(s)
		}
		cand.SkippedSensitiveFiles = cleanSkipped
	} else {
		cand.SkippedSensitiveFiles = slices.Clone(selected.SkippedSensitiveFiles)
	}

	if len(selected.Warnings) > 0 {
		warnings := make([]string, len(selected.Warnings))
		for i, w := range selected.Warnings {
			warnings[i], n = sanitizeUntrustedText(w)
			extraRedactions += n
		}
		cand.Warnings = warnings
	} else {
		cand.Warnings = slices.Clone(selected.Warnings)
	}
	cand.TotalRedactions += extraRedactions
	return cand
}
