package networkactivity

import "net"

// RelayChainActivity describes one host-local relay chain lifecycle or probe
// observation. Raw URLs with paths/queries, tokens, and credentials must never
// be passed in; only the normalized target host and metadata are retained.
type RelayChainActivity struct {
	eventID string
	RelayID string
	Target  string
	Action  string
	RTTMS   int64
	Pinned  bool
}

// RecordRelayChain appends a bounded, metadata-only relay chain event into the
// ledger so failover, failback, probing, endpoint updates, pin rejections, and
// per-host timeouts stay transparent without leaking secrets or URLs.
func (l *Ledger) RecordRelayChain(owner string, info RelayChainActivity, state, reason string) RelayChainActivity {
	if l == nil {
		l = &Device
	}
	if info.eventID == "" {
		info.eventID = l.nextEventID()
	}
	cleanedTarget := target(info.Target)
	switch state {
	case "active", "complete", "failed", "cancelled", "blocked":
	default:
		state = "complete"
	}
	b := "internet"
	if state == "blocked" {
		b = "blocked"
	} else if cleanedTarget == "localhost" {
		b = "local"
	} else if ip := net.ParseIP(cleanedTarget); ip != nil {
		switch {
		case ip.IsLoopback():
			b = "local"
		case ip.IsPrivate() || ip.IsLinkLocalUnicast():
			b = "lan"
		}
	}
	kind := "relay_chain"
	if info.Action != "" {
		switch info.Action {
		case "failover", "failback", "probe", "endpoint_updated", "pin_rejected", "host_timeout", "auto_best_latency":
			kind = "relay_chain_" + info.Action
		}
	}
	l.record(Event{
		ID:       info.eventID,
		owner:    owner,
		Source:   SourceRelay,
		Kind:     kind,
		Target:   cleanedTarget,
		Boundary: b,
		State:    state,
		Reason:   reason,
	})
	return info
}
