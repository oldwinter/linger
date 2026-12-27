package uiruntime

import (
	"crypto/sha256"
	"encoding/binary"
	"net/url"
	"strings"
)

type privacyExclusionDigest [32]byte

var emptyPrivacyExclusionDigest = sha256.Sum256([]byte("linger-privacy-exclusions-v1\x00\x00\x00\x00"))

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
	digest   privacyExclusionDigest
}

func appendDigestString(buf []byte, s string) []byte {
	buf = binary.BigEndian.AppendUint32(buf, uint32(len(s)))
	return append(buf, s...)
}

func computePrivacyExclusionsDigest(rules []PrivacyExclusionRule) privacyExclusionDigest {
	if len(rules) == 0 {
		return emptyPrivacyExclusionDigest
	}
	var stackBuf [512]byte
	buf := append(stackBuf[:0], "linger-privacy-exclusions-v1"...)
	countPos := len(buf)
	buf = append(buf, 0, 0, 0, 0)
	var activeCount uint32
	for _, rule := range rules {
		pat := strings.ToLower(strings.TrimSpace(rule.Pattern))
		if pat == "" {
			continue
		}
		activeCount++
		id := strings.TrimSpace(rule.ID)
		pol := strings.ToLower(strings.TrimSpace(string(rule.Policy)))
		buf = appendDigestString(buf, id)
		buf = appendDigestString(buf, pat)
		buf = appendDigestString(buf, pol)
	}
	if activeCount == 0 {
		return emptyPrivacyExclusionDigest
	}
	binary.BigEndian.PutUint32(buf[countPos:countPos+4], activeCount)
	return sha256.Sum256(buf)
}

func compilePrivacyExclusions(rules []PrivacyExclusionRule) compiledPrivacyExclusions {
	if len(rules) == 0 {
		return compiledPrivacyExclusions{digest: emptyPrivacyExclusionDigest}
	}
	out := compiledPrivacyExclusions{
		patterns: make([]string, 0, len(rules)),
	}
	var stackBuf [512]byte
	buf := append(stackBuf[:0], "linger-privacy-exclusions-v1"...)
	countPos := len(buf)
	buf = append(buf, 0, 0, 0, 0)
	var activeCount uint32
	for _, rule := range rules {
		pat := strings.ToLower(strings.TrimSpace(rule.Pattern))
		if pat == "" {
			continue
		}
		activeCount++
		id := strings.TrimSpace(rule.ID)
		pol := strings.ToLower(strings.TrimSpace(string(rule.Policy)))
		buf = appendDigestString(buf, id)
		buf = appendDigestString(buf, pat)
		buf = appendDigestString(buf, pol)
		if pat == "*" {
			out.blockAll = true
		} else if !out.blockAll {
			out.patterns = append(out.patterns, pat)
		}
	}
	if activeCount == 0 {
		out.digest = emptyPrivacyExclusionDigest
		out.patterns = nil
		return out
	}
	binary.BigEndian.PutUint32(buf[countPos:countPos+4], activeCount)
	out.digest = sha256.Sum256(buf)
	if out.blockAll {
		out.patterns = nil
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
// at most MaxTakeoverBoundaryElements sanitized display elements. Any cached
// clean verdict is bound to the exact effective exclusion rule digest and
// records whether any metadata or AX tail was truncated or dropped.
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
	sanBundle, truncBundle := sanitizeTakeoverInlineTextTruncated(meta.AppBundleID, maxTakeoverFieldRunes)
	sanApp, truncApp := sanitizeTakeoverInlineTextTruncated(meta.AppName, maxTakeoverFieldRunes)
	sanTitle, truncTitle := sanitizeTakeoverInlineTextTruncated(meta.WindowTitle, maxTakeoverFieldRunes)
	sanURL, truncURL := sanitizeTakeoverInlineTextTruncated(meta.BrowserURL, 512)
	lossy := meta.lossy || truncBundle || truncApp || truncTitle || truncURL

	b := &TakeoverBoundaryStreamBuilder{
		exclusions: ex,
		out: TakeoverBoundarySnapshot{
			AppBundleID:      sanBundle,
			AppName:          sanApp,
			WindowTitle:      sanTitle,
			IsSecureFocused:  meta.IsSecureFocused,
			HasSecureElement: meta.HasSecureElement,
			IsPrivateWindow:  meta.IsPrivateWindow,
			BrowserURL:       sanURL,
			CapturedAt:       meta.CapturedAt,
			lossy:            lossy,
			exclusionDigest:  ex.digest,
		},
	}
	if meta.PrivacyVerdict != nil && meta.PrivacyVerdict.Sensitive {
		b.trip(*meta.PrivacyVerdict)
		return b
	}
	if meta.sanitized && meta.lossy && meta.exclusionDigest != ex.digest {
		b.trip(TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_exclusion_changed_lossy_snapshot"})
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
	// Unstructured lines are inspected during streaming and not retained in
	// out.Elements, so any non-empty line makes the snapshot lossy.
	b.out.lossy = true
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
		sanRole, truncRole := sanitizeTakeoverInlineTextTruncated(el.Role, 64)
		sanTitle, truncTitle := sanitizeTakeoverInlineTextTruncated(el.Title, maxTakeoverFieldRunes)
		sanLabel, truncLabel := sanitizeTakeoverInlineTextTruncated(el.Label, maxTakeoverFieldRunes)
		sanState, truncState := sanitizeTakeoverInlineTextTruncated(el.State, 64)
		if truncRole || truncTitle || truncLabel || truncState {
			b.out.lossy = true
		}
		sanitizedEl := TakeoverAXElementSummary{
			Role:  sanRole,
			Title: sanTitle,
			Label: sanLabel,
			State: sanState,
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
	// Rows past MaxTakeoverBoundaryElements are discarded after streaming
	// inspection; record lossy so exclusion updates cannot trust a stale clean verdict.
	b.out.lossy = true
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
// single-pass privacy verdict bound to the effective exclusion digest.
func (b *TakeoverBoundaryStreamBuilder) Build() (TakeoverBoundarySnapshot, TakeoverPrivacyDecision) {
	if b == nil {
		return TakeoverBoundarySnapshot{}, TakeoverPrivacyDecision{}
	}
	d := b.decision
	out := b.out
	out.PrivacyVerdict = &d
	out.sanitized = true
	out.elementsBuiltInCleared = !d.Sensitive
	out.exclusionDigest = b.exclusions.digest
	return out, d
}

// SanitizeAndEvaluateTakeoverSnapshot runs hard privacy evaluation and display
// bounding in a single pass over raw, returning both the bounded snapshot
// (carrying its precomputed PrivacyVerdict) and the privacy decision.
// When raw was already sanitized and built-in privacy cleared by a prior single
// pass, top-level metadata and retained elements are checked against current
// exclusions; if raw was lossy (dropped AX rows, unstructured lines, or
// truncated metadata) and the effective exclusion digest changed, it fails closed.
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
		var truncBundle, truncApp, truncTitle, truncURL bool
		out.AppBundleID, truncBundle = sanitizeTakeoverInlineTextTruncated(raw.AppBundleID, maxTakeoverFieldRunes)
		out.AppName, truncApp = sanitizeTakeoverInlineTextTruncated(raw.AppName, maxTakeoverFieldRunes)
		out.WindowTitle, truncTitle = sanitizeTakeoverInlineTextTruncated(raw.WindowTitle, maxTakeoverFieldRunes)
		out.BrowserURL, truncURL = sanitizeTakeoverInlineTextTruncated(raw.BrowserURL, 512)
		if truncBundle || truncApp || truncTitle || truncURL {
			out.lossy = true
		}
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
			if raw.lossy && raw.exclusionDigest != ex.digest {
				d := TakeoverPrivacyDecision{Sensitive: true, Reason: "privacy_exclusion_changed_lossy_snapshot"}
				applySensitiveDecisionToSnapshot(&out, d)
				out.PrivacyVerdict = &d
				out.elementsBuiltInCleared = false
				return out, d
			}
			d := TakeoverPrivacyDecision{}
			out.PrivacyVerdict = &d
			out.sanitized = true
			out.elementsBuiltInCleared = true
			out.exclusionDigest = ex.digest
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
