package networkactivity

// RecordCitationFaviconDownstream records receive-only domain favicon proxy
// fetches with Sent forced to 0 so favicon requests never misclassify path or
// header bytes as outbound user data. Only the sanitized hostname is retained.
func (l *Ledger) RecordCitationFaviconDownstream(host string, receivedBytes int64, state string) {
	if l == nil {
		return
	}
	if receivedBytes < 0 {
		receivedBytes = 0
	}
	sanitizedHost := sanitizeWorldRadioHost(host)
	l.record(Event{
		ID:       newEventID(),
		Source:   SourceCitationFavicon,
		Kind:     "image",
		Target:   sanitizedHost,
		Boundary: atlasVideoBoundary(sanitizedHost),
		Sent:     0,
		Received: receivedBytes,
		State:    normalizeWorldRadioState(state),
	})
}

// RecordCitationFaviconBlocked records a zero-byte blocked domain favicon
// fetch attempt (for example under Air-Gapped Mode or SSRF policy enforcement).
func (l *Ledger) RecordCitationFaviconBlocked(host, reason string) {
	if l == nil {
		return
	}
	l.RecordBlockedWithReason(Scope{}, SourceCitationFavicon, "image", host, reason)
}

// RecordCitationFaviconDownstream records receive-only domain favicon transfer
// bytes on the process-local Device ledger.
func RecordCitationFaviconDownstream(host string, receivedBytes int64, state string) {
	Device.RecordCitationFaviconDownstream(host, receivedBytes, state)
}

// RecordCitationFaviconBlocked records a zero-byte blocked domain favicon
// fetch attempt on the process-local Device ledger.
func RecordCitationFaviconBlocked(host, reason string) {
	Device.RecordCitationFaviconBlocked(host, reason)
}
