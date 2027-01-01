package relaytransport

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// Route tier names and preference strategies used when ordering and reporting
// Noise_XK session candidates.
const (
	RouteAuto           = "auto"
	RouteLAN            = "lan"
	RouteTailscale      = "tailscale"
	RouteVPN            = "vpn"
	RouteVirtualLANOnly = "virtual_lan_only"
	RouteSkipVirtualLAN = "skip_virtual_lan"
	RouteRelay          = "relay"
)

// Route transition event kinds reported by Transport.OnRouteEvent and
// RouteDiagnostics.LastTransition.
const (
	RouteTransitionInitial   = "initial"
	RouteTransitionDowngrade = "downgrade"
	RouteTransitionUpgrade   = "upgrade"
	RouteTransitionSwitch    = "switch"
)

// RouteEvent describes one transparent 3-tier route transition (initial
// connection, automatic downgrade/failover, TryLANUpgrade recovery, or switch).
type RouteEvent struct {
	Kind                  string    `json:"kind"`
	FromTier              string    `json:"from_tier,omitempty"`
	ToTier                string    `json:"to_tier"`
	FromEndpoint          string    `json:"from_endpoint,omitempty"`
	ToEndpoint            string    `json:"to_endpoint"`
	RelayHost             string    `json:"relay_host,omitempty"`
	RTTMs                 int64     `json:"rtt_ms"`
	StaticPublicKeyPinned bool      `json:"static_public_key_pinned"`
	SPKIPinned            bool      `json:"spki_pinned"`
	Reason                string    `json:"reason,omitempty"`
	Timestamp             time.Time `json:"timestamp"`
	// DialFailedHigherTier records the highest-priority strictly-better tier
	// that failed during this winning dial attempt (empty when the winning tier
	// succeeded without a strictly-higher-priority tier failing). Internal-only;
	// omitted from JSON wire payloads.
	DialFailedHigherTier string `json:"-"`
}

// RouteDiagnostics is an immutable snapshot of the active 3-tier Noise_XK
// transport tier, live RTT, Relay host, cryptographic pinning flags, and last
// route transition event.
type RouteDiagnostics struct {
	ActiveTier            string      `json:"active_tier,omitempty"`
	ActiveEndpoint        string      `json:"active_endpoint,omitempty"`
	PreferredRoute        string      `json:"preferred_route"`
	RelayHost             string      `json:"relay_host,omitempty"`
	RelayStaticPublicKey  string      `json:"relay_static_public_key,omitempty"`
	StaticPublicKeyPinned bool        `json:"static_public_key_pinned"`
	SPKIPinned            bool        `json:"spki_pinned"`
	SPKIPinCount          int         `json:"spki_pin_count"`
	EndToEndEncrypted     bool        `json:"e2e_encrypted"`
	RTTMs                 int64       `json:"rtt_ms"`
	LastTransition        *RouteEvent `json:"last_transition,omitempty"`
	UpgradeCount          int         `json:"upgrade_count"`
	DowngradeCount        int         `json:"downgrade_count"`
	UpdatedAt             time.Time   `json:"updated_at,omitempty"`
}

// CandidateEndpoint pairs a route tier ("lan", "tailscale", or "relay") with a
// WebSocket/HTTP endpoint URL.
type CandidateEndpoint struct {
	Tier string
	URL  string
}

// WelcomeSecuritySnapshot carries the cumulative validated per-relay TLS SPKI
// pins and Noise Ed25519 static public keys accumulated across Welcome payloads
// on a Transport up through the winning session installSeq.
type WelcomeSecuritySnapshot struct {
	SPKIPins         map[string][]string
	StaticPublicKeys map[string]string
}

// TransportConfig configures a reconnecting Noise_XK Transport across direct
// LAN/Tailscale/virtual LAN gateway sockets and apps/relay / Companion Cloud
// Relay nodes.
type TransportConfig struct {
	HostPublicKey      []byte
	PhoneKey           KeyPair
	LANEndpoints       []string
	TailscaleEndpoints []string
	VPNEndpoints       []string
	RelayEndpoints     []string
	ManualRelayURL     string
	// RelaySPKIPins maps Relay endpoint URLs to accepted leaf certificate DER
	// SubjectPublicKeyInfo SHA-256 digests (primary + backup for rotation).
	RelaySPKIPins map[string][]string
	// RelayStaticPublicKeys maps Relay endpoint URLs to pinned 32-byte Ed25519
	// static identity public keys (unpadded base64url, base64, or hex).
	RelayStaticPublicKeys map[string]string
	PreferredRoute        string
	DialTimeout           time.Duration
	KeepaliveInterval     time.Duration
	KeepaliveTimeout      time.Duration
	Dialer                *websocket.Dialer
	OnRouteChanged        func(tier, endpoint string)
	OnRouteChangedSeq     func(tier, endpoint string, installSeq uint64)
	OnRouteEvent          func(RouteEvent)
	OnRouteEventSeq       func(ev RouteEvent, installSeq uint64)
	OnPendingRouteEvent   func(installSeq uint64, tier, endpoint string)
	OnRTTUpdated          func(time.Duration)
	OnWelcome             func(WelcomePayload)
	OnWelcomeSeq          func(WelcomePayload, uint64, WelcomeSecuritySnapshot)
	OnApproved            func()
	OnRevoked             func(error)
	// RouteSeqClock is an optional shared monotonic sequence clock injected by
	// api.Client so direct and Noise_XK Relay transitions share one strict order.
	RouteSeqClock *atomic.Uint64
}

// Transport maintains a live Noise_XK Session and automatically dials or fails
// over across LAN, Tailscale, and E2EE Relay endpoints. It implements
// http.RoundTripper and is safe for concurrent use.
type Transport struct {
	hostPublicKey       []byte
	phoneKey            KeyPair
	dialTimeout         time.Duration
	keepaliveInterval   time.Duration
	keepaliveTimeout    time.Duration
	dialer              *websocket.Dialer
	onRouteChanged      func(tier, endpoint string)
	onRouteChangedSeq   func(tier, endpoint string, installSeq uint64)
	onRouteEvent        func(RouteEvent)
	onRouteEventSeq     func(ev RouteEvent, installSeq uint64)
	onPendingRouteEvent func(installSeq uint64, tier, endpoint string)
	onRTTUpdated        func(time.Duration)
	onWelcome           func(WelcomePayload)
	onWelcomeSeq        func(WelcomePayload, uint64, WelcomeSecuritySnapshot)
	onApproved          func()
	onRevoked           func(error)
	closeCtx            context.Context
	closeCancel         context.CancelFunc

	dialMu sync.Mutex

	mu                      sync.RWMutex
	lanEndpoints            []string
	tailscaleEndpoints      []string
	vpnEndpoints            []string
	relayEndpoints          []string
	manualRelayURL          string
	relaySPKIPins           map[string][]string
	relayStaticPublicKeys   map[string]string
	welcomeSPKIPins         map[string][]string
	welcomeStaticKeys       map[string]string
	preferredRoute          string
	session                 *Session
	lastInstalledSessionSeq uint64
	revocationGen           uint64
	activeTier              string
	activeEndpoint          string
	routeInstallSeq         uint64
	routeSeqClock           *atomic.Uint64
	routeSeq                uint64
	lastRTT                 time.Duration
	lastTransition          *RouteEvent
	pendingUndeliveredEvent *RouteEvent
	upgradeCount            int
	downgradeCount          int
	updatedAt               time.Time
	suspended               bool
	closed                  bool
}

// NewTransport creates a lazy Noise_XK Transport; no socket is opened until
// Pair, EnsureConnected, ProbeAndSelect, or RoundTrip is called.
func NewTransport(cfg TransportConfig) (*Transport, error) {
	if len(cfg.HostPublicKey) != 32 {
		return nil, errors.New("host public key must be 32 bytes")
	}
	if len(cfg.PhoneKey.Private) != 32 || len(cfg.PhoneKey.Public) != 32 {
		return nil, errors.New("phone key pair must be 32 bytes")
	}
	relayPins, err := NormalizeRelaySPKIPinsMap(cfg.RelaySPKIPins)
	if err != nil {
		return nil, err
	}
	relayStaticKeys, err := NormalizeRelayStaticPublicKeysMap(cfg.RelayStaticPublicKeys)
	if err != nil {
		return nil, err
	}
	dialTimeout := cfg.DialTimeout
	if dialTimeout <= 0 {
		dialTimeout = 8 * time.Second
	}
	closeCtx, closeCancel := context.WithCancel(context.Background())
	initialVPN, tsFromVPN := splitVPNEndpoints(cfg.VPNEndpoints)
	initialTailscale := dedupeStrings(append(append([]string{}, cfg.TailscaleEndpoints...), tsFromVPN...))
	initialLAN := dedupeStrings(cfg.LANEndpoints)
	initialVPN = excludeEndpoints(dedupeStrings(initialVPN), initialLAN, initialTailscale)
	seqClock := cfg.RouteSeqClock
	if seqClock == nil {
		seqClock = &atomic.Uint64{}
	}
	return &Transport{
		hostPublicKey:         append([]byte(nil), cfg.HostPublicKey...),
		phoneKey:              KeyPair{Private: append([]byte(nil), cfg.PhoneKey.Private...), Public: append([]byte(nil), cfg.PhoneKey.Public...)},
		dialTimeout:           dialTimeout,
		keepaliveInterval:     cfg.KeepaliveInterval,
		keepaliveTimeout:      cfg.KeepaliveTimeout,
		dialer:                cfg.Dialer,
		onRouteChanged:        cfg.OnRouteChanged,
		onRouteChangedSeq:     cfg.OnRouteChangedSeq,
		onRouteEvent:          cfg.OnRouteEvent,
		onRouteEventSeq:       cfg.OnRouteEventSeq,
		onPendingRouteEvent:   cfg.OnPendingRouteEvent,
		onRTTUpdated:          cfg.OnRTTUpdated,
		onWelcome:             cfg.OnWelcome,
		onWelcomeSeq:          cfg.OnWelcomeSeq,
		onApproved:            cfg.OnApproved,
		onRevoked:             cfg.OnRevoked,
		closeCtx:              closeCtx,
		closeCancel:           closeCancel,
		lanEndpoints:          initialLAN,
		tailscaleEndpoints:    initialTailscale,
		vpnEndpoints:          initialVPN,
		relayEndpoints:        dedupeStrings(cfg.RelayEndpoints),
		manualRelayURL:        cfg.ManualRelayURL,
		relaySPKIPins:         relayPins,
		relayStaticPublicKeys: relayStaticKeys,
		preferredRoute:        NormalizePreferredRoute(cfg.PreferredRoute),
		routeSeqClock:         seqClock,
	}, nil
}

// NormalizePreferredRoute maps user/stored preference values to a canonical
// route strategy ("auto", "lan", "tailscale", "vpn", "virtual_lan_only",
// "skip_virtual_lan", or "relay").
func NormalizePreferredRoute(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case RouteLAN:
		return RouteLAN
	case RouteTailscale:
		return RouteTailscale
	case RouteVPN:
		return RouteVPN
	case RouteVirtualLANOnly, "tailscale_vpn", "overlay":
		return RouteVirtualLANOnly
	case RouteSkipVirtualLAN, "skip_vpn":
		return RouteSkipVirtualLAN
	case RouteRelay:
		return RouteRelay
	default:
		return RouteAuto
	}
}

// HostID returns the 32-char lowercase hex Relay Host ID derived from the
// pinned computer static public key.
func (t *Transport) HostID() string { return HostIDOf(t.hostPublicKey) }

// ActiveRoute reports the current connected tier and endpoint URL (empty if
// not yet connected).
func (t *Transport) ActiveRoute() (tier, endpoint string) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.activeTier, t.activeEndpoint
}

// ActiveRouteWithSeq reports the current active tier, endpoint, and the
// monotonic routeInstallSeq of the last session install / route withdrawal.
func (t *Transport) ActiveRouteWithSeq() (tier, endpoint string, installSeq uint64) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.activeTier, t.activeEndpoint, t.routeInstallSeq
}

// RTT returns the most recently measured round-trip latency of the active
// Noise_XK session (from handshake or control ping/pong), published atomically
// alongside routeSeq under t.mu.
func (t *Transport) RTT() time.Duration {
	t.mu.RLock()
	last := t.lastRTT
	t.mu.RUnlock()
	return last
}

// Diagnostics returns a thread-safe snapshot of the current 3-tier route, live
// RTT, Relay host, static key / SPKI pinning status, and transition counters.
func (t *Transport) Diagnostics() RouteDiagnostics {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.diagnosticsLocked()
}

// DiagnosticsWithSeq returns Diagnostics together with the transport's monotonic
// routeSeq under a single t.mu.RLock(). It is strictly read-only: it never clears
// t.session, never claims revocationNotified, and never spawns async revocation
// callbacks (leaving lifecycle transitions to onSessionClosed, SetRelayRoutes,
// and handleSessionRevoked).
func (t *Transport) DiagnosticsWithSeq() (RouteDiagnostics, uint64) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.diagnosticsLocked(), t.routeSeq
}

func (t *Transport) diagnosticsLocked() RouteDiagnostics {
	live := t.session != nil && t.session.Err() == nil
	rttMs := int64(0)
	if live {
		rttMs = t.lastRTT.Milliseconds()
	}
	diag := RouteDiagnostics{
		ActiveTier:        t.activeTier,
		ActiveEndpoint:    t.activeEndpoint,
		PreferredRoute:    t.preferredRoute,
		EndToEndEncrypted: t.activeTier != "" && live,
		RTTMs:             rttMs,
		UpgradeCount:      t.upgradeCount,
		DowngradeCount:    t.downgradeCount,
		UpdatedAt:         t.updatedAt,
	}
	if t.activeTier == RouteRelay && t.activeEndpoint != "" {
		diag.RelayHost = ExtractEndpointHost(t.activeEndpoint)
		key := NormalizeRelayEndpointKey(t.activeEndpoint)
		if key != "" {
			if sk := t.relayStaticPublicKeys[key]; sk != "" {
				diag.RelayStaticPublicKey = sk
				diag.StaticPublicKeyPinned = true
			}
			if pins := t.relaySPKIPins[key]; len(pins) > 0 {
				diag.SPKIPinned = true
				diag.SPKIPinCount = len(pins)
			}
		}
	}
	if t.lastTransition != nil {
		ev := *t.lastTransition
		diag.LastTransition = &ev
	}
	return diag
}

// ExtractEndpointHost extracts the host[:port] authority from a WebSocket or
// HTTP(S) endpoint URL for transparent route diagnostics.
func ExtractEndpointHost(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return ""
	}
	return strings.ToLower(parsed.Host)
}

// PendingCode returns the 6-digit confirmation code if the active session is
// waiting for approval on the computer.
func (t *Transport) PendingCode() string {
	t.mu.RLock()
	sess := t.session
	t.mu.RUnlock()
	if sess == nil || sess.Err() != nil {
		return ""
	}
	return sess.ConfirmationCode()
}

// Session returns the current live session, or nil if disconnected.
func (t *Transport) Session() *Session {
	t.mu.RLock()
	sess := t.session
	t.mu.RUnlock()
	if sess == nil || sess.Err() != nil {
		return nil
	}
	return sess
}

// SetSuspended pauses or resumes keepalive pings on the active Noise_XK session
// and propagates the state atomically under t.mu so concurrent session installs
// and suspend/resume edges never overwrite each other out of order.
func (t *Transport) SetSuspended(suspended bool) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.suspended = suspended
	if t.session != nil {
		t.session.SetSuspended(suspended)
	}
	t.mu.Unlock()
}

// Suspended reports whether this transport is currently suspended.
func (t *Transport) Suspended() bool {
	if t == nil {
		return false
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.suspended
}

// SetPreferredRoute updates the preferred route tier for subsequent dials.
func (t *Transport) SetPreferredRoute(route string) {
	t.mu.Lock()
	t.preferredRoute = NormalizePreferredRoute(route)
	t.routeSeq = t.routeSeqClock.Add(1)
	t.mu.Unlock()
}

// SetRelaySPKIPins updates the accepted leaf SPKI SHA-256 pins (primary +
// backup for rotation) for a Relay endpoint URL. Passing an empty slice clears
// the pins for that endpoint.
func (t *Transport) SetRelaySPKIPins(endpointURL string, pins []string) error {
	key := NormalizeRelayEndpointKey(endpointURL)
	if key == "" {
		return errors.New("relaytransport: relay endpoint URL is empty")
	}
	if len(pins) > 0 {
		if _, err := parseSPKIPins(pins); err != nil {
			return err
		}
	}
	t.mu.Lock()
	if t.relaySPKIPins == nil {
		t.relaySPKIPins = map[string][]string{}
	}
	if len(pins) == 0 {
		delete(t.relaySPKIPins, key)
		delete(t.welcomeSPKIPins, key)
	} else {
		copied := append([]string(nil), pins...)
		t.relaySPKIPins[key] = copied
		if _, exists := t.welcomeSPKIPins[key]; exists {
			t.welcomeSPKIPins[key] = append([]string(nil), copied...)
		}
	}
	t.routeSeq = t.routeSeqClock.Add(1)
	t.mu.Unlock()
	return nil
}

func (t *Transport) spkiPinsFor(endpointURL string) []string {
	key := NormalizeRelayEndpointKey(endpointURL)
	if key == "" {
		return nil
	}
	t.mu.RLock()
	pins := t.relaySPKIPins[key]
	var out []string
	if len(pins) > 0 {
		out = append([]string(nil), pins...)
	}
	t.mu.RUnlock()
	return out
}

// SPKIPinsFor returns a defensive copy of the pinned leaf SPKI SHA-256 digests
// configured for endpointURL.
func (t *Transport) SPKIPinsFor(endpointURL string) []string {
	return t.spkiPinsFor(endpointURL)
}

// SetRelayStaticPublicKey updates the pinned 32-byte Ed25519 static identity
// public key for a Relay endpoint URL. Passing an empty key clears the pin.
func (t *Transport) SetRelayStaticPublicKey(endpointURL, staticPublicKey string) error {
	key := NormalizeRelayEndpointKey(endpointURL)
	if key == "" {
		return errors.New("relaytransport: relay endpoint URL is empty")
	}
	trimmed := strings.TrimSpace(staticPublicKey)
	var canonical string
	if trimmed != "" {
		decoded, err := ParseKey(trimmed)
		if err != nil {
			return fmt.Errorf("relaytransport: invalid relay static public key: %w", err)
		}
		canonical = EncodeKey(decoded)
	}
	t.mu.Lock()
	if t.relayStaticPublicKeys == nil {
		t.relayStaticPublicKeys = map[string]string{}
	}
	if canonical == "" {
		delete(t.relayStaticPublicKeys, key)
		delete(t.welcomeStaticKeys, key)
	} else {
		t.relayStaticPublicKeys[key] = canonical
		if _, exists := t.welcomeStaticKeys[key]; exists {
			t.welcomeStaticKeys[key] = canonical
		}
	}
	t.routeSeq = t.routeSeqClock.Add(1)
	t.mu.Unlock()
	return nil
}

// StaticPublicKeyFor returns the canonical base64url static identity public
// key pinned for endpointURL, or empty if unpinned.
func (t *Transport) StaticPublicKeyFor(endpointURL string) string {
	key := NormalizeRelayEndpointKey(endpointURL)
	if key == "" {
		return ""
	}
	t.mu.RLock()
	val := t.relayStaticPublicKeys[key]
	t.mu.RUnlock()
	return val
}

// SetRelayRoutes refreshes retries after an explicit edit, including removal.
// It reports whether an active Relay route (live or disconnected) was withdrawn.
// Direct sessions stay up.
func (t *Transport) SetRelayRoutes(manual string, urls []string) bool {
	t.mu.Lock()
	t.manualRelayURL = manual
	t.relayEndpoints = dedupeStrings(urls)
	if t.activeTier != RouteRelay || slices.Contains(t.relayEndpoints, t.activeEndpoint) {
		t.mu.Unlock()
		return false
	}
	removed, revCb, revErr := t.detachActiveSessionLocked(nil)
	if removed == nil {
		t.lastRTT = 0
		t.routeSeq = t.routeSeqClock.Add(1)
	}
	t.activeTier, t.activeEndpoint = "", ""
	t.pendingUndeliveredEvent = nil
	t.routeInstallSeq = t.routeSeq
	t.mu.Unlock()
	if revCb != nil {
		revCb(revErr)
	}
	if removed != nil {
		_ = removed.Close()
	}
	return true
}

// UpdateEndpoints replaces the configured LAN, Tailscale, and Relay candidate
// lists. Empty slices keep the existing slice unchanged.
func (t *Transport) UpdateEndpoints(lan, tailscale, relays []string) {
	t.mu.Lock()
	if len(lan) > 0 {
		t.lanEndpoints = dedupeStrings(lan)
	}
	if len(tailscale) > 0 {
		t.tailscaleEndpoints = dedupeStrings(tailscale)
	}
	if len(relays) > 0 {
		t.relayEndpoints = dedupeStrings(relays)
	}
	t.vpnEndpoints = excludeEndpoints(t.vpnEndpoints, t.lanEndpoints, t.tailscaleEndpoints)
	t.mu.Unlock()
}

// SetVPNEndpoints replaces the configured virtual LAN candidate endpoints,
// routing any Tailscale URLs into tailscaleEndpoints and removing duplicates
// already present in LAN or Tailscale lists.
func (t *Transport) SetVPNEndpoints(vpn []string) {
	vpnOnly, tsFromVPN := splitVPNEndpoints(vpn)
	t.mu.Lock()
	if len(tsFromVPN) > 0 {
		t.tailscaleEndpoints = dedupeStrings(append(t.tailscaleEndpoints, tsFromVPN...))
	}
	t.vpnEndpoints = excludeEndpoints(dedupeStrings(vpnOnly), t.lanEndpoints, t.tailscaleEndpoints)
	t.mu.Unlock()
}

// VPNEndpoints returns a defensive copy of the current virtual LAN candidate
// endpoints (including dynamic updates advertised by host welcome payloads).
func (t *Transport) VPNEndpoints() []string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	if len(t.vpnEndpoints) == 0 {
		return nil
	}
	return append([]string(nil), t.vpnEndpoints...)
}

// Candidates returns the ordered list of endpoints to try given the current
// PreferredRoute. In airplane mode or with zero configured endpoints it returns
// an empty non-nil slice without panicking.
func (t *Transport) Candidates() []CandidateEndpoint {
	t.mu.RLock()
	pref := t.preferredRoute
	lan := append([]string(nil), t.lanEndpoints...)
	ts := append([]string(nil), t.tailscaleEndpoints...)
	vpn := append([]string(nil), t.vpnEndpoints...)
	relays := append([]string(nil), t.relayEndpoints...)
	t.mu.RUnlock()

	appendTier := func(dst []CandidateEndpoint, tier string, urls []string) []CandidateEndpoint {
		for _, raw := range urls {
			if trimmed := strings.TrimSpace(raw); trimmed != "" {
				dst = append(dst, CandidateEndpoint{Tier: tier, URL: trimmed})
			}
		}
		return dst
	}

	out := []CandidateEndpoint{}
	switch pref {
	case RouteLAN:
		out = appendTier(out, RouteLAN, lan)
	case RouteTailscale:
		out = appendTier(out, RouteTailscale, ts)
	case RouteVPN:
		out = appendTier(out, RouteVPN, vpn)
	case RouteVirtualLANOnly:
		out = appendTier(out, RouteTailscale, ts)
		out = appendTier(out, RouteVPN, vpn)
	case RouteSkipVirtualLAN:
		out = appendTier(out, RouteLAN, lan)
		out = appendTier(out, RouteRelay, relays)
	case RouteRelay:
		out = appendTier(out, RouteRelay, relays)
	default:
		out = appendTier(out, RouteLAN, lan)
		out = appendTier(out, RouteTailscale, ts)
		out = appendTier(out, RouteVPN, vpn)
		out = appendTier(out, RouteRelay, relays)
	}
	return out
}

// Pair establishes a fresh Noise_XK session using a pairing invite and installs
// it as the active session (even if pending desktop confirmation).
func (t *Transport) Pair(ctx context.Context, invite, deviceName, platform string) (*Session, WelcomePayload, error) {
	sess, welcome, _, err := t.PairWithSeq(ctx, invite, deviceName, platform)
	return sess, welcome, err
}

// PairWithSeq is like Pair and also returns the exact routeInstallSeq assigned
// to this session install.
func (t *Transport) PairWithSeq(ctx context.Context, invite, deviceName, platform string) (*Session, WelcomePayload, uint64, error) {
	hello := HelloPayload{
		Type:     "pair",
		Invite:   strings.TrimSpace(invite),
		Name:     strings.TrimSpace(deviceName),
		Platform: NormalizePlatform(platform),
	}
	sess, installSeq, err := t.dialCandidates(ctx, hello, true, nil, "pair")
	if err != nil {
		return nil, WelcomePayload{}, 0, err
	}
	return sess, sess.Welcome(), installSeq, nil
}

// EnsureConnected returns the live session or dials the highest-priority
// reachable candidate using {"type":"resume"}.
func (t *Transport) EnsureConnected(ctx context.Context) (*Session, error) {
	if sess := t.Session(); sess != nil {
		return sess, nil
	}
	sess, _, err := t.dialCandidates(ctx, HelloPayload{Type: "resume"}, false, nil, "connect")
	return sess, err
}

// ProbeAndSelect forces a fresh probe in preferred tier order (useful when
// switching networks or checking if LAN became reachable again).
func (t *Transport) ProbeAndSelect(ctx context.Context) (tier, endpoint string, err error) {
	tier, endpoint, _, err = t.ProbeAndSelectWithSeq(ctx)
	return tier, endpoint, err
}

// ProbeAndSelectWithSeq forces a fresh probe and returns the exact
// routeInstallSeq assigned when the chosen session was installed.
func (t *Transport) ProbeAndSelectWithSeq(ctx context.Context) (tier, endpoint string, installSeq uint64, err error) {
	sess, installSeq, err := t.dialCandidates(ctx, HelloPayload{Type: "resume"}, true, nil, "probe")
	if err != nil {
		return "", "", 0, err
	}
	return sess.RouteLabel(), sess.Endpoint(), installSeq, nil
}

// TryLANUpgrade probes configured Tier-1 LAN endpoints when the transport is
// running in Auto mode on a non-LAN tier (Tailscale or E2EE Relay). If a LAN
// endpoint succeeds, it atomically upgrades the active session and emits a
// RouteTransitionUpgrade event; if LAN is still unreachable, the live
// Tailscale/Relay session remains untouched.
func (t *Transport) TryLANUpgrade(ctx context.Context) (bool, RouteDiagnostics, error) {
	return t.TryLANUpgradeIf(ctx, nil)
}

// TryLANUpgradeIf is like TryLANUpgrade but also fences route installation
// atomically under t.mu against a lock-free caller predicate (e.g. AppStore
// resume epoch) and against suspension or context cancellation.
func (t *Transport) TryLANUpgradeIf(ctx context.Context, canInstall func() bool) (bool, RouteDiagnostics, error) {
	upgraded, diag, _, _, err := t.tryLANUpgrade(ctx, canInstall, false)
	return upgraded, diag, err
}

// TryLANUpgradeFenced probes Tier-1 LAN like TryLANUpgradeIf while suppressing
// unguarded post-unlock OnRouteChanged/OnRouteEvent callbacks so callers such as
// AppStore can publish the upgraded route atomically under their own epoch lock.
func (t *Transport) TryLANUpgradeFenced(ctx context.Context, canInstall func() bool) (bool, RouteDiagnostics, *RouteEvent, error) {
	upgraded, diag, ev, _, err := t.tryLANUpgrade(ctx, canInstall, true)
	return upgraded, diag, ev, err
}

// TryLANUpgradeWithSeq probes Tier-1 LAN like TryLANUpgradeIf/TryLANUpgradeFenced
// and also returns the exact routeInstallSeq assigned to the upgraded session.
func (t *Transport) TryLANUpgradeWithSeq(ctx context.Context, canInstall func() bool, suppressRouteCallbacks bool) (bool, RouteDiagnostics, *RouteEvent, uint64, error) {
	return t.tryLANUpgrade(ctx, canInstall, suppressRouteCallbacks)
}

func (t *Transport) tryLANUpgrade(ctx context.Context, canInstall func() bool, suppressRouteCallbacks bool) (bool, RouteDiagnostics, *RouteEvent, uint64, error) {
	var (
		pendingCbs         *sessionInstallCallbacks
		rejectedCandidates []*Session
		revokedErr         error
	)
	// LIFO defer order: t.dialMu.Unlock() runs BEFORE closing rejected
	// candidates and emitting callbacks, so neither net.Conn.Close nor
	// OnRouteChanged/OnRouteEvent/OnWelcome/OnRevoked ever observes t.dialMu
	// or t.mu held.
	defer func() {
		for _, cand := range rejectedCandidates {
			_ = cand.Close()
		}
		if pendingCbs != nil {
			pendingCbs.emit()
		}
		if revokedErr != nil {
			t.notifyRevoked(revokedErr)
		}
	}()
	t.dialMu.Lock()
	defer t.dialMu.Unlock()

	t.mu.RLock()
	closed := t.closed
	suspended := t.suspended
	pref := t.preferredRoute
	activeTier := t.activeTier
	lan := append([]string(nil), t.lanEndpoints...)
	var phoneKey KeyPair
	if !closed {
		phoneKey = KeyPair{
			Private: append([]byte(nil), t.phoneKey.Private...),
			Public:  append([]byte(nil), t.phoneKey.Public...),
		}
	}
	diag := t.diagnosticsLocked()
	t.mu.RUnlock()

	if closed {
		return false, diag, nil, 0, ErrSessionClosed
	}
	defer phoneKey.Zero()
	if ctx.Err() != nil {
		return false, diag, nil, 0, context.Cause(ctx)
	}
	if suspended || (canInstall != nil && !canInstall()) {
		return false, diag, nil, 0, context.Canceled
	}
	if pref != RouteAuto || activeTier == RouteLAN || len(lan) == 0 {
		return false, diag, nil, 0, nil
	}

	timeout := t.dialTimeout
	if timeout > 2500*time.Millisecond {
		timeout = 2500 * time.Millisecond
	}

	var lastErr error
	for _, ep := range lan {
		if t.isClosed() {
			return false, t.Diagnostics(), nil, 0, ErrSessionClosed
		}
		if ctx.Err() != nil {
			return false, t.Diagnostics(), nil, 0, context.Cause(ctx)
		}
		if t.Suspended() || (canInstall != nil && !canInstall()) {
			return false, t.Diagnostics(), nil, 0, context.Canceled
		}
		attemptCtx, cancel := context.WithTimeout(ctx, timeout)
		stopClose := context.AfterFunc(t.closeCtx, cancel)
		sess, err := t.dialOne(attemptCtx, ep, RouteLAN, phoneKey, HelloPayload{Type: "resume"}, nil, timeout)
		stopClose()
		cancel()
		if err == nil {
			installed, ev, installSeq, cbs, installErr := t.installSessionForCtx(ctx, sess, RouteLAN, ep, "try_lan_upgrade", false, true, suppressRouteCallbacks, canInstall)
			if !installed {
				if installErr != nil {
					pendingCbs = cbs
					return false, t.Diagnostics(), nil, 0, installErr
				}
				if cbs != nil && cbs.closeCandidate != nil {
					rejectedCandidates = append(rejectedCandidates, cbs.closeCandidate)
				}
				if ctx.Err() != nil {
					return false, t.Diagnostics(), nil, 0, context.Cause(ctx)
				}
				if t.isClosed() {
					return false, t.Diagnostics(), nil, 0, ErrSessionClosed
				}
				if sessErr := sess.Err(); sessErr != nil && !t.Suspended() && (canInstall == nil || canInstall()) {
					lastErr = sessErr
					if IsPhoneRevokedError(sessErr) {
						revokedErr = sessErr
						return false, t.Diagnostics(), nil, 0, sessErr
					}
					continue
				}
				return false, t.Diagnostics(), nil, 0, context.Canceled
			}
			pendingCbs = cbs
			return true, t.Diagnostics(), ev, installSeq, nil
		}
		lastErr = err
		if IsPhoneRevokedError(err) {
			revokedErr = err
			return false, t.Diagnostics(), nil, 0, err
		}
		var refused *RefusedError
		if errors.As(err, &refused) {
			return false, t.Diagnostics(), nil, 0, err
		}
	}
	return false, t.Diagnostics(), nil, 0, lastErr
}

func (t *Transport) dialOne(
	ctx context.Context,
	endpointURL string,
	tier string,
	phoneKey KeyPair,
	hello HelloPayload,
	pins []string,
	timeout time.Duration,
) (*Session, error) {
	var sessRef *Session
	var sessMu sync.Mutex
	sess, err := Dial(ctx, DialConfig{
		EndpointURL:       endpointURL,
		HostPublicKey:     t.hostPublicKey,
		PhoneKey:          phoneKey,
		Hello:             hello,
		Dialer:            t.dialer,
		SPKIPins:          pins,
		HandshakeTimeout:  timeout,
		KeepaliveInterval: t.keepaliveInterval,
		KeepaliveTimeout:  t.keepaliveTimeout,
		RouteLabel:        tier,
		OnApproved:        t.onApproved,
		OnRTTUpdated: func(rtt time.Duration) {
			sessMu.Lock()
			s := sessRef
			sessMu.Unlock()
			t.handleSessionRTT(s, rtt)
		},
		OnRevoked: func(err error) {
			sessMu.Lock()
			s := sessRef
			sessMu.Unlock()
			t.handleSessionRevoked(s, err)
		},
		OnClosed: func(closedSess *Session) {
			sessMu.Lock()
			if sessRef == nil {
				sessRef = closedSess
			}
			sessMu.Unlock()
			t.onSessionClosed(closedSess)
		},
	})
	if err != nil {
		return nil, err
	}
	sessMu.Lock()
	sessRef = sess
	sessMu.Unlock()
	return sess, nil
}

// detachActiveSessionLocked atomically detaches the active session (when
// expected is nil or matches t.session), clears t.lastRTT, advances t.routeSeq,
// and claims any pending phone revocation so the caller can deliver revCb(revErr)
// strictly outside t.mu, t.dialMu, and Session.mu.
func (t *Transport) detachActiveSessionLocked(expected *Session) (detached *Session, revCb func(error), revErr error) {
	sess := t.session
	if sess == nil || (expected != nil && sess != expected) {
		return nil, nil, nil
	}
	if sess.installedSeq() == 0 {
		t.lastInstalledSessionSeq++
		sess.setInstalledSeq(t.lastInstalledSessionSeq)
	}
	t.session = nil
	t.lastRTT = 0
	t.routeSeq = t.routeSeqClock.Add(1)
	if !t.closed {
		if err := sess.Err(); IsPhoneRevokedError(err) && sess.claimRevocationNotified() {
			t.pendingUndeliveredEvent = nil
			t.revocationGen++
			revCb = t.onRevoked
			revErr = err
		}
	}
	return sess, revCb, revErr
}

func (t *Transport) onSessionClosed(sess *Session) {
	if sess == nil {
		return
	}
	t.mu.Lock()
	_, revCb, revErr := t.detachActiveSessionLocked(sess)
	t.mu.Unlock()
	if revCb != nil {
		revCb(revErr)
	}
}

func (t *Transport) handleSessionRTT(sess *Session, rtt time.Duration) {
	t.mu.Lock()
	if t.closed || (sess != nil && t.session != sess) {
		t.mu.Unlock()
		return
	}
	t.lastRTT = rtt
	t.updatedAt = time.Now().UTC()
	t.routeSeq = t.routeSeqClock.Add(1)
	cb := t.onRTTUpdated
	t.mu.Unlock()
	if cb != nil {
		cb(rtt)
	}
}

func (t *Transport) handleSessionRevoked(sess *Session, err error) {
	if !IsPhoneRevokedError(err) {
		return
	}
	t.mu.Lock()
	var revCb func(error)
	if sess == nil {
		if !t.closed {
			revCb = t.onRevoked
		}
	} else if !sess.isSuperseded() {
		if t.session == sess {
			_, claimedCb, _ := t.detachActiveSessionLocked(sess)
			if claimedCb != nil {
				t.pendingUndeliveredEvent = nil
				revCb = claimedCb
			} else if sess.claimRevocationNotified() {
				t.pendingUndeliveredEvent = nil
				t.revocationGen++
				revCb = t.onRevoked
			}
		} else {
			seq := sess.installedSeq()
			if seq != 0 && seq == t.lastInstalledSessionSeq && sess.claimRevocationNotified() {
				t.pendingUndeliveredEvent = nil
				t.revocationGen++
				revCb = t.onRevoked
			}
		}
	}
	t.mu.Unlock()
	if revCb != nil {
		revCb(err)
	}
}

func (t *Transport) notifyRevoked(err error) {
	if !IsPhoneRevokedError(err) {
		return
	}
	t.mu.RLock()
	active := !t.closed
	cb := t.onRevoked
	t.mu.RUnlock()
	if active && cb != nil {
		cb(err)
	}
}

func (t *Transport) isClosed() bool {
	t.mu.RLock()
	closed := t.closed
	t.mu.RUnlock()
	return closed
}

func (t *Transport) dialCandidates(ctx context.Context, hello HelloPayload, forceNew bool, replace *Session, reason string) (*Session, uint64, error) {
	var (
		pendingCbs         *sessionInstallCallbacks
		rejectedCandidates []*Session
		revokedErr         error
	)
	// LIFO defer order: t.dialMu.Unlock() runs BEFORE closing rejected
	// candidates and emitting callbacks, so neither net.Conn.Close nor
	// OnRouteChanged/OnRouteEvent/OnWelcome/OnRevoked ever observes t.dialMu
	// or t.mu held.
	defer func() {
		for _, cand := range rejectedCandidates {
			_ = cand.Close()
		}
		if pendingCbs != nil {
			pendingCbs.emit()
		}
		if revokedErr != nil {
			t.notifyRevoked(revokedErr)
		}
	}()
	t.dialMu.Lock()
	defer t.dialMu.Unlock()

	t.mu.RLock()
	closed := t.closed
	existing := t.session
	existingSeq := t.routeInstallSeq
	var phoneKey KeyPair
	if !closed {
		phoneKey = KeyPair{
			Private: append([]byte(nil), t.phoneKey.Private...),
			Public:  append([]byte(nil), t.phoneKey.Public...),
		}
	}
	t.mu.RUnlock()
	if closed {
		return nil, 0, ErrSessionClosed
	}
	defer phoneKey.Zero()
	if !forceNew && existing != nil && existing != replace && existing.Err() == nil {
		return existing, existingSeq, nil
	}

	candidates := t.Candidates()
	if len(candidates) == 0 {
		return nil, 0, errors.New("no Noise_XK or relay endpoints configured")
	}

	var (
		lastErr        error
		bestFailedTier string
	)
	recordFailedTier := func(failedTier string) {
		if routeTierRank(failedTier) < routeTierRank(bestFailedTier) {
			bestFailedTier = failedTier
		}
	}
	for _, cand := range candidates {
		if t.isClosed() {
			return nil, 0, ErrSessionClosed
		}
		if ctx.Err() != nil {
			return nil, 0, context.Cause(ctx)
		}
		if cand.Tier == RouteRelay {
			t.mu.RLock()
			eligible := slices.Contains(t.relayEndpoints, cand.URL)
			t.mu.RUnlock()
			if !eligible {
				continue
			}
		}
		timeout := t.dialTimeout
		if (cand.Tier == RouteLAN || cand.Tier == RouteVPN) && timeout > 2500*time.Millisecond {
			// Keep LAN and virtual LAN failover snappy when away from home,
			// unless user explicitly pinned that tier.
			t.mu.RLock()
			pref := t.preferredRoute
			t.mu.RUnlock()
			if pref == RouteAuto {
				timeout = 2500 * time.Millisecond
			}
		}
		attemptCtx, cancel := context.WithTimeout(ctx, timeout)
		stopClose := context.AfterFunc(t.closeCtx, cancel)
		var pins []string
		if cand.Tier == RouteRelay {
			pins = t.spkiPinsFor(cand.URL)
		}
		sess, err := t.dialOne(attemptCtx, cand.URL, cand.Tier, phoneKey, hello, pins, timeout)
		stopClose()
		cancel()
		if err == nil {
			dialHadHigherFailure := isStrictlyHigherPriorityTier(bestFailedTier, cand.Tier)
			dialFailedHigherTier := ""
			installReason := reason
			if dialHadHigherFailure {
				dialFailedHigherTier = bestFailedTier
				installReason = "auto_failover"
			}
			installed, _, installSeq, cbs, installErr := t.installSessionForCtxWithFailedTier(nil, sess, cand.Tier, cand.URL, installReason, dialHadHigherFailure, dialFailedHigherTier, false, false, nil)
			if !installed {
				if installErr != nil {
					pendingCbs = cbs
					return nil, 0, installErr
				}
				if cbs != nil && cbs.closeCandidate != nil {
					rejectedCandidates = append(rejectedCandidates, cbs.closeCandidate)
				}
				if t.isClosed() {
					return nil, 0, ErrSessionClosed
				}
				if sessErr := sess.Err(); sessErr != nil {
					lastErr = sessErr
					recordFailedTier(cand.Tier)
					if IsPhoneRevokedError(sessErr) {
						revokedErr = sessErr
						return nil, 0, sessErr
					}
					continue
				}
				return nil, 0, ErrSessionClosed
			}
			pendingCbs = cbs
			return sess, installSeq, nil
		}
		if t.isClosed() {
			return nil, 0, ErrSessionClosed
		}
		lastErr = err
		recordFailedTier(cand.Tier)
		// A cryptographic refusal from the computer itself (e.g. PHONE_REMOVED,
		// INVITE_INVALID) applies identically on every route; fail fast.
		if IsPhoneRevokedError(err) {
			revokedErr = err
			return nil, 0, err
		}
		var refused *RefusedError
		if errors.As(err, &refused) {
			return nil, 0, err
		}
	}
	if lastErr == nil {
		lastErr = errors.New("failed to connect to any endpoint")
	}
	return nil, 0, fmt.Errorf("all Noise_XK routes failed: %w", lastErr)
}

func routeTierRank(tier string) int {
	switch tier {
	case RouteLAN:
		return 1
	case RouteTailscale:
		return 2
	case RouteVPN:
		return 3
	case RouteRelay:
		return 4
	default:
		return 99
	}
}

func isStrictlyHigherPriorityTier(failedTier, succeededTier string) bool {
	fr := routeTierRank(failedTier)
	sr := routeTierRank(succeededTier)
	return fr < 99 && sr < 99 && fr < sr
}

// RevocationGen returns the monotonic generation counter incremented whenever
// an active session or the latest installed detached session claims a 4403
// phone revocation. Older detached sessions never increment this counter.
// Safe to call while holding api.Client.mu (strict lock order: c.mu -> t.mu).
func (t *Transport) RevocationGen() uint64 {
	if t == nil {
		return 0
	}
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.revocationGen
}

// ClaimPendingRouteEvent atomically claims and clears the pending undelivered
// transition event if and only if the Transport is open and still actively
// installed on (installSeq, tier, endpoint) with a matching pending event.
// When stale or closed, pendingUndeliveredEvent is left untouched so a newer
// install can inherit and claim it. Safe to call while holding api.Client.mu
// (strict lock order: api.Client.mu -> Transport.mu).
func (t *Transport) ClaimPendingRouteEvent(installSeq uint64, tier, endpoint string) (RouteEvent, bool) {
	if t == nil {
		return RouteEvent{}, false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed ||
		t.routeInstallSeq != installSeq ||
		t.activeTier != tier ||
		t.activeEndpoint != endpoint ||
		t.pendingUndeliveredEvent == nil ||
		t.pendingUndeliveredEvent.ToTier != tier ||
		t.pendingUndeliveredEvent.ToEndpoint != endpoint {
		return RouteEvent{}, false
	}
	ev := *t.pendingUndeliveredEvent
	t.pendingUndeliveredEvent = nil
	return ev, true
}

type sessionInstallCallbacks struct {
	transport       *Transport
	suppressRoute   bool
	routeCb         func(tier, endpoint string)
	routeSeqCb      func(tier, endpoint string, installSeq uint64)
	tier            string
	endpoint        string
	installSeq      uint64
	eventCb         func(RouteEvent)
	eventSeqCb      func(ev RouteEvent, installSeq uint64)
	pendingEventCb  func(installSeq uint64, tier, endpoint string)
	shouldEmitEv    bool
	ev              RouteEvent
	welcomeCb       func(WelcomePayload)
	welcomeSeqCb    func(WelcomePayload, uint64, WelcomeSecuritySnapshot)
	welcome         WelcomePayload
	welcomeSecurity WelcomeSecuritySnapshot
	closeCandidate  *Session
	revokedCb       func(error)
	revokedErr      error
}

func (c *sessionInstallCallbacks) emit() {
	if c == nil {
		return
	}
	if c.closeCandidate != nil {
		_ = c.closeCandidate.Close()
	}
	if c.revokedCb != nil {
		c.revokedCb(c.revokedErr)
		return
	}
	if c.closeCandidate != nil {
		return
	}
	if !c.suppressRoute {
		isCurrent := func() bool {
			if c.transport == nil {
				return true
			}
			liveTier, liveEp, liveInstallSeq := c.transport.ActiveRouteWithSeq()
			return liveTier == c.tier && liveEp == c.endpoint && c.installSeq == liveInstallSeq
		}
		if isCurrent() {
			if c.routeSeqCb != nil {
				c.routeSeqCb(c.tier, c.endpoint, c.installSeq)
			} else if c.routeCb != nil {
				c.routeCb(c.tier, c.endpoint)
			}
		}
		if c.shouldEmitEv {
			if c.pendingEventCb != nil {
				// Deferred-claim mode: keep pendingUndeliveredEvent intact on
				// Transport until the receiver validates freshness under its
				// own lock and calls ClaimPendingRouteEvent (c.mu -> t.mu).
				if isCurrent() {
					c.pendingEventCb(c.installSeq, c.tier, c.endpoint)
				}
			} else {
				var claimedEv *RouteEvent
				if c.transport == nil {
					evCopy := c.ev
					claimedEv = &evCopy
				} else if ev, ok := c.transport.ClaimPendingRouteEvent(c.installSeq, c.tier, c.endpoint); ok {
					claimedEv = &ev
				}
				if claimedEv != nil {
					if c.eventSeqCb != nil {
						c.eventSeqCb(*claimedEv, c.installSeq)
					} else if c.eventCb != nil {
						c.eventCb(*claimedEv)
					}
				}
			}
		}
	}
	if (c.welcomeSeqCb != nil || c.welcomeCb != nil) && (c.transport == nil || !c.transport.isClosed()) {
		isCurrent := true
		if c.transport != nil {
			liveTier, liveEp, liveInstallSeq := c.transport.ActiveRouteWithSeq()
			isCurrent = liveTier == c.tier && liveEp == c.endpoint && c.installSeq == liveInstallSeq
		}
		if isCurrent {
			if c.welcomeSeqCb != nil {
				c.welcomeSeqCb(c.welcome, c.installSeq, c.welcomeSecurity)
			} else if c.welcomeCb != nil {
				c.welcomeCb(c.welcome)
			}
		}
	}
}

func (t *Transport) installSession(sess *Session, tier, endpoint string) bool {
	return t.installSessionWithReason(sess, tier, endpoint, "", false)
}

func (t *Transport) installSessionWithReason(sess *Session, tier, endpoint, reason string, hadHigherTierFailure bool) bool {
	installed, _, _, cbs, _ := t.installSessionForCtx(nil, sess, tier, endpoint, reason, hadHigherTierFailure, false, false, nil)
	if cbs != nil {
		cbs.emit()
	}
	return installed
}

func (t *Transport) installSessionForCtx(
	ctx context.Context,
	sess *Session,
	tier, endpoint, reason string,
	hadHigherTierFailure bool,
	rejectIfSuspended bool,
	suppressRouteCallbacks bool,
	canInstall func() bool,
) (bool, *RouteEvent, uint64, *sessionInstallCallbacks, error) {
	return t.installSessionForCtxWithFailedTier(ctx, sess, tier, endpoint, reason, hadHigherTierFailure, "", rejectIfSuspended, suppressRouteCallbacks, canInstall)
}

func (t *Transport) installSessionForCtxWithFailedTier(
	ctx context.Context,
	sess *Session,
	tier, endpoint, reason string,
	hadHigherTierFailure bool,
	failedHigherTier string,
	rejectIfSuspended bool,
	suppressRouteCallbacks bool,
	canInstall func() bool,
) (bool, *RouteEvent, uint64, *sessionInstallCallbacks, error) {
	if sess == nil {
		return false, nil, 0, nil, nil
	}
	welcome := sess.Welcome()
	nodes := AdvertisedRelays(welcome.Relays, welcome.Relay)
	welcomePins, welcomeStaticKeys, welcomeErr := ExtractRelaySecurityBatch(nodes)
	if welcomeErr != nil {
		var closeCbs *sessionInstallCallbacks
		if sess.Err() == nil {
			closeCbs = &sessionInstallCallbacks{closeCandidate: sess}
		}
		return false, nil, 0, closeCbs, welcomeErr
	}
	now := time.Now().UTC()
	t.mu.Lock()
	// Reject a dial that completed after close, route withdrawal, suspension,
	// caller context cancellation, a superseded resume epoch, or an already-closed
	// candidate session so healthy sessions and route diagnostics stay untouched.
	if t.closed ||
		sess.Err() != nil ||
		(rejectIfSuspended && t.suspended) ||
		(ctx != nil && ctx.Err() != nil) ||
		(canInstall != nil && !canInstall()) ||
		(tier == RouteRelay && !slices.Contains(t.relayEndpoints, endpoint)) {
		t.mu.Unlock()
		var closeCbs *sessionInstallCallbacks
		if sess.Err() == nil {
			closeCbs = &sessionInstallCallbacks{closeCandidate: sess}
		}
		return false, nil, 0, closeCbs, nil
	}
	// Before replacing the active session, check if it has already recorded a
	// 4403 revocation (including while canInstall ran): claim it atomically
	// through detachActiveSessionLocked, reject the candidate session, and
	// return both closeCandidate and the revocation callback so callers close
	// the candidate and deliver revCb strictly outside t.dialMu and t.mu.
	if old := t.session; old != nil && old != sess {
		if oldErr := old.Err(); IsPhoneRevokedError(oldErr) {
			_, revCb, revErr := t.detachActiveSessionLocked(old)
			t.activeTier = ""
			t.activeEndpoint = ""
			t.pendingUndeliveredEvent = nil
			t.routeInstallSeq = t.routeSeq
			t.mu.Unlock()
			revCbs := &sessionInstallCallbacks{
				closeCandidate: sess,
				revokedCb:      revCb,
				revokedErr:     revErr,
			}
			return false, nil, 0, revCbs, oldErr
		}
	}
	old := t.session
	if old != nil && old != sess {
		old.markSuperseded()
	}
	t.lastInstalledSessionSeq++
	sess.setInstalledSeq(t.lastInstalledSessionSeq)
	prevTier := t.activeTier
	prevEndpoint := t.activeEndpoint
	t.session = sess
	t.activeTier = tier
	t.activeEndpoint = endpoint
	t.routeSeq = t.routeSeqClock.Add(1)
	installSeq := t.routeSeq
	t.routeInstallSeq = installSeq
	if srtt := sess.RTT(); srtt > 0 {
		t.lastRTT = srtt
	} else {
		t.lastRTT = 0
	}
	t.updatedAt = now
	// Merge newly advertised LAN, virtual LAN (VPN), and Relay URLs from the
	// host while keeping user-configured relay URLs intact.
	if len(welcome.LAN) > 0 {
		lan, ts := splitDirectEndpoints(welcome.LAN)
		if len(lan) > 0 {
			t.lanEndpoints = dedupeStrings(append(lan, t.lanEndpoints...))
		}
		if len(ts) > 0 {
			t.tailscaleEndpoints = dedupeStrings(append(ts, t.tailscaleEndpoints...))
		}
	}
	if welcome.VPN != nil {
		vpn, tsFromVPN := splitVPNEndpoints(welcome.VPN)
		if len(tsFromVPN) > 0 {
			t.tailscaleEndpoints = dedupeStrings(append(tsFromVPN, t.tailscaleEndpoints...))
		}
		if len(vpn) == 0 {
			t.vpnEndpoints = nil
		} else {
			t.vpnEndpoints = excludeEndpoints(
				dedupeStrings(vpn),
				t.lanEndpoints,
				t.tailscaleEndpoints,
			)
		}
	}
	if nodes != nil {
		t.relayEndpoints = dedupeStrings(append([]string{t.manualRelayURL}, welcome.RelayURLs()...))
	}
	if len(welcomePins) > 0 {
		if t.relaySPKIPins == nil {
			t.relaySPKIPins = map[string][]string{}
		}
		if t.welcomeSPKIPins == nil {
			t.welcomeSPKIPins = map[string][]string{}
		}
		for key, pins := range welcomePins {
			t.relaySPKIPins[key] = append([]string(nil), pins...)
			t.welcomeSPKIPins[key] = append([]string(nil), pins...)
		}
	}
	if len(welcomeStaticKeys) > 0 {
		if t.relayStaticPublicKeys == nil {
			t.relayStaticPublicKeys = map[string]string{}
		}
		if t.welcomeStaticKeys == nil {
			t.welcomeStaticKeys = map[string]string{}
		}
		for key, staticKey := range welcomeStaticKeys {
			t.relayStaticPublicKeys[key] = staticKey
			t.welcomeStaticKeys[key] = staticKey
		}
	}
	welcomeSecurity := t.cloneWelcomeSecuritySnapshotLocked()

	strictFailedHigherTier := ""
	if hadHigherTierFailure && isStrictlyHigherPriorityTier(failedHigherTier, tier) {
		strictFailedHigherTier = failedHigherTier
	}
	strictHadHigherFailure := hadHigherTierFailure &&
		(strictFailedHigherTier != "" ||
			(failedHigherTier == "" && routeTierRank(tier) > routeTierRank(RouteLAN) && routeTierRank(tier) < 99))

	kind := RouteTransitionInitial
	fromTier := prevTier
	switch {
	case prevTier == "":
		if strictHadHigherFailure {
			kind = RouteTransitionDowngrade
			if strictFailedHigherTier != "" {
				fromTier = strictFailedHigherTier
			}
			t.downgradeCount++
		} else {
			kind = RouteTransitionInitial
		}
	case routeTierRank(tier) < routeTierRank(prevTier):
		kind = RouteTransitionUpgrade
		t.upgradeCount++
	case routeTierRank(tier) > routeTierRank(prevTier):
		kind = RouteTransitionDowngrade
		t.downgradeCount++
	default:
		kind = RouteTransitionSwitch
	}

	var relayHost string
	var staticPinned, spkiPinned bool
	if tier == RouteRelay {
		relayHost = ExtractEndpointHost(endpoint)
		if key := NormalizeRelayEndpointKey(endpoint); key != "" {
			staticPinned = t.relayStaticPublicKeys[key] != ""
			spkiPinned = len(t.relaySPKIPins[key]) > 0
		}
	}
	ev := RouteEvent{
		Kind:                  kind,
		FromTier:              fromTier,
		ToTier:                tier,
		FromEndpoint:          prevEndpoint,
		ToEndpoint:            endpoint,
		RelayHost:             relayHost,
		RTTMs:                 t.lastRTT.Milliseconds(),
		StaticPublicKeyPinned: staticPinned,
		SPKIPinned:            spkiPinned,
		Reason:                reason,
		Timestamp:             now,
		DialFailedHigherTier:  strictFailedHigherTier,
	}
	shouldEmitEvent := prevTier != tier || prevEndpoint != endpoint || reason == "try_lan_upgrade" || t.lastTransition == nil
	cbsShouldEmitEv := shouldEmitEvent
	cbsEv := ev
	if shouldEmitEvent {
		evCopy := ev
		t.lastTransition = &evCopy
		if !suppressRouteCallbacks {
			pendingCopy := ev
			t.pendingUndeliveredEvent = &pendingCopy
		} else {
			t.pendingUndeliveredEvent = nil
		}
	} else if !suppressRouteCallbacks &&
		t.pendingUndeliveredEvent != nil &&
		t.pendingUndeliveredEvent.ToTier == tier &&
		t.pendingUndeliveredEvent.ToEndpoint == endpoint {
		// A prior concurrent install on this same route has not yet delivered
		// its transition event (e.g. paused in OnRouteChanged). Carry it into
		// this superseding install's callbacks so it is delivered exactly once.
		// Refresh DialFailedHigherTier and Reason from the winning dial so an
		// uncommitted client classifies its first commit from the winning dial
		// (clearing stale failures when no higher tier failed), while still
		// preserving FromTier/FromEndpoint for an already-committed client.
		t.pendingUndeliveredEvent.DialFailedHigherTier = ev.DialFailedHigherTier
		t.pendingUndeliveredEvent.Reason = ev.Reason
		cbsShouldEmitEv = true
		cbsEv = *t.pendingUndeliveredEvent
	} else if t.pendingUndeliveredEvent != nil &&
		(t.pendingUndeliveredEvent.ToTier != tier || t.pendingUndeliveredEvent.ToEndpoint != endpoint) {
		t.pendingUndeliveredEvent = nil
	}

	// Apply current suspend state atomically under t.mu (Session.SetSuspended
	// only acquires s.mu and never calls back into Transport) so a concurrent
	// SetSuspended(false) cannot be overwritten by a stale post-unlock call.
	sess.SetSuspended(t.suspended)
	routeCb := t.onRouteChanged
	routeSeqCb := t.onRouteChangedSeq
	eventCb := t.onRouteEvent
	eventSeqCb := t.onRouteEventSeq
	pendingEventCb := t.onPendingRouteEvent
	welcomeCb := t.onWelcome
	welcomeSeqCb := t.onWelcomeSeq
	t.mu.Unlock()

	var emittedEv *RouteEvent
	if shouldEmitEvent {
		evCopy := ev
		emittedEv = &evCopy
	}
	if old != nil && old != sess {
		go func() { _ = old.Close() }()
	}
	cbs := &sessionInstallCallbacks{
		transport:       t,
		suppressRoute:   suppressRouteCallbacks,
		routeCb:         routeCb,
		routeSeqCb:      routeSeqCb,
		tier:            tier,
		endpoint:        endpoint,
		installSeq:      installSeq,
		eventCb:         eventCb,
		eventSeqCb:      eventSeqCb,
		pendingEventCb:  pendingEventCb,
		shouldEmitEv:    cbsShouldEmitEv,
		ev:              cbsEv,
		welcomeCb:       welcomeCb,
		welcomeSeqCb:    welcomeSeqCb,
		welcome:         welcome,
		welcomeSecurity: welcomeSecurity,
	}
	return true, emittedEv, installSeq, cbs, nil
}

func (t *Transport) cloneWelcomeSecuritySnapshotLocked() WelcomeSecuritySnapshot {
	var snap WelcomeSecuritySnapshot
	if len(t.welcomeSPKIPins) > 0 {
		snap.SPKIPins = make(map[string][]string, len(t.welcomeSPKIPins))
		for k, pins := range t.welcomeSPKIPins {
			snap.SPKIPins[k] = append([]string(nil), pins...)
		}
	}
	if len(t.welcomeStaticKeys) > 0 {
		snap.StaticPublicKeys = make(map[string]string, len(t.welcomeStaticKeys))
		for k, sk := range t.welcomeStaticKeys {
			snap.StaticPublicKeys[k] = sk
		}
	}
	return snap
}

// RoundTrip executes req over the active Noise_XK session, reconnecting once
// automatically if a stale cached session drops on an idempotent/replayable request.
func (t *Transport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		if req != nil && req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, errors.New("request or URL is nil")
	}
	sess, err := t.EnsureConnected(req.Context())
	if err != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
	}
	resp, err := sess.RoundTrip(req)
	if err == nil {
		return resp, nil
	}
	// Do not retry protocol resets or caller cancellations.
	var resetErr *StreamResetError
	var refusedErr *RefusedError
	if errors.As(err, &resetErr) || errors.As(err, &refusedErr) || req.Context().Err() != nil {
		return nil, err
	}
	// Only retry transparently when the request has no consumed body.
	if req.Body != nil && req.Body != http.NoBody && req.GetBody == nil {
		return nil, err
	}
	if sess.Err() == nil || t.isClosed() {
		return nil, err
	}
	if req.GetBody != nil {
		freshBody, bodyErr := req.GetBody()
		if bodyErr != nil {
			return nil, err
		}
		req = req.Clone(req.Context())
		req.Body = freshBody
	}
	reconnected, _, dialErr := t.dialCandidates(req.Context(), HelloPayload{Type: "resume"}, false, sess, "reconnect")
	if dialErr != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, dialErr
	}
	return reconnected.RoundTrip(req)
}

// Close terminates any active session and wipes the phone's private key bytes
// held by this Transport. Any pending phone revocation on the active session is
// claimed atomically before closing and delivered outside t.mu.
func (t *Transport) Close() error {
	t.mu.Lock()
	sess, revCb, revErr := t.detachActiveSessionLocked(nil)
	onRevoked := t.onRevoked
	t.closed = true
	t.activeTier = ""
	t.activeEndpoint = ""
	t.pendingUndeliveredEvent = nil
	t.welcomeSPKIPins = nil
	t.welcomeStaticKeys = nil
	t.lastRTT = 0
	if sess == nil {
		t.routeSeq = t.routeSeqClock.Add(1)
	}
	t.routeInstallSeq = t.routeSeq
	t.phoneKey.Zero()
	t.mu.Unlock()
	t.closeCancel()
	if revCb != nil {
		revCb(revErr)
	}
	if sess != nil {
		closeErr := sess.Close()
		if revCb == nil && !sess.isSuperseded() && onRevoked != nil {
			if err := sess.Err(); IsPhoneRevokedError(err) && sess.claimRevocationNotified() {
				onRevoked(err)
			}
		}
		return closeErr
	}
	return nil
}

func dedupeStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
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

// splitDirectEndpoints separates direct ws:// URLs into private LAN vs RFC 6598
// CGNAT/Tailscale (100.64.0.0/10) endpoints.
func splitDirectEndpoints(urls []string) (lan, tailscale []string) {
	for _, raw := range urls {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if isTailscaleEndpointURL(trimmed) {
			tailscale = append(tailscale, trimmed)
		} else {
			lan = append(lan, trimmed)
		}
	}
	return lan, tailscale
}

// splitVPNEndpoints separates virtual LAN ws:// URLs into non-Tailscale VPN vs
// Tailscale (100.64.0.0/10 or *.ts.net) endpoints.
func splitVPNEndpoints(urls []string) (vpn, tailscale []string) {
	for _, raw := range urls {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if isTailscaleEndpointURL(trimmed) {
			tailscale = append(tailscale, trimmed)
		} else {
			vpn = append(vpn, trimmed)
		}
	}
	return vpn, tailscale
}

func excludeEndpoints(in []string, excludedLists ...[]string) []string {
	if len(in) == 0 {
		return nil
	}
	excluded := map[string]struct{}{}
	for _, list := range excludedLists {
		for _, item := range list {
			excluded[item] = struct{}{}
		}
	}
	out := make([]string, 0, len(in))
	for _, item := range in {
		if _, skip := excluded[item]; skip {
			continue
		}
		out = append(out, item)
	}
	return out
}

// IsTailscaleEndpointURL reports whether raw is a URL whose hostname is a
// Tailscale MagicDNS name (<host>.<tailnet>.ts.net), a Tailscale RFC 6598
// CGNAT IPv4 address (100.64.0.0/10), or a Tailscale IPv6 ULA
// (fd7a:115c:a1e0::/48).
func IsTailscaleEndpointURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(parsed.Hostname())), ".")
	if host == "" {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			return ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
		}
		ip16 := ip.To16()
		return ip16 != nil &&
			ip16[0] == 0xfd && ip16[1] == 0x7a &&
			ip16[2] == 0x11 && ip16[3] == 0x5c &&
			ip16[4] == 0xa1 && ip16[5] == 0xe0
	}
	if !strings.HasSuffix(host, ".ts.net") {
		return false
	}
	prefix := strings.TrimSuffix(host, ".ts.net")
	labels := strings.Split(prefix, ".")
	if len(labels) < 2 {
		return false
	}
	for _, label := range labels {
		if label == "" {
			return false
		}
	}
	return true
}

func isTailscaleEndpointURL(raw string) bool {
	return IsTailscaleEndpointURL(raw)
}

// MergeRelayStaticPublicKeys parses and canonicalizes every valid non-empty
// static_public_key from relays and merges them into dst keyed by normalized relay URL.
// If relays contains conflicting or invalid SPKI pins or static keys for the same
// canonical endpoint, the entire batch fails closed and dst is returned unmodified.
func MergeRelayStaticPublicKeys(dst map[string]string, relays []RelayEndpoint) map[string]string {
	_, batch, err := ExtractRelaySecurityBatch(relays)
	if err != nil || len(batch) == 0 {
		return dst
	}
	if dst == nil {
		dst = map[string]string{}
	}
	for key, canonical := range batch {
		for existingKey := range dst {
			if existingKey != key && NormalizeRelayEndpointKey(existingKey) == key {
				delete(dst, existingKey)
			}
		}
		dst[key] = canonical
	}
	return dst
}
