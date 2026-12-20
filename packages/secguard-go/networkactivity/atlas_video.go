package networkactivity

import (
	"net/netip"
	"strings"
)

// RecordAtlasVideoDownstream records receive-only Evolution Atlas release
// showcase media fetches with Sent forced to 0 so media host paths and query
// bytes are never misclassified as outbound user data.
func (l *Ledger) RecordAtlasVideoDownstream(host, kind string, receivedBytes int64, state string) {
	if l == nil {
		return
	}
	if receivedBytes < 0 {
		receivedBytes = 0
	}
	sanitizedHost := sanitizeWorldRadioHost(host)
	l.record(Event{
		ID:       newEventID(),
		Source:   SourceAtlasVideo,
		Kind:     normalizeAtlasVideoKind(kind),
		Target:   sanitizedHost,
		Boundary: atlasVideoBoundary(sanitizedHost),
		Sent:     0,
		Received: receivedBytes,
		State:    normalizeWorldRadioState(state),
	})
}

// RecordAtlasVideoBlocked records a zero-byte blocked Evolution Atlas media
// fetch attempt (for example under Air-Gapped Mode or SSRF policy enforcement).
func (l *Ledger) RecordAtlasVideoBlocked(host, kind, reason string) {
	if l == nil {
		return
	}
	l.RecordBlockedWithReason(Scope{}, SourceAtlasVideo, normalizeAtlasVideoKind(kind), host, reason)
}

// RecordAtlasVideoDownstream records receive-only Evolution Atlas media
// transfer bytes on the process-local Device ledger.
func RecordAtlasVideoDownstream(host, kind string, receivedBytes int64, state string) {
	Device.RecordAtlasVideoDownstream(host, kind, receivedBytes, state)
}

// RecordAtlasVideoBlocked records a zero-byte blocked Evolution Atlas media
// fetch attempt on the process-local Device ledger.
func RecordAtlasVideoBlocked(host, kind, reason string) {
	Device.RecordAtlasVideoBlocked(host, kind, reason)
}

func normalizeAtlasVideoKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "image", "poster":
		return "image"
	default:
		return "video"
	}
}

func atlasVideoBoundary(sanitizedHost string) string {
	if sanitizedHost == "" || sanitizedHost == worldRadioFallbackTarget {
		return "unknown"
	}
	if sanitizedHost == "localhost" {
		return "local"
	}
	if addr, err := netip.ParseAddr(sanitizedHost); err == nil {
		unmapped := addr.Unmap()
		switch {
		case unmapped.IsLoopback():
			return "local"
		case unmapped.IsPrivate() || unmapped.IsLinkLocalUnicast():
			return "lan"
		default:
			return "internet"
		}
	}
	return "internet"
}
