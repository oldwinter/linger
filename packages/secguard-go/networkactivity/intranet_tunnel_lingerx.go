// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package networkactivity

import "net/netip"

// TunnelActivity is available to the host's in-process ledger only. Arbitrary
// LAN names and device IDs must not appear in serialized activity exports.
type TunnelActivity struct {
	eventID    string
	DeviceID   string
	Host       string
	IP         netip.Addr
	Port       uint16
	DurationMS int64
}

// RecordTunnel appends one metadata-only, owner-scoped lifecycle event.
// Pass the returned value back for the terminal update of the same stream.
// Each event keeps its own immutable snapshot of the private metadata.
func (l *Ledger) RecordTunnel(owner string, info TunnelActivity, state, reason string, sent, received int64) TunnelActivity {
	if l == nil {
		l = &Device
	}
	if info.eventID == "" {
		info.eventID = l.nextEventID()
	}
	boundary := "lan"
	if state == "blocked" {
		boundary = "blocked"
	}
	l.record(Event{ID: info.eventID, owner: owner, Source: SourceRelay, Kind: "intranet_tunnel", State: state, Reason: reason,
		Boundary: boundary, Target: target(info.Host), Tunnel: &info, Sent: sent, Received: received})
	return info
}
