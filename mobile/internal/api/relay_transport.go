package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func buildRelayTransport(cfg ClientConfig, c *Client) (*relaytransport.Transport, string, error) {
	pubRaw := strings.TrimSpace(cfg.HostPublicKey)
	allRelays := mergeRelayURLs(cfg.RelayURL, cfg.RelayURLs)
	lanNoise, tsNoise := splitNoiseDirectURLs(cfg.LANNoiseURLs)
	vpnNoise, tsFromVPN := splitNoiseDirectURLs(cfg.VPNNoiseURLs)
	tsNoise = append(tsNoise, tsFromVPN...)

	if pubRaw == "" || len(cfg.PhonePrivateKey) == 0 || (len(allRelays) == 0 && len(lanNoise) == 0 && len(tsNoise) == 0 && len(vpnNoise) == 0) {
		return nil, "", nil
	}
	hostPub, err := relaytransport.ParseKey(pubRaw)
	if err != nil {
		return nil, "", fmt.Errorf("api: invalid host public key: %w", err)
	}
	phoneKey, err := relaytransport.KeyPairFromPrivate(cfg.PhonePrivateKey)
	if err != nil {
		return nil, "", fmt.Errorf("api: invalid phone private key: %w", err)
	}
	tr, err := relaytransport.NewTransport(relaytransport.TransportConfig{
		HostPublicKey:         hostPub,
		PhoneKey:              phoneKey,
		LANEndpoints:          lanNoise,
		TailscaleEndpoints:    tsNoise,
		VPNEndpoints:          vpnNoise,
		RelayEndpoints:        allRelays,
		ManualRelayURL:        cfg.RelayURL,
		RelaySPKIPins:         cfg.RelaySPKIPins,
		RelayStaticPublicKeys: cfg.RelayStaticPublicKeys,
		PreferredRoute:        cfg.PreferredRoute,
		RouteSeqClock:         c.routeSeqClock,
		OnRouteChangedSeq: func(tier, endpoint string, installSeq uint64) {
			if c != nil {
				c.mu.Lock()
				if c.closed || !c.useRelayTransportLocked() {
					c.mu.Unlock()
					return
				}
				if tr := c.relayTransport; tr != nil {
					liveTier, liveEp, liveInstallSeq := tr.ActiveRouteWithSeq()
					if liveTier != tier || liveEp != endpoint || liveInstallSeq != installSeq {
						c.mu.Unlock()
						return
					}
				}
				c.activeEndpoint = endpoint
				c.routeInstallGen++
				c.routeSeq = c.routeSeqClock.Add(1)
				cb := c.onRouteChanged
				c.mu.Unlock()
				if cb != nil {
					cb(tier, endpoint)
				}
			}
		},
		OnPendingRouteEvent: func(installSeq uint64, tier, endpoint string) {
			if c == nil {
				return
			}
			c.mu.Lock()
			if c.closed || !c.useRelayTransportLocked() {
				c.mu.Unlock()
				return
			}
			tr := c.relayTransport
			if tr == nil || installSeq <= c.lastCommittedRelaySeq {
				c.mu.Unlock()
				return
			}
			// Atomically claim the pending transition strictly under c.mu -> t.mu
			// only once Client has verified freshness. If stale, ClaimPendingRouteEvent
			// leaves pendingUndeliveredEvent untouched for a superseding install.
			ev, ok := tr.ClaimPendingRouteEvent(installSeq, tier, endpoint)
			if !ok {
				c.mu.Unlock()
				return
			}
			c.lastCommittedRelaySeq = installSeq
			c.lastEmittedRelayEventSeq = installSeq
			c.relayTransitionPending = false
			c.pendingRelayEvent = nil
			c.pendingRelayRevGen = 0
			c.activeEndpoint = endpoint
			if ev.RTTMs > 0 {
				c.lastRTT = time.Duration(ev.RTTMs) * time.Millisecond
			}
			committedEv, _ := c.commitRouteTransitionLocked(
				ev.ToTier,
				ev.ToEndpoint,
				ev.Reason,
				ev.Timestamp,
				&ev,
				true,
				ev.RTTMs,
				ev.RelayHost,
				ev.StaticPublicKeyPinned,
				ev.SPKIPinned,
			)
			c.routeSeq = c.routeSeqClock.Add(1)
			cb := c.onRouteEvent
			c.mu.Unlock()
			if cb != nil && committedEv != nil {
				cb(*committedEv)
			}
		},
		OnRTTUpdated: func(rtt time.Duration) {
			if c != nil {
				c.mu.Lock()
				if c.closed || !c.useRelayTransportLocked() {
					c.mu.Unlock()
					return
				}
				c.lastRTT = rtt
				c.routeUpdatedAt = time.Now().UTC()
				c.routeSeq = c.routeSeqClock.Add(1)
				cb := c.onRTTUpdated
				c.mu.Unlock()
				if cb != nil {
					cb(rtt)
				}
			}
		},
		OnWelcomeSeq: func(welcome relaytransport.WelcomePayload, installSeq uint64, sec relaytransport.WelcomeSecuritySnapshot) {
			if c == nil {
				return
			}
			c.mu.Lock()
			if c.closed {
				c.mu.Unlock()
				return
			}
			if installSeq > 0 && installSeq <= c.lastWelcomeInstallSeq {
				c.mu.Unlock()
				return
			}
			if tr := c.relayTransport; tr != nil && installSeq > 0 {
				if _, _, liveInstallSeq := tr.ActiveRouteWithSeq(); liveInstallSeq > installSeq {
					c.mu.Unlock()
					return
				}
			}
			if installSeq > c.lastWelcomeInstallSeq {
				c.lastWelcomeInstallSeq = installSeq
			}
			if welcome.VPN != nil {
				c.applyWelcomeVPNEndpointsLocked(welcome.VPN)
			}
			cbSeq := c.onRelayWelcomeSeq
			cb := c.onRelayWelcome
			c.mu.Unlock()
			if cbSeq != nil {
				cbSeq(welcome, installSeq, sec)
			} else if cb != nil {
				cb(welcome)
			}
		},
		OnApproved: cfg.OnRelayApproved,
		OnRevoked: func(err error) {
			if c != nil {
				c.mu.Lock()
				c.relayTransitionPending = false
				c.pendingRelayEvent = nil
				c.pendingRelayRevGen = 0
				c.mu.Unlock()
			}
			if cfg.OnRelayRevoked != nil {
				cfg.OnRelayRevoked(err)
			}
		},
	})
	if err != nil {
		return nil, "", err
	}
	primaryRelay := ""
	if len(allRelays) > 0 {
		primaryRelay = allRelays[0]
	} else if len(lanNoise) > 0 {
		primaryRelay = lanNoise[0]
	} else if len(tsNoise) > 0 {
		primaryRelay = tsNoise[0]
	} else if len(vpnNoise) > 0 {
		primaryRelay = vpnNoise[0]
	}
	return tr, primaryRelay, nil
}

func mergeRelayURLs(primary string, extra []string) []string {
	seen := map[string]struct{}{}
	var out []string
	add := func(raw string) {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" {
			return
		}
		if _, dup := seen[trimmed]; dup {
			return
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	add(primary)
	for _, u := range extra {
		add(u)
	}
	return out
}

func splitNoiseDirectURLs(urls []string) (lan, ts []string) {
	for _, raw := range urls {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" {
			continue
		}
		if relaytransport.IsTailscaleEndpointURL(trimmed) {
			ts = append(ts, trimmed)
		} else {
			lan = append(lan, trimmed)
		}
	}
	return lan, ts
}

type clientRoundTripper struct {
	client *Client
}

func (rt *clientRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	rt.client.mu.RLock()
	useRelay := rt.client.useRelayTransportLocked()
	relayTr := rt.client.relayTransport
	baseTr := rt.client.transport
	rt.client.mu.RUnlock()

	if useRelay && relayTr != nil {
		cloned := req.Clone(req.Context())
		cloned.Header.Del("Authorization")
		cloned.Header.Del("Cookie")
		return relayTr.RoundTrip(cloned)
	}
	return baseTr.RoundTrip(req)
}

func (c *Client) useRelayTransportLocked() bool {
	if c.relayTransport == nil {
		return false
	}
	return c.mode == AuthModeRelay || c.activeVia == "relay"
}

// HasRelayTransport reports whether this client is equipped with a Noise_XK
// Relay transport (either primary or Tier-3 failover).
func (c *Client) HasRelayTransport() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.relayTransport != nil
}

// RelayTransport returns the underlying Noise_XK Transport, or nil.
func (c *Client) RelayTransport() *relaytransport.Transport {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.relayTransport
}

// IsRelayEncrypted reports whether traffic currently travels inside a Noise_XK
// end-to-end encrypted session.
func (c *Client) IsRelayEncrypted() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.useRelayTransportLocked()
}

// ActiveRouteTier returns the canonical 3-tier label currently active:
// "lan", "tailscale", or "relay".
func (c *Client) ActiveRouteTier() string {
	c.mu.RLock()
	via := c.activeVia
	mode := c.mode
	relayTr := c.relayTransport
	c.mu.RUnlock()

	if (mode == AuthModeRelay || via == "relay") && relayTr != nil {
		if tier, _ := relayTr.ActiveRoute(); tier != "" {
			return tier
		}
		return relaytransport.RouteRelay
	}
	switch via {
	case "fallback", "tailscale":
		return relaytransport.RouteTailscale
	case "vpn":
		return relaytransport.RouteVPN
	case "relay":
		return relaytransport.RouteRelay
	default:
		return relaytransport.RouteLAN
	}
}

// ActiveEndpoint returns the active endpoint URL (LAN, Tailscale, or Relay).
func (c *Client) ActiveEndpoint() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.useRelayTransportLocked() && c.relayTransport != nil {
		if _, ep := c.relayTransport.ActiveRoute(); ep != "" {
			return ep
		}
	}
	if c.activeEndpoint != "" {
		return c.activeEndpoint
	}
	return c.baseURL
}

// RelayPendingCode returns the 6-digit confirmation code if the Noise_XK
// session is awaiting approval on Desktop.
func (c *Client) RelayPendingCode() string {
	c.mu.RLock()
	tr := c.relayTransport
	c.mu.RUnlock()
	if tr == nil {
		return ""
	}
	return tr.PendingCode()
}

// ClientRouteSnapshot captures the client's live route tier, endpoint,
// encryption state, monotonic sequence counter, and diagnostics atomically
// under a single c.mu.RLock().
type ClientRouteSnapshot struct {
	Via            string
	Tier           string
	Endpoint       string
	RelayEncrypted bool
	Seq            uint64
	Diag           relaytransport.RouteDiagnostics
}

func tierForDirectVia(via string) string {
	switch via {
	case "fallback", "tailscale":
		return relaytransport.RouteTailscale
	case "vpn":
		return relaytransport.RouteVPN
	case "relay":
		return relaytransport.RouteRelay
	default:
		return relaytransport.RouteLAN
	}
}

func directTierRank(tier string) int {
	switch tier {
	case relaytransport.RouteLAN:
		return 1
	case relaytransport.RouteTailscale:
		return 2
	case relaytransport.RouteVPN:
		return 3
	case relaytransport.RouteRelay:
		return 4
	default:
		return 99
	}
}

func isStrictlyHigherPriorityTier(failedTier, succeededTier string) bool {
	fr := directTierRank(failedTier)
	sr := directTierRank(succeededTier)
	return fr < 99 && sr < 99 && fr < sr
}

// commitRouteTransitionLocked updates Client's single-source-of-truth committed
// tier, endpoint, monotonic UpgradeCount/DowngradeCount, and LastTransition
// strictly under c.mu.Lock(). Same-tier switches never increment
// upgrade/downgrade counters; genuine different-endpoint Noise switches
// (allowSameTierSwitch == true with FromEndpoint != ToEndpoint) still emit a
// switch RouteEvent while Direct HTTP LAN <-> Noise LAN and same-endpoint
// retries emit nothing and never fabricate a cross-tier LastTransition.
func (c *Client) commitRouteTransitionLocked(
	newTier, newEndpoint, reason string,
	now time.Time,
	transportEv *relaytransport.RouteEvent,
	allowSameTierSwitch bool,
	rttMs int64,
	relayHost string,
	staticKeyPinned, spkiPinned bool,
) (*relaytransport.RouteEvent, time.Time) {
	if newTier == "" {
		newTier = relaytransport.RouteRelay
	}
	prevTier := c.committedTier
	prevEndpoint := c.committedEndpoint

	ts := now
	if ts.IsZero() {
		ts = time.Now().UTC()
	}
	if transportEv != nil && !transportEv.Timestamp.IsZero() && transportEv.Timestamp.After(ts) {
		ts = transportEv.Timestamp
	}
	if c.lastRouteEvent != nil && !ts.After(c.lastRouteEvent.Timestamp) {
		ts = c.lastRouteEvent.Timestamp.Add(time.Nanosecond)
	}

	c.committedTier = newTier
	c.committedEndpoint = newEndpoint
	c.routeUpdatedAt = ts

	if prevTier == newTier {
		if allowSameTierSwitch &&
			transportEv != nil &&
			prevEndpoint != "" &&
			newEndpoint != "" &&
			prevEndpoint != newEndpoint {
			ev := *transportEv
			ev.Kind = relaytransport.RouteTransitionSwitch
			ev.FromTier = prevTier
			ev.ToTier = newTier
			ev.FromEndpoint = prevEndpoint
			ev.ToEndpoint = newEndpoint
			ev.Timestamp = ts
			evCopy := ev
			c.lastRouteEvent = &evCopy
			return &ev, ts
		}
		return nil, ts
	}

	if prevTier == "" {
		if transportEv != nil {
			ev := *transportEv
			ev.ToTier = newTier
			ev.ToEndpoint = newEndpoint
			ev.Timestamp = ts
			// First client commit: classify solely from the winning dial's own
			// strictly-higher-priority failed tier, never from Transport's
			// uncommitted prevTier/FromTier.
			if isStrictlyHigherPriorityTier(ev.DialFailedHigherTier, newTier) {
				ev.Kind = relaytransport.RouteTransitionDowngrade
				ev.FromTier = ev.DialFailedHigherTier
				ev.FromEndpoint = ""
				c.downgradeCount++
			} else {
				ev.Kind = relaytransport.RouteTransitionInitial
				ev.FromTier = ""
				ev.FromEndpoint = ""
			}
			evCopy := ev
			c.lastRouteEvent = &evCopy
			return &ev, ts
		}
		if newTier != relaytransport.RouteLAN {
			ev := relaytransport.RouteEvent{
				Kind:                  relaytransport.RouteTransitionInitial,
				FromTier:              "",
				ToTier:                newTier,
				FromEndpoint:          prevEndpoint,
				ToEndpoint:            newEndpoint,
				RelayHost:             relayHost,
				RTTMs:                 rttMs,
				StaticPublicKeyPinned: staticKeyPinned,
				SPKIPinned:            spkiPinned,
				Reason:                reason,
				Timestamp:             ts,
			}
			evCopy := ev
			c.lastRouteEvent = &evCopy
			return &ev, ts
		}
		return nil, ts
	}

	prevRank := directTierRank(prevTier)
	newRank := directTierRank(newTier)
	kind := relaytransport.RouteTransitionSwitch
	if newRank > prevRank {
		kind = relaytransport.RouteTransitionDowngrade
		c.downgradeCount++
	} else if newRank < prevRank {
		kind = relaytransport.RouteTransitionUpgrade
		c.upgradeCount++
	}

	var ev relaytransport.RouteEvent
	if transportEv != nil {
		ev = *transportEv
		ev.Kind = kind
		ev.FromTier = prevTier
		ev.ToTier = newTier
		ev.FromEndpoint = prevEndpoint
		ev.ToEndpoint = newEndpoint
		ev.Timestamp = ts
	} else {
		ev = relaytransport.RouteEvent{
			Kind:                  kind,
			FromTier:              prevTier,
			ToTier:                newTier,
			FromEndpoint:          prevEndpoint,
			ToEndpoint:            newEndpoint,
			RelayHost:             relayHost,
			RTTMs:                 rttMs,
			StaticPublicKeyPinned: staticKeyPinned,
			SPKIPinned:            spkiPinned,
			Reason:                reason,
			Timestamp:             ts,
		}
	}
	evCopy := ev
	c.lastRouteEvent = &evCopy
	return &ev, ts
}

// RouteStateSnapshot reads (Via, Tier, Endpoint, RelayEncrypted, Seq, Diag)
// atomically under a single c.mu.RLock(). Strict lock order is preserved:
// AppStore.mu -> api.Client.mu -> relaytransport.Transport.mu (never inverted).
func (c *Client) RouteStateSnapshot() ClientRouteSnapshot {
	c.mu.RLock()
	defer c.mu.RUnlock()

	useRelay := c.useRelayTransportLocked()
	relayTr := c.relayTransport
	via := c.activeVia
	ep := c.activeEndpoint
	base := c.baseURL
	pref := c.preferredRoute
	lastRTT := c.lastRTT
	lastEv := c.lastRouteEvent
	upgrades := c.upgradeCount
	downgrades := c.downgradeCount
	updatedAt := c.routeUpdatedAt
	tlsPinned := strings.TrimSpace(c.tlsFingerprint) != ""
	seq := c.routeSeq
	var (
		relayDiag relaytransport.RouteDiagnostics
		trSeq     uint64
	)
	if relayTr != nil {
		relayDiag, trSeq = relayTr.DiagnosticsWithSeq()
		if trSeq > seq {
			seq = trSeq
		}
	}

	if useRelay && relayTr != nil {
		diag := relayDiag
		// api.Client is the sole source of truth for committed upgrade/downgrade
		// counts and LastTransition across all modes so uncommitted transport
		// probes, mixed-mode Noise LAN switches, and SetRelayRoutes withdrawals
		// never double-count, leak, or regress diagnostics.
		diag.UpgradeCount = upgrades
		diag.DowngradeCount = downgrades
		if lastEv != nil {
			ev := *lastEv
			diag.LastTransition = &ev
		} else {
			diag.LastTransition = nil
		}
		if updatedAt.After(diag.UpdatedAt) {
			diag.UpdatedAt = updatedAt
		}
		if diag.ActiveTier == "" && diag.ActiveEndpoint == "" {
			return ClientRouteSnapshot{
				Seq:  seq,
				Diag: diag,
			}
		}
		if diag.RTTMs <= 0 && lastRTT > 0 {
			diag.RTTMs = lastRTT.Milliseconds()
		}
		tier := diag.ActiveTier
		if tier == "" {
			tier = relaytransport.RouteRelay
		}
		activeEp := diag.ActiveEndpoint
		if activeEp == "" {
			activeEp = ep
		}
		if activeEp == "" {
			activeEp = base
		}
		return ClientRouteSnapshot{
			Via:            via,
			Tier:           tier,
			Endpoint:       activeEp,
			RelayEncrypted: true,
			Seq:            seq,
			Diag:           diag,
		}
	}

	if ep == "" {
		ep = base
	}
	tier := tierForDirectVia(via)
	encrypted := strings.HasPrefix(strings.ToLower(ep), "https://") || strings.HasPrefix(strings.ToLower(ep), "wss://")
	diag := relaytransport.RouteDiagnostics{
		ActiveTier:        tier,
		ActiveEndpoint:    ep,
		PreferredRoute:    pref,
		EndToEndEncrypted: encrypted,
		SPKIPinned:        encrypted && tlsPinned,
		RTTMs:             lastRTT.Milliseconds(),
		UpgradeCount:      upgrades,
		DowngradeCount:    downgrades,
		UpdatedAt:         updatedAt,
	}
	if diag.SPKIPinned {
		diag.SPKIPinCount = 1
	}
	if tier == relaytransport.RouteRelay && ep != "" {
		diag.RelayHost = relaytransport.ExtractEndpointHost(ep)
	}
	if lastEv != nil {
		ev := *lastEv
		diag.LastTransition = &ev
	}
	return ClientRouteSnapshot{
		Via:            via,
		Tier:           tier,
		Endpoint:       ep,
		RelayEncrypted: false,
		Seq:            seq,
		Diag:           diag,
	}
}

// RouteDiagnostics returns a unified 3-tier route diagnostic snapshot across
// Noise_XK Relay, Tailscale, and LAN transports.
func (c *Client) RouteDiagnostics() relaytransport.RouteDiagnostics {
	return c.RouteStateSnapshot().Diag
}

// TryLANUpgrade probes Tier-1 LAN when the client is currently operating on
// Tailscale or Relay in Auto mode, upgrading seamlessly without disturbing the
// active session if LAN is still unreachable.
func (c *Client) TryLANUpgrade(ctx context.Context) (bool, relaytransport.RouteDiagnostics, error) {
	return c.TryLANUpgradeIf(ctx, nil)
}

// TryLANUpgradeIf probes Tier-1 LAN like TryLANUpgrade while fencing route
// installation atomically under c.mu (and relayTransport.mu) against ctx
// cancellation, client suspension, and an optional lock-free caller fence.
func (c *Client) TryLANUpgradeIf(ctx context.Context, canInstall func() bool) (bool, relaytransport.RouteDiagnostics, error) {
	upgraded, diag, _, err := c.tryLANUpgrade(ctx, canInstall, false)
	return upgraded, diag, err
}

// TryLANUpgradeFenced probes Tier-1 LAN like TryLANUpgradeIf while suppressing
// unguarded post-unlock OnRouteChanged/OnRouteEvent callbacks so callers such as
// AppStore can publish the upgraded route atomically under their own epoch lock.
func (c *Client) TryLANUpgradeFenced(ctx context.Context, canInstall func() bool) (bool, relaytransport.RouteDiagnostics, *relaytransport.RouteEvent, error) {
	return c.tryLANUpgrade(ctx, canInstall, true)
}

func (c *Client) tryLANUpgrade(ctx context.Context, canInstall func() bool, suppressRouteCallbacks bool) (bool, relaytransport.RouteDiagnostics, *relaytransport.RouteEvent, error) {
	c.mu.RLock()
	primary := c.primaryURL
	mode := c.mode
	pref := c.preferredRoute
	via := c.activeVia
	prevEp := c.activeEndpoint
	relayTr := c.relayTransport
	routesGen := c.relayRoutesGen
	startInstallGen := c.routeInstallGen
	startDirectGen := c.directRouteGen
	suspended := c.suspended
	closed := c.closed
	onRouteChanged := c.onRouteChanged
	onRouteEvent := c.onRouteEvent
	c.mu.RUnlock()

	if ctx.Err() != nil {
		return false, c.RouteDiagnostics(), nil, context.Cause(ctx)
	}
	if closed || suspended || (canInstall != nil && !canInstall()) {
		return false, c.RouteDiagnostics(), nil, context.Canceled
	}
	if pref != relaytransport.RouteAuto {
		return false, c.RouteDiagnostics(), nil, nil
	}
	if mode == AuthModeRelay && primary == "" {
		if relayTr == nil {
			return false, c.RouteDiagnostics(), nil, errors.New("api: relay transport is not configured")
		}
		upgraded, diag, ev, myInstallSeq, err := relayTr.TryLANUpgradeWithSeq(ctx, canInstall, suppressRouteCallbacks)
		if upgraded {
			c.mu.Lock()
			liveTier, liveEp, liveInstallSeq := relayTr.ActiveRouteWithSeq()
			if ctx.Err() != nil || c.closed || c.suspended || (canInstall != nil && !canInstall()) ||
				c.relayRoutesGen != routesGen ||
				c.directRouteGen != startDirectGen ||
				c.preferredRoute != relaytransport.RouteAuto ||
				(suppressRouteCallbacks && c.routeInstallGen != startInstallGen) ||
				liveInstallSeq != myInstallSeq ||
				liveTier != relaytransport.RouteLAN ||
				liveEp == "" ||
				liveEp != diag.ActiveEndpoint {
				c.mu.Unlock()
				return false, c.RouteDiagnostics(), nil, context.Canceled
			}
			c.activeVia = "relay"
			c.activeEndpoint = diag.ActiveEndpoint
			if diag.RTTMs > 0 {
				c.lastRTT = time.Duration(diag.RTTMs) * time.Millisecond
			}
			if c.lastCommittedRelaySeq < myInstallSeq {
				_, _ = relayTr.ClaimPendingRouteEvent(myInstallSeq, liveTier, liveEp)
				c.lastCommittedRelaySeq = myInstallSeq
				now := time.Now().UTC()
				if ev != nil && !ev.Timestamp.IsZero() {
					now = ev.Timestamp
				}
				committedEv, _ := c.commitRouteTransitionLocked(
					relaytransport.RouteLAN,
					diag.ActiveEndpoint,
					"try_lan_upgrade",
					now,
					ev,
					true,
					diag.RTTMs,
					diag.RelayHost,
					diag.StaticPublicKeyPinned,
					diag.SPKIPinned,
				)
				ev = committedEv
			}
			c.routeInstallGen++
			c.routeSeq = c.routeSeqClock.Add(1)
			c.mu.Unlock()
			return true, c.RouteDiagnostics(), ev, err
		}
		return upgraded, c.RouteDiagnostics(), ev, err
	}

	if primary == "" || c.ActiveRouteTier() == relaytransport.RouteLAN {
		return false, c.RouteDiagnostics(), nil, nil
	}
	prevTier := c.ActiveRouteTier()
	probePath := "/companion/v1/info"
	if mode == AuthModeDirect {
		probePath = "/v0/session"
	}
	directHTTP := &http.Client{Transport: c.transport, Timeout: c.http.Timeout, CheckRedirect: disallowRedirects}
	req, err := c.buildRequest(ctx, http.MethodGet, primary+probePath, nil, nil)
	if err != nil {
		return false, c.RouteDiagnostics(), nil, err
	}
	start := time.Now()
	resp, err := directHTTP.Do(req)
	if err != nil {
		return false, c.RouteDiagnostics(), nil, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
	if resp.StatusCode >= 500 {
		return false, c.RouteDiagnostics(), nil, fmt.Errorf("probe status %d", resp.StatusCode)
	}
	rtt := time.Since(start)
	now := time.Now().UTC()
	spkiPinned := strings.HasPrefix(strings.ToLower(primary), "https://") && strings.TrimSpace(c.tlsFingerprint) != ""
	c.mu.Lock()
	if ctx.Err() != nil || c.closed || c.suspended || (canInstall != nil && !canInstall()) ||
		c.relayRoutesGen != routesGen ||
		c.routeInstallGen != startInstallGen ||
		c.preferredRoute != relaytransport.RouteAuto {
		c.mu.Unlock()
		return false, c.RouteDiagnostics(), nil, context.Canceled
	}
	if c.committedTier == "" && prevTier != "" && prevTier != relaytransport.RouteLAN {
		c.committedTier = prevTier
		c.committedEndpoint = prevEp
	}
	c.baseURL = primary
	c.activeVia = "primary"
	c.activeEndpoint = primary
	c.relayTransitionPending = false
	c.pendingRelayEvent = nil
	c.pendingRelayRevGen = 0
	c.lastRTT = rtt
	committedEv, _ := c.commitRouteTransitionLocked(
		relaytransport.RouteLAN,
		primary,
		"try_lan_upgrade",
		now,
		nil,
		false,
		rtt.Milliseconds(),
		"",
		false,
		spkiPinned,
	)
	var ev relaytransport.RouteEvent
	if committedEv != nil {
		ev = *committedEv
	} else {
		ev = relaytransport.RouteEvent{
			Kind:         relaytransport.RouteTransitionUpgrade,
			FromTier:     prevTier,
			ToTier:       relaytransport.RouteLAN,
			FromEndpoint: prevEp,
			ToEndpoint:   primary,
			RTTMs:        rtt.Milliseconds(),
			SPKIPinned:   spkiPinned,
			Reason:       "try_lan_upgrade",
			Timestamp:    now,
		}
	}
	evCopy := ev
	c.directRouteGen++
	c.routeInstallGen++
	myDirectGen := c.directRouteGen
	myInstallGen := c.routeInstallGen
	c.routeSeq = c.routeSeqClock.Add(1)
	c.mu.Unlock()

	isCurrentDirect := func() bool {
		c.mu.RLock()
		ok := !c.closed &&
			c.directRouteGen == myDirectGen &&
			c.routeInstallGen == myInstallGen &&
			!c.useRelayTransportLocked()
		c.mu.RUnlock()
		return ok
	}

	if !suppressRouteCallbacks {
		if via != "primary" && onRouteChanged != nil && isCurrentDirect() {
			onRouteChanged("primary", primary)
		}
		if onRouteEvent != nil && isCurrentDirect() {
			onRouteEvent(ev)
		}
	}
	if !isCurrentDirect() {
		return false, c.RouteDiagnostics(), nil, context.Canceled
	}
	return true, c.RouteDiagnostics(), &evCopy, nil
}

// SetRelayRoutes updates the active transport after the user edits a Relay.
func (c *Client) SetRelayRoutes(manual string, urls []string) bool {
	c.mu.Lock()
	c.relayRoutesGen++
	tr := c.relayTransport
	c.relayURL = ""
	if len(urls) > 0 {
		c.relayURL = urls[0]
	}
	c.mu.Unlock()
	if tr == nil || !tr.SetRelayRoutes(manual, urls) {
		return false
	}
	c.mu.Lock()
	c.relayRoutesGen++
	c.routeInstallGen++
	if _, ep := tr.ActiveRoute(); ep == "" && c.useRelayTransportLocked() {
		c.activeEndpoint = ""
		c.lastRTT = 0
		c.relayTransitionPending = false
		c.pendingRelayEvent = nil
		c.pendingRelayRevGen = 0
		c.routeSeq = c.routeSeqClock.Add(1)
	}
	c.mu.Unlock()
	return true
}

// SetPreferredRoute updates the 3-tier route preference ("auto", "lan",
// "tailscale", or "relay") atomically across Client and its Noise_XK
// Transport under c.mu -> tr.mu so concurrent saves can never invert.
func (c *Client) SetPreferredRoute(route string) {
	norm := relaytransport.NormalizePreferredRoute(route)
	c.mu.Lock()
	c.preferredRoute = norm
	if c.relayTransport != nil {
		c.relayTransport.SetPreferredRoute(norm)
	}
	c.routeSeq = c.routeSeqClock.Add(1)
	c.mu.Unlock()
}

// PairViaRelay runs the Noise_XK pairing handshake using invite and returns
// the resulting Session and WelcomePayload.
func (c *Client) PairViaRelay(ctx context.Context, invite, deviceName, platform string) (*relaytransport.Session, relaytransport.WelcomePayload, error) {
	c.mu.RLock()
	tr := c.relayTransport
	routesGen := c.relayRoutesGen
	startDirectGen := c.directRouteGen
	c.mu.RUnlock()
	if tr == nil {
		return nil, relaytransport.WelcomePayload{}, errors.New("api: relay transport is not configured")
	}
	start := time.Now()
	sess, welcome, myInstallSeq, err := tr.PairWithSeq(ctx, invite, deviceName, platform)
	if err != nil {
		return nil, relaytransport.WelcomePayload{}, err
	}
	rtt := time.Since(start)
	c.mu.Lock()
	liveTier, liveEp, liveInstallSeq := tr.ActiveRouteWithSeq()
	if c.closed || c.relayRoutesGen != routesGen || c.directRouteGen != startDirectGen ||
		liveInstallSeq != myInstallSeq || liveTier != sess.RouteLabel() || liveEp != sess.Endpoint() ||
		(liveTier == "" && liveEp == "") {
		c.mu.Unlock()
		return nil, relaytransport.WelcomePayload{}, context.Canceled
	}
	prevUseRelay := c.useRelayTransportLocked()
	c.activeVia = "relay"
	c.activeEndpoint = sess.Endpoint()
	if c.baseURL == "" {
		c.baseURL = "https://mobile.invalid"
	}
	if c.lastCommittedRelaySeq < myInstallSeq {
		trEv, hasTrEv := tr.ClaimPendingRouteEvent(myInstallSeq, liveTier, liveEp)
		c.lastCommittedRelaySeq = myInstallSeq
		var evPtr *relaytransport.RouteEvent
		if hasTrEv {
			evPtr = &trEv
		}
		liveDiag, _ := tr.DiagnosticsWithSeq()
		_, _ = c.commitRouteTransitionLocked(
			liveTier,
			liveEp,
			"pair",
			time.Now().UTC(),
			evPtr,
			prevUseRelay,
			rtt.Milliseconds(),
			liveDiag.RelayHost,
			liveDiag.StaticPublicKeyPinned,
			liveDiag.SPKIPinned,
		)
	}
	c.lastRTT = rtt
	c.routeInstallGen++
	c.routeSeq = c.routeSeqClock.Add(1)
	cb := c.onRouteChanged
	c.mu.Unlock()
	if cb != nil {
		cb("relay", sess.Endpoint())
	}
	return sess, welcome, nil
}

func isWebSocketEndpointURL(raw string) bool {
	lower := strings.ToLower(strings.TrimSpace(raw))
	return strings.HasPrefix(lower, "ws://") || strings.HasPrefix(lower, "wss://")
}

func normalizeUniqueURLs(urls []string) []string {
	if len(urls) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(urls))
	out := make([]string, 0, len(urls))
	for _, raw := range urls {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed == "" {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

// VPNEndpoints returns a defensive copy of the client's current virtual LAN
// endpoints, combining any non-Noise companion URLs with live Noise VPN
// endpoints tracked by the relay transport.
func (c *Client) VPNEndpoints() []string {
	c.mu.RLock()
	stored := append([]string(nil), c.vpnURLs...)
	relayTr := c.relayTransport
	c.mu.RUnlock()

	if relayTr == nil {
		return normalizeUniqueURLs(stored)
	}
	merged := make([]string, 0, len(stored))
	for _, u := range stored {
		if !isWebSocketEndpointURL(u) {
			merged = append(merged, u)
		}
	}
	merged = append(merged, relayTr.VPNEndpoints()...)
	return normalizeUniqueURLs(merged)
}

// SetVPNEndpoints atomically replaces the client's virtual LAN candidate URLs
// and keeps the underlying Noise relay transport synchronized.
func (c *Client) SetVPNEndpoints(urls []string) {
	cleaned := normalizeUniqueURLs(urls)
	var wsURLs []string
	for _, u := range cleaned {
		if isWebSocketEndpointURL(u) {
			wsURLs = append(wsURLs, u)
		}
	}
	c.mu.Lock()
	c.vpnURLs = cleaned
	relayTr := c.relayTransport
	c.mu.Unlock()
	if relayTr != nil {
		relayTr.SetVPNEndpoints(wsURLs)
	}
}

func (c *Client) applyWelcomeVPNEndpoints(welcomeVPN []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	c.applyWelcomeVPNEndpointsLocked(welcomeVPN)
}

func (c *Client) applyWelcomeVPNEndpointsLocked(welcomeVPN []string) {
	vpnOnly, _ := splitNoiseDirectURLs(welcomeVPN)
	var preservedHTTP []string
	for _, u := range c.vpnURLs {
		if !isWebSocketEndpointURL(u) {
			preservedHTTP = append(preservedHTTP, u)
		}
	}
	c.vpnURLs = normalizeUniqueURLs(append(preservedHTTP, vpnOnly...))
}

func (c *Client) probeThreeTier(ctx context.Context, lanTimeout time.Duration) (discovery.ReachableResult, error) {
	c.mu.RLock()
	primary := c.primaryURL
	fallback := c.fallbackURL
	storedVPNURLs := append([]string(nil), c.vpnURLs...)
	relayURL := c.relayURL
	fp := c.tlsFingerprint
	allowHTTP := c.allowPlainHTTP
	mode := c.mode
	pref := c.preferredRoute
	relayTr := c.relayTransport
	routesGen := c.relayRoutesGen
	startInstallGen := c.routeInstallGen
	startDirectGen := c.directRouteGen
	onRouteChanged := c.onRouteChanged
	onRouteEvent := c.onRouteEvent
	c.mu.RUnlock()

	// Pure Noise_XK Relay host delegates 4-tier LAN Noise -> Tailscale Noise ->
	// Virtual LAN Noise -> Relay directly to relayTransport.
	if mode == AuthModeRelay && primary == "" {
		if relayTr == nil {
			return discovery.ReachableResult{}, errors.New("api: relay transport is not configured")
		}
		startRevGen := relayTr.RevocationGen()
		start := time.Now()
		tier, ep, myInstallSeq, err := relayTr.ProbeAndSelectWithSeq(ctx)
		if err != nil {
			return discovery.ReachableResult{}, err
		}
		rtt := time.Since(start)
		c.mu.Lock()
		liveTier, liveEp, liveInstallSeq := relayTr.ActiveRouteWithSeq()
		if c.closed || c.relayRoutesGen != routesGen || c.directRouteGen != startDirectGen ||
			liveInstallSeq != myInstallSeq || liveTier != tier || liveEp != ep ||
			(liveTier == "" && liveEp == "") || relayTr.RevocationGen() != startRevGen {
			c.mu.Unlock()
			return discovery.ReachableResult{}, context.Canceled
		}
		c.activeVia = "relay"
		c.activeEndpoint = ep
		if c.lastCommittedRelaySeq < myInstallSeq {
			trEv, hasTrEv := relayTr.ClaimPendingRouteEvent(myInstallSeq, liveTier, liveEp)
			c.lastCommittedRelaySeq = myInstallSeq
			if hasTrEv || c.committedTier != liveTier {
				var evPtr *relaytransport.RouteEvent
				if hasTrEv {
					evPtr = &trEv
				}
				liveDiag, _ := relayTr.DiagnosticsWithSeq()
				_, _ = c.commitRouteTransitionLocked(
					liveTier,
					liveEp,
					"probe",
					time.Now().UTC(),
					evPtr,
					true,
					rtt.Milliseconds(),
					liveDiag.RelayHost,
					liveDiag.StaticPublicKeyPinned,
					liveDiag.SPKIPinned,
				)
			}
		}
		c.lastRTT = rtt
		c.routeInstallGen++
		c.routeSeq = c.routeSeqClock.Add(1)
		c.mu.Unlock()
		if onRouteChanged != nil {
			onRouteChanged(tier, ep)
		}
		return discovery.ReachableResult{
			Target: discovery.EndpointTarget{URL: ep, Via: "relay"},
			RTT:    rtt,
		}, nil
	}

	var lanTarget *discovery.EndpointTarget
	if primary != "" {
		lanTarget = &discovery.EndpointTarget{
			URL:            primary,
			TLS:            strings.HasPrefix(primary, "https://"),
			TLSFingerprint: fp,
			AllowPlainHTTP: allowHTTP,
			Via:            "primary",
		}
	}
	var tsTarget *discovery.EndpointTarget
	if fallback != "" {
		tsTarget = &discovery.EndpointTarget{
			URL:            fallback,
			TLS:            strings.HasPrefix(fallback, "https://"),
			TLSFingerprint: fp,
			AllowPlainHTTP: allowHTTP,
			Via:            "fallback",
		}
	}
	var vpnTargets []*discovery.EndpointTarget
	for _, rawVPN := range normalizeUniqueURLs(storedVPNURLs) {
		if isWebSocketEndpointURL(rawVPN) {
			continue
		}
		vpnTargets = append(vpnTargets, &discovery.EndpointTarget{
			URL:            rawVPN,
			TLS:            strings.HasPrefix(strings.ToLower(rawVPN), "https://"),
			TLSFingerprint: fp,
			AllowPlainHTTP: allowHTTP,
			Via:            discovery.RouteVPN,
		})
	}
	var relayTarget *discovery.EndpointTarget
	// ProbeAndSelect already walks every eligible Noise endpoint. Schedule it
	// once, including when a pinned overlay preference excludes the relay step.
	if relayTr != nil && (pref == discovery.RouteVPN || pref == discovery.RouteVirtualLANOnly || pref == discovery.RouteTailscale) {
		if candidates := relayTr.Candidates(); len(candidates) > 0 {
			vpnTargets = append(vpnTargets, &discovery.EndpointTarget{
				URL: candidates[0].URL,
				TLS: true,
				Via: discovery.RouteRelay,
			})
		}
	} else if relayTr != nil {
		targetURL := relayURL
		if targetURL == "" {
			targetURL = "wss://relay.invalid"
		}
		relayTarget = &discovery.EndpointTarget{
			URL: targetURL,
			TLS: true,
			Via: "relay",
		}
	}

	probePath := "/companion/v1/info"
	if mode == AuthModeDirect {
		probePath = "/v0/session"
	}

	directHTTP := &http.Client{Transport: c.transport, Timeout: c.http.Timeout, CheckRedirect: disallowRedirects}
	var (
		noiseTier        string
		noiseEndpoint    string
		noiseInstallSeq  uint64
		probeStartRevGen uint64
	)

	res, err := discovery.ResolveFourTierEndpoint(
		ctx,
		lanTarget,
		tsTarget,
		vpnTargets,
		relayTarget,
		pref,
		func(pCtx context.Context, target discovery.EndpointTarget) error {
			if target.Via == discovery.RouteRelay {
				probeStartRevGen = relayTr.RevocationGen()
				var probeErr error
				noiseTier, noiseEndpoint, noiseInstallSeq, probeErr = relayTr.ProbeAndSelectWithSeq(pCtx)
				return probeErr
			}
			req, err := c.buildRequest(pCtx, http.MethodGet, target.URL+probePath, nil, nil)
			if err != nil {
				return err
			}
			resp, err := directHTTP.Do(req)
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
			// Any valid HTTP response (even 401 on /v0/session) proves reachability + TLS pin match.
			if resp.StatusCode >= 500 {
				return fmt.Errorf("probe status %d", resp.StatusCode)
			}
			return nil
		},
		lanTimeout,
		discovery.DefaultTailscaleProbeTimeout,
	)
	if err != nil {
		return discovery.ReachableResult{}, err
	}

	var (
		shouldCheckPendingRelayEvent bool
		isRelayCommit                = res.Target.Via == discovery.RouteRelay
		myRevGen                     uint64
	)
	now := time.Now().UTC()
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return discovery.ReachableResult{}, context.Canceled
	}
	if isRelayCommit {
		if relayTr == nil {
			c.mu.Unlock()
			return discovery.ReachableResult{}, context.Canceled
		}
		liveTier, liveEp, liveInstallSeq := relayTr.ActiveRouteWithSeq()
		commitRevGen := relayTr.RevocationGen()
		if c.relayRoutesGen != routesGen || c.directRouteGen != startDirectGen ||
			liveInstallSeq != noiseInstallSeq || liveTier != noiseTier || liveEp != noiseEndpoint ||
			(liveTier == "" && liveEp == "") || commitRevGen != probeStartRevGen {
			c.mu.Unlock()
			return discovery.ReachableResult{}, context.Canceled
		}
		myRevGen = commitRevGen
	} else {
		if c.relayRoutesGen != routesGen || c.routeInstallGen != startInstallGen {
			c.mu.Unlock()
			return discovery.ReachableResult{}, context.Canceled
		}
		c.directRouteGen++
	}
	prevUseRelay := c.useRelayTransportLocked()
	if isRelayCommit {
		if c.baseURL == "" {
			c.baseURL = "https://mobile.invalid"
		}
		newTier := noiseTier
		if newTier == "" {
			newTier = relaytransport.RouteRelay
		}
		res.Target.Via = newTier
		res.Target.URL = noiseEndpoint
		c.activeEndpoint = noiseEndpoint
		c.activeVia = "relay"
		if !prevUseRelay {
			// Direct HTTP -> Noise transport commit: drain any unclaimed
			// transport pending event under c.mu -> t.mu, then commit through
			// Client's single-source-of-truth tier/counter helper using the
			// actual Noise tier (e.g. RouteLAN for Noise LAN vs RouteRelay).
			_, _ = relayTr.ClaimPendingRouteEvent(noiseInstallSeq, newTier, noiseEndpoint)
			c.lastCommittedRelaySeq = noiseInstallSeq
			liveDiag, _ := relayTr.DiagnosticsWithSeq()
			rttMs := liveDiag.RTTMs
			if rttMs <= 0 {
				rttMs = res.RTT.Milliseconds()
			}
			relayHost := liveDiag.RelayHost
			if relayHost == "" && newTier == relaytransport.RouteRelay {
				relayHost = relaytransport.ExtractEndpointHost(noiseEndpoint)
			}
			ev, committedTs := c.commitRouteTransitionLocked(
				newTier,
				noiseEndpoint,
				"fallback_relay",
				now,
				nil,
				false,
				rttMs,
				relayHost,
				liveDiag.StaticPublicKeyPinned,
				liveDiag.SPKIPinned,
			)
			if ev != nil {
				evCopy := *ev
				c.pendingRelayEvent = &evCopy
				c.relayTransitionPending = true
				c.pendingRelayRevGen = myRevGen
				shouldCheckPendingRelayEvent = true
			} else {
				c.relayTransitionPending = false
				c.pendingRelayEvent = nil
				c.pendingRelayRevGen = 0
			}
			now = committedTs
		} else {
			if c.relayTransitionPending && c.pendingRelayEvent != nil {
				if c.pendingRelayEvent.ToTier == newTier &&
					c.pendingRelayEvent.ToEndpoint == noiseEndpoint &&
					c.pendingRelayRevGen == myRevGen {
					// A prior concurrent Direct->Relay commit has not yet delivered its
					// transition event (e.g. paused in onRouteChanged); carry it forward
					// so this superseding same-endpoint commit delivers it once.
					shouldCheckPendingRelayEvent = true
				} else {
					c.relayTransitionPending = false
					c.pendingRelayEvent = nil
					c.pendingRelayRevGen = 0
				}
			}
			if c.lastCommittedRelaySeq < noiseInstallSeq {
				trEv, hasTrEv := relayTr.ClaimPendingRouteEvent(noiseInstallSeq, newTier, noiseEndpoint)
				c.lastCommittedRelaySeq = noiseInstallSeq
				if hasTrEv || c.committedTier != newTier {
					var evPtr *relaytransport.RouteEvent
					if hasTrEv {
						evPtr = &trEv
					}
					liveDiag, _ := relayTr.DiagnosticsWithSeq()
					rttMs := liveDiag.RTTMs
					if rttMs <= 0 {
						rttMs = res.RTT.Milliseconds()
					}
					relayHost := liveDiag.RelayHost
					if relayHost == "" && newTier == relaytransport.RouteRelay {
						relayHost = relaytransport.ExtractEndpointHost(noiseEndpoint)
					}
					reason := "probe"
					if hasTrEv && trEv.Reason != "" {
						reason = trEv.Reason
					}
					ev, committedTs := c.commitRouteTransitionLocked(
						newTier,
						noiseEndpoint,
						reason,
						now,
						evPtr,
						true,
						rttMs,
						relayHost,
						liveDiag.StaticPublicKeyPinned,
						liveDiag.SPKIPinned,
					)
					if ev != nil {
						evCopy := *ev
						c.pendingRelayEvent = &evCopy
						c.relayTransitionPending = true
						c.pendingRelayRevGen = myRevGen
						shouldCheckPendingRelayEvent = true
					}
					now = committedTs
				}
			}
		}
		c.lastRTT = res.RTT
		c.routeUpdatedAt = now
	} else {
		c.baseURL = res.Target.URL
		c.activeEndpoint = res.Target.URL
		c.activeVia = res.Target.Via
		c.relayTransitionPending = false
		c.pendingRelayEvent = nil
		c.pendingRelayRevGen = 0
		newTier := tierForDirectVia(c.activeVia)
		spkiPinned := strings.HasPrefix(strings.ToLower(c.activeEndpoint), "https://") && strings.TrimSpace(c.tlsFingerprint) != ""
		_, committedTs := c.commitRouteTransitionLocked(
			newTier,
			c.activeEndpoint,
			"reprobe",
			now,
			nil,
			false,
			res.RTT.Milliseconds(),
			"",
			false,
			spkiPinned,
		)
		c.lastRTT = res.RTT
		c.routeUpdatedAt = committedTs
	}
	c.routeInstallGen++
	myDirectGen := c.directRouteGen
	myInstallGen := c.routeInstallGen
	c.routeSeq = c.routeSeqClock.Add(1)
	c.mu.Unlock()

	isCurrentProbeLocked := func() bool {
		if c.closed || c.directRouteGen != myDirectGen || c.routeInstallGen != myInstallGen {
			return false
		}
		if isRelayCommit {
			if !c.useRelayTransportLocked() || relayTr == nil {
				return false
			}
			_, _, liveSeq := relayTr.ActiveRouteWithSeq()
			if liveSeq != noiseInstallSeq || relayTr.RevocationGen() != myRevGen {
				return false
			}
		}
		return true
	}
	isCurrentProbe := func() bool {
		c.mu.RLock()
		ok := isCurrentProbeLocked()
		c.mu.RUnlock()
		return ok
	}

	if onRouteChanged != nil && isCurrentProbe() {
		onRouteChanged(res.Target.Via, res.Target.URL)
	}
	if shouldCheckPendingRelayEvent {
		var claimedEv *relaytransport.RouteEvent
		c.mu.Lock()
		if isRelayCommit && relayTr != nil && relayTr.RevocationGen() != myRevGen {
			if c.pendingRelayRevGen == myRevGen {
				c.relayTransitionPending = false
				c.pendingRelayEvent = nil
				c.pendingRelayRevGen = 0
			}
		} else if isCurrentProbeLocked() && c.relayTransitionPending && c.pendingRelayEvent != nil && c.pendingRelayRevGen == myRevGen {
			ev := *c.pendingRelayEvent
			claimedEv = &ev
			c.relayTransitionPending = false
			c.pendingRelayEvent = nil
			c.pendingRelayRevGen = 0
			c.lastEmittedRelayEventSeq = noiseInstallSeq
		}
		c.mu.Unlock()
		if claimedEv != nil && onRouteEvent != nil {
			onRouteEvent(*claimedEv)
		}
	}
	if !isCurrentProbe() {
		return discovery.ReachableResult{}, context.Canceled
	}
	return res, nil
}
