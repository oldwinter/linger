package uiruntime

import (
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const (
	// MaxTakeoverBoundaryElements caps the number of visible read-only AX
	// elements captured at a human-takeover boundary.
	MaxTakeoverBoundaryElements = 20
	// maxTakeoverFieldRunes bounds individual metadata strings inside a
	// boundary snapshot so oversized titles cannot bloat memory or prompts.
	maxTakeoverFieldRunes = 160
)

// PrivacyExclusionPolicy mirrors the Point & Chat Privacy Shield exclusion
// modes. Any matching rule forces sensitive_skipped=true (fail-closed).
type PrivacyExclusionPolicy string

// PrivacyExclusionBlockAll and PrivacyExclusionNoScreenshot both suppress takeover capture on a match.
const (
	PrivacyExclusionBlockAll     PrivacyExclusionPolicy = "block_all"
	PrivacyExclusionNoScreenshot PrivacyExclusionPolicy = "no_screenshot"
)

// PrivacyExclusionRule represents one user-configured Privacy Shield app or
// window exclusion rule (aligned with Point & Chat Privacy Shield #1952).
type PrivacyExclusionRule struct {
	ID      string                 `json:"id,omitempty"`
	Pattern string                 `json:"pattern"`
	Policy  PrivacyExclusionPolicy `json:"policy,omitempty"`
}

// TakeoverAXElementSummary holds a lightweight read-only summary of one
// visible accessibility element. It intentionally omits raw text input values,
// keystrokes, and clipboard data.
type TakeoverAXElementSummary struct {
	Role     string `json:"role"`
	Title    string `json:"title,omitempty"`
	Label    string `json:"label,omitempty"`
	State    string `json:"state,omitempty"`
	IsSecure bool   `json:"is_secure,omitempty"`
}

// TakeoverBoundarySnapshot captures the lightweight read-only foreground AX
// summary taken immediately before or after a human takeover window.
// BrowserURL is inspected strictly in-memory for privacy evaluation and is
// never serialized, broadcast, or persisted.
type TakeoverBoundarySnapshot struct {
	AppBundleID      string                     `json:"app_bundle_id,omitempty"`
	AppName          string                     `json:"app_name,omitempty"`
	WindowTitle      string                     `json:"window_title,omitempty"`
	Elements         []TakeoverAXElementSummary `json:"elements,omitempty"`
	IsSecureFocused  bool                       `json:"is_secure_focused,omitempty"`
	HasSecureElement bool                       `json:"has_secure_element,omitempty"`
	IsPrivateWindow  bool                       `json:"is_private_window,omitempty"`
	BrowserURL       string                     `json:"-"`
	CapturedAt       time.Time                  `json:"captured_at,omitempty"`
}

// TakeoverPrivacyDecision records whether a boundary snapshot or summary text
// tripped the hard privacy fuse.
type TakeoverPrivacyDecision struct {
	Sensitive bool
	Reason    string
}

var (
	takeoverSensitiveAppTokens = []string{
		"com.1password",
		"com.agilebits",
		"onepassword",
		"1password",
		"com.bitwarden",
		"bitwarden",
		"org.keepassxc",
		"org.keepassx",
		"keepass",
		"com.strongboxsafe",
		"strongbox",
		"com.dashlane",
		"dashlane",
		"com.lastpass",
		"lastpass",
		"com.apple.keychainaccess",
		"keychain access",
		"\u94a5\u5319\u4e32\u8bbf\u95ee",
		"com.apple.passwords",
		"com.apple.securityagent",
		"com.apple.coreauthui",
		"com.apple.coreautha",
		"com.apple.localauthentication",
		"securityagent",
		"coreauthui",
		"coreautha",
		"com.hicknhacksoftware.macpass",
		"macpass",
		"net.antelle.keeweb",
		"keeweb",
		"com.enpass",
		"enpass",
		"com.nordpass",
		"nordpass",
		"com.keepersecurity",
		"keeper security",
		"keeper password",
		"keeper vault",
		"com.protonpass",
		"me.proton.pass",
		"protonpass",
		"proton pass",
		"com.roboform",
		"roboform",
		"com.authy",
		"com.twilio.authy",
		"authy",
		"com.yubico",
		"yubico",
		"seahorse",
		"kwallet",
		"ledger live",
		"trezor",
		"metamask",
		"exodus",
		"phantom wallet",
	}

	takeoverSensitiveAppExactNames = map[string]struct{}{
		"passwords":          {},
		"password":           {},
		"keychain":           {},
		"authenticator":      {},
		"wallet":             {},
		"keeper":             {},
		"\u5bc6\u7801":       {},
		"\u94a5\u5319\u4e32": {},
	}

	// Matches password-manager, vault, and authenticator brand names inside
	// browser window titles, URLs, element labels, or generated summaries.
	takeoverSensitiveBrandPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(1password|onepassword|bitwarden|keepass(?:xc|x)?|strongbox|dashlane|lastpass|enpass|nordpass|proton\s*pass|roboform|macpass|keeweb|keeper\s+(?:security|password|vault)|keychain\s+access|authy|yubico|seahorse|kwallet(?:manager)?|ledger\s+live|trezor|metamask|phantom\s+wallet)\b`),
		regexp.MustCompile("(\u94a5\u5319\u4e32\u8bbf\u95ee)"),
	}

	takeoverPrivateWindowPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(incognito|inprivate|private\s+browsing|private\s+window|tor\s+browser)\b`),
		regexp.MustCompile(`(?i)(?:[\x{2014}\x{2013}-]\s*private(?:\s+window)?|\((?:private|private\s+window)\))\s*$`),
		regexp.MustCompile("(\u65e0\u75d5|\u65e0\u75d5\u6d4f\u89c8|\u9690\u79c1\u6d4f\u89c8|\u9690\u79c1\u7a97\u53e3|\u65e0\u75d5\u6a21\u5f0f|\u79c1\u4eba\u6d4f\u89c8)"),
	}

	takeoverOTPPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(otp|2fa|mfa|totp|one[- ]?time\s+(password|code|pin)|verification\s+code|security\s+code|authenticator|passkey|security\s+key)\b`),
		regexp.MustCompile("(\u9a8c\u8bc1\u7801|\u52a8\u6001\u7801|\u6821\u9a8c\u7801|\u4e8c\u6b21\u9a8c\u8bc1|\u4e24\u6b65\u9a8c\u8bc1|\u8eab\u4efd\u9a8c\u8bc1\u5668|\u5b89\u5168\u5bc6\u94a5)"),
	}

	takeoverPaymentBankingPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(online\s+banking|internet\s+banking|bank\s+login|credit\s+card|debit\s+card|checkout|payment\s+method|wire\s+transfer|paypal|alipay|wechat\s+pay)\b`),
		regexp.MustCompile("(\u7f51\u94f6|\u7f51\u4e0a\u94f6\u884c|\u652f\u4ed8\u5bc6\u7801|\u94f6\u884c\u5361|\u6536\u94f6\u53f0|\u8f6c\u8d26\u786e\u8ba4|\u652f\u4ed8\u5b9d|\u5fae\u4fe1\u652f\u4ed8)"),
	}

	takeoverSecureFieldLabelPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\b(password|passphrase|master\s*password|pin\s*code|cvv|cvc|secret\s*key|recovery\s*key|seed\s*phrase|private\s*key)\b`),
		regexp.MustCompile("(\u5bc6\u7801|\u53e3\u4ee4|\u79c1\u94a5|\u52a9\u8bb0\u8bcd|\u5b89\u5168\u7801)"),
	}

	takeoverSecretTextPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}`),
		regexp.MustCompile(`\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b`),
		regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{16,}\b`),
		regexp.MustCompile(`\bgithub_pat_[A-Za-z0-9_]{16,}\b`),
		regexp.MustCompile(`\bth_(?:agent|run|pat|tok)_[A-Za-z0-9._-]{8,}\b`),
		regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{10,}\b`),
		regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
		regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`),
		regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`),
		regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|authorization|password|passwd|secret)\s*[:=]\s*[^\s,;]{4,}`),
	}

	takeoverPANPattern = regexp.MustCompile(`\b(?:\d[ -]?){13,19}\b`)
)

// SanitizeTakeoverBoundarySnapshot enforces read-only bounds on a boundary
// snapshot (max 20 visible elements, stripped control characters, dropped
// secure element titles/labels while retaining HasSecureElement/IsPrivateWindow
// so the privacy fuse always trips even after truncation or sampling).
func SanitizeTakeoverBoundarySnapshot(raw TakeoverBoundarySnapshot) TakeoverBoundarySnapshot {
	rawDecision := EvaluateTakeoverSnapshotPrivacy(&raw, nil)
	out := TakeoverBoundarySnapshot{
		AppBundleID:      sanitizeTakeoverInlineText(raw.AppBundleID, maxTakeoverFieldRunes),
		AppName:          sanitizeTakeoverInlineText(raw.AppName, maxTakeoverFieldRunes),
		WindowTitle:      sanitizeTakeoverInlineText(raw.WindowTitle, maxTakeoverFieldRunes),
		IsSecureFocused:  raw.IsSecureFocused,
		HasSecureElement: raw.HasSecureElement,
		IsPrivateWindow:  raw.IsPrivateWindow,
		BrowserURL:       sanitizeTakeoverInlineText(raw.BrowserURL, 512),
		CapturedAt:       raw.CapturedAt,
	}
	if rawDecision.Sensitive {
		if rawDecision.Reason == "private_window" {
			out.IsPrivateWindow = true
		} else {
			out.HasSecureElement = true
		}
	}
	if len(raw.Elements) == 0 {
		return out
	}
	limit := min(len(raw.Elements), MaxTakeoverBoundaryElements)
	out.Elements = make([]TakeoverAXElementSummary, 0, limit)
	for i := 0; i < len(raw.Elements); i++ {
		el := raw.Elements[i]
		secure := el.IsSecure || isSecureAXRole(el.Role)
		if secure {
			out.HasSecureElement = true
			if len(out.Elements) < limit {
				out.Elements = append(out.Elements, TakeoverAXElementSummary{
					Role:     sanitizeTakeoverInlineText(el.Role, 64),
					IsSecure: true,
				})
			}
			continue
		}
		if len(out.Elements) >= limit {
			continue
		}
		out.Elements = append(out.Elements, TakeoverAXElementSummary{
			Role:  sanitizeTakeoverInlineText(el.Role, 64),
			Title: sanitizeTakeoverInlineText(el.Title, maxTakeoverFieldRunes),
			Label: sanitizeTakeoverInlineText(el.Label, maxTakeoverFieldRunes),
			State: sanitizeTakeoverInlineText(el.State, 64),
		})
	}
	return out
}

// EvaluateTakeoverSnapshotPrivacy checks all hard privacy fuses against a
// takeover boundary snapshot and user-configured Privacy Shield exclusions.
// Any match returns Sensitive=true so the caller records 0 summary, 0 banner
// prompt, and 0 persisted bytes.
func EvaluateTakeoverSnapshotPrivacy(
	snap *TakeoverBoundarySnapshot,
	exclusions []PrivacyExclusionRule,
) TakeoverPrivacyDecision {
	if snap == nil {
		return TakeoverPrivacyDecision{}
	}
	if snap.IsSecureFocused || snap.HasSecureElement {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_input_field"}
	}
	if snap.IsPrivateWindow {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "private_window"}
	}
	if isSensitiveAppIdentity(snap.AppBundleID, snap.AppName) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "sensitive_app"}
	}
	if matchesPrivacyExclusionRules(snap.AppBundleID, snap.AppName, snap.WindowTitle, snap.BrowserURL, exclusions) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_shield_exclusion"}
	}
	if matchesAnyPattern(snap.WindowTitle, takeoverSensitiveBrandPatterns) ||
		matchesAnyPattern(snap.BrowserURL, takeoverSensitiveBrandPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "sensitive_app"}
	}
	if matchesAnyPattern(snap.WindowTitle, takeoverPrivateWindowPatterns) ||
		matchesAnyPattern(snap.BrowserURL, takeoverPrivateWindowPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "private_window"}
	}
	if matchesAnyPattern(snap.WindowTitle, takeoverSecureFieldLabelPatterns) ||
		matchesAnyPattern(snap.BrowserURL, takeoverSecureFieldLabelPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_field_label"}
	}
	if matchesAnyPattern(snap.WindowTitle, takeoverOTPPatterns) ||
		matchesAnyPattern(snap.BrowserURL, takeoverOTPPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "otp_verification_window"}
	}
	if matchesAnyPattern(snap.WindowTitle, takeoverPaymentBankingPatterns) ||
		matchesAnyPattern(snap.BrowserURL, takeoverPaymentBankingPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_or_banking"}
	}
	if d := EvaluateTakeoverTextPrivacy(snap.WindowTitle); d.Sensitive {
		return d
	}
	if d := EvaluateTakeoverTextPrivacy(snap.BrowserURL); d.Sensitive {
		return d
	}
	for _, el := range snap.Elements {
		if el.IsSecure || isSecureAXRole(el.Role) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_input_field"}
		}
		if matchesPrivacyExclusionText(el.Title, exclusions) ||
			matchesPrivacyExclusionText(el.Label, exclusions) ||
			matchesPrivacyExclusionText(el.State, exclusions) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_shield_exclusion"}
		}
		if matchesAnyPattern(el.Title, takeoverSensitiveBrandPatterns) ||
			matchesAnyPattern(el.Label, takeoverSensitiveBrandPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "sensitive_app"}
		}
		if matchesAnyPattern(el.Title, takeoverPrivateWindowPatterns) ||
			matchesAnyPattern(el.Label, takeoverPrivateWindowPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "private_window"}
		}
		if matchesAnyPattern(el.Title, takeoverSecureFieldLabelPatterns) ||
			matchesAnyPattern(el.Label, takeoverSecureFieldLabelPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_field_label"}
		}
		if matchesAnyPattern(el.Title, takeoverOTPPatterns) ||
			matchesAnyPattern(el.Label, takeoverOTPPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "otp_verification_element"}
		}
		if matchesAnyPattern(el.Title, takeoverPaymentBankingPatterns) ||
			matchesAnyPattern(el.Label, takeoverPaymentBankingPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_or_banking"}
		}
		if d := EvaluateTakeoverTextPrivacy(el.Title); d.Sensitive {
			return d
		}
		if d := EvaluateTakeoverTextPrivacy(el.Label); d.Sensitive {
			return d
		}
		if d := EvaluateTakeoverTextPrivacy(el.State); d.Sensitive {
			return d
		}
	}
	return TakeoverPrivacyDecision{}
}

// EvaluateTakeoverTextPrivacy inspects free-form text (window title, element
// text, or generated hint summary) for secrets, tokens, private keys, or
// payment card numbers.
func EvaluateTakeoverTextPrivacy(text string) TakeoverPrivacyDecision {
	if strings.TrimSpace(text) == "" {
		return TakeoverPrivacyDecision{}
	}
	if matchesAnyPattern(text, takeoverSecretTextPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "secret_token_detected"}
	}
	if containsValidPaymentCardNumber(text) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_card_detected"}
	}
	return TakeoverPrivacyDecision{}
}

// evaluateTakeoverSummaryTextPrivacy re-checks synthesized or persisted hint
// summary text across all high-risk categories (secrets, PAN, OTP, secure
// field labels, payment/banking, and private browsing).
func evaluateTakeoverSummaryTextPrivacy(text string) TakeoverPrivacyDecision {
	if d := EvaluateTakeoverTextPrivacy(text); d.Sensitive {
		return d
	}
	if matchesAnyPattern(text, takeoverOTPPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "otp_verification_window"}
	}
	if matchesAnyPattern(text, takeoverSecureFieldLabelPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_field_label"}
	}
	if matchesAnyPattern(text, takeoverPaymentBankingPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_or_banking"}
	}
	if matchesAnyPattern(text, takeoverSensitiveBrandPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "sensitive_app"}
	}
	if matchesAnyPattern(text, takeoverPrivateWindowPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "private_window"}
	}
	return TakeoverPrivacyDecision{}
}

func isSecureAXRole(role string) bool {
	low := strings.ToLower(strings.TrimSpace(role))
	if low == "" {
		return false
	}
	switch low {
	case "axsecuretextfield", "securetextfield", "secure_text_field",
		"password", "passwordfield", "axpasswordfield", "input[type=password]":
		return true
	}
	return strings.Contains(low, "secure") && (strings.Contains(low, "text") || strings.Contains(low, "field") || strings.Contains(low, "input"))
}

func isSensitiveAppIdentity(bundleID, appName string) bool {
	rawBundle := strings.ToLower(strings.TrimSpace(bundleID))
	rawName := strings.ToLower(strings.TrimSpace(appName))
	baseName := strings.TrimSuffix(strings.TrimSuffix(rawName, ".app"), ".exe")
	candidates := []string{rawBundle, rawName, baseName}
	for _, c := range candidates {
		if c == "" {
			continue
		}
		if _, exact := takeoverSensitiveAppExactNames[c]; exact {
			return true
		}
		for _, tok := range takeoverSensitiveAppTokens {
			if strings.Contains(c, tok) {
				return true
			}
		}
	}
	return false
}

func matchesPrivacyExclusionText(text string, rules []PrivacyExclusionRule) bool {
	return matchesPrivacyExclusionRules("", "", text, "", rules)
}

func matchesPrivacyExclusionRules(bundleID, appName, windowTitle, browserURL string, rules []PrivacyExclusionRule) bool {
	if len(rules) == 0 {
		return false
	}
	fields := make([]string, 0, 5)
	for _, raw := range []string{bundleID, appName, windowTitle, browserURL} {
		if low := strings.ToLower(strings.TrimSpace(raw)); low != "" {
			fields = append(fields, low)
		}
	}
	if rawURL := strings.TrimSpace(browserURL); rawURL != "" {
		if parsed, err := url.Parse(rawURL); err == nil {
			if host := strings.ToLower(strings.TrimSpace(parsed.Hostname())); host != "" {
				fields = append(fields, host)
			}
		}
	}
	for _, rule := range rules {
		pat := strings.ToLower(strings.TrimSpace(rule.Pattern))
		if pat == "" {
			continue
		}
		// Wildcard fail-closed rules match unconditionally, even if all target
		// fields are empty.
		if pat == "*" {
			return true
		}
		// Any policy (block_all, no_screenshot, or unspecified) fails closed.
		for _, f := range fields {
			if matchCaseInsensitivePattern(pat, f) {
				return true
			}
		}
	}
	return false
}

func matchCaseInsensitivePattern(pattern, target string) bool {
	pat := strings.ToLower(strings.TrimSpace(pattern))
	tgt := strings.ToLower(strings.TrimSpace(target))
	if pat == "" || tgt == "" {
		return false
	}
	if pat == "*" || pat == tgt {
		return true
	}
	if strings.ContainsAny(pat, "*?") {
		if matched, err := path.Match(pat, tgt); err == nil && matched {
			return true
		}
		return wildcardMatch(pat, tgt)
	}
	return strings.Contains(tgt, pat)
}

func wildcardMatch(pattern, text string) bool {
	p := []rune(pattern)
	t := []rune(text)
	pi, ti := 0, 0
	starIdx, matchIdx := -1, 0
	for ti < len(t) {
		if pi < len(p) && (p[pi] == '?' || p[pi] == t[ti]) {
			pi++
			ti++
		} else if pi < len(p) && p[pi] == '*' {
			starIdx = pi
			matchIdx = ti
			pi++
		} else if starIdx != -1 {
			pi = starIdx + 1
			matchIdx++
			ti = matchIdx
		} else {
			return false
		}
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

func matchesAnyPattern(text string, patterns []*regexp.Regexp) bool {
	if strings.TrimSpace(text) == "" {
		return false
	}
	for _, re := range patterns {
		if re.MatchString(text) {
			return true
		}
	}
	return false
}

func containsValidPaymentCardNumber(text string) bool {
	matches := takeoverPANPattern.FindAllString(text, -1)
	for _, m := range matches {
		digits := make([]int, 0, 19)
		for i := 0; i < len(m); i++ {
			if m[i] >= '0' && m[i] <= '9' {
				if len(digits) == cap(digits) {
					digits = nil
					break
				}
				digits = append(digits, int(m[i]-'0'))
			}
		}
		if len(digits) >= 13 && luhnValid(digits) {
			return true
		}
	}
	return false
}

func luhnValid(digits []int) bool {
	sum := 0
	double := false
	for i := len(digits) - 1; i >= 0; i-- {
		d := digits[i]
		if double {
			d *= 2
			if d > 9 {
				d -= 9
			}
		}
		sum += d
		double = !double
	}
	return sum > 0 && sum%10 == 0
}

func sanitizeTakeoverInlineText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(raw), maxRunes*4))
	prevSpace := true
	count := 0
	for _, r := range raw {
		if r == '\r' || r == '\n' || r == '\t' || unicode.IsSpace(r) {
			if !prevSpace {
				if count >= maxRunes {
					break
				}
				b.WriteByte(' ')
				count++
				prevSpace = true
			}
			continue
		}
		if unicode.IsControl(r) {
			continue
		}
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(strings.TrimSpace(s))
	if len(runes) <= maxRunes {
		return string(runes)
	}
	return strings.TrimSpace(string(runes[:maxRunes]))
}
