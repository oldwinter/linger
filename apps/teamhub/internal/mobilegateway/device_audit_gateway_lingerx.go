package mobilegateway

import (
	"context"
	"sort"
	"sync"
)

// ConfigureDeviceAudit replaces the Gateway's behavioral audit store (used by
// startup wiring or deterministic tests with custom sidecar paths/clocks).
func (g *Gateway) ConfigureDeviceAudit(store *DeviceAuditStore) {
	if g != nil && g.relayChain != nil && store != nil {
		g.relayChain.deviceAudit.Store(store)
	}
}

// DeviceAudit returns the Gateway's zero-privacy behavioral audit store.
func (g *Gateway) DeviceAudit() *DeviceAuditStore {
	if g == nil || g.relayChain == nil {
		return nil
	}
	return g.relayChain.deviceAudit.Load()
}

// RecordDeviceAudit safely records one strictly allowlisted behavioral audit
// entry onto the Gateway's sidecar store.
func (g *Gateway) RecordDeviceAudit(entry DeviceAuditEntry) {
	if store := g.DeviceAudit(); store != nil {
		_, _ = store.RecordSafe(entry)
	}
}

// RememberAuditDeviceName records a sanitized device display name in memory so
// subsequent connect/disconnect events carry a privacy-safe label.
func (g *Gateway) RememberAuditDeviceName(deviceID, rawName string) {
	if store := g.DeviceAudit(); store != nil {
		store.RememberDeviceName(deviceID, rawName)
	}
}

func (g *Gateway) cachedAuditDeviceName(deviceID string) string {
	if store := g.DeviceAudit(); store != nil {
		return store.CachedDeviceName(deviceID)
	}
	return ""
}

type inactivityAuditingPhones struct {
	inner               Phones
	gateway             *Gateway
	enforceBeforeResume func(context.Context, []byte) error
}

func (p *inactivityAuditingPhones) Resume(ctx context.Context, publicKey []byte) (Phone, error) {
	if p.enforceBeforeResume != nil {
		if err := p.enforceBeforeResume(ctx, publicKey); err != nil {
			return Phone{}, err
		}
	}
	phone, err := p.inner.Resume(ctx, publicKey)
	if err == nil && !phone.Pending && phone.ID != "" && !p.gateway.Connected()[phone.ID] {
		p.gateway.RecordDeviceAudit(DeviceAuditEntry{
			DeviceID:   phone.ID,
			DeviceName: p.gateway.cachedAuditDeviceName(phone.ID),
			EventType:  DeviceAuditEventConnected,
			Outcome:    DeviceAuditOutcomeOK,
		})
	}
	return phone, err
}

func (p *inactivityAuditingPhones) Pair(ctx context.Context, request PairRequest) (Phone, error) {
	return p.inner.Pair(ctx, request)
}

// AttachPhoneInactivityGuard wraps the Gateway's Phones authenticator with
// pre-resume 90-day inactivity enforcement and connection audit recording.
// Must be called during startup before Gateway.Run begins serving sessions.
func (g *Gateway) AttachPhoneInactivityGuard(enforceBeforeResume func(context.Context, []byte) error) {
	if g == nil || g.phones == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if _, already := g.phones.(*inactivityAuditingPhones); already {
		return
	}
	g.phones = &inactivityAuditingPhones{
		inner:               g.phones,
		gateway:             g,
		enforceBeforeResume: enforceBeforeResume,
	}
}

type relayTaggedWire struct {
	wire
	gateway        *Gateway
	relayURL       string
	disconnectOnce sync.Once
}

func (g *Gateway) wrapSessionWire(w wire, link *relayLink) wire {
	if w == nil {
		return nil
	}
	var relayURL string
	if link != nil {
		relayURL = link.url
	}
	return &relayTaggedWire{wire: w, gateway: g, relayURL: relayURL}
}

func (g *Gateway) wrapRelayWire(w wire, link *relayLink) wire { return g.wrapSessionWire(w, link) }

func (w *relayTaggedWire) Close(code int, reason string) {
	w.disconnectOnce.Do(func() {
		if w.gateway != nil {
			w.gateway.recordWireDisconnectAudit(w)
		}
	})
	w.wire.Close(code, reason)
}

func (g *Gateway) relayLabelByURL(relayURL string) string {
	if g == nil || relayURL == "" {
		return ""
	}
	for _, r := range g.RelayChain().Relays {
		if r.URL == relayURL {
			return SanitizeAuditLabel(r.Label, "")
		}
		if parsed, err := ParseRelayEndpointURL(r.URL, true); err == nil && parsed.DialWSURL == relayURL {
			return SanitizeAuditLabel(r.Label, "")
		}
	}
	for _, r := range g.Relays() {
		if r.URL == relayURL {
			return SanitizeAuditLabel(r.Label, "")
		}
	}
	return ""
}

func (g *Gateway) recordWireDisconnectAudit(tw *relayTaggedWire) {
	if g == nil || tw == nil {
		return
	}
	var phone Phone
	var found bool
	g.mu.Lock()
	for s := range g.sessions {
		if s.wire == tw {
			phone, found = s.currentPhone(), true
			break
		}
	}
	g.mu.Unlock()
	if !found || phone.ID == "" || phone.Pending {
		return
	}
	g.RecordDeviceAudit(DeviceAuditEntry{
		DeviceID: phone.ID, DeviceName: g.cachedAuditDeviceName(phone.ID),
		EventType: DeviceAuditEventDisconnected, Outcome: DeviceAuditOutcomeOK,
		RelayLabel: g.relayLabelByURL(tw.relayURL),
	})
}

// ConnectedSessions returns a snapshot of every live phone session with its
// active transport route ("lan" or "relay") and relay identity when applicable.
func (g *Gateway) ConnectedSessions() []ConnectedDeviceSession {
	if g == nil {
		return []ConnectedDeviceSession{}
	}
	chainStatus := g.RelayChain()
	byURL := make(map[string]RelayRuntimeStatus, len(chainStatus.Relays)*2)
	for _, r := range chainStatus.Relays {
		byURL[r.URL] = r
		if parsed, err := ParseRelayEndpointURL(r.URL, true); err == nil && parsed.DialWSURL != "" {
			byURL[parsed.DialWSURL] = r
		}
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]ConnectedDeviceSession, 0, len(g.sessions))
	for s := range g.sessions {
		phone := s.currentPhone()
		if phone.ID == "" {
			continue
		}
		var relayID, relayURL, relayLabel string
		if tw, ok := s.wire.(*relayTaggedWire); ok && tw.relayURL != "" {
			relayURL = tw.relayURL
			if matched, found := byURL[tw.relayURL]; found {
				relayID = matched.ID
				relayLabel = SanitizeAuditLabel(matched.Label, "Relay")
			}
		}
		out = append(out, ConnectedDeviceSession{
			PhoneID:    phone.ID,
			Route:      s.route,
			RelayID:    relayID,
			RelayURL:   relayURL,
			RelayLabel: relayLabel,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].PhoneID != out[j].PhoneID {
			return out[i].PhoneID < out[j].PhoneID
		}
		return out[i].RelayID < out[j].RelayID
	})
	return out
}

func (g *Gateway) recordRelaySwitchAudit(label string) {
	g.RecordDeviceAudit(DeviceAuditEntry{
		EventType:  DeviceAuditEventRelaySwitched,
		Outcome:    DeviceAuditOutcomeOK,
		RelayLabel: label,
	})
}

// RelayLabelByID resolves one relay chain entry's sanitized label by ID.
func (g *Gateway) RelayLabelByID(id string) string {
	if g == nil || g.relayChain == nil || id == "" {
		return ""
	}
	g.relayChain.mu.Lock()
	defer g.relayChain.mu.Unlock()
	for _, entry := range g.relayChain.cfg.Relays {
		if entry.ID == id {
			return SanitizeAuditLabel(entry.Label, "")
		}
	}
	return ""
}

// ComputeRelayImpact calculates which active paired devices would be affected if
// relayID is disabled or removed, identifying both live relay connections and
// remote-only devices placed at risk when zero enabled self-hosted relays remain.
func ComputeRelayImpact(status RelayChainStatus, relayID, action string, activeDevices []ActiveDeviceSummary, sessions []ConnectedDeviceSession) (RelayImpactPreview, error) {
	if action != "disable" && action != "remove" {
		return RelayImpactPreview{}, ErrRelayChainInvalid
	}
	var target *RelayRuntimeStatus
	remainingEnabled := 0
	for i := range status.Relays {
		if entry := &status.Relays[i]; entry.ID == relayID {
			target = entry
		} else if entry.Enabled {
			remainingEnabled++
		}
	}
	if target == nil {
		return RelayImpactPreview{}, ErrRelayNotFound
	}

	targetParsed, _ := ParseRelayEndpointURL(target.URL, true)
	viaTarget, onLAN := make(map[string]bool), make(map[string]bool)
	for _, sess := range sessions {
		if sess.PhoneID == "" {
			continue
		}
		if sess.Route == "lan" {
			onLAN[sess.PhoneID] = true
		} else if sess.Route == "relay" && (sess.RelayID == target.ID || (sess.RelayURL != "" && (sess.RelayURL == target.URL || (targetParsed.DialWSURL != "" && sess.RelayURL == targetParsed.DialWSURL)))) {
			viaTarget[sess.PhoneID] = true
		}
	}

	wouldLeaveNoEnabled := target.Enabled && remainingEnabled == 0
	affected := make([]AffectedDeviceView, 0, len(activeDevices))
	seenDevice := make(map[string]struct{}, len(activeDevices))
	connectedViaCount := 0

	for _, dev := range activeDevices {
		if dev.DeviceID == "" {
			continue
		}
		if _, dup := seenDevice[dev.DeviceID]; dup {
			continue
		}
		seenDevice[dev.DeviceID] = struct{}{}
		connectedHere := viaTarget[dev.DeviceID]
		remoteRisk := wouldLeaveNoEnabled && !onLAN[dev.DeviceID]
		if !connectedHere && !remoteRisk {
			continue
		}
		if connectedHere {
			connectedViaCount++
		}
		affected = append(affected, AffectedDeviceView{
			DeviceID:          dev.DeviceID,
			DeviceName:        SanitizeAuditLabel(dev.DeviceName, "Paired Device"),
			ConnectedViaRelay: connectedHere,
			RemoteOnlyRisk:    remoteRisk,
		})
	}
	// Include any live relay session whose device was not present in activeDevices.
	for phoneID := range viaTarget {
		if _, seen := seenDevice[phoneID]; seen {
			continue
		}
		connectedViaCount++
		affected = append(affected, AffectedDeviceView{
			DeviceID:          phoneID,
			DeviceName:        "Paired Device",
			ConnectedViaRelay: true,
			RemoteOnlyRisk:    wouldLeaveNoEnabled,
		})
	}
	sort.Slice(affected, func(i, j int) bool {
		if affected[i].ConnectedViaRelay != affected[j].ConnectedViaRelay {
			return affected[i].ConnectedViaRelay
		}
		if affected[i].DeviceName != affected[j].DeviceName {
			return affected[i].DeviceName < affected[j].DeviceName
		}
		return affected[i].DeviceID < affected[j].DeviceID
	})

	return RelayImpactPreview{
		RelayID: target.ID, RelayLabel: SanitizeAuditLabel(target.Label, "Relay"),
		Action: action, RemainingEnabledRelays: remainingEnabled,
		WouldLeaveNoEnabledRelays: wouldLeaveNoEnabled, ConnectedViaRelayCount: connectedViaCount,
		AffectedCount: len(affected), AffectedDevices: affected,
	}, nil
}

// PreviewRelayImpact computes the offline-device impact for disabling or
// removing relayID using the Gateway's live chain state and active sessions.
func (g *Gateway) PreviewRelayImpact(relayID, action string, activeDevices []ActiveDeviceSummary) (RelayImpactPreview, error) {
	if g == nil {
		return RelayImpactPreview{}, ErrRelayChainInvalid
	}
	return ComputeRelayImpact(g.RelayChain(), relayID, action, activeDevices, g.ConnectedSessions())
}
