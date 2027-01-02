// Package mobilegateway is the computer's end of the Mobile App session: it
// holds the computer's static key, accepts sessions from the LAN listener and
// the Relay, authenticates Paired Phones, and dispatches their requests into
// TeamHub's own HTTP handler in process. docs/mobile.md describes the wire
// protocol.
package mobilegateway

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Phone is an authenticated Paired Phone.
type Phone struct {
	ID string
	// SessionDigest names the phone's device Session; the Gateway attaches it
	// to every request it dispatches for the phone. It is empty while the
	// phone is pending.
	SessionDigest []byte
	// Pending phones wait for the Human to approve them; they may send only
	// control frames.
	Pending          bool
	ConfirmationCode string
	// AccountID, SessionID, and SessionExpiresAt describe the live device
	// Session backing an approved phone connection so the Gateway can enforce
	// clamped expiry timers and revalidate live sessions on policy changes or
	// member offboarding.
	AccountID        string
	SessionID        string
	SessionExpiresAt time.Time
}

// SessionStatus describes the live authorization state of a Paired Phone's
// backing auth_sessions row and paired_phones record.
type SessionStatus struct {
	AccountID string
	SessionID string
	ExpiresAt time.Time
}

// SessionValidator synchronously validates a live Paired Phone's device
// Session against durable auth_sessions, paired_phones, and active enterprise
// security and membership policies. Returning any non-nil error fails closed.
type SessionValidator func(ctx context.Context, phone Phone) (SessionStatus, error)

// PairRequest is the first handshake payload of a phone that pairs.
type PairRequest struct {
	PublicKey []byte
	Invite    string
	Name      string
	Platform  string
}

// Errors a Phones implementation reports; the Gateway turns them into the
// codes a phone shows.
var (
	ErrUnknownPhone   = errors.New("phone is not paired")
	ErrPhoneRevoked   = errors.New("phone was removed")
	ErrInviteInvalid  = errors.New("pairing invite is invalid, used or expired")
	ErrBadPairRequest = errors.New("pairing request is malformed")
	ErrPairingExpired = errors.New("pairing was not approved in time")
	ErrSessionExpired = errors.New("phone session has expired")
)

// Phones authenticates Paired Phones by the static key their handshake
// proved.
type Phones interface {
	// Resume returns the phone that owns publicKey with a live device Session.
	Resume(ctx context.Context, publicKey []byte) (Phone, error)
	// Pair consumes an invite and records a new phone.
	Pair(ctx context.Context, request PairRequest) (Phone, error)
}

// Relay is a Relay node the Gateway keeps a link to.
type Relay struct {
	ID    string `json:"id"`
	URL   string `json:"url"`
	Label string `json:"label"`
	// PublicOnly restricts dials for this node to public IPs after DNS,
	// preventing DNS rebinding on phone-added custom Relay nodes.
	PublicOnly bool `json:"-"`
	// SPKIPins lists accepted leaf certificate DER SubjectPublicKeyInfo SHA-256
	// digests (unpadded base64url, primary + backup for rotation). Advertised
	// to paired phones in Welcome and pairing payloads when non-empty.
	SPKIPins []string `json:"spki_pins,omitempty"`
	// CertPinSHA256 is an optional canonical 64-hex SHA-256 leaf certificate or
	// SPKI fingerprint pin used for bare-IP and self-signed custom relays.
	CertPinSHA256 string `json:"cert_pin_sha256,omitempty"`
	// StaticPublicKey is the optional unpadded base64url 32-byte Ed25519
	// static identity public key of this Relay node, verified on host
	// control-link challenges before sending the host proof.
	StaticPublicKey string `json:"static_public_key,omitempty"`
	// AuthToken is an optional bearer token sent on host /v1/host control
	// upgrades so Companion Cloud binds the registered host_id to the
	// authenticated account for owner-scoped revocation. Never serialized to phones.
	AuthToken string `json:"-"`
}

// relayLink is the Gateway's control link to one Relay node.
type relayLink struct {
	// url never changes: a node with a new URL is a new link.
	url             string
	publicOnly      bool
	spkiPins        []string
	certPinSHA256   string
	staticPublicKey string
	authToken       string
	cancel          context.CancelFunc
	ready           atomic.Bool
}

// Config is everything the Gateway needs; the app builds it from config.
type Config struct {
	// TunnelOwner resolves the deployment owner only for a live device Session.
	TunnelOwner func(context.Context, Phone) string
	// ValidateSession synchronously validates a live phone's device Session
	// before opening privileged socket streams (/v1/voice-bridge, intranet
	// tunnels) and when policy updates or revocations require revalidation.
	ValidateSession        SessionValidator
	TunnelSettingsPath     string
	RelayChainSettingsPath string
	Key                    StaticKey
	ComputerName           string
	// LANAddress is where the LAN listener binds; empty turns it off.
	LANAddress string
	// Relays are the nodes to link to from the start; SetRelays replaces them.
	Relays []Relay
	// VoiceBridgeURL is the Voice Bridge websocket on Node Services.
	VoiceBridgeURL   string
	VoiceBridgeToken string
	// ActivityLedger receives transparent LAN and Relay frame byte counts and
	// Air-Gapped blocked events. When nil, networkactivity.Device is used.
	ActivityLedger *networkactivity.Ledger
	// AirGapped reports whether Air-Gapped mode is active; when true, every
	// outbound Relay link is immediately disconnected and refused.
	AirGapped func() bool
	// PendingTimeout bounds how long an unapproved pending phone session may
	// stay open before the Gateway rechecks approval or closes with
	// PAIRING_EXPIRED. Zero defaults to defaultPendingTimeout (10 minutes).
	PendingTimeout time.Duration
	// ManualVirtualNetHostsPath optionally persists host-configured virtual LAN
	// addresses across restarts without a database migration.
	ManualVirtualNetHostsPath string
	// InterfaceAddrsFunc optionally overrides OS interface discovery in tests.
	InterfaceAddrsFunc func() []InterfaceAddrEntry
}

// Gateway owns every live phone session.
type Gateway struct {
	tunnels          *tunnelManager
	relayChain       *relayChainManager
	key              StaticKey
	computerName     string
	lanAddress       string
	voiceBridgeURL   string
	voiceBridgeToken string
	activityLedger   *networkactivity.Ledger
	airGappedFn      func() bool
	airGapped        atomic.Bool
	handler          http.Handler
	phones           Phones
	sessionValidator SessionValidator
	logger           *slog.Logger

	pairing *rateLimiter
	// spareIdleTimeout overrides relaySilenceTimeout on idle Relay spare
	// sockets in tests.
	spareIdleTimeout time.Duration
	pendingTimeout   time.Duration
	// relayDialOpts customizes relay dialer options in tests (nil in production).
	relayDialOpts             func(relayDialOptions) relayDialOptions
	manualVirtualNetHostsPath string
	interfaceAddrsFn          func() []InterfaceAddrEntry

	mu       sync.Mutex
	sessions map[*session]struct{}
	lanURLs  []string
	// lanPort is set when the listener takes every address; the URLs are then
	// read from the interfaces each time, since the machine's IP can change.
	lanPort               int
	manualVirtualNetHosts []string
	// relays is the node list in order; links holds one link per node URL
	// once Run has started.
	relays         []Relay
	links          map[string]*relayLink
	runCtx         context.Context
	relayWG        sync.WaitGroup
	airgapHooks    map[uint64]func()
	nextAirgapHook uint64
}

func cloneRelays(src []Relay) []Relay {
	out := make([]Relay, len(src))
	for i, r := range src {
		out[i] = r
		if len(r.SPKIPins) > 0 {
			out[i].SPKIPins = append([]string(nil), r.SPKIPins...)
		}
	}
	return out
}

// New builds a Gateway that dispatches into handler. It starts nothing.
func New(cfg Config, handler http.Handler, phones Phones, logger *slog.Logger) *Gateway {
	manualHosts := loadManualVirtualNetHostsFile(cfg.ManualVirtualNetHostsPath)
	g := &Gateway{
		tunnels: newTunnelManager(cfg),
		key:     cfg.Key, computerName: cfg.ComputerName, lanAddress: cfg.LANAddress,
		relays: cloneRelays(cfg.Relays), voiceBridgeURL: cfg.VoiceBridgeURL,
		voiceBridgeToken: cfg.VoiceBridgeToken, activityLedger: cfg.ActivityLedger,
		airGappedFn: cfg.AirGapped, handler: handler, phones: phones,
		sessionValidator: cfg.ValidateSession,
		logger:           logger, sessions: map[*session]struct{}{}, links: map[string]*relayLink{},
		pairing:                   newRateLimiter(pairingPerMinute, time.Minute),
		pendingTimeout:            cfg.PendingTimeout,
		manualVirtualNetHostsPath: cfg.ManualVirtualNetHostsPath,
		interfaceAddrsFn:          cfg.InterfaceAddrsFunc,
		manualVirtualNetHosts:     manualHosts,
	}
	g.relayChain = newRelayChainManager(cfg, g)
	return g
}

func (g *Gateway) effectivePendingTimeout() time.Duration {
	if g.pendingTimeout > 0 {
		return g.pendingTimeout
	}
	return defaultPendingTimeout
}

// IsAirGapped reports whether outbound Relay links are currently hard-blocked.
func (g *Gateway) IsAirGapped() bool {
	if airgap.Enabled() || g.airGapped.Load() {
		return true
	}
	return g.airGappedFn != nil && g.airGappedFn()
}

// ApplyRelayRestrictions enforces Air-Gap even on direct-only installations.
// It returns true if the caller must skip normal relay reconciliation.
func (g *Gateway) ApplyRelayRestrictions(airGapped, relayLinksOff bool) bool {
	if !airGapped && !relayLinksOff {
		return false
	}
	// Clear stale nodes before lifting a block on a direct-only host.
	if airGapped {
		g.SetAirGapped(true)
	}
	g.SetRelays(nil)
	if !airGapped {
		g.SetAirGapped(false)
	}
	return true
}

// SetAirGapped toggles the Gateway's Air-Gapped state. Turning Air-Gapped on
// immediately cancels every active outbound Relay link while retaining the
// configured Relay list for seamless recovery when Air-Gapped turns off.
func (g *Gateway) SetAirGapped(blocked bool) {
	g.airGapped.Store(blocked)
	if blocked {
		g.tunnels.stop("")
	}
	g.mu.Lock()
	var hooks []func()
	if blocked && len(g.airgapHooks) > 0 {
		hooks = make([]func(), 0, len(g.airgapHooks))
		for _, fn := range g.airgapHooks {
			hooks = append(hooks, fn)
		}
	}
	g.reconcileRelaysLocked()
	g.mu.Unlock()
	for _, fn := range hooks {
		fn()
	}
}

func (g *Gateway) onAirGapped(fn func()) func() {
	if fn == nil {
		return func() {}
	}
	g.mu.Lock()
	if g.airgapHooks == nil {
		g.airgapHooks = map[uint64]func(){}
	}
	g.nextAirgapHook++
	id := g.nextAirgapHook
	g.airgapHooks[id] = fn
	g.mu.Unlock()
	return func() {
		g.mu.Lock()
		delete(g.airgapHooks, id)
		g.mu.Unlock()
	}
}

// HostID names this computer on the Relay.
func (g *Gateway) HostID() string { return g.key.HostID() }

// PublicKey is the computer's static public key a pairing code carries.
func (g *Gateway) PublicKey() []byte { return g.key.Public() }

// Relays lists the nodes the Gateway links to, in order; a pairing code and
// the welcome carry them so a phone can use any.
func (g *Gateway) Relays() []Relay {
	g.mu.Lock()
	defer g.mu.Unlock()
	// Never nil: an empty list is sent as [] and tells a phone every node
	// is off, where a missing one would leave it on its old list.
	return cloneRelays(g.relays)
}

// RelayConnected reports whether the link to the node at url is up now.
func (g *Gateway) RelayConnected(url string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	link := g.links[url]
	return link != nil && link.ready.Load()
}

// SetRelays replaces the node list: a new node gets its own link at once and
// a dropped node's link closes, while links to unchanged nodes stay up.
func (g *Gateway) SetRelays(relays []Relay) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.relays = cloneRelays(relays)
	g.reconcileRelaysLocked()
}

func (g *Gateway) reconcileRelaysLocked() {
	if g.runCtx == nil {
		return
	}
	if g.IsAirGapped() {
		for u, link := range g.links {
			link.cancel()
			delete(g.links, u)
		}
		return
	}
	wanted := map[string]Relay{}
	for _, relay := range g.relays {
		wanted[relay.URL] = relay
	}
	for url, link := range g.links {
		relay, ok := wanted[url]
		if !ok || link.publicOnly != relay.PublicOnly ||
			!slices.Equal(link.spkiPins, relay.SPKIPins) ||
			link.certPinSHA256 != relay.CertPinSHA256 ||
			link.staticPublicKey != relay.StaticPublicKey ||
			link.authToken != relay.AuthToken {
			link.cancel()
			delete(g.links, url)
		}
	}
	for url, relay := range wanted {
		if _, ok := g.links[url]; ok {
			continue
		}
		ctx, cancel := context.WithCancel(g.runCtx)
		link := &relayLink{
			url:             relay.URL,
			publicOnly:      relay.PublicOnly,
			spkiPins:        append([]string(nil), relay.SPKIPins...),
			certPinSHA256:   relay.CertPinSHA256,
			staticPublicKey: relay.StaticPublicKey,
			authToken:       relay.AuthToken,
			cancel:          cancel,
		}
		g.links[url] = link
		g.relayWG.Add(1)
		go func() {
			defer g.relayWG.Done()
			g.runRelayLink(ctx, link)
		}()
	}
}

// ComputerName is the name a phone shows for this computer.
func (g *Gateway) ComputerName() string { return g.computerName }

// Run serves the LAN listener and one link per Relay node until ctx ends. It
// is a long-lived connection owner, which is why it is not a River job.
func (g *Gateway) Run(ctx context.Context) {
	g.mu.Lock()
	g.runCtx = ctx
	g.reconcileRelaysLocked()
	g.mu.Unlock()
	unsubAirgap := airgap.OnChange(func(enabled bool) {
		if enabled {
			g.tunnels.stop("")
		}
		g.mu.Lock()
		g.reconcileRelaysLocked()
		g.mu.Unlock()
	})
	defer unsubAirgap()
	defer func() {
		g.mu.Lock()
		g.runCtx = nil
		for url, link := range g.links {
			link.cancel()
			delete(g.links, url)
		}
		g.mu.Unlock()
		g.relayWG.Wait()
	}()
	var wg sync.WaitGroup
	if g.lanAddress != "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			g.serveLAN(ctx)
		}()
	}
	wg.Wait()
	<-ctx.Done()
}

// Approve lets a pending phone's live sessions work with its new device
// Session.
func (g *Gateway) Approve(phoneID string, digest []byte) {
	g.ApproveSession(phoneID, digest, "", "", time.Time{})
}

// ApproveSession lets a pending phone's live sessions work with its new device
// Session and installs the session's account, ID, and expiration deadline.
func (g *Gateway) ApproveSession(phoneID string, digest []byte, accountID, sessionID string, expiresAt time.Time) {
	g.mu.Lock()
	var matched []*session
	for s := range g.sessions {
		if s.currentPhone().ID == phoneID {
			matched = append(matched, s)
		}
	}
	g.mu.Unlock()
	for _, s := range matched {
		s.approveWithSession(digest, accountID, sessionID, expiresAt)
	}
}

// RevalidateSessionToken rechecks live phone sessions matching digest after a
// session revocation or security policy clamp. Expired or revoked sessions are
// disconnected immediately along with their active tunnels and socket bridges;
// still-valid sessions pull their live expiry timer in to the clamped deadline.
func (g *Gateway) RevalidateSessionToken(ctx context.Context, digest []byte) {
	if g == nil || len(digest) == 0 {
		return
	}
	g.mu.Lock()
	var matched []*session
	for s := range g.sessions {
		if s.isClosing() {
			continue
		}
		if bytes.Equal(s.currentPhone().SessionDigest, digest) {
			matched = append(matched, s)
		}
	}
	g.mu.Unlock()
	for _, s := range matched {
		g.revalidateSession(ctx, s)
	}
}

// RevalidateAccountSessions rechecks live phone sessions owned by accountID
// after a security policy clamp, password change, suspension, or offboarding.
func (g *Gateway) RevalidateAccountSessions(ctx context.Context, accountID string) {
	if g == nil || accountID == "" {
		return
	}
	g.mu.Lock()
	var matched []*session
	for s := range g.sessions {
		if s.isClosing() {
			continue
		}
		p := s.currentPhone()
		if p.AccountID == accountID || (p.AccountID == "" && g.sessionValidator != nil) {
			matched = append(matched, s)
		}
	}
	g.mu.Unlock()
	for _, s := range matched {
		g.revalidateSession(ctx, s)
	}
}

func (g *Gateway) revalidateSession(ctx context.Context, s *session) {
	if s == nil || s.isClosing() {
		return
	}
	phone := s.currentPhone()
	if phone.Pending {
		if g.phones != nil && len(s.phoneKey) > 0 {
			checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			latest, err := g.phones.Resume(checkCtx, s.phoneKey)
			cancel()
			switch {
			case errors.Is(err, ErrPhoneRevoked) || errors.Is(err, ErrUnknownPhone):
				s.expireNow(ErrPhoneRevoked, "PHONE_REMOVED")
			case errors.Is(err, ErrSessionExpired) || errors.Is(err, ErrPairingExpired):
				s.expireNow(err, "SESSION_EXPIRED")
			case err == nil && !latest.Pending:
				s.approveWithSession(latest.SessionDigest, latest.AccountID, latest.SessionID, latest.SessionExpiresAt)
			}
		}
		return
	}
	if g.sessionValidator == nil {
		// Fail closed when no live validator is configured to prove the
		// session survived revocation or policy tightening.
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
		return
	}
	checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	status, err := g.sessionValidator(checkCtx, phone)
	cancel()
	if err != nil {
		if errors.Is(err, ErrPhoneRevoked) {
			s.expireNow(ErrPhoneRevoked, "PHONE_REMOVED")
			return
		}
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
		return
	}
	if s.updateSessionMetadata(status.AccountID, status.SessionID, status.ExpiresAt) {
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
	}
}

// Disconnect closes every live session of a phone, for example after it was
// removed. Its device Session is already revoked, so a session that races
// this call still cannot reach TeamHub.
func (g *Gateway) Disconnect(phoneID string) {
	g.tunnels.stop(phoneID)
	g.mu.Lock()
	var matched []*session
	for s := range g.sessions {
		if s.currentPhone().ID == phoneID {
			matched = append(matched, s)
		}
	}
	g.mu.Unlock()
	for _, s := range matched {
		s.shutdown(ErrPhoneRevoked)
	}
	for _, s := range matched {
		s.wire.Close(closeRefused, "PHONE_REMOVED")
	}
}

func (g *Gateway) track(s *session) {
	g.mu.Lock()
	g.sessions[s] = struct{}{}
	g.mu.Unlock()
}

func (g *Gateway) untrack(s *session) {
	g.mu.Lock()
	delete(g.sessions, s)
	g.mu.Unlock()
}

// LANEndpoints lists the ws:// URLs the LAN listener answers on now.
func (g *Gateway) LANEndpoints() []string { return g.lanEndpoints() }

// VPNEndpoints lists the ws:// URLs for discovered and host-configured virtual
// LAN adapters (EasyTier, ZeroTier, WireGuard, NetBird, Nebula).
func (g *Gateway) VPNEndpoints() []string { return g.vpnEndpoints() }

// ManualVirtualNetHosts returns a defensive copy of host-configured virtual LAN
// addresses.
func (g *Gateway) ManualVirtualNetHosts() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.manualVirtualNetHosts) == 0 {
		return []string{}
	}
	return append([]string{}, g.manualVirtualNetHosts...)
}

// SetManualVirtualNetHosts validates, saves, and applies host-configured
// virtual LAN addresses.
func (g *Gateway) SetManualVirtualNetHosts(rawHosts []string) ([]string, error) {
	validated, err := ValidateManualVirtualNetHosts(rawHosts)
	if err != nil {
		return nil, err
	}
	g.mu.Lock()
	path := g.manualVirtualNetHostsPath
	if err := saveManualVirtualNetHostsFile(path, validated); err != nil {
		g.mu.Unlock()
		return nil, err
	}
	g.manualVirtualNetHosts = append([]string{}, validated...)
	g.mu.Unlock()
	return validated, nil
}

func (g *Gateway) autoDirectAddressBuckets(
	port int,
	urls []string,
	ifaceFn func() []InterfaceAddrEntry,
) DirectAddressBuckets {
	if port != 0 {
		var entries []InterfaceAddrEntry
		if ifaceFn != nil {
			entries = ifaceFn()
		} else {
			entries = collectOSInterfaceEntries()
		}
		return ClassifyInterfaceEntries(entries)
	}
	lan, tailscale := classifyDirectAddresses(urls)
	return DirectAddressBuckets{
		LAN:       lan,
		Tailscale: tailscale,
		VPN:       []string{},
		Excluded:  []string{},
	}
}

// AutoDirectAddressBuckets lists active lan, tailscale, vpn, and excluded host
// addresses discovered from OS interfaces only, excluding host-configured
// manual virtual LAN addresses.
func (g *Gateway) AutoDirectAddressBuckets() DirectAddressBuckets {
	g.mu.Lock()
	port := g.lanPort
	urls := append([]string{}, g.lanURLs...)
	ifaceFn := g.interfaceAddrsFn
	g.mu.Unlock()

	return g.autoDirectAddressBuckets(port, urls, ifaceFn)
}

// DirectAddressBuckets lists active lan, tailscale, vpn, and excluded host
// addresses with host-configured manual virtual LAN addresses merged ahead of
// auto-discovered candidates.
func (g *Gateway) DirectAddressBuckets() DirectAddressBuckets {
	g.mu.Lock()
	port := g.lanPort
	urls := append([]string{}, g.lanURLs...)
	manualHosts := append([]string{}, g.manualVirtualNetHosts...)
	ifaceFn := g.interfaceAddrsFn
	g.mu.Unlock()

	return MergeManualVirtualNetHosts(g.autoDirectAddressBuckets(port, urls, ifaceFn), manualHosts)
}

// DirectAddresses lists the active private LAN (RFC 1918) and shared overlay
// (RFC 6598 100.64.0.0/10, such as Tailscale) IPv4 addresses where the direct
// listener accepts phone connections now.
func (g *Gateway) DirectAddresses() (lan []string, tailscale []string) {
	buckets := g.DirectAddressBuckets()
	return buckets.LAN, buckets.Tailscale
}

func (g *Gateway) lanEndpoints() []string {
	g.mu.Lock()
	port, urls := g.lanPort, append([]string{}, g.lanURLs...)
	g.mu.Unlock()
	if port != 0 {
		buckets := g.DirectAddressBuckets()
		hosts := append(append([]string{}, buckets.LAN...), buckets.Tailscale...)
		return buildDirectWebSocketURLs(hosts, port)
	}
	return urls
}

func (g *Gateway) vpnEndpoints() []string {
	g.mu.Lock()
	port := g.lanPort
	g.mu.Unlock()
	if port == 0 {
		return []string{}
	}
	return buildDirectWebSocketURLs(g.DirectAddressBuckets().VPN, port)
}

func (g *Gateway) setLANEndpoints(urls []string) {
	g.mu.Lock()
	g.lanURLs, g.lanPort = urls, 0
	g.mu.Unlock()
}

// setLANPort records a listener on every address at port.
func (g *Gateway) setLANPort(port int) {
	g.mu.Lock()
	g.lanURLs, g.lanPort = nil, port
	g.mu.Unlock()
}

func (g *Gateway) relaySpareIdleTimeout() time.Duration {
	if g.spareIdleTimeout > 0 {
		return g.spareIdleTimeout
	}
	return relaySilenceTimeout
}

func deadline(d time.Duration) time.Time { return time.Now().Add(d) }

type phoneSessionKey struct{}
type phoneIDKey struct{}
type connectionIDKey struct{}

// ConnectionID distinguishes successive Noise handshakes by the same phone.
// A lease issued on one connection cannot authorize input on another.
func ConnectionID(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(connectionIDKey{}).(string)
	return id, ok && id != ""
}

// WithPhoneSession marks a request the Gateway dispatches for a Paired Phone.
// Only in-process code can set it, so no network request can claim it.
func WithPhoneSession(ctx context.Context, digest []byte) context.Context {
	return context.WithValue(ctx, phoneSessionKey{}, append([]byte(nil), digest...))
}

// PhoneSession returns the device Session digest of a dispatched request.
func PhoneSession(ctx context.Context) ([]byte, bool) {
	digest, ok := ctx.Value(phoneSessionKey{}).([]byte)
	return digest, ok && len(digest) > 0
}

// WithPhoneID marks a request dispatched for a specific Paired Phone ID.
func WithPhoneID(ctx context.Context, phoneID string) context.Context {
	return context.WithValue(ctx, phoneIDKey{}, phoneID)
}

// PhoneID returns the Paired Phone ID of a dispatched request, if any.
func PhoneID(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(phoneIDKey{}).(string)
	return id, ok && id != ""
}

// Connected reports which phones hold a live session now.
func (g *Gateway) Connected() map[string]bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	connected := map[string]bool{}
	for s := range g.sessions {
		if !s.isClosing() {
			connected[s.currentPhone().ID] = true
		}
	}
	return connected
}
