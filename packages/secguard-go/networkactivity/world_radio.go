package networkactivity

import (
	"net/netip"
	"net/url"
	"strings"
)

const (
	worldRadioFallbackTarget = "\u2026"
	maxWorldRadioHostLen     = 253
	maxWorldRadioLabelLen    = 63
)

// RecordWorldRadioDownstream records receive-only public radio broadcast audio
// traffic with Sent explicitly forced to 0 so URL query bytes are never
// misclassified as outbound user data.
func (l *Ledger) RecordWorldRadioDownstream(host string, receivedBytes int64, state string) {
	if l == nil {
		return
	}
	if receivedBytes < 0 {
		receivedBytes = 0
	}
	l.record(Event{
		ID:       newEventID(),
		Source:   SourceWorldRadio,
		Kind:     "audio",
		Target:   sanitizeWorldRadioHost(host),
		Boundary: "internet",
		Sent:     0,
		Received: receivedBytes,
		State:    normalizeWorldRadioState(state),
	})
}

// RecordWorldRadioBlocked records a zero-byte blocked World Radio outbound
// attempt (such as under Air-Gapped mode or SSRF policy enforcement).
func (l *Ledger) RecordWorldRadioBlocked(host string) {
	if l == nil {
		return
	}
	l.RecordBlocked(Scope{}, SourceWorldRadio, "audio", sanitizeWorldRadioHost(host))
}

// RecordWorldRadioDownstream records receive-only World Radio traffic on the
// process-local Device ledger.
func RecordWorldRadioDownstream(host string, receivedBytes int64, state string) {
	Device.RecordWorldRadioDownstream(host, receivedBytes, state)
}

// RecordWorldRadioBlocked records a blocked World Radio outbound attempt on the
// process-local Device ledger.
func RecordWorldRadioBlocked(host string) {
	Device.RecordWorldRadioBlocked(host)
}

func normalizeWorldRadioState(state string) string {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "active", "receiving", "complete", "failed", "cancelled":
		return strings.ToLower(strings.TrimSpace(state))
	case "done":
		return "complete"
	case "error":
		return "failed"
	default:
		return "receiving"
	}
}

// sanitizeWorldRadioHost keeps only a lowercase RFC 1123 hostname or canonical
// IP literal, stripping scheme, userinfo, port, path, query, and fragment so
// broadcast hosts stay visible without leaking URL paths or query tokens.
func sanitizeWorldRadioHost(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return worldRadioFallbackTarget
	}

	// Fast path for bare IP literals (including bracketed IPv6 without port).
	bare := trimmed
	if len(bare) >= 2 && bare[0] == '[' && bare[len(bare)-1] == ']' {
		bare = bare[1 : len(bare)-1]
	}
	if !strings.Contains(bare, "%") {
		if addr, err := netip.ParseAddr(bare); err == nil && addr.IsValid() && addr.Zone() == "" {
			return addr.Unmap().String()
		}
	}

	candidate := trimmed
	if !strings.Contains(candidate, "://") {
		candidate = "http://" + candidate
	}
	parsed, err := url.Parse(candidate)
	if err != nil {
		return worldRadioFallbackTarget
	}
	host := strings.TrimSpace(parsed.Hostname())
	if host == "" || strings.Contains(host, "%") {
		return worldRadioFallbackTarget
	}
	host = strings.TrimRight(strings.ToLower(host), ".")
	if host == "" {
		return worldRadioFallbackTarget
	}

	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if !addr.IsValid() || addr.Zone() != "" {
			return worldRadioFallbackTarget
		}
		return addr.Unmap().String()
	}

	if !isValidRFCHostname(host) {
		return worldRadioFallbackTarget
	}
	return host
}

func isValidRFCHostname(host string) bool {
	if len(host) == 0 || len(host) > maxWorldRadioHostLen {
		return false
	}
	labels := strings.Split(host, ".")
	allNumericOrHex := true
	for _, label := range labels {
		if len(label) == 0 || len(label) > maxWorldRadioLabelLen {
			return false
		}
		if !isASCIIAlphaNum(label[0]) || !isASCIIAlphaNum(label[len(label)-1]) {
			return false
		}
		labelNumeric := true
		for i := 0; i < len(label); i++ {
			c := label[i]
			if !isASCIIAlphaNum(c) && c != '-' {
				return false
			}
			if c < '0' || c > '9' {
				labelNumeric = false
			}
		}
		if !labelNumeric && !isHexNumericLabel(label) {
			allNumericOrHex = false
		}
	}
	// Reject non-canonical numeric IPv4 forms such as "2130706433" or "0x7f000001".
	if allNumericOrHex && len(labels) <= 4 {
		return false
	}
	// Per RFC 3696, the top-level label of a multi-label hostname is not all-numeric.
	if len(labels) > 1 && isAllDigits(labels[len(labels)-1]) {
		return false
	}
	return true
}

func isASCIIAlphaNum(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isHexNumericLabel(s string) bool {
	if len(s) <= 2 || s[0] != '0' || s[1] != 'x' {
		return false
	}
	for i := 2; i < len(s); i++ {
		c := s[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}
