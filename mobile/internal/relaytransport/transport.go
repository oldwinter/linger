package relaytransport

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Route tier names used when ordering and reporting Noise_XK session candidates.
const (
	RouteAuto      = "auto"
	RouteLAN       = "lan"
	RouteTailscale = "tailscale"
	RouteRelay     = "relay"
)

// CandidateEndpoint pairs a route tier ("lan", "tailscale", or "relay") with a
// WebSocket/HTTP endpoint URL.
type CandidateEndpoint struct {
	Tier string
	URL  string
}

// TransportConfig configures a reconnecting Noise_XK Transport across direct
// LAN/Tailscale gateway sockets and apps/relay nodes.
type TransportConfig struct {
	HostPublicKey      []byte
	PhoneKey           KeyPair
	LANEndpoints       []string
	TailscaleEndpoints []string
	RelayEndpoints     []string
	// RelaySPKIPins maps Relay endpoint URLs to accepted leaf certificate DER
	// SubjectPublicKeyInfo SHA-256 digests (primary + backup for rotation).
	RelaySPKIPins     map[string][]string
	PreferredRoute    string
	DialTimeout       time.Duration
	KeepaliveInterval time.Duration
	Dialer            *websocket.Dialer
	OnRouteChanged    func(tier, endpoint string)
	OnWelcome         func(WelcomePayload)
	OnApproved        func()
}

// Transport maintains a live Noise_XK Session and automatically dials or fails
// over across LAN, Tailscale, and E2EE Relay endpoints. It implements
// http.RoundTripper and is safe for concurrent use.
type Transport struct {
	hostPublicKey     []byte
	phoneKey          KeyPair
	dialTimeout       time.Duration
	keepaliveInterval time.Duration
	dialer            *websocket.Dialer
	onRouteChanged    func(tier, endpoint string)
	onWelcome         func(WelcomePayload)
	onApproved        func()
	closeCtx          context.Context
	closeCancel       context.CancelFunc

	dialMu sync.Mutex

	mu                 sync.RWMutex
	lanEndpoints       []string
	tailscaleEndpoints []string
	relayEndpoints     []string
	relaySPKIPins      map[string][]string
	preferredRoute     string
	session            *Session
	activeTier         string
	activeEndpoint     string
	closed             bool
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
	relayPins := make(map[string][]string, len(cfg.RelaySPKIPins))
	for rawURL, pins := range cfg.RelaySPKIPins {
		key := NormalizeRelayEndpointKey(rawURL)
		if key == "" || len(pins) == 0 {
			continue
		}
		if _, err := parseSPKIPins(pins); err != nil {
			return nil, fmt.Errorf("invalid relay SPKI pin for %q: %w", rawURL, err)
		}
		relayPins[key] = append([]string(nil), pins...)
	}
	dialTimeout := cfg.DialTimeout
	if dialTimeout <= 0 {
		dialTimeout = 8 * time.Second
	}
	closeCtx, closeCancel := context.WithCancel(context.Background())
	return &Transport{
		hostPublicKey:      append([]byte(nil), cfg.HostPublicKey...),
		phoneKey:           KeyPair{Private: append([]byte(nil), cfg.PhoneKey.Private...), Public: append([]byte(nil), cfg.PhoneKey.Public...)},
		dialTimeout:        dialTimeout,
		keepaliveInterval:  cfg.KeepaliveInterval,
		dialer:             cfg.Dialer,
		onRouteChanged:     cfg.OnRouteChanged,
		onWelcome:          cfg.OnWelcome,
		onApproved:         cfg.OnApproved,
		closeCtx:           closeCtx,
		closeCancel:        closeCancel,
		lanEndpoints:       dedupeStrings(cfg.LANEndpoints),
		tailscaleEndpoints: dedupeStrings(cfg.TailscaleEndpoints),
		relayEndpoints:     dedupeStrings(cfg.RelayEndpoints),
		relaySPKIPins:      relayPins,
		preferredRoute:     NormalizePreferredRoute(cfg.PreferredRoute),
	}, nil
}

// NormalizePreferredRoute maps user/stored preference values to a canonical
// route tier ("auto", "lan", "tailscale", or "relay").
func NormalizePreferredRoute(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case RouteLAN:
		return RouteLAN
	case RouteTailscale:
		return RouteTailscale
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

// SetPreferredRoute updates the preferred route tier for subsequent dials.
func (t *Transport) SetPreferredRoute(route string) {
	t.mu.Lock()
	t.preferredRoute = NormalizePreferredRoute(route)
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
	} else {
		t.relaySPKIPins[key] = append([]string(nil), pins...)
	}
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
	t.mu.Unlock()
}

// Candidates returns the ordered list of endpoints to try given the current
// PreferredRoute.
func (t *Transport) Candidates() []CandidateEndpoint {
	t.mu.RLock()
	pref := t.preferredRoute
	lan := append([]string(nil), t.lanEndpoints...)
	ts := append([]string(nil), t.tailscaleEndpoints...)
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

	var out []CandidateEndpoint
	switch pref {
	case RouteLAN:
		out = appendTier(out, RouteLAN, lan)
	case RouteTailscale:
		out = appendTier(out, RouteTailscale, ts)
	case RouteRelay:
		out = appendTier(out, RouteRelay, relays)
	default:
		out = appendTier(out, RouteLAN, lan)
		out = appendTier(out, RouteTailscale, ts)
		out = appendTier(out, RouteRelay, relays)
	}
	return out
}

// Pair establishes a fresh Noise_XK session using a pairing invite and installs
// it as the active session (even if pending desktop confirmation).
func (t *Transport) Pair(ctx context.Context, invite, deviceName, platform string) (*Session, WelcomePayload, error) {
	hello := HelloPayload{
		Type:     "pair",
		Invite:   strings.TrimSpace(invite),
		Name:     strings.TrimSpace(deviceName),
		Platform: NormalizePlatform(platform),
	}
	sess, err := t.dialCandidates(ctx, hello, true, nil)
	if err != nil {
		return nil, WelcomePayload{}, err
	}
	return sess, sess.Welcome(), nil
}

// EnsureConnected returns the live session or dials the highest-priority
// reachable candidate using {"type":"resume"}.
func (t *Transport) EnsureConnected(ctx context.Context) (*Session, error) {
	if sess := t.Session(); sess != nil {
		return sess, nil
	}
	return t.dialCandidates(ctx, HelloPayload{Type: "resume"}, false, nil)
}

// ProbeAndSelect forces a fresh probe in preferred tier order (useful when
// switching networks or checking if LAN became reachable again).
func (t *Transport) ProbeAndSelect(ctx context.Context) (tier, endpoint string, err error) {
	sess, err := t.dialCandidates(ctx, HelloPayload{Type: "resume"}, true, nil)
	if err != nil {
		return "", "", err
	}
	return sess.RouteLabel(), sess.Endpoint(), nil
}

func (t *Transport) isClosed() bool {
	t.mu.RLock()
	closed := t.closed
	t.mu.RUnlock()
	return closed
}

func (t *Transport) dialCandidates(ctx context.Context, hello HelloPayload, forceNew bool, replace *Session) (*Session, error) {
	t.dialMu.Lock()
	defer t.dialMu.Unlock()

	t.mu.RLock()
	closed := t.closed
	existing := t.session
	var phoneKey KeyPair
	if !closed {
		phoneKey = KeyPair{
			Private: append([]byte(nil), t.phoneKey.Private...),
			Public:  append([]byte(nil), t.phoneKey.Public...),
		}
	}
	t.mu.RUnlock()
	if closed {
		return nil, ErrSessionClosed
	}
	defer phoneKey.Zero()
	if !forceNew && existing != nil && existing != replace && existing.Err() == nil {
		return existing, nil
	}

	candidates := t.Candidates()
	if len(candidates) == 0 {
		return nil, errors.New("no Noise_XK or relay endpoints configured")
	}

	var lastErr error
	for _, cand := range candidates {
		if t.isClosed() {
			return nil, ErrSessionClosed
		}
		if ctx.Err() != nil {
			return nil, context.Cause(ctx)
		}
		timeout := t.dialTimeout
		if cand.Tier == RouteLAN && timeout > 2500*time.Millisecond {
			// Keep LAN failover snappy when away from home, unless user explicitly
			// pinned LAN-only mode.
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
		sess, err := Dial(attemptCtx, DialConfig{
			EndpointURL:       cand.URL,
			HostPublicKey:     t.hostPublicKey,
			PhoneKey:          phoneKey,
			Hello:             hello,
			Dialer:            t.dialer,
			SPKIPins:          pins,
			HandshakeTimeout:  timeout,
			KeepaliveInterval: t.keepaliveInterval,
			RouteLabel:        cand.Tier,
			OnApproved:        t.onApproved,
		})
		stopClose()
		cancel()
		if err == nil {
			if !t.installSession(sess, cand.Tier, cand.URL) {
				return nil, ErrSessionClosed
			}
			return sess, nil
		}
		if t.isClosed() {
			return nil, ErrSessionClosed
		}
		lastErr = err
		// A cryptographic refusal from the computer itself (e.g. PHONE_REMOVED,
		// INVITE_INVALID) applies identically on every route; fail fast.
		var refused *RefusedError
		if errors.As(err, &refused) {
			return nil, err
		}
	}
	if lastErr == nil {
		lastErr = errors.New("failed to connect to any endpoint")
	}
	return nil, fmt.Errorf("all Noise_XK routes failed: %w", lastErr)
}

func (t *Transport) installSession(sess *Session, tier, endpoint string) bool {
	welcome := sess.Welcome()
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		_ = sess.Close()
		return false
	}
	old := t.session
	t.session = sess
	t.activeTier = tier
	t.activeEndpoint = endpoint
	// Merge newly advertised LAN and Relay URLs from the host while keeping
	// user-configured relay URLs intact.
	if len(welcome.LAN) > 0 {
		lan, ts := splitDirectEndpoints(welcome.LAN)
		if len(lan) > 0 {
			t.lanEndpoints = dedupeStrings(append(lan, t.lanEndpoints...))
		}
		if len(ts) > 0 {
			t.tailscaleEndpoints = dedupeStrings(append(ts, t.tailscaleEndpoints...))
		}
	}
	var advertisedRelays []string
	for _, r := range welcome.Relays {
		if strings.TrimSpace(r.URL) != "" {
			advertisedRelays = append(advertisedRelays, r.URL)
			if len(r.SPKIPins) > 0 {
				if _, err := parseSPKIPins(r.SPKIPins); err == nil {
					if key := NormalizeRelayEndpointKey(r.URL); key != "" {
						if t.relaySPKIPins == nil {
							t.relaySPKIPins = map[string][]string{}
						}
						t.relaySPKIPins[key] = append([]string(nil), r.SPKIPins...)
					}
				}
			}
		}
	}
	if strings.TrimSpace(welcome.Relay) != "" {
		advertisedRelays = append(advertisedRelays, welcome.Relay)
	}
	if len(advertisedRelays) > 0 {
		t.relayEndpoints = dedupeStrings(append(t.relayEndpoints, advertisedRelays...))
	}
	routeCb := t.onRouteChanged
	welcomeCb := t.onWelcome
	t.mu.Unlock()

	if old != nil && old != sess {
		go func() { _ = old.Close() }()
	}
	if routeCb != nil {
		routeCb(tier, endpoint)
	}
	if welcomeCb != nil {
		welcomeCb(welcome)
	}
	return true
}

// RoundTrip executes req over the active Noise_XK session, reconnecting once
// automatically if a stale cached session drops on an idempotent/replayable request.
func (t *Transport) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, errors.New("request or URL is nil")
	}
	sess, err := t.EnsureConnected(req.Context())
	if err != nil {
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
	reconnected, dialErr := t.dialCandidates(req.Context(), HelloPayload{Type: "resume"}, false, sess)
	if dialErr != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, dialErr
	}
	return reconnected.RoundTrip(req)
}

// Close terminates any active session and wipes the phone's private key bytes
// held by this Transport.
func (t *Transport) Close() error {
	t.mu.Lock()
	t.closed = true
	sess := t.session
	t.session = nil
	t.activeTier = ""
	t.activeEndpoint = ""
	t.phoneKey.Zero()
	t.mu.Unlock()
	t.closeCancel()
	if sess != nil {
		return sess.Close()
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

func isTailscaleEndpointURL(raw string) bool {
	lower := strings.ToLower(raw)
	if strings.Contains(lower, ".ts.net") {
		return true
	}
	// Strip scheme and port to inspect IPv4 host in 100.64.0.0/10.
	hostPort := raw
	if idx := strings.Index(hostPort, "://"); idx >= 0 {
		hostPort = hostPort[idx+3:]
	}
	if idx := strings.IndexAny(hostPort, "/?#"); idx >= 0 {
		hostPort = hostPort[:idx]
	}
	if colon := strings.LastIndex(hostPort, ":"); colon >= 0 && !strings.Contains(hostPort, "]") {
		hostPort = hostPort[:colon]
	}
	parts := strings.Split(hostPort, ".")
	if len(parts) != 4 || parts[0] != "100" {
		return false
	}
	var second int
	for _, ch := range parts[1] {
		if ch < '0' || ch > '9' {
			return false
		}
		second = second*10 + int(ch-'0')
	}
	return second >= 64 && second <= 127
}
