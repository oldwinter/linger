package networkactivity

import (
	"net/netip"
	"strings"
)

// RecordBrowserNavigation records a privacy-safe local-browser navigation event
// containing only the sanitized hostname and network boundary (never URL paths,
// query strings, fragments, or credentials).
func (l *Ledger) RecordBrowserNavigation(scope Scope, rawURL, state string) {
	if l == nil {
		return
	}
	host := sanitizeWorldRadioHost(rawURL)
	l.record(Event{
		ID:       newEventID(),
		Source:   SourceBrowser,
		Kind:     "url",
		Target:   host,
		Boundary: classifyBrowserBoundary(host),
		Sent:     0,
		Received: 0,
		State:    normalizeBrowserState(state),
		Room:     scope.Room,
		Turn:     scope.Turn,
		owner:    scope.Owner,
	})
}

// RecordBrowserBlocked records a zero-byte blocked browser navigation attempt
// (for example under Flight Mode / Air-Gapped Mode).
func (l *Ledger) RecordBrowserBlocked(scope Scope, rawURL, reason string) {
	if l == nil {
		return
	}
	l.RecordBlockedWithReason(scope, SourceBrowser, "url", rawURL, reason)
}

// RecordBrowserNavigation records a browser navigation event on the process-local
// Device ledger.
func RecordBrowserNavigation(scope Scope, rawURL, state string) {
	Device.RecordBrowserNavigation(scope, rawURL, state)
}

// RecordBrowserBlocked records a blocked browser navigation event on the
// process-local Device ledger.
func RecordBrowserBlocked(scope Scope, rawURL, reason string) {
	Device.RecordBrowserBlocked(scope, rawURL, reason)
}

func normalizeBrowserState(state string) string {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "active", "complete", "failed", "cancelled", "blocked":
		return strings.ToLower(strings.TrimSpace(state))
	default:
		return "complete"
	}
}

func classifyBrowserBoundary(host string) string {
	trimmed := strings.TrimSpace(strings.ToLower(host))
	if trimmed == "" || trimmed == worldRadioFallbackTarget {
		return "unknown"
	}
	if trimmed == "localhost" || strings.HasSuffix(trimmed, ".localhost") {
		return "local"
	}
	if addr, err := netip.ParseAddr(trimmed); err == nil && addr.IsValid() {
		addr = addr.Unmap()
		if addr.IsLoopback() {
			return "local"
		}
		if addr.IsPrivate() || addr.IsLinkLocalUnicast() {
			return "lan"
		}
		return "internet"
	}
	return "internet"
}
