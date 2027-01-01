package webhook

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"pgregory.net/rapid"
)

// Un-prefiltered reference implementations mirror the original direct regex
// evaluation order and normalization forms so differential tests prove exact
// equivalence (zero false negatives and zero behavioral drift).

func refContainsSecretMaterial(raw string) bool {
	trimmed := strings.TrimSpace(sanitizeWebhookString(raw))
	if trimmed == "" {
		return false
	}
	if refContainsSecretMaterialCandidate(trimmed) {
		return true
	}
	normalized := strings.TrimSpace(normalizeObfuscatedMaterial(trimmed))
	if normalized != "" && normalized != trimmed && refContainsSecretMaterialCandidate(normalized) {
		return true
	}
	spaced := strings.TrimSpace(normalizeWhitespaceToSpace(normalized))
	return spaced != "" && spaced != normalized && spaced != trimmed && refContainsSecretMaterialCandidate(spaced)
}

func refContainsSecretMaterialCandidate(trimmed string) bool {
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "whsec_") ||
		refContainsIngestPathMaterial(trimmed) ||
		strings.Contains(lower, "github_pat_") ||
		strings.HasPrefix(lower, "bearer ") ||
		strings.HasPrefix(lower, "bearer-") {
		return true
	}
	return secretBearerInlinePattern.MatchString(trimmed) ||
		secretAWSAKIAPattern.MatchString(trimmed) ||
		secretAWSTempKeyPattern.MatchString(trimmed) ||
		secretGitHubTokenPattern.MatchString(trimmed) ||
		secretOpenAIKeyPattern.MatchString(trimmed) ||
		secretStripeKeyPattern.MatchString(trimmed) ||
		secretPEMPrivatePattern.MatchString(trimmed) ||
		refContainsBasicAuthMaterial(trimmed) ||
		refContainsExtendedSecretPatterns(trimmed)
}

func refContainsBasicAuthMaterial(trimmed string) bool {
	lowerTrimmed := strings.ToLower(trimmed)
	matches := secretBasicAuthPattern.FindAllStringSubmatch(trimmed, -1)
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		token := m[1]
		if decodesToBasicCredentials(token) {
			return true
		}
		if len(token) >= 16 && isLikelyOpaqueBasicToken(token) {
			return true
		}
		if strings.HasPrefix(lowerTrimmed, "basic ") &&
			strings.TrimSpace(trimmed[len("basic "):]) == token &&
			isLikelyOpaqueBasicToken(token) {
			return true
		}
	}
	return false
}

func refContainsExtendedSecretPatterns(cleaned string) bool {
	return secretLinearTokenPattern.MatchString(cleaned) ||
		secretSlackTokenPattern.MatchString(cleaned) ||
		secretGitLabPATPattern.MatchString(cleaned) ||
		secretURLCredentialsPattern.MatchString(cleaned) ||
		secretBearerMultilinePattern.MatchString(cleaned)
}

func refContainsWebhookIDMaterial(raw string) bool {
	cleaned := sanitizeWebhookString(raw)
	if secretWebhookIDPattern.MatchString(cleaned) || secretWebhookIDLoosePattern.MatchString(cleaned) {
		return true
	}
	normalized := normalizeObfuscatedMaterial(cleaned)
	if normalized != cleaned && (secretWebhookIDPattern.MatchString(normalized) || secretWebhookIDLoosePattern.MatchString(normalized)) {
		return true
	}
	spaced := normalizeWhitespaceToSpace(normalized)
	return secretWebhookIDSplitPattern.MatchString(spaced)
}

func refContainsIngestPathMaterial(raw string) bool {
	cleaned := sanitizeWebhookString(raw)
	if refMatchIngestPathCandidate(cleaned) {
		return true
	}
	normalized := normalizeObfuscatedMaterial(cleaned)
	if normalized != cleaned && refMatchIngestPathCandidate(normalized) {
		return true
	}
	compact := stripWhitespaceAndControls(normalized)
	if compact != normalized && refMatchIngestPathCandidate(compact) {
		return true
	}
	return false
}

func refMatchIngestPathCandidate(s string) bool {
	if s == "" {
		return false
	}
	if secretIngestPathPattern.MatchString(s) {
		return true
	}
	lower := strings.ToLower(s)
	return strings.Contains(lower, "/hooks/v1/") || strings.Contains(lower, "/v0/webhooks/ingest/")
}

func refContainsNormalizedToken(value, secretToken string) bool {
	cleanedToken := strings.ToLower(strings.TrimSpace(stripInvisibleFormatRunes(sanitizeWebhookString(secretToken))))
	if cleanedToken == "" || value == "" {
		return false
	}
	cleanedVal := sanitizeWebhookString(value)
	if strings.Contains(strings.ToLower(cleanedVal), cleanedToken) {
		return true
	}
	normalizedVal := normalizeObfuscatedMaterial(cleanedVal)
	if normalizedVal != cleanedVal && strings.Contains(strings.ToLower(normalizedVal), cleanedToken) {
		return true
	}
	compactToken := stripWhitespaceAndControls(cleanedToken)
	if compactToken == "" {
		return false
	}
	compactVal := strings.ToLower(stripWhitespaceAndControls(normalizedVal))
	return strings.Contains(compactVal, compactToken)
}

func refRedactAgentText(value string, extraSecretTokens ...string) string {
	if value == "" {
		return ""
	}
	cleaned := strings.ToValidUTF8(value, "")
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	for _, token := range extraSecretTokens {
		if refContainsNormalizedToken(cleaned, token) {
			return RedactedPreviewValue
		}
	}
	if refContainsSecretMaterial(cleaned) ||
		refContainsWebhookIDMaterial(cleaned) ||
		refContainsIngestPathMaterial(cleaned) ||
		secretWebhookSecPattern.MatchString(cleaned) {
		return RedactedPreviewValue
	}
	return cleaned
}

func refRedactSubjectKey(subject string, subjectFromPaths ...string) string {
	if strings.TrimSpace(subject) == "" {
		return ""
	}
	for _, path := range subjectFromPaths {
		if strings.TrimSpace(path) != "" && isSensitivePreviewKey(path) {
			return RedactedPreviewValue
		}
	}
	if refContainsSecretMaterial(subject) || refContainsWebhookIDMaterial(subject) {
		return RedactedPreviewValue
	}
	return subject
}

func refRedactPreviewMap(m map[string]any) map[string]any {
	if len(m) == 0 {
		return map[string]any{}
	}
	out := make(map[string]any, len(m))
	for k, v := range m {
		safeKey := refRedactAgentText(k)
		if isSensitivePreviewKey(k) || safeKey != k {
			out[safeKey] = RedactedPreviewValue
			continue
		}
		redactedVal := refRedactPreviewValue(v)
		if existing, exists := out[safeKey]; exists && existing == RedactedPreviewValue {
			continue
		}
		out[safeKey] = redactedVal
	}
	return out
}

func refRedactPreviewValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		return refRedactPreviewMap(x)
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = refRedactPreviewValue(elem)
		}
		return out
	case string:
		cleaned := sanitizeWebhookString(x)
		if refContainsSecretMaterial(cleaned) ||
			refContainsWebhookIDMaterial(cleaned) ||
			refContainsIngestPathMaterial(cleaned) ||
			secretWebhookSecPattern.MatchString(cleaned) {
			return RedactedPreviewValue
		}
		return x
	default:
		return v
	}
}

func refRedactSensitiveTokenInMap(m map[string]any, secretToken string) map[string]any {
	if len(m) == 0 {
		return m
	}
	token := strings.ToLower(strings.TrimSpace(secretToken))
	out := make(map[string]any, len(m))
	for k, v := range m {
		safeKey := refRedactSensitiveMapKey(k, token)
		redactedVal := refRedactSensitiveTokenValue(v, token)
		if safeKey != k {
			out[safeKey] = RedactedPreviewValue
			continue
		}
		if existing, exists := out[safeKey]; exists && existing == RedactedPreviewValue {
			continue
		}
		out[safeKey] = redactedVal
	}
	return out
}

func refRedactSensitiveMapKey(key, lowerToken string) string {
	if lowerToken != "" && strings.Contains(strings.ToLower(key), lowerToken) {
		return RedactedPreviewValue
	}
	return refRedactAgentText(key, lowerToken)
}

func refRedactSensitiveTokenValue(v any, lowerToken string) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, elem := range x {
			safeKey := refRedactSensitiveMapKey(k, lowerToken)
			redactedElem := refRedactSensitiveTokenValue(elem, lowerToken)
			if safeKey != k {
				out[safeKey] = RedactedPreviewValue
				continue
			}
			if existing, exists := out[safeKey]; exists && existing == RedactedPreviewValue {
				continue
			}
			out[safeKey] = redactedElem
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = refRedactSensitiveTokenValue(elem, lowerToken)
		}
		return out
	case string:
		if lowerToken != "" && strings.Contains(strings.ToLower(x), lowerToken) {
			return RedactedPreviewValue
		}
		return refRedactAgentText(x, lowerToken)
	default:
		return v
	}
}

func TestFoldASCIILowerForPrefilterExhaustiveUnicode(t *testing.T) {
	t.Parallel()

	// Exhaustively prove across all 1,114,112 Unicode code points that:
	// 1. Every rune whose RE2 (?i) SimpleFold cycle hits an ASCII letter folds to
	//    that exact lowercase ASCII letter under foldASCIILowerForPrefilter.
	// 2. U+017F (long s -> 's') and U+212A (Kelvin sign -> 'k') are the ONLY
	//    non-ASCII runes in all of Unicode that SimpleFold to any ASCII rune.
	// 3. U+0130 (dotted I -> 'i') and U+212A (Kelvin sign -> 'k') are the ONLY
	//    non-ASCII runes whose unicode.ToLower reaches any ASCII rune, and
	//    foldForPrefilter tracks both accurately.
	// 4. invisibleFormatPrefixMask covers 100% of isInvisibleFormatRune runes.
	for r := rune(0); r <= unicode.MaxRune; r++ {
		var asciiTarget rune
		for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
			if f >= 'a' && f <= 'z' {
				asciiTarget = f
				break
			}
			if f >= 'A' && f <= 'Z' {
				asciiTarget = f + ('a' - 'A')
				break
			}
		}
		if r >= 0x80 && asciiTarget != 0 {
			if r != '\u017f' && r != '\u212a' {
				t.Fatalf("unexpected non-ASCII rune U+%04X SimpleFolds to ASCII %q; update foldASCIILowerForPrefilter", r, asciiTarget)
			}
			got := foldASCIILowerForPrefilter(string(r))
			if got != string(asciiTarget) {
				t.Fatalf("foldASCIILowerForPrefilter(U+%04X) = %q, want %q", r, got, string(asciiTarget))
			}
		} else if r >= 'A' && r <= 'Z' {
			got := foldASCIILowerForPrefilter(string(r))
			want := string(r + ('a' - 'A'))
			if got != want {
				t.Fatalf("foldASCIILowerForPrefilter(%q) = %q, want %q", r, got, want)
			}
		}

		if r >= 0x80 {
			if lo := unicode.ToLower(r); lo < 0x80 {
				if r != '\u0130' && r != '\u212a' {
					t.Fatalf("unexpected non-ASCII rune U+%04X ToLower maps to ASCII %q; update foldForPrefilter", r, lo)
				}
				folded, _, hasKelvin, hasDottedI := foldForPrefilter(string(r))
				if r == '\u0130' && !hasDottedI {
					t.Fatalf("foldForPrefilter(U+0130) did not set hasDottedI")
				}
				if r == '\u212a' && (!hasKelvin || folded != "k") {
					t.Fatalf("foldForPrefilter(U+212A) = (%q, hasKelvin=%v), want (\"k\", true)", folded, hasKelvin)
				}
			}
		}

		if isInvisibleFormatRune(r) {
			var buf [utf8.UTFMax]byte
			n := utf8.EncodeRune(buf[:], r)
			if n < 2 {
				t.Fatalf("invisible format rune U+%04X encoded to %d bytes", r, n)
			}
			mask := invisibleFormatPrefixMask[buf[0]]
			if mask&(uint64(1)<<(buf[1]&0x3f)) == 0 {
				t.Fatalf("invisibleFormatPrefixMask missed invisible rune U+%04X (utf8=%x)", r, buf[:n])
			}
		}
	}

	// Verify foldASCIILowerForPrefilter handles mixed ASCII + CJK + long s + Kelvin sign.
	got := foldASCIILowerForPrefilter("\u4f60\u597d A\u212aIA \u017f\u212a-proj \u017f\u017f")
	want := "\u4f60\u597d akia sk-proj ss"
	if got != want {
		t.Fatalf("foldASCIILowerForPrefilter mixed = %q, want %q", got, want)
	}
}

func TestWebhookRedactionDifferentialAdversarial(t *testing.T) {
	t.Parallel()

	const customToken = "wh_0123456789abcdef0123456789abcdef"

	// All 15 secret families, Unicode RE2 case-folding adversarial cases,
	// whitespace/percent obfuscation, exact redacted sentinel vs sentinel+secret,
	// and benign near-misses.
	cases := []struct {
		name           string
		input          string
		wantRedacted   bool
		checkSecretMat bool // also verify containsSecretMaterial == wantRedacted
	}{
		// 1. AWS AKIA (including Kelvin sign U+212A folding to 'k')
		{name: "aws_akia", input: "AKIAIOSFODNN7EXAMPLE", wantRedacted: true, checkSecretMat: true},
		{name: "aws_akia_kelvin", input: "A\u212aIAIOSFODNN7EXAMPLE", wantRedacted: true, checkSecretMat: true},
		{name: "aws_akia_cjk_embedded", input: "\u4f60\u597d A\u212aIAIOSFODNN7EXAMPLE \u4e16\u754c", wantRedacted: true, checkSecretMat: true},
		// 2. AWS temporary keys (case-sensitive ASIA/ABIA/ACCA)
		{name: "aws_asia", input: "key=ASIAIOSFODNN7EXAMPLE", wantRedacted: true, checkSecretMat: true},
		{name: "aws_abia", input: "ABIA1234567890ABCDEF", wantRedacted: true, checkSecretMat: true},
		{name: "aws_acca", input: "ACCA1234567890ABCDEF", wantRedacted: true, checkSecretMat: true},
		{name: "aws_asia_lower_benign", input: "asia1234567890abcdef", wantRedacted: false, checkSecretMat: true},
		// 3. GitHub tokens (including U+017F for ghs_ and U+0130 for github_pat_)
		{name: "github_ghp", input: "ghp_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "github_gho", input: "gho_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "github_ghu", input: "ghu_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "github_ghs", input: "ghs_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "github_ghr", input: "ghr_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "github_ghs_long_s", input: "gh\u017f_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "github_pat", input: "github_pat_11AAAAAA0000000000_secret", wantRedacted: true, checkSecretMat: true},
		{name: "github_pat_dotted_i", input: "g\u0130thub_pat_11AAAAAA0000000000_secret", wantRedacted: true, checkSecretMat: true},
		// 4. OpenAI keys (including U+017F and U+212A variants + benign near-misses)
		{name: "openai_sk", input: "sk-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "openai_sk_proj", input: "sk-proj-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "openai_sk_long_s", input: "\u017fk-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "openai_sk_kelvin", input: "s\u212a-proj-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "openai_sk_both_folds", input: "\u017f\u212a-ant-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "openai_sk_cjk_prefix", input: "\u4e2dsk-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "openai_near_miss_desk", input: "desk-lamp-1234567890", wantRedacted: false, checkSecretMat: true},
		{name: "openai_near_miss_long_s_prefix", input: "\u017fsk-1234567890abcdef", wantRedacted: false, checkSecretMat: true},
		{name: "openai_near_miss_short", input: "sk-1234567", wantRedacted: false, checkSecretMat: true},
		// 5. Stripe keys (including U+017F / U+212A)
		{name: "stripe_sk_live", input: "sk_live_51abc1234567890", wantRedacted: true, checkSecretMat: true},
		{name: "stripe_sk_test", input: "sk_test_51abc1234567890", wantRedacted: true, checkSecretMat: true},
		{name: "stripe_rk_live", input: "rk_live_51abc1234567890", wantRedacted: true, checkSecretMat: true},
		{name: "stripe_rk_test", input: "rk_test_51abc1234567890", wantRedacted: true, checkSecretMat: true},
		{name: "stripe_unicode_fold", input: "\u017f\u212a_te\u017ft_51abc1234567890", wantRedacted: true, checkSecretMat: true},
		// 6. PEM private keys (including U+212A and Unicode whitespace)
		{name: "pem_rsa", input: "-----BEGIN RSA PRIVATE KEY-----\nMIIE", wantRedacted: true, checkSecretMat: true},
		{name: "pem_kelvin_key", input: "-----BEGIN RSA PRIVATE \u212aEY-----", wantRedacted: true, checkSecretMat: true},
		{name: "pem_unicode_space", input: "-----BEGIN\u00a0RSA\nPRIVATE\tKEY-----", wantRedacted: true, checkSecretMat: true},
		{name: "pem_cert_benign", input: "-----BEGIN CERTIFICATE-----\nMIIB", wantRedacted: false, checkSecretMat: true},
		// 7. Linear tokens
		{name: "linear_api", input: "lin_api_AbCdEf1234567890", wantRedacted: true, checkSecretMat: true},
		{name: "linear_oauth", input: "lin_oauth_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		// 8. Slack tokens (including U+017F for xoxs-)
		{name: "slack_xoxb", input: "xoxb-1234567890-abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "slack_xoxs_long_s", input: "xox\u017f-1234567890-abcdef", wantRedacted: true, checkSecretMat: true},
		// 9. GitLab PAT
		{name: "gitlab_pat", input: "glpat-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		// 10. Bearer (inline, multiline, space+newline, Unicode space, leading control)
		{name: "bearer_inline", input: "auth Bearer eyJhbGciOiJIUzI1NiJ9", wantRedacted: true, checkSecretMat: true},
		{name: "bearer_multiline", input: "auth Bearer\neyJhbGciOiJIUzI1NiJ9", wantRedacted: true, checkSecretMat: true},
		{name: "bearer_space_then_newline", input: "auth Bearer \neyJhbGciOiJIUzI1NiJ9", wantRedacted: true, checkSecretMat: true},
		{name: "bearer_nbsp", input: "auth Bearer\u00a0eyJhbGciOiJIUzI1NiJ9", wantRedacted: true, checkSecretMat: true},
		{name: "bearer_leading_ctrl", input: "\x01Bearer short", wantRedacted: true, checkSecretMat: true},
		// 11. Basic auth (valid creds, opaque, Unicode fold, multiline, leading/trailing control, repeated basic)
		{name: "basic_creds", input: "Basic dXNlcjpwYXNz", wantRedacted: true, checkSecretMat: true},
		{name: "basic_long_s", input: "Ba\u017fic dXNlcjpwYXNz", wantRedacted: true, checkSecretMat: true},
		{name: "basic_newline", input: "Basic\ndXNlcjpwYXNz", wantRedacted: true, checkSecretMat: true},
		{name: "basic_tab_opaque_prefix", input: "Basic\tabcdef12", wantRedacted: true, checkSecretMat: true},
		{name: "basic_tab_long_s_opaque", input: "Basic\t\u017fBa\u017fic ", wantRedacted: true, checkSecretMat: true},
		{name: "basic_nbsp", input: "Basic\u00a0dXNlcjpwYXNz", wantRedacted: true, checkSecretMat: true},
		{name: "basic_trailing_ctrl", input: "Basic abcdef12\x01", wantRedacted: true, checkSecretMat: true},
		{name: "basic_leading_ctrl", input: "\x01Basic abcdef12", wantRedacted: true, checkSecretMat: true},
		{name: "basic_repeated_consumed_by_re2", input: "basic basic dXNlcjpwYXNz", wantRedacted: false, checkSecretMat: true},
		{name: "basic_repeated_double_space", input: "basic basic  basic dXNlcjpwYXNz", wantRedacted: true, checkSecretMat: true},
		{name: "basic_benign_prose", input: "Basic plan upgraded cleanly", wantRedacted: false, checkSecretMat: true},
		// 12. URL credentials
		{name: "url_creds", input: "https://deploy:s3cr3t@hooks.example.com/v1", wantRedacted: true, checkSecretMat: true},
		{name: "url_creds_after_false_scheme", input: "https://a://u:p@h", wantRedacted: true, checkSecretMat: true},
		{name: "url_benign_with_email", input: "see https://example.com/a:b/c and ops@example.com", wantRedacted: false, checkSecretMat: true},
		// 13. Ingest paths (raw, Unicode folded, whitespace-split, percent-encoded)
		{name: "ingest_hooks_v1", input: "/hooks/v1/slug123", wantRedacted: true, checkSecretMat: true},
		{name: "ingest_hooks_long_s_with_slug", input: "/hook\u017f/v1/slug123", wantRedacted: true, checkSecretMat: true},
		{name: "ingest_hooks_long_s_no_slug", input: "/hook\u017f/v1/", wantRedacted: false, checkSecretMat: true},
		{name: "ingest_hooks_long_s_trailing_nbsp", input: "/hook\u017f/v1/\u00a0", wantRedacted: true, checkSecretMat: false},
		{name: "ingest_hooks_kelvin_no_slug", input: "/hoo\u212as/v1/", wantRedacted: true, checkSecretMat: true},
		{name: "ingest_v0_dotted_i", input: "/v0/webhooks/\u0130ngest/slug", wantRedacted: true, checkSecretMat: true},
		{name: "ingest_v0_kelvin_split", input: "/v0/\nwebhoo\u212as/\u3000ingest/slug", wantRedacted: true, checkSecretMat: true},
		// 14. Webhook signing secrets (including U+017F)
		{name: "whsec_plain", input: "whsec_1234567890", wantRedacted: true, checkSecretMat: true},
		{name: "whsec_long_s_full", input: "wh\u017fec_1234567890", wantRedacted: true, checkSecretMat: false},
		{name: "whsec_long_s_too_short", input: "wh\u017fec_123", wantRedacted: false, checkSecretMat: true},
		{name: "whsec_long_s_no_word_boundary", input: "awh\u017fec_1234567890", wantRedacted: false, checkSecretMat: true},
		// 15. Webhook IDs and whitespace-split webhook IDs
		{name: "wh_id_16", input: "wh_0123456789abcdef", wantRedacted: true, checkSecretMat: false},
		{name: "wh_id_32", input: "wh_0123456789abcdef0123456789abcdef", wantRedacted: true, checkSecretMat: false},
		{name: "wh_id_15_benign", input: "wh_0123456789abcde", wantRedacted: false, checkSecretMat: false},
		{name: "wh_id_33_contiguous_benign", input: "wh_fedcba9876543210fedcba9876543210f", wantRedacted: false, checkSecretMat: false},
		{name: "wh_id_split_tabs_newlines", input: "___w\th\r\n_\t0123\n4567 89ab\u3000cdef___", wantRedacted: true, checkSecretMat: false},
		{name: "wh_id_split_16_space_more_hex", input: "w h _ 0123456789abcdef 0123456789abcdef0123", wantRedacted: true, checkSecretMat: false},
		{name: "wh_id_split_15_space_20_contiguous_benign", input: "w h _ 0123456789abcde 0123456789abcdef0123", wantRedacted: false, checkSecretMat: false},
		{name: "wh_id_split_15_space_16", input: "w h _ 0123456789abcde 0123456789abcdef", wantRedacted: true, checkSecretMat: false},
		{name: "wh_id_hex_prefix_benign", input: "awh_0123456789abcdef", wantRedacted: false, checkSecretMat: false},
		{name: "wh_id_cjk_prefix", input: "\u4e2dw h _ 0123 4567 89ab cdef", wantRedacted: true, checkSecretMat: false},
		// 16. Exact redacted sentinel vs sentinel + secret
		{name: "exact_redacted_sentinel", input: RedactedPreviewValue, wantRedacted: false, checkSecretMat: true},
		{name: "sentinel_plus_github_secret", input: RedactedPreviewValue + " ghp_1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "sentinel_plus_openai_secret", input: RedactedPreviewValue + " sk-proj-1234567890abcdef", wantRedacted: true, checkSecretMat: true},
		{name: "sentinel_plus_webhook_id", input: RedactedPreviewValue + " wh_0123456789abcdef", wantRedacted: true, checkSecretMat: false},
		{name: "sentinel_with_spaces_benign", input: " " + RedactedPreviewValue + " ", wantRedacted: false, checkSecretMat: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got, want := containsSecretMaterial(tc.input), refContainsSecretMaterial(tc.input); got != want {
				t.Errorf("containsSecretMaterial(%q) = %v, ref = %v", tc.input, got, want)
			}
			if tc.checkSecretMat && containsSecretMaterial(tc.input) != tc.wantRedacted {
				t.Errorf("containsSecretMaterial(%q) = %v, want %v", tc.input, containsSecretMaterial(tc.input), tc.wantRedacted)
			}
			if got, want := containsWebhookIDMaterial(tc.input), refContainsWebhookIDMaterial(tc.input); got != want {
				t.Errorf("containsWebhookIDMaterial(%q) = %v, ref = %v", tc.input, got, want)
			}
			if got, want := containsIngestPathMaterial(tc.input), refContainsIngestPathMaterial(tc.input); got != want {
				t.Errorf("containsIngestPathMaterial(%q) = %v, ref = %v", tc.input, got, want)
			}
			if got, want := containsExtendedSecretPatterns(tc.input), refContainsExtendedSecretPatterns(tc.input); got != want {
				t.Errorf("containsExtendedSecretPatterns(%q) = %v, ref = %v", tc.input, got, want)
			}
			if got, want := containsBasicAuthMaterial(tc.input), refContainsBasicAuthMaterial(tc.input); got != want {
				t.Errorf("containsBasicAuthMaterial(%q) = %v, ref = %v", tc.input, got, want)
			}

			gotAgent := RedactAgentText(tc.input, customToken)
			wantAgent := refRedactAgentText(tc.input, customToken)
			if gotAgent != wantAgent {
				t.Errorf("RedactAgentText(%q) = %q, ref = %q", tc.input, gotAgent, wantAgent)
			}
			if tc.wantRedacted && gotAgent != RedactedPreviewValue {
				t.Errorf("RedactAgentText(%q) = %q, want %q", tc.input, gotAgent, RedactedPreviewValue)
			}
			if !tc.wantRedacted && tc.input != RedactedPreviewValue && gotAgent == RedactedPreviewValue {
				t.Errorf("RedactAgentText(%q) over-redacted benign input", tc.input)
			}

			if got, want := RedactSubjectKey(tc.input), refRedactSubjectKey(tc.input); got != want {
				t.Errorf("RedactSubjectKey(%q) = %q, ref = %q", tc.input, got, want)
			}

			// Verify map redaction + single-pass redactPreviewMapWithToken parity.
			m := map[string]any{"msg": tc.input}
			gotPreview := RedactPreviewMap(m)
			wantPreview := refRedactPreviewMap(m)
			if gotPreview["msg"] != wantPreview["msg"] {
				t.Errorf("RedactPreviewMap(%q) = %v, ref = %v", tc.input, gotPreview["msg"], wantPreview["msg"])
			}
			gotTwoStage := RedactSensitiveTokenInMap(gotPreview, customToken)
			wantTwoStage := refRedactSensitiveTokenInMap(wantPreview, customToken)
			gotSinglePass := redactPreviewMapWithToken(m, customToken)
			if gotTwoStage["msg"] != wantTwoStage["msg"] || gotSinglePass["msg"] != wantTwoStage["msg"] {
				t.Errorf("map redaction mismatch for %q: twoStage=%v singlePass=%v ref=%v",
					tc.input, gotTwoStage["msg"], gotSinglePass["msg"], wantTwoStage["msg"])
			}
		})
	}
}

func TestPropertyWebhookRedactionDifferentialEquivalence(t *testing.T) {
	t.Parallel()

	t.Run("secret_and_obfuscated_strings", func(t *testing.T) {
		fragments := []string{
			" ", "\t", "\n", "\r\n", "\u00a0", "\u3000", "\x01",
			"\u200b", "\ufe0f", "\u3164", "\u017f", "\u212a", "\u0130",
			"\u4f60\u597d", "\U0001f680",
			"plain_text ", "desk-lamp-123456 ", "95% done ", "alice@example.com ",
			"https://example.com/a:b ", "://u:p@h ", "://", "@", ":",
			"basic ", "Basic\t", "Basic\n", "Basic\u00a0", "Ba\u017fic ",
			"dXNlcjpwYXNz", "plan", "AbCdEf1234567890",
			"bearer ", "Bearer-", "Bearer\n", "Bearer\u00a0", "eyJhbGciOiJIUzI1NiJ9",
			"AKIA", "A\u212aIA", "ASIA", "ABIA", "ACCA", "1234567890ABCDEF",
			"ghp_", "ghs_", "gh\u017f_", "github_pat_", "g\u0130thub_pat_",
			"sk-", "sk-proj-", "\u017fk-", "s\u212a-", "\u017f\u212a-",
			"sk_live_", "rk_test_", "\u017f\u212a_te\u017ft_",
			"-----BEGIN ", "RSA ", "PRIVATE ", "KEY-----", "\u212aEY-----",
			"lin_api_", "lin_oauth_", "xoxb-", "xox\u017f-", "glpat-",
			"whsec_", "wh\u017fec_", "wh_", "w h _ ", "0123456789abcdef",
			"/hooks/v1/", "/hook\u017f/v1/", "/v0/webhooks/ingest/", "/v0/webhooks/\u0130ngest/",
			"%5F", "%20", "%255F", "%E2%80%8B", "%40",
			RedactedPreviewValue,
		}
		tokens := []string{
			"",
			"wh_0123456789abcdef",
			"tok_custom_99887766",
			"secretword",
			"a\u200bb",
			"foo bar",
			"\u4e2d\u6587tok",
		}

		rapid.Check(t, func(t *rapid.T) {
			nParts := rapid.IntRange(0, 7).Draw(t, "nParts")
			var b strings.Builder
			for i := range nParts {
				b.WriteString(rapid.SampledFrom(fragments).Draw(t, fmt.Sprintf("part_%d", i)))
			}
			raw := b.String()
			tok := rapid.SampledFrom(tokens).Draw(t, "token")

			if got, want := containsSecretMaterial(raw), refContainsSecretMaterial(raw); got != want {
				t.Fatalf("containsSecretMaterial(%q) = %v, ref = %v", raw, got, want)
			}
			if got, want := containsSecretMaterialCandidate(raw), refContainsSecretMaterialCandidate(raw); got != want {
				t.Fatalf("containsSecretMaterialCandidate(%q) = %v, ref = %v", raw, got, want)
			}
			if got, want := containsExtendedSecretPatterns(raw), refContainsExtendedSecretPatterns(raw); got != want {
				t.Fatalf("containsExtendedSecretPatterns(%q) = %v, ref = %v", raw, got, want)
			}
			if got, want := containsBasicAuthMaterial(raw), refContainsBasicAuthMaterial(raw); got != want {
				t.Fatalf("containsBasicAuthMaterial(%q) = %v, ref = %v", raw, got, want)
			}
			if got, want := containsWebhookIDMaterial(raw), refContainsWebhookIDMaterial(raw); got != want {
				t.Fatalf("containsWebhookIDMaterial(%q) = %v, ref = %v", raw, got, want)
			}
			if got, want := containsIngestPathMaterial(raw), refContainsIngestPathMaterial(raw); got != want {
				t.Fatalf("containsIngestPathMaterial(%q) = %v, ref = %v", raw, got, want)
			}
			if got, want := containsNormalizedToken(raw, tok), refContainsNormalizedToken(raw, tok); got != want {
				t.Fatalf("containsNormalizedToken(%q, %q) = %v, ref = %v", raw, tok, got, want)
			}
			if got, want := RedactAgentText(raw, tok), refRedactAgentText(raw, tok); got != want {
				t.Fatalf("RedactAgentText(%q, %q) = %q, ref = %q", raw, tok, got, want)
			}
			if got, want := RedactSubjectKey(raw), refRedactSubjectKey(raw); got != want {
				t.Fatalf("RedactSubjectKey(%q) = %q, ref = %q", raw, got, want)
			}
		})
	})

	t.Run("split_webhook_id_edge_cases", func(t *testing.T) {
		alphabet := []string{
			"w", "W", "h", "H", "_", " ", "\t", "\n", "\r\n", "\u00a0", "\u3000", "\x01",
			"0", "9", "a", "f", "A", "F", "g", "z", "\u4e2d",
			"0123", "4567", "89ab", "cdef", "0123456789abcdef",
		}
		rapid.Check(t, func(t *rapid.T) {
			nParts := rapid.IntRange(0, 14).Draw(t, "nParts")
			var b strings.Builder
			for i := range nParts {
				b.WriteString(rapid.SampledFrom(alphabet).Draw(t, fmt.Sprintf("seg_%d", i)))
			}
			s := b.String()
			got := matchesWebhookIDSplit(s)
			want := secretWebhookIDSplitPattern.MatchString(normalizeWhitespaceToSpace(s))
			if got != want {
				t.Fatalf("matchesWebhookIDSplit(%q) = %v, ref = %v", s, got, want)
			}
		})
	})

	t.Run("nested_maps_and_two_stage_redaction", func(t *testing.T) {
		keys := []string{
			"title", "body", "note", "secret", "api_key", "headers.authorization",
			"wh_0123456789abcdef", "whsec_secretkey123", RedactedPreviewValue,
		}
		vals := []string{
			"benign text",
			"\u4f60\u597d\u4e16\u754c 50% done",
			RedactedPreviewValue,
			RedactedPreviewValue + " ghp_1234567890abcdef",
			"AKIAIOSFODNN7EXAMPLE",
			"A\u212aIAIOSFODNN7EXAMPLE",
			"\u017fk-proj-1234567890abcdef",
			"w\th\n_ 0123 4567 89ab cdef",
			"https://u:p@example.com/cb",
			"Basic dXNlcjpwYXNz",
			"Basic plan upgraded",
			"tok_custom_99887766",
		}
		const secretToken = "tok_custom_99887766"

		rapid.Check(t, func(t *rapid.T) {
			doc := map[string]any{}
			nTop := rapid.IntRange(1, 4).Draw(t, "nTop")
			for i := range nTop {
				k := rapid.SampledFrom(keys).Draw(t, fmt.Sprintf("k_%d", i))
				switch rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("kind_%d", i)) {
				case 0:
					doc[k] = rapid.SampledFrom(vals).Draw(t, fmt.Sprintf("v_%d", i))
				case 1:
					doc[k] = map[string]any{
						rapid.SampledFrom(keys).Draw(t, fmt.Sprintf("nk_%d", i)): rapid.SampledFrom(vals).Draw(t, fmt.Sprintf("nv_%d", i)),
					}
				default:
					doc[k] = []any{
						rapid.SampledFrom(vals).Draw(t, fmt.Sprintf("av0_%d", i)),
						map[string]any{
							rapid.SampledFrom(keys).Draw(t, fmt.Sprintf("ak_%d", i)): rapid.SampledFrom(vals).Draw(t, fmt.Sprintf("av1_%d", i)),
						},
					}
				}
			}

			gotPreview, _ := json.Marshal(RedactPreviewMap(doc))
			wantPreview, _ := json.Marshal(refRedactPreviewMap(doc))
			if string(gotPreview) != string(wantPreview) {
				t.Fatalf("RedactPreviewMap mismatch:\ngot:  %s\nwant: %s", gotPreview, wantPreview)
			}

			gotTwoStage, _ := json.Marshal(RedactSensitiveTokenInMap(RedactPreviewMap(doc), secretToken))
			gotSinglePass, _ := json.Marshal(redactPreviewMapWithToken(doc, secretToken))
			wantTwoStage, _ := json.Marshal(refRedactSensitiveTokenInMap(refRedactPreviewMap(doc), secretToken))
			if string(gotTwoStage) != string(wantTwoStage) {
				t.Fatalf("RedactSensitiveTokenInMap(RedactPreviewMap) mismatch:\ngot:  %s\nwant: %s", gotTwoStage, wantTwoStage)
			}
			if string(gotSinglePass) != string(wantTwoStage) {
				t.Fatalf("redactPreviewMapWithToken mismatch:\ngot:  %s\nwant: %s", gotSinglePass, wantTwoStage)
			}
		})
	})
}

// TestWebhookRedactionPrefilterZeroRegexOnBenignProse intentionally omits
// t.Parallel() so it observes exact redactionRegexInvocations counts without
// concurrent interference and uses allocation bounds instead of wall-clock
// thresholds so it stays deterministic on slow CI runners.
func TestWebhookRedactionPrefilterZeroRegexOnBenignProse(t *testing.T) {
	const hookID = "wh_0123456789abcdef0123456789abcdef"

	benignPayloads := []struct {
		name string
		body string
	}{
		{name: "64KB_BenignASCII", body: makeBenignASCIIPayload(64 << 10)},
		{name: "256KB_BenignASCII", body: makeBenignASCIIPayload(256 << 10)},
		{name: "1MiB_BenignASCII", body: makeBenignASCIIPayload(MaxInboundBodyBytes)},
		{name: "1MiB_BenignUTF8CJK", body: makeBenignUTF8CJKPayload(MaxInboundBodyBytes)},
	}

	for _, tc := range benignPayloads {
		before := redactionRegexInvocations.Load()
		doc := map[string]any{"event": "release.published", "body": tc.body}
		preview := RedactPreviewMap(doc)
		twoStage := RedactSensitiveTokenInMap(preview, hookID)
		singlePass := redactPreviewMapWithToken(doc, hookID)
		if preview["body"] != tc.body || twoStage["body"] != tc.body || singlePass["body"] != tc.body {
			t.Fatalf("%s: benign payload was unexpectedly redacted", tc.name)
		}
		if containsSecretMaterial(tc.body) || containsWebhookIDMaterial(tc.body) || containsIngestPathMaterial(tc.body) {
			t.Fatalf("%s: direct detectors falsely flagged benign payload", tc.name)
		}
		if got := RedactAgentText(tc.body, hookID); got != tc.body {
			t.Fatalf("%s: RedactAgentText altered benign payload", tc.name)
		}
		after := redactionRegexInvocations.Load()
		if delta := after - before; delta != 0 {
			t.Fatalf("%s: expected 0 regex invocations on benign prose, got %d", tc.name, delta)
		}
	}

	// Prove the regex invocation counter is live when real secret material appears.
	beforeSecret := redactionRegexInvocations.Load()
	secretBody := makeSecretBearingPayload(64 << 10)
	if got := RedactAgentText(secretBody, hookID); got != RedactedPreviewValue {
		t.Fatalf("secret-bearing payload was not redacted: got len=%d", len(got))
	}
	if delta := redactionRegexInvocations.Load() - beforeSecret; delta == 0 {
		t.Fatal("expected >0 regex invocations for secret-bearing payload")
	}

	// Verify O(1) allocation count across payload sizes (eliminating per-occurrence
	// regex and base64 heap churn on 1 MiB prose).
	asciiDoc := map[string]any{"event": "release.published", "body": makeBenignASCIIPayload(MaxInboundBodyBytes)}
	cjkDoc := map[string]any{"event": "release.published", "body": makeBenignUTF8CJKPayload(MaxInboundBodyBytes)}
	asciiAllocs := testing.AllocsPerRun(3, func() {
		benchmarkRedactionSink = RedactSensitiveTokenInMap(RedactPreviewMap(asciiDoc), hookID)
	})
	cjkAllocs := testing.AllocsPerRun(3, func() {
		benchmarkRedactionSink = RedactSensitiveTokenInMap(RedactPreviewMap(cjkDoc), hookID)
	})
	if asciiAllocs > 32 {
		t.Fatalf("1MiB benign ASCII two-stage redaction allocated %.0f objects/op, want <= 32", asciiAllocs)
	}
	if cjkAllocs > 32 {
		t.Fatalf("1MiB benign UTF-8/CJK two-stage redaction allocated %.0f objects/op, want <= 32", cjkAllocs)
	}
}
