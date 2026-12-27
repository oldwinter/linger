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
	// PrivacyVerdict carries an optional precomputed privacy verdict computed
	// during a single streaming capture/sanitize pass over the full raw AX
	// boundary so downstream consumers avoid repeated full AX scans.
	PrivacyVerdict *TakeoverPrivacyDecision `json:"-"`

	sanitized              bool
	elementsBuiltInCleared bool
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

	// Byte-level Aho-Corasick prefilters guarantee O(len(text)) zero-allocation
	// fast rejection on benign AX rows. Any hit (including Unicode simple-fold
	// characters U+017F and U+212A) falls through to the authoritative regex
	// slices so privacy verdicts and reasons remain 100% identical.
	takeoverAnySensitiveTextMatcher = newASCIIFoldByteMatcher([]string{
		// Brands
		"1password", "onepassword", "bitwarden", "keepass", "strongbox",
		"dashlane", "lastpass", "enpass", "nordpass", "proton",
		"roboform", "macpass", "keeweb", "keeper", "keychain",
		"authy", "yubico", "seahorse", "kwallet", "ledger",
		"trezor", "metamask", "phantom", "\u94a5\u5319\u4e32\u8bbf\u95ee",
		// Private windows
		"incognito", "inprivate", "private", "browser",
		"\u65e0\u75d5", "\u9690\u79c1", "\u79c1\u4eba\u6d4f\u89c8",
		// OTP / 2FA
		"otp", "2fa", "mfa", "code", "pin", "authenticator", "passkey", "security",
		"\u9a8c\u8bc1\u7801", "\u52a8\u6001\u7801", "\u6821\u9a8c\u7801",
		"\u4e8c\u6b21\u9a8c\u8bc1", "\u4e24\u6b65\u9a8c\u8bc1",
		"\u8eab\u4efd\u9a8c\u8bc1\u5668", "\u5b89\u5168\u5bc6\u94a5",
		// Payment / banking
		"bank", "card", "checkout", "payment", "transfer", "paypal", "alipay", "wechat",
		"\u7f51\u94f6", "\u7f51\u4e0a\u94f6\u884c", "\u652f\u4ed8\u5bc6\u7801",
		"\u94f6\u884c\u5361", "\u6536\u94f6\u53f0", "\u8f6c\u8d26\u786e\u8ba4",
		"\u652f\u4ed8\u5b9d", "\u5fae\u4fe1\u652f\u4ed8",
		// Secure field labels
		"password", "passphrase", "cvv", "cvc", "secret", "recovery", "seed",
		"\u5bc6\u7801", "\u53e3\u4ee4", "\u79c1\u94a5", "\u52a9\u8bb0\u8bcd", "\u5b89\u5168\u7801",
		// Secret tokens
		"bearer", "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
		"th_", "xox", "akia", "eyj", "key", "token", "authorization", "passwd",
		// Unicode SimpleFold characters that fold into ASCII letters ('s', 'k')
		"\u017f", "\u212a",
	})

	takeoverSecretTextMatcher = newASCIIFoldByteMatcher([]string{
		"bearer", "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_",
		"th_", "xox", "akia", "eyj", "private", "key", "token", "secret",
		"authorization", "password", "passwd", "\u017f", "\u212a",
	})
)

const minTakeoverSecretTextBytes = 11

// asciiFoldByteMatcher is a compact deterministic Aho-Corasick automaton over
// UTF-8 bytes with ASCII A-Z folded to a-z.
type asciiFoldByteMatcher struct {
	next  [][256]uint16
	match []bool
}

func newASCIIFoldByteMatcher(patterns []string) *asciiFoldByteMatcher {
	m := &asciiFoldByteMatcher{
		next:  make([][256]uint16, 1),
		match: make([]bool, 1),
	}
	for _, pat := range patterns {
		if pat == "" {
			continue
		}
		state := uint16(0)
		for i := 0; i < len(pat); i++ {
			b := foldASCIIByte(pat[i])
			nxt := m.next[state][b]
			if nxt == 0 {
				nxt = uint16(len(m.next))
				m.next[state][b] = nxt
				m.next = append(m.next, [256]uint16{})
				m.match = append(m.match, false)
			}
			state = nxt
		}
		m.match[state] = true
	}

	fail := make([]uint16, len(m.next))
	queue := make([]uint16, 0, len(m.next))
	for b := 0; b < 256; b++ {
		if nxt := m.next[0][b]; nxt != 0 {
			queue = append(queue, nxt)
		}
	}
	for head := 0; head < len(queue); head++ {
		u := queue[head]
		fu := fail[u]
		if m.match[fu] {
			m.match[u] = true
		}
		for b := 0; b < 256; b++ {
			v := m.next[u][b]
			if v != 0 {
				fail[v] = m.next[fu][b]
				queue = append(queue, v)
			} else {
				m.next[u][b] = m.next[fu][b]
			}
		}
	}
	return m
}

func foldASCIIByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func (m *asciiFoldByteMatcher) MatchString(s string) bool {
	state := uint16(0)
	for i := 0; i < len(s); i++ {
		state = m.next[state][foldASCIIByte(s[i])]
		if m.match[state] {
			return true
		}
	}
	return false
}

type compiledPrivacyExclusions struct {
	blockAll bool
	patterns []string
}

func compilePrivacyExclusions(rules []PrivacyExclusionRule) compiledPrivacyExclusions {
	if len(rules) == 0 {
		return compiledPrivacyExclusions{}
	}
	out := compiledPrivacyExclusions{
		patterns: make([]string, 0, len(rules)),
	}
	for _, rule := range rules {
		pat := strings.ToLower(strings.TrimSpace(rule.Pattern))
		if pat == "" {
			continue
		}
		if pat == "*" {
			out.blockAll = true
			return out
		}
		out.patterns = append(out.patterns, pat)
	}
	return out
}

func (e compiledPrivacyExclusions) empty() bool {
	return !e.blockAll && len(e.patterns) == 0
}

func (e compiledPrivacyExclusions) matchText(raw string) bool {
	if e.blockAll {
		return true
	}
	if len(e.patterns) == 0 {
		return false
	}
	tgt := strings.ToLower(strings.TrimSpace(raw))
	if tgt == "" {
		return false
	}
	for _, pat := range e.patterns {
		if matchNormalizedPattern(pat, tgt) {
			return true
		}
	}
	return false
}

func (e compiledPrivacyExclusions) matchMetadata(bundleID, appName, windowTitle, browserURL string) bool {
	if e.blockAll {
		return true
	}
	if len(e.patterns) == 0 {
		return false
	}
	var fields [5]string
	n := 0
	for _, raw := range [4]string{bundleID, appName, windowTitle, browserURL} {
		if low := strings.ToLower(strings.TrimSpace(raw)); low != "" {
			fields[n] = low
			n++
		}
	}
	if rawURL := strings.TrimSpace(browserURL); rawURL != "" {
		if parsed, err := url.Parse(rawURL); err == nil {
			if host := strings.ToLower(strings.TrimSpace(parsed.Hostname())); host != "" {
				fields[n] = host
				n++
			}
		}
	}
	for _, pat := range e.patterns {
		for i := 0; i < n; i++ {
			if matchNormalizedPattern(pat, fields[i]) {
				return true
			}
		}
	}
	return false
}

func applySensitiveDecisionToSnapshot(out *TakeoverBoundarySnapshot, decision TakeoverPrivacyDecision) {
	if !decision.Sensitive {
		return
	}
	if decision.Reason == "private_window" {
		out.IsPrivateWindow = true
	} else {
		out.HasSecureElement = true
	}
	out.Elements = nil
}

// TakeoverBoundaryStreamBuilder evaluates hard privacy fuses and Privacy Shield
// exclusions in a single streaming pass over raw capture rows while retaining
// at most MaxTakeoverBoundaryElements sanitized display elements.
type TakeoverBoundaryStreamBuilder struct {
	out        TakeoverBoundarySnapshot
	exclusions compiledPrivacyExclusions
	decision   TakeoverPrivacyDecision
}

// NewTakeoverBoundaryStreamBuilder initializes a single-pass boundary builder
// from top-level foreground metadata and evaluates metadata privacy before
// truncation (and after control-character stripping if sanitization changes
// any metadata field).
func NewTakeoverBoundaryStreamBuilder(
	meta TakeoverBoundarySnapshot,
	exclusions []PrivacyExclusionRule,
) *TakeoverBoundaryStreamBuilder {
	ex := compilePrivacyExclusions(exclusions)
	b := &TakeoverBoundaryStreamBuilder{
		exclusions: ex,
		out: TakeoverBoundarySnapshot{
			AppBundleID:      sanitizeTakeoverInlineText(meta.AppBundleID, maxTakeoverFieldRunes),
			AppName:          sanitizeTakeoverInlineText(meta.AppName, maxTakeoverFieldRunes),
			WindowTitle:      sanitizeTakeoverInlineText(meta.WindowTitle, maxTakeoverFieldRunes),
			IsSecureFocused:  meta.IsSecureFocused,
			HasSecureElement: meta.HasSecureElement,
			IsPrivateWindow:  meta.IsPrivateWindow,
			BrowserURL:       sanitizeTakeoverInlineText(meta.BrowserURL, 512),
			CapturedAt:       meta.CapturedAt,
		},
	}
	if meta.PrivacyVerdict != nil && meta.PrivacyVerdict.Sensitive {
		b.trip(*meta.PrivacyVerdict)
		return b
	}
	if d := evaluateTakeoverMetadataPrivacy(&meta, ex); d.Sensitive {
		b.trip(d)
		return b
	}
	if b.out.AppBundleID != meta.AppBundleID ||
		b.out.AppName != meta.AppName ||
		b.out.WindowTitle != meta.WindowTitle ||
		b.out.BrowserURL != meta.BrowserURL {
		if d := evaluateTakeoverMetadataPrivacy(&b.out, ex); d.Sensitive {
			b.trip(d)
			return b
		}
	}
	return b
}

func (b *TakeoverBoundaryStreamBuilder) trip(decision TakeoverPrivacyDecision) {
	if !decision.Sensitive {
		return
	}
	if !b.decision.Sensitive {
		b.decision = decision
	}
	applySensitiveDecisionToSnapshot(&b.out, b.decision)
}

// Sensitive reports whether the hard privacy fuse has already tripped during
// this streaming capture pass.
func (b *TakeoverBoundaryStreamBuilder) Sensitive() bool {
	return b != nil && b.decision.Sensitive
}

// MarkSensitive forces the hard privacy fuse with the given reason and drops
// any retained display elements.
func (b *TakeoverBoundaryStreamBuilder) MarkSensitive(reason string) {
	if b == nil {
		return
	}
	if strings.TrimSpace(reason) == "" {
		reason = "secure_input_field"
	}
	b.out.IsSecureFocused = true
	b.trip(TakeoverPrivacyDecision{Sensitive: true, Reason: reason})
}

// AddUnstructuredLine evaluates privacy on an arbitrary observation line that
// does not parse into a structured AX control row. Returns false once privacy
// trips so callers can stop scanning immediately.
func (b *TakeoverBoundaryStreamBuilder) AddUnstructuredLine(line string) bool {
	if b == nil || b.decision.Sensitive {
		return false
	}
	if strings.TrimSpace(line) == "" {
		return true
	}
	if d := evaluateTextAndExclusionPrivacy(line, b.exclusions, "otp_verification_element"); d.Sensitive {
		b.trip(d)
		return false
	}
	if containsControlChars(line) {
		cleaned := stripControlChars(line)
		if d := evaluateTextAndExclusionPrivacy(cleaned, b.exclusions, "otp_verification_element"); d.Sensitive {
			b.trip(d)
			return false
		}
	}
	return true
}

// AddElement evaluates privacy on one raw AX element and appends its sanitized
// form to the bounded display slice (max MaxTakeoverBoundaryElements). Returns
// false once privacy trips so callers can stop scanning immediately.
func (b *TakeoverBoundaryStreamBuilder) AddElement(el TakeoverAXElementSummary) bool {
	if b == nil || b.decision.Sensitive {
		return false
	}
	if d := evaluateTakeoverElementPrivacy(el, b.exclusions); d.Sensitive {
		b.trip(d)
		return false
	}
	if len(b.out.Elements) < MaxTakeoverBoundaryElements {
		if b.out.Elements == nil {
			b.out.Elements = make([]TakeoverAXElementSummary, 0, MaxTakeoverBoundaryElements)
		}
		sanitizedEl := TakeoverAXElementSummary{
			Role:  sanitizeTakeoverInlineText(el.Role, 64),
			Title: sanitizeTakeoverInlineText(el.Title, maxTakeoverFieldRunes),
			Label: sanitizeTakeoverInlineText(el.Label, maxTakeoverFieldRunes),
			State: sanitizeTakeoverInlineText(el.State, 64),
		}
		if sanitizedEl.Title != el.Title || sanitizedEl.Label != el.Label || sanitizedEl.State != el.State {
			if d := evaluateTakeoverElementPrivacy(sanitizedEl, b.exclusions); d.Sensitive {
				b.trip(d)
				return false
			}
		}
		b.out.Elements = append(b.out.Elements, sanitizedEl)
		return true
	}
	// Beyond the display cap, still defeat control-character obfuscation
	// without allocating for clean rows.
	if containsControlChars(el.Title) || containsControlChars(el.Label) || containsControlChars(el.State) {
		cleanedEl := TakeoverAXElementSummary{
			Role:  el.Role,
			Title: stripControlChars(el.Title),
			Label: stripControlChars(el.Label),
			State: stripControlChars(el.State),
		}
		if d := evaluateTakeoverElementPrivacy(cleanedEl, b.exclusions); d.Sensitive {
			b.trip(d)
			return false
		}
	}
	return true
}

// Build finalizes the bounded, sanitized snapshot along with its precomputed
// single-pass privacy verdict.
func (b *TakeoverBoundaryStreamBuilder) Build() (TakeoverBoundarySnapshot, TakeoverPrivacyDecision) {
	if b == nil {
		return TakeoverBoundarySnapshot{}, TakeoverPrivacyDecision{}
	}
	d := b.decision
	out := b.out
	out.PrivacyVerdict = &d
	out.sanitized = true
	out.elementsBuiltInCleared = !d.Sensitive
	return out, d
}

// SanitizeAndEvaluateTakeoverSnapshot runs hard privacy evaluation and display
// bounding in a single pass over raw, returning both the bounded snapshot
// (carrying its precomputed PrivacyVerdict) and the privacy decision.
// When raw was already sanitized and built-in privacy cleared by a prior single
// pass, only top-level metadata and dynamic exclusions on the bounded display
// slice are checked.
func SanitizeAndEvaluateTakeoverSnapshot(
	raw TakeoverBoundarySnapshot,
	exclusions []PrivacyExclusionRule,
) (TakeoverBoundarySnapshot, TakeoverPrivacyDecision) {
	if raw.sanitized {
		if raw.PrivacyVerdict != nil && raw.PrivacyVerdict.Sensitive {
			out := raw
			d := *raw.PrivacyVerdict
			applySensitiveDecisionToSnapshot(&out, d)
			out.PrivacyVerdict = &d
			out.elementsBuiltInCleared = false
			return out, d
		}
		ex := compilePrivacyExclusions(exclusions)
		out := raw
		out.AppBundleID = sanitizeTakeoverInlineText(raw.AppBundleID, maxTakeoverFieldRunes)
		out.AppName = sanitizeTakeoverInlineText(raw.AppName, maxTakeoverFieldRunes)
		out.WindowTitle = sanitizeTakeoverInlineText(raw.WindowTitle, maxTakeoverFieldRunes)
		out.BrowserURL = sanitizeTakeoverInlineText(raw.BrowserURL, 512)
		if d := evaluateTakeoverMetadataPrivacy(&raw, ex); d.Sensitive {
			applySensitiveDecisionToSnapshot(&out, d)
			out.PrivacyVerdict = &d
			out.elementsBuiltInCleared = false
			return out, d
		}
		if out.AppBundleID != raw.AppBundleID ||
			out.AppName != raw.AppName ||
			out.WindowTitle != raw.WindowTitle ||
			out.BrowserURL != raw.BrowserURL {
			if d := evaluateTakeoverMetadataPrivacy(&out, ex); d.Sensitive {
				applySensitiveDecisionToSnapshot(&out, d)
				out.PrivacyVerdict = &d
				out.elementsBuiltInCleared = false
				return out, d
			}
		}
		if raw.elementsBuiltInCleared {
			if !ex.empty() {
				for _, el := range out.Elements {
					if ex.matchText(el.Title) || ex.matchText(el.Label) || ex.matchText(el.State) {
						d := TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_shield_exclusion"}
						applySensitiveDecisionToSnapshot(&out, d)
						out.PrivacyVerdict = &d
						out.elementsBuiltInCleared = false
						return out, d
					}
				}
			}
			d := TakeoverPrivacyDecision{}
			out.PrivacyVerdict = &d
			out.sanitized = true
			out.elementsBuiltInCleared = true
			return out, d
		}
	}

	b := NewTakeoverBoundaryStreamBuilder(raw, exclusions)
	if !b.Sensitive() {
		for _, el := range raw.Elements {
			if !b.AddElement(el) {
				break
			}
		}
	}
	return b.Build()
}

// SanitizeTakeoverBoundarySnapshot enforces read-only bounds on a boundary
// snapshot (max 20 visible elements, stripped control characters, dropped
// secure element titles/labels while retaining HasSecureElement/IsPrivateWindow
// and a precomputed PrivacyVerdict so the privacy fuse always trips even after
// truncation or sampling).
func SanitizeTakeoverBoundarySnapshot(raw TakeoverBoundarySnapshot) TakeoverBoundarySnapshot {
	out, _ := SanitizeAndEvaluateTakeoverSnapshot(raw, nil)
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
	if snap.PrivacyVerdict != nil && snap.PrivacyVerdict.Sensitive {
		return *snap.PrivacyVerdict
	}
	ex := compilePrivacyExclusions(exclusions)
	if d := evaluateTakeoverMetadataPrivacy(snap, ex); d.Sensitive {
		return d
	}
	if snap.elementsBuiltInCleared {
		if ex.empty() {
			return TakeoverPrivacyDecision{}
		}
		for _, el := range snap.Elements {
			if ex.matchText(el.Title) || ex.matchText(el.Label) || ex.matchText(el.State) {
				return TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_shield_exclusion"}
			}
		}
		return TakeoverPrivacyDecision{}
	}
	for _, el := range snap.Elements {
		if d := evaluateTakeoverElementPrivacy(el, ex); d.Sensitive {
			return d
		}
	}
	return TakeoverPrivacyDecision{}
}

func evaluateTakeoverMetadataPrivacy(
	snap *TakeoverBoundarySnapshot,
	ex compiledPrivacyExclusions,
) TakeoverPrivacyDecision {
	if snap.IsSecureFocused || snap.HasSecureElement {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_input_field"}
	}
	if snap.IsPrivateWindow {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "private_window"}
	}
	if isSensitiveAppIdentity(snap.AppBundleID, snap.AppName) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "sensitive_app"}
	}
	if ex.matchMetadata(snap.AppBundleID, snap.AppName, snap.WindowTitle, snap.BrowserURL) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_shield_exclusion"}
	}
	if d := evaluateBuiltInFieldPrivacy(snap.WindowTitle, "otp_verification_window"); d.Sensitive {
		return d
	}
	if d := evaluateBuiltInFieldPrivacy(snap.BrowserURL, "otp_verification_window"); d.Sensitive {
		return d
	}
	return TakeoverPrivacyDecision{}
}

func evaluateTakeoverElementPrivacy(
	el TakeoverAXElementSummary,
	ex compiledPrivacyExclusions,
) TakeoverPrivacyDecision {
	if el.IsSecure || isSecureAXRole(el.Role) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_input_field"}
	}
	if !ex.empty() {
		if ex.matchText(el.Title) || ex.matchText(el.Label) || ex.matchText(el.State) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_shield_exclusion"}
		}
	}
	if d := evaluateBuiltInFieldPrivacy(el.Title, "otp_verification_element"); d.Sensitive {
		return d
	}
	if d := evaluateBuiltInFieldPrivacy(el.Label, "otp_verification_element"); d.Sensitive {
		return d
	}
	if d := EvaluateTakeoverTextPrivacy(el.State); d.Sensitive {
		return d
	}
	return TakeoverPrivacyDecision{}
}

func evaluateTextAndExclusionPrivacy(
	text string,
	ex compiledPrivacyExclusions,
	otpReason string,
) TakeoverPrivacyDecision {
	if !ex.empty() && ex.matchText(text) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_shield_exclusion"}
	}
	return evaluateBuiltInFieldPrivacy(text, otpReason)
}

func evaluateBuiltInFieldPrivacy(text, otpReason string) TakeoverPrivacyDecision {
	if strings.TrimSpace(text) == "" {
		return TakeoverPrivacyDecision{}
	}
	if takeoverAnySensitiveTextMatcher.MatchString(text) {
		if matchesAnyPattern(text, takeoverSensitiveBrandPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "sensitive_app"}
		}
		if matchesAnyPattern(text, takeoverPrivateWindowPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "private_window"}
		}
		if matchesAnyPattern(text, takeoverSecureFieldLabelPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "secure_field_label"}
		}
		if matchesAnyPattern(text, takeoverOTPPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: otpReason}
		}
		if matchesAnyPattern(text, takeoverPaymentBankingPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_or_banking"}
		}
		if matchesAnyPattern(text, takeoverSecretTextPatterns) {
			return TakeoverPrivacyDecision{Sensitive: true, Reason: "secret_token_detected"}
		}
	}
	if hasAtLeast13Digits(text) && containsValidPaymentCardNumber(text) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_card_detected"}
	}
	return TakeoverPrivacyDecision{}
}

// EvaluateTakeoverTextPrivacy inspects free-form text (window title, element
// text, or generated hint summary) for secrets, tokens, private keys, or
// payment card numbers.
func EvaluateTakeoverTextPrivacy(text string) TakeoverPrivacyDecision {
	if len(text) < minTakeoverSecretTextBytes || strings.TrimSpace(text) == "" {
		return TakeoverPrivacyDecision{}
	}
	if takeoverSecretTextMatcher.MatchString(text) && matchesAnyPattern(text, takeoverSecretTextPatterns) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "secret_token_detected"}
	}
	if hasAtLeast13Digits(text) && containsValidPaymentCardNumber(text) {
		return TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_card_detected"}
	}
	return TakeoverPrivacyDecision{}
}

func hasAtLeast13Digits(text string) bool {
	digits := 0
	for i := 0; i < len(text); i++ {
		if text[i] >= '0' && text[i] <= '9' {
			digits++
			if digits >= 13 {
				return true
			}
		}
	}
	return false
}

func containsControlChars(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func stripControlChars(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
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
	trimmed := strings.TrimSpace(role)
	if trimmed == "" {
		return false
	}
	if !containsASCIIFoldSubstring(trimmed, "secure") && !containsASCIIFoldSubstring(trimmed, "password") {
		return false
	}
	low := strings.ToLower(trimmed)
	switch low {
	case "axsecuretextfield", "securetextfield", "secure_text_field",
		"password", "passwordfield", "axpasswordfield", "input[type=password]":
		return true
	}
	return strings.Contains(low, "secure") && (strings.Contains(low, "text") || strings.Contains(low, "field") || strings.Contains(low, "input"))
}

func containsASCIIFoldSubstring(s, lowerNeedle string) bool {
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
		if s[i] != first && s[i] != firstUpper {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			if foldASCIIByte(s[i+j]) != lowerNeedle[j] {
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
	return compilePrivacyExclusions(rules).matchText(text)
}

func matchesPrivacyExclusionRules(bundleID, appName, windowTitle, browserURL string, rules []PrivacyExclusionRule) bool {
	return compilePrivacyExclusions(rules).matchMetadata(bundleID, appName, windowTitle, browserURL)
}

func matchCaseInsensitivePattern(pattern, target string) bool {
	pat := strings.ToLower(strings.TrimSpace(pattern))
	tgt := strings.ToLower(strings.TrimSpace(target))
	return matchNormalizedPattern(pat, tgt)
}

func matchNormalizedPattern(pat, tgt string) bool {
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
