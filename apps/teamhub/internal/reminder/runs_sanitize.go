package reminder

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/secguard-go/fence"
)

const (
	maxRunSummaryRunes        = agentruntimestate.MaxRoutineRunTextRunes
	maxRunErrorRunes          = agentruntimestate.MaxRoutineRunTextRunes
	maxRunPayloadSummaryRunes = agentruntimestate.MaxRoutineRunTextRunes
	redactedRunValue          = "[REDACTED]"
)

var (
	runSecretIngestPathPattern  = regexp.MustCompile(`(?i)/hooks/v1/[^\s"'<>)}\]]+`)
	runSecretWebhookIDPattern   = regexp.MustCompile(`(?i)\bwh_[0-9a-f]{16,32}\b`)
	runSecretWebhookSecPattern  = regexp.MustCompile(`(?i)\bwhsec_[A-Za-z0-9+/=_-]{6,}`)
	runSecretBearerPattern      = regexp.MustCompile(`(?i)\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}`)
	runSecretBasicPattern       = regexp.MustCompile(`(?i)\bbasic[ \t]+[A-Za-z0-9+/]{4,}={0,2}`)
	runSecretAWSAKIAPattern     = regexp.MustCompile(`(?i)\bakia[a-z0-9_-]{8,}`)
	runSecretAWSTempPattern     = regexp.MustCompile(`\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b`)
	runSecretGitHubTokenPattern = regexp.MustCompile(`(?i)\b(?:github_pat_[a-z0-9_]{6,}|(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,})`)
	runSecretOpenAIKeyPattern   = regexp.MustCompile(`(?i)\bsk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}`)
	runSecretStripeKeyPattern   = regexp.MustCompile(`(?i)\b(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}`)
	runSecretPEMPattern         = regexp.MustCompile(`(?i)-----begin [a-z0-9 -]*private key(?: block)?-----`)
	runWebhookSubjectPrefix     = regexp.MustCompile(`(?i)^wh_[0-9a-f]{16,32}:`)
)

func truncateRunText(raw string, limit int) string {
	return agentruntimestate.TruncateRoutineRunText(raw, limit)
}

// SanitizeTriggerPayloadSummary recursively redacts secrets, credentials,
// ingest URLs, and real webhook IDs from a trigger payload summary and clamps
// it to the 500 Unicode rune ceiling with guaranteed valid UTF-8.
func SanitizeTriggerPayloadSummary(raw string, extraSecretTokens ...string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		var parsed any
		if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
			redacted := redactRunPayloadValue(parsed, extraSecretTokens...)
			if encoded, mErr := json.Marshal(redacted); mErr == nil {
				return truncateRunText(fence.NeutralizeTags(string(encoded)), maxRunPayloadSummaryRunes)
			}
		}
	}
	cleaned := redactRunTextSecrets(trimmed, extraSecretTokens...)
	return truncateRunText(fence.NeutralizeTags(cleaned), maxRunPayloadSummaryRunes)
}

// RedactTriggerPayloadMap recursively redacts sensitive keys and secret-bearing
// values inside nested maps and slices before serialization into routine_runs.
func RedactTriggerPayloadMap(input map[string]any, extraSecretTokens ...string) map[string]any {
	if len(input) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(input))
	for key, val := range input {
		if isSensitiveRunPayloadKey(key) {
			out[key] = redactedRunValue
			continue
		}
		out[key] = redactRunPayloadValue(val, extraSecretTokens...)
	}
	return out
}

func redactRunPayloadValue(v any, extraSecretTokens ...string) any {
	switch x := v.(type) {
	case map[string]any:
		return RedactTriggerPayloadMap(x, extraSecretTokens...)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = redactRunPayloadValue(elem, extraSecretTokens...)
		}
		return out
	case string:
		return redactRunTextSecrets(x, extraSecretTokens...)
	default:
		return v
	}
}

func redactRunTextSecrets(raw string, extraSecretTokens ...string) string {
	s := strings.ToValidUTF8(raw, "")
	s = strings.ReplaceAll(s, "\x00", "")
	for _, token := range extraSecretTokens {
		tok := strings.TrimSpace(token)
		if tok == "" {
			continue
		}
		s = replaceCaseInsensitive(s, tok, redactedRunValue)
	}
	for _, pat := range []*regexp.Regexp{
		runSecretIngestPathPattern,
		runSecretWebhookSecPattern,
		runSecretWebhookIDPattern,
		runSecretBearerPattern,
		runSecretBasicPattern,
		runSecretAWSAKIAPattern,
		runSecretAWSTempPattern,
		runSecretGitHubTokenPattern,
		runSecretOpenAIKeyPattern,
		runSecretStripeKeyPattern,
		runSecretPEMPattern,
	} {
		s = pat.ReplaceAllString(s, redactedRunValue)
	}
	return s
}

func replaceCaseInsensitive(haystack, needle, replacement string) string {
	if needle == "" || haystack == "" {
		return haystack
	}
	lowerNeedle := strings.ToLower(needle)
	// Fast path using UTF-8-safe rune scanning when case folding might change byte length.
	lowerHay := strings.ToLower(haystack)
	if len(lowerHay) != len(haystack) {
		if strings.Contains(lowerHay, lowerNeedle) {
			return replacement
		}
		return haystack
	}
	var b strings.Builder
	b.Grow(len(haystack))
	pos := 0
	for {
		idx := strings.Index(lowerHay[pos:], lowerNeedle)
		if idx < 0 {
			b.WriteString(haystack[pos:])
			break
		}
		b.WriteString(haystack[pos : pos+idx])
		b.WriteString(replacement)
		pos += idx + len(lowerNeedle)
	}
	return b.String()
}

func isSensitiveRunPayloadKey(key string) bool {
	for _, segment := range strings.Split(key, ".") {
		lower := strings.ToLower(strings.TrimSpace(segment))
		if lower == "" {
			continue
		}
		for _, sub := range []string{
			"secret", "password", "passwd", "passphrase", "authorization",
			"cookie", "signature", "apikey", "api_key", "api-key",
			"ingest_path", "ingest_url", "callback_url", "webhook_url",
			"hook_id", "hookid", "webhook_id", "webhookid",
			"private_key", "private-key", "access_key", "access-key",
			"credential", "x-hub-sig",
		} {
			if strings.Contains(lower, sub) {
				return true
			}
		}
		words := splitRunPayloadIdentifierWords(segment)
		for i, w := range words {
			switch w {
			case "secret", "secrets", "password", "passwd", "passphrase", "pwd",
				"authorization", "auth", "cookie", "cookies",
				"token", "tokens", "signature", "signatures",
				"credential", "credentials", "bearer", "jwt":
				return true
			}
			if i+1 < len(words) {
				next := words[i+1]
				if (w == "api" || w == "private" || w == "access" || w == "signing" || w == "encryption") && next == "key" {
					return true
				}
				if (w == "ingest" && (next == "path" || next == "url")) ||
					((w == "callback" || w == "webhook") && (next == "url" || next == "id")) ||
					(w == "hook" && next == "id") {
					return true
				}
			}
		}
	}
	return false
}

func splitRunPayloadIdentifierWords(s string) []string {
	var words []string
	var cur []rune
	flush := func() {
		if len(cur) > 0 {
			words = append(words, strings.ToLower(string(cur)))
			cur = cur[:0]
		}
	}
	runes := []rune(s)
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			continue
		}
		if len(cur) > 0 && unicode.IsUpper(r) {
			prev := runes[i-1]
			nextLower := i+1 < len(runes) && unicode.IsLower(runes[i+1])
			if unicode.IsLower(prev) || unicode.IsDigit(prev) || (unicode.IsUpper(prev) && nextLower) {
				flush()
			}
		}
		cur = append(cur, r)
	}
	flush()
	return words
}

func sanitizeRunSubject(raw, webhookEndpointID string) string {
	cleaned := sanitizeOnceWaitHeaderField(raw)
	if webhookEndpointID != "" {
		prefix := strings.ToLower(strings.TrimSpace(webhookEndpointID)) + ":"
		if strings.HasPrefix(strings.ToLower(cleaned), prefix) {
			cleaned = cleaned[len(prefix):]
		}
	}
	cleaned = runWebhookSubjectPrefix.ReplaceAllString(cleaned, "")
	cleaned = redactRunTextSecrets(cleaned, webhookEndpointID)
	if utf8.RuneCountInString(cleaned) > 200 {
		cleaned = string([]rune(cleaned)[:200])
	}
	return strings.TrimSpace(cleaned)
}

func projectOnceWaitTriggerPayloadSummary(event OnceWaitEvent) string {
	projected := map[string]any{}
	if source := sanitizeOnceWaitHeaderField(event.Source); source != "" {
		projected["source"] = source
	}
	if kind := sanitizeOnceWaitHeaderField(event.EventKind); kind != "" {
		projected["event"] = redactRunTextSecrets(kind, event.WebhookEndpointID)
	}
	if subject := sanitizeRunSubject(event.Key, event.WebhookEndpointID); subject != "" {
		projected["subject"] = subject
	}
	if conclusion := NormalizeWorkflowConclusion(event.Conclusion); conclusion != "" {
		projected["conclusion"] = conclusion
	}
	redacted := RedactTriggerPayloadMap(projected, event.WebhookEndpointID)
	encoded, err := json.Marshal(redacted)
	if err != nil {
		return ""
	}
	return truncateRunText(fence.NeutralizeTags(string(encoded)), maxRunPayloadSummaryRunes)
}

func projectWatchPRTriggerPayloadSummary(ev WatchPREvent, tr WatchPRTransition) string {
	projected := map[string]any{
		"source": "github",
	}
	if kind := sanitizeOnceWaitHeaderField(ev.EventKind); kind != "" {
		projected["event"] = redactRunTextSecrets(kind, ev.WebhookEndpoint)
	}
	if subject := sanitizeRunSubject(ev.PRSubject, ev.WebhookEndpoint); subject != "" {
		projected["subject"] = subject
	}
	if tr.Action != "" {
		projected["action"] = string(tr.Action)
	}
	if cls := sanitizeOnceWaitHeaderField(tr.Classification); cls != "" {
		projected["classification"] = cls
	}
	if sha := shortSHA(sanitizeOnceWaitHeaderField(tr.NextState.LastHeadSHA)); sha != "" {
		projected["head_sha"] = sha
	}
	if conclusion := NormalizeWorkflowConclusion(ev.CheckConclusion); conclusion != "" {
		projected["conclusion"] = conclusion
	}
	redacted := RedactTriggerPayloadMap(projected, ev.WebhookEndpoint)
	encoded, err := json.Marshal(redacted)
	if err != nil {
		return ""
	}
	return truncateRunText(fence.NeutralizeTags(string(encoded)), maxRunPayloadSummaryRunes)
}
