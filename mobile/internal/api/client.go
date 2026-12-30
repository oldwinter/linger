// Package api implements the unified HTTP and SSE client for Linger Mobile,
// supporting both Desktop Companion mode (Bearer auth + SPKI TLS 1.3 pinning +
// LAN/Tailscale failover) and Direct TeamHub mode (session cookie auth).
package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

const (
	// UserAgent identifies Linger Mobile to Companion Gateway and TeamHub.
	UserAgent = "linger-mobile/0.1.0"
	// SessionCookieName is TeamHub's public session cookie name.
	SessionCookieName = "teamhub_session"
)

// AuthMode controls how outbound requests authenticate.
type AuthMode string

const (
	AuthModeNone      AuthMode = "none"
	AuthModeCompanion AuthMode = "companion"
	AuthModeDirect    AuthMode = "direct"
	AuthModeRelay     AuthMode = "relay"
)

var (
	// ErrTLSFingerprintMismatch is returned when the server's leaf SPKI digest does not match the pinned fingerprint.
	ErrTLSFingerprintMismatch = errors.New("api: TLS SPKI fingerprint mismatch")
	// ErrPlainHTTPDisallowed is returned when plain HTTP is requested without explicit opt-in.
	ErrPlainHTTPDisallowed = errors.New("api: plain HTTP requires explicit opt-in")
	// ErrUnauthorized is returned on HTTP 401 or SESSION_EXPIRED.
	ErrUnauthorized = errors.New("api: unauthorized")
)

// ErrorDetail represents a structured validation or limit detail inside APIError.Details.
type ErrorDetail struct {
	Field      string `json:"field,omitempty"`
	Code       string `json:"code,omitempty"`
	Reason     string `json:"reason,omitempty"`
	LimitBytes *int64 `json:"limit_bytes,omitempty"`
}

// APIError represents the structured error envelope returned by TeamHub and Companion Gateway.
type APIError struct {
	RetryAfter  time.Time `json:"-"`
	StatusCode  int
	Code        string          `json:"code"`
	Message     string          `json:"message"`
	RequestID   string          `json:"request_id,omitempty"`
	DriftedKeys []string        `json:"drifted_keys,omitempty"`
	Retryable   bool            `json:"retryable,omitempty"`
	Details     json.RawMessage `json:"details,omitempty"`
}

func (e *APIError) Error() string {
	if e == nil {
		return ""
	}
	if e.Code != "" && e.Message != "" {
		return fmt.Sprintf("api %d %s: %s", e.StatusCode, e.Code, e.Message)
	}
	if e.Message != "" {
		return fmt.Sprintf("api %d: %s", e.StatusCode, e.Message)
	}
	return fmt.Sprintf("api error: HTTP %d", e.StatusCode)
}

// ParsedDetails decodes APIError.Details whether TeamHub returns an array or a single object.
func (e *APIError) ParsedDetails() []ErrorDetail {
	if e == nil || len(e.Details) == 0 {
		return nil
	}
	trimmed := bytes.TrimSpace(e.Details)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '[' {
		var list []ErrorDetail
		if json.Unmarshal(trimmed, &list) == nil {
			return list
		}
		return nil
	}
	var single ErrorDetail
	if json.Unmarshal(trimmed, &single) == nil {
		return []ErrorDetail{single}
	}
	return nil
}

// LimitBytes returns the first positive limit_bytes value from structured error details.
func (e *APIError) LimitBytes() (int64, bool) {
	for _, d := range e.ParsedDetails() {
		if d.LimitBytes != nil && *d.LimitBytes > 0 {
			return *d.LimitBytes, true
		}
	}
	return 0, false
}

// DetailField returns the Reason value for the first ErrorDetail matching field
// (case-insensitive), or empty string when absent.
func (e *APIError) DetailField(field string) string {
	want := strings.ToLower(strings.TrimSpace(field))
	if want == "" {
		return ""
	}
	for _, d := range e.ParsedDetails() {
		if strings.ToLower(strings.TrimSpace(d.Field)) == want {
			return strings.TrimSpace(d.Reason)
		}
	}
	return ""
}

// IsCode reports whether the APIError matches code (case-insensitive).
func (e *APIError) IsCode(code string) bool {
	return e != nil && strings.EqualFold(strings.TrimSpace(e.Code), strings.TrimSpace(code))
}

// IsPayloadTooLarge reports whether the server rejected a request or upload for exceeding size limits.
func (e *APIError) IsPayloadTooLarge() bool {
	if e == nil {
		return false
	}
	if e.StatusCode == http.StatusRequestEntityTooLarge {
		return true
	}
	switch strings.ToUpper(e.Code) {
	case "PAYLOAD_TOO_LARGE", "PACKAGE_TOO_LARGE", "DOCUMENT_ASSET_TOO_LARGE", "REQUEST_TOO_LARGE", "FILE_TOO_LARGE":
		return true
	default:
		return false
	}
}

// Unwrap lets callers match ErrUnauthorized via errors.Is.
func (e *APIError) Unwrap() error {
	if e.IsUnauthenticated() {
		return ErrUnauthorized
	}
	return nil
}

// IsPairingError reports whether the APIError represents a pairing flow error
// (wrong PIN or code, closed or locked pairing window, or desktop sign-in
// required) rather than an expired device session.
func (e *APIError) IsPairingError() bool {
	if e == nil {
		return false
	}
	code := strings.ToUpper(strings.TrimSpace(e.Code))
	switch code {
	case "INVALID_CODE", "INVALID_PIN", "INVALID_PAIRING_SECRET", "PAIRING_CLOSED", "PAIRING_LOCKED", "PAIRING_EXPIRED", "SESSION_UNAVAILABLE":
		return true
	}
	return isPairingInvalidCodeMessage(e)
}

func isPairingInvalidCodeMessage(e *APIError) bool {
	if e == nil || e.StatusCode != http.StatusUnauthorized {
		return false
	}
	code := strings.ToUpper(strings.TrimSpace(e.Code))
	if code != "" && code != "UNAUTHORIZED" && code != "HTTP 401" {
		return false
	}
	msg := strings.ToLower(strings.TrimSpace(e.Message))
	return strings.Contains(msg, "invalid pairing") ||
		strings.Contains(msg, "invalid pin") ||
		strings.Contains(msg, "wrong pin") ||
		strings.Contains(msg, "incorrect pin") ||
		strings.Contains(msg, "pairing code")
}

// IsUnauthenticated reports whether the error indicates an expired or revoked session/token.
func (e *APIError) IsUnauthenticated() bool {
	if e == nil || e.IsPairingError() {
		return false
	}
	if e.StatusCode == http.StatusUnauthorized {
		return true
	}
	switch strings.ToUpper(strings.TrimSpace(e.Code)) {
	case "UNAUTHENTICATED", "SESSION_EXPIRED", "DEVICE_REVOKED", "INVALID_TOKEN":
		return true
	default:
		return false
	}
}

// IsConflict reports an optimistic-concurrency version conflict, by HTTP status
// or by one of the conflict codes a gateway may return with another status.
func (e *APIError) IsConflict() bool {
	if e == nil {
		return false
	}
	switch strings.ToUpper(strings.TrimSpace(e.Code)) {
	case "CONFLICT", "REVISION_CONFLICT", "STALE_REVISION":
		return true
	}
	return e.StatusCode == http.StatusConflict
}

// ClientConfig configures a unified Linger Mobile API client.
type ClientConfig struct {
	BaseURL                 string
	FallbackURL             string
	RelayURL                string
	RelayURLs               []string
	RelaySPKIPins           map[string][]string
	RelayStaticPublicKeys   map[string]string
	LANNoiseURLs            []string
	VPNNoiseURLs            []string
	HostPublicKey           string
	PhonePrivateKey         []byte
	PreferredRoute          string
	Mode                    AuthMode
	Token                   string
	TLSFingerprint          string
	AllowPlainHTTP          bool
	Timeout                 time.Duration
	OnTokenChanged          func(newToken string)
	OnTokenChangedWithEpoch func(newToken string, authEpoch uint64)
	OnRouteChanged          func(via, endpoint string)
	OnRouteEvent            func(relaytransport.RouteEvent)
	OnRTTUpdated            func(time.Duration)
	OnRelayWelcome          func(relaytransport.WelcomePayload)
	OnRelayWelcomeSeq       func(relaytransport.WelcomePayload, uint64, relaytransport.WelcomeSecuritySnapshot)
	OnRelayApproved         func()
	OnRelayRevoked          func(error)
}

// Client is a thread-safe HTTP/SSE client for Companion Gateway, Direct TeamHub,
// and Noise_XK E2EE Relay Mobile Gateway sessions.
type Client struct {
	mu                       sync.RWMutex
	baseURL                  string
	primaryURL               string
	fallbackURL              string
	vpnURLs                  []string
	relayURL                 string
	preferredRoute           string
	activeVia                string
	activeEndpoint           string
	committedTier            string
	committedEndpoint        string
	relayRoutesGen           uint64
	routeInstallGen          uint64
	directRouteGen           uint64
	lastCommittedRelaySeq    uint64
	lastEmittedRelayEventSeq uint64
	lastWelcomeInstallSeq    uint64
	relayTransitionPending   bool
	pendingRelayEvent        *relaytransport.RouteEvent
	pendingRelayRevGen       uint64
	closed                   bool
	routeSeqClock            *atomic.Uint64
	routeSeq                 uint64
	mode                     AuthMode
	token                    string
	authEpoch                uint64
	tlsFingerprint           string
	allowPlainHTTP           bool
	onTokenChanged           func(string)
	onTokenChangedEpoch      func(string, uint64)
	onRouteChanged           func(via, endpoint string)
	onRouteEvent             func(relaytransport.RouteEvent)
	onRTTUpdated             func(time.Duration)
	onRelayWelcome           func(relaytransport.WelcomePayload)
	onRelayWelcomeSeq        func(relaytransport.WelcomePayload, uint64, relaytransport.WelcomeSecuritySnapshot)
	lastRTT                  time.Duration
	lastRouteEvent           *relaytransport.RouteEvent
	upgradeCount             int
	downgradeCount           int
	routeUpdatedAt           time.Time

	transport      *http.Transport
	relayTransport *relaytransport.Transport
	suspended      bool
	suspendMu      sync.Mutex
	http           *http.Client
	sseHTTP        *http.Client
}

// VerifySPKIPin returns a tls.Config.VerifyPeerCertificate verifier that checks
// the leaf certificate's SubjectPublicKeyInfo SHA-256 against expectedFP
// (unpadded base64url, 43 chars) using constant-time comparison.
func VerifySPKIPin(expectedFP string) func(rawCerts [][]byte, verifiedChains [][]*x509.Certificate) error {
	expectedBytes, expectedErr := discovery.ValidateFingerprint(expectedFP)
	return func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
		if expectedErr != nil {
			return fmt.Errorf("%w: %w", ErrTLSFingerprintMismatch, expectedErr)
		}
		if len(rawCerts) == 0 {
			return fmt.Errorf("%w: peer presented no certificate", ErrTLSFingerprintMismatch)
		}
		leaf, err := x509.ParseCertificate(rawCerts[0])
		if err != nil {
			return fmt.Errorf("%w: parse leaf certificate: %w", ErrTLSFingerprintMismatch, err)
		}
		return verifyLeafSPKI(leaf, expectedBytes, expectedFP)
	}
}

// VerifySPKIConnection returns a tls.Config.VerifyConnection verifier that checks
// the leaf certificate's SubjectPublicKeyInfo SHA-256 on both fresh and resumed
// TLS sessions using constant-time comparison.
func VerifySPKIConnection(expectedFP string) func(cs tls.ConnectionState) error {
	expectedBytes, expectedErr := discovery.ValidateFingerprint(expectedFP)
	return func(cs tls.ConnectionState) error {
		if expectedErr != nil {
			return fmt.Errorf("%w: %w", ErrTLSFingerprintMismatch, expectedErr)
		}
		if len(cs.PeerCertificates) == 0 {
			return fmt.Errorf("%w: peer presented no certificate", ErrTLSFingerprintMismatch)
		}
		return verifyLeafSPKI(cs.PeerCertificates[0], expectedBytes, expectedFP)
	}
}

func verifyLeafSPKI(leaf *x509.Certificate, expectedBytes []byte, expectedFP string) error {
	sum := sha256.Sum256(leaf.RawSubjectPublicKeyInfo)
	if subtle.ConstantTimeCompare(sum[:], expectedBytes) != 1 {
		gotFP := base64.RawURLEncoding.EncodeToString(sum[:])
		return fmt.Errorf("%w: got %s, want %s", ErrTLSFingerprintMismatch, gotFP, expectedFP)
	}
	return nil
}

// NewClient constructs a configured API client supporting Companion/Direct HTTP
// and optional Noise_XK E2EE Relay failover.
func NewClient(cfg ClientConfig) (*Client, error) {
	primary := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if primary != "" {
		if err := validateEndpointPolicy(primary, cfg.AllowPlainHTTP); err != nil {
			return nil, err
		}
	}
	fallback := strings.TrimRight(strings.TrimSpace(cfg.FallbackURL), "/")
	if fallback != "" {
		if err := validateEndpointPolicy(fallback, cfg.AllowPlainHTTP); err != nil {
			return nil, err
		}
	}
	if cfg.TLSFingerprint != "" {
		if _, err := discovery.ValidateFingerprint(cfg.TLSFingerprint); err != nil {
			return nil, err
		}
	}

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	transport := newPinnedTransport(cfg.TLSFingerprint)

	vpnURLs := make([]string, 0, len(cfg.VPNNoiseURLs))
	for _, raw := range cfg.VPNNoiseURLs {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed != "" {
			vpnURLs = append(vpnURLs, trimmed)
		}
	}

	c := &Client{
		primaryURL:          primary,
		fallbackURL:         fallback,
		vpnURLs:             vpnURLs,
		preferredRoute:      relaytransport.NormalizePreferredRoute(cfg.PreferredRoute),
		token:               cfg.Token,
		authEpoch:           1,
		tlsFingerprint:      cfg.TLSFingerprint,
		allowPlainHTTP:      cfg.AllowPlainHTTP,
		onTokenChanged:      cfg.OnTokenChanged,
		onTokenChangedEpoch: cfg.OnTokenChangedWithEpoch,
		onRouteChanged:      cfg.OnRouteChanged,
		onRouteEvent:        cfg.OnRouteEvent,
		onRTTUpdated:        cfg.OnRTTUpdated,
		onRelayWelcome:      cfg.OnRelayWelcome,
		onRelayWelcomeSeq:   cfg.OnRelayWelcomeSeq,
		routeSeqClock:       &atomic.Uint64{},
		transport:           transport,
	}
	relayTr, relayPrimaryURL, err := buildRelayTransport(cfg, c)
	if err != nil {
		return nil, err
	}
	if primary == "" && relayTr == nil {
		return nil, errors.New("api: base URL is required")
	}

	mode := cfg.Mode
	if mode == "" {
		if primary == "" && relayTr != nil {
			mode = AuthModeRelay
		} else {
			mode = AuthModeNone
		}
	}
	baseURL := primary
	activeVia := "primary"
	activeEndpoint := primary
	if baseURL == "" || mode == AuthModeRelay {
		if baseURL == "" {
			baseURL = "https://mobile.invalid"
		}
		activeVia = "relay"
		activeEndpoint = relayPrimaryURL
	}

	c.baseURL = baseURL
	c.relayURL = relayPrimaryURL
	c.activeVia = activeVia
	c.activeEndpoint = activeEndpoint
	if activeVia == "primary" && primary != "" {
		c.committedTier = relaytransport.RouteLAN
		c.committedEndpoint = primary
	}
	c.routeSeq = c.routeSeqClock.Add(1)
	c.mode = mode
	c.relayTransport = relayTr
	rt := &clientRoundTripper{client: c}
	c.http = &http.Client{Transport: rt, Timeout: timeout, CheckRedirect: disallowRedirects}
	c.sseHTTP = &http.Client{Transport: rt, CheckRedirect: disallowRedirects}
	return c, nil
}

func disallowRedirects(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse
}

func canonicalOrigin(u *url.URL) (string, string, bool) {
	if u == nil || u.Scheme == "" || u.Host == "" {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return "", "", false
	}
	port := u.Port()
	if port == "" {
		switch scheme {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	return scheme, host + ":" + port, true
}

func sameOriginURL(reqURL *url.URL, rawBase string) bool {
	base, err := url.Parse(rawBase)
	if err != nil {
		return false
	}
	s1, h1, ok1 := canonicalOrigin(reqURL)
	s2, h2, ok2 := canonicalOrigin(base)
	return ok1 && ok2 && s1 == s2 && h1 == h2
}

func checkURLControlChars(rawURL string, rejectSpace bool) error {
	for i := 0; i < len(rawURL); i++ {
		c := rawURL[i]
		if c < 0x20 || c == 0x7f || (rejectSpace && c == 0x20) {
			return fmt.Errorf("api: invalid URL %q: contains control or whitespace characters", redactSensitiveErrorText(rawURL))
		}
	}
	return nil
}

// ValidateEndpointPolicy enforces HTTPS (unless allowPlainHTTP is true) and
// rejects control/whitespace characters, embedded credentials, missing hosts,
// and query/fragment components.
func ValidateEndpointPolicy(rawURL string, allowPlainHTTP bool) error {
	return validateEndpointPolicy(rawURL, allowPlainHTTP)
}

func validateEndpointPolicy(rawURL string, allowPlainHTTP bool) error {
	if err := checkURLControlChars(rawURL, true); err != nil {
		return err
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("api: invalid URL %q: %w", redactSensitiveErrorText(rawURL), err)
	}
	if u.User != nil {
		return errors.New("api: endpoint URL must not contain embedded credentials")
	}
	if u.Host == "" || strings.TrimSpace(u.Hostname()) == "" {
		return errors.New("api: endpoint URL must specify a host")
	}
	if strings.ContainsAny(u.Host, "\\@") {
		return errors.New("api: endpoint URL has malformed host authority")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return errors.New("api: endpoint base URL must not contain query or fragment")
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if !allowPlainHTTP {
			return fmt.Errorf("%w (%s)", ErrPlainHTTPDisallowed, redactSensitiveErrorText(rawURL))
		}
		return nil
	default:
		return fmt.Errorf("api: unsupported URL scheme %q", u.Scheme)
	}
}

func newPinnedTransport(spkiFingerprint string) *http.Transport {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConnsPerHost = 16
	tr.IdleConnTimeout = 60 * time.Second
	tr.ResponseHeaderTimeout = 0
	if spkiFingerprint != "" {
		// Pin the leaf SubjectPublicKeyInfo SHA-256 directly over TLS 1.3.
		// InsecureSkipVerify disables default CA chain validation because
		// Desktop issues a self-signed per-host certificate; VerifyConnection
		// enforces exact constant-time SPKI pin validation on both fresh and
		// resumed handshakes.
		tr.TLSClientConfig = &tls.Config{
			MinVersion:            tls.VersionTLS13,
			InsecureSkipVerify:    true, //nolint:gosec // Enforced via VerifyConnection and VerifyPeerCertificate SPKI pin
			VerifyPeerCertificate: VerifySPKIPin(spkiFingerprint),
			VerifyConnection:      VerifySPKIConnection(spkiFingerprint),
		}
	} else {
		tr.TLSClientConfig = &tls.Config{
			MinVersion: tls.VersionTLS12,
		}
	}
	return tr
}

// CloseIdleConnections releases idle HTTP connections.
func (c *Client) CloseIdleConnections() {
	if c == nil || c.transport == nil {
		return
	}
	c.transport.CloseIdleConnections()
}

// SetSuspended propagates OS background/sleep transitions to the underlying
// Noise_XK relay transport (pausing keepalive wakeups) and drops idle HTTP
// connections while suspended.
func (c *Client) SetSuspended(suspended bool) {
	if c == nil {
		return
	}
	c.suspendMu.Lock()
	defer c.suspendMu.Unlock()
	c.mu.Lock()
	c.suspended = suspended
	relayTr := c.relayTransport
	httpTr := c.transport
	c.mu.Unlock()
	if relayTr != nil {
		relayTr.SetSuspended(suspended)
	}
	if suspended && httpTr != nil {
		httpTr.CloseIdleConnections()
	}
}

// RelaySuspended reports whether the underlying Noise_XK relay transport is currently suspended.
func (c *Client) RelaySuspended() bool {
	if c == nil {
		return false
	}
	c.mu.RLock()
	relayTr := c.relayTransport
	c.mu.RUnlock()
	if relayTr == nil {
		return false
	}
	return relayTr.Suspended()
}

// Close releases idle HTTP connections and terminates any live Noise_XK Relay session.
func (c *Client) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	c.closed = true
	c.relayTransitionPending = false
	c.pendingRelayEvent = nil
	c.pendingRelayRevGen = 0
	httpTr := c.transport
	relayTr := c.relayTransport
	c.mu.Unlock()
	if httpTr != nil {
		httpTr.CloseIdleConnections()
	}
	if relayTr != nil {
		return relayTr.Close()
	}
	return nil
}

type authRoundTripper struct {
	client *Client
	base   http.RoundTripper
}

func (a *authRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	cloned := req.Clone(req.Context())
	cloned.Header.Del("Origin")
	cloned.Header.Del("Sec-Fetch-Site")
	cloned.Header.Set("User-Agent", UserAgent)

	a.client.mu.RLock()
	mode := a.client.mode
	token := a.client.token
	baseURL := a.client.baseURL
	allowPlain := a.client.allowPlainHTTP
	usingRelay := a.client.useRelayTransportLocked()
	a.client.mu.RUnlock()

	if usingRelay {
		// Noise_XK sessions authenticate via the phone's static key, not headers.
		cloned.Header.Del("Authorization")
		cloned.Header.Del("Cookie")
		return a.base.RoundTrip(cloned)
	}

	if cloned.URL != nil && strings.EqualFold(cloned.URL.Scheme, "http") && !allowPlain {
		return nil, fmt.Errorf("%w (%s)", ErrPlainHTTPDisallowed, cloned.URL.String())
	}

	if sameOriginURL(cloned.URL, baseURL) && token != "" {
		switch mode {
		case AuthModeCompanion:
			cloned.Header.Set("Authorization", "Bearer "+token)
		case AuthModeDirect:
			cloned.Header.Set("Cookie", SessionCookieName+"="+token)
		}
	} else {
		// Never forward companion bearer tokens or session cookies to any third-party origin.
		cloned.Header.Del("Authorization")
		cloned.Header.Del("Cookie")
	}
	return a.base.RoundTrip(cloned)
}

// AuthenticatedHTTPClient returns an *http.Client sharing this client's
// SPKI-pinned TLS transport (or Noise_XK E2EE Relay transport when active) and
// injecting live auth headers ONLY on same-origin requests.
func (c *Client) AuthenticatedHTTPClient() *http.Client {
	return &http.Client{
		Transport: &authRoundTripper{client: c, base: &clientRoundTripper{client: c}},
		Timeout:   20 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("api: stopped after 5 redirects")
			}
			prev := via[len(via)-1]
			if prev != nil && prev.URL != nil && req.URL != nil {
				if strings.EqualFold(prev.URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
					return errors.New("api: blocked HTTPS scheme downgrade redirect")
				}
				s1, h1, ok1 := canonicalOrigin(prev.URL)
				s2, h2, ok2 := canonicalOrigin(req.URL)
				if !ok1 || !ok2 || s1 != s2 || h1 != h2 {
					return errors.New("api: blocked cross-origin redirect")
				}
			}
			c.mu.RLock()
			allowPlain := c.allowPlainHTTP
			c.mu.RUnlock()
			if req.URL != nil && strings.EqualFold(req.URL.Scheme, "http") && !allowPlain {
				return fmt.Errorf("%w (%s)", ErrPlainHTTPDisallowed, req.URL.String())
			}
			return nil
		},
	}
}

// BaseURL returns the currently active base URL.
func (c *Client) BaseURL() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.baseURL
}

// ActiveVia returns whether requests currently target "primary" or "fallback".
func (c *Client) ActiveVia() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.activeVia
}

// Mode returns the active auth mode.
func (c *Client) Mode() AuthMode {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.mode
}

// Token returns the current Bearer token or session cookie value.
func (c *Client) Token() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.token
}

// AllowPlainHTTP reports whether this client explicitly allows plaintext HTTP.
func (c *Client) AllowPlainHTTP() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.allowPlainHTTP
}

// SetToken updates the active Bearer token or session cookie value.
func (c *Client) SetToken(token string) {
	c.mu.Lock()
	c.token = token
	cb := c.onTokenChanged
	c.mu.Unlock()
	if cb != nil {
		cb(token)
	}
}

// LastRTT returns the round-trip duration of the most recent completed request.
func (c *Client) LastRTT() time.Duration {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.lastRTT
}

func (c *Client) recordRTTLocked(rtt time.Duration) {
	prevMs := c.lastRTT.Milliseconds()
	c.lastRTT = rtt
	if rtt.Milliseconds() != prevMs {
		c.routeSeq = c.routeSeqClock.Add(1)
	}
}

// TLSFingerprint returns the pinned SPKI fingerprint if configured.
func (c *Client) TLSFingerprint() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.tlsFingerprint
}

// ProbeAndSelectEndpoint runs 3-tier transport selection: LAN direct ("primary")
// -> Tailscale ("fallback") -> Noise_XK E2EE Relay ("relay"), respecting
// PreferredRoute when pinned to one tier.
func (c *Client) ProbeAndSelectEndpoint(ctx context.Context, lanTimeout time.Duration) (discovery.ReachableResult, error) {
	return c.probeThreeTier(ctx, lanTimeout)
}

func (c *Client) buildRequest(ctx context.Context, method, fullURL string, body io.Reader, extraHeaders map[string]string) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, fullURL, body)
	if err != nil {
		return nil, err
	}
	// Explicitly omit Origin and Sec-Fetch-Site so Companion Gateway CSRF checks pass.
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Accept", "application/json")

	c.mu.RLock()
	mode := c.mode
	token := c.token
	c.mu.RUnlock()

	if token != "" {
		switch mode {
		case AuthModeCompanion:
			req.Header.Set("Authorization", "Bearer "+token)
		case AuthModeDirect:
			req.Header.Set("Cookie", SessionCookieName+"="+token)
		}
	}
	for k, v := range extraHeaders {
		if strings.EqualFold(k, "Origin") || strings.EqualFold(k, "Sec-Fetch-Site") {
			continue
		}
		req.Header.Set(k, v)
	}
	return req, nil
}

// validatePathSegmentID validates a single path-segment resource identifier
// before it is interpolated into an outbound TeamHub API URL.
func validatePathSegmentID(field, raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("api: invalid %s: invalid UTF-8", field)
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", fmt.Errorf("api: invalid %s: control characters are not allowed", field)
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("api: %s is required", field)
	}
	if trimmed == "." || trimmed == ".." {
		return "", fmt.Errorf("api: invalid %s: dot path segments are not allowed", field)
	}
	if strings.ContainsAny(trimmed, "/\\%?#\x00") {
		return "", fmt.Errorf("api: invalid %s: path separators or reserved characters are not allowed", field)
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", fmt.Errorf("api: invalid %s: whitespace or control characters are not allowed", field)
		}
	}
	return trimmed, nil
}

// validateRequestPath centrally enforces path safety on every outbound API
// request: rejects dot-segments ("." / ".."), backslashes, fragments, raw
// control bytes, and percent-encoded traversal or control/NUL bytes (%00-%1F,
// %7F, %2e, %2f, %5c).
func validateRequestPath(rawPath string) error {
	if !strings.HasPrefix(rawPath, "/") || strings.HasPrefix(rawPath, "//") || strings.HasPrefix(rawPath, "/\\") {
		return fmt.Errorf("api: request path must be an absolute path starting with '/' (got %q)", redactSensitiveErrorText(rawPath))
	}
	for i := 0; i < len(rawPath); i++ {
		if rawPath[i] < 0x20 || rawPath[i] == 0x7f {
			return errors.New("api: request path contains control characters")
		}
	}
	if strings.ContainsRune(rawPath, '#') {
		return errors.New("api: request path must not contain a fragment")
	}
	pathPart, queryPart, hasQuery := strings.Cut(rawPath, "?")
	if strings.ContainsRune(pathPart, '\\') {
		return errors.New("api: request path must not contain backslashes")
	}
	for _, seg := range strings.Split(pathPart, "/") {
		if seg == "" {
			continue
		}
		if seg == "." || seg == ".." {
			return errors.New("api: request path contains dot traversal segment")
		}
		decoded, err := url.PathUnescape(seg)
		if err != nil {
			return errors.New("api: request path contains invalid percent encoding")
		}
		if decoded == "." || decoded == ".." {
			return errors.New("api: request path contains encoded dot traversal segment")
		}
		if strings.ContainsAny(decoded, "/\\") {
			return errors.New("api: request path contains encoded path separator")
		}
		for i := 0; i < len(decoded); i++ {
			if decoded[i] < 0x20 || decoded[i] == 0x7f {
				return errors.New("api: request path contains encoded control or NUL byte")
			}
		}
	}
	if hasQuery && strings.Contains(strings.ToLower(queryPart), "%00") {
		return errors.New("api: request query contains encoded NUL byte")
	}
	return nil
}

func (c *Client) resolveRequestURL(path string) (string, error) {
	if err := validateRequestPath(path); err != nil {
		return "", err
	}
	base := c.BaseURL()
	fullURL := base + path
	parsed, err := url.Parse(fullURL)
	if err != nil || !sameOriginURL(parsed, base) {
		return "", errors.New("api: request path escaped client origin")
	}
	return fullURL, nil
}

const (
	maxJSONResponseBytes  int64 = 16 << 20
	maxBytesResponseBytes int64 = 32 << 20
)

// DoJSON sends a JSON HTTP request and decodes the response into out (if non-nil).
func (c *Client) DoJSON(ctx context.Context, method, path string, reqBody any, out any) error {
	return c.DoJSONWithHeaders(ctx, method, path, reqBody, nil, out)
}

// DoJSONWithHeaders sends a JSON HTTP request with custom headers (such as Idempotency-Key).
func (c *Client) DoJSONWithHeaders(ctx context.Context, method, path string, reqBody any, headers map[string]string, out any) error {
	_, err := c.doJSONWithStatus(ctx, c.http, method, path, reqBody, headers, out)
	return err
}

// DoJSONWithStatus sends a JSON HTTP request, decodes out on 2xx, and returns the exact HTTP status code.
func (c *Client) DoJSONWithStatus(ctx context.Context, method, path string, reqBody any, headers map[string]string, out any) (int, error) {
	return c.doJSONWithStatus(ctx, c.http, method, path, reqBody, headers, out)
}

func (c *Client) doJSON(ctx context.Context, client *http.Client, method, path string, reqBody any, headers map[string]string, out any) error {
	_, err := c.doJSONWithStatus(ctx, client, method, path, reqBody, headers, out)
	return err
}

func (c *Client) doJSONWithStatus(ctx context.Context, client *http.Client, method, path string, reqBody any, headers map[string]string, out any) (int, error) {
	var bodyReader io.Reader
	mergedHeaders := make(map[string]string, len(headers)+1)
	for k, v := range headers {
		mergedHeaders[k] = v
	}
	if reqBody != nil {
		payload, err := json.Marshal(reqBody)
		if err != nil {
			return 0, fmt.Errorf("api: marshal request body: %w", err)
		}
		bodyReader = bytes.NewReader(payload)
		mergedHeaders["Content-Type"] = "application/json"
	}

	fullURL, err := c.resolveRequestURL(path)
	if err != nil {
		return 0, err
	}
	reqAuthEpoch := c.AuthEpoch()
	req, err := c.buildRequest(ctx, method, fullURL, bodyReader, mergedHeaders)
	if err != nil {
		return 0, err
	}

	start := time.Now()
	resp, err := client.Do(req)
	rtt := time.Since(start)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()

	c.mu.Lock()
	c.recordRTTLocked(rtt)
	mode := c.mode
	c.mu.Unlock()

	if mode == AuthModeDirect {
		c.captureSessionCookieForEpoch(resp, reqAuthEpoch)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxJSONResponseBytes+1))
	if err != nil {
		return resp.StatusCode, fmt.Errorf("api: read response: %w", err)
	}
	if int64(len(raw)) > maxJSONResponseBytes {
		return resp.StatusCode, fmt.Errorf("api: response exceeds maximum allowed size (%d bytes)", maxJSONResponseBytes)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		apiErr := parseAPIError(resp.StatusCode, raw)
		if value := resp.Header.Get("Retry-After"); value != "" {
			if seconds, err := strconv.ParseUint(value, 10, 32); err == nil {
				apiErr.RetryAfter = time.Now().Add(time.Duration(seconds) * time.Second)
			} else if until, err := http.ParseTime(value); err == nil {
				apiErr.RetryAfter = until
			}
		}
		return resp.StatusCode, apiErr
	}
	if out == nil || len(bytes.TrimSpace(raw)) == 0 {
		return resp.StatusCode, nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return resp.StatusCode, fmt.Errorf("api: decode %s %s response: %w", method, path, err)
	}
	return resp.StatusCode, nil
}

// DoBytes performs an authenticated GET (or specified method) and returns raw
// bytes and Content-Type (used for screenshots, avatars, and document downloads).
func (c *Client) DoBytes(ctx context.Context, method, path string, body io.Reader, headers map[string]string) ([]byte, string, error) {
	fullURL, err := c.resolveRequestURL(path)
	if err != nil {
		return nil, "", err
	}
	req, err := c.buildRequest(ctx, method, fullURL, body, headers)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Accept", "*/*")
	start := time.Now()
	resp, err := c.http.Do(req)
	rtt := time.Since(start)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	c.mu.Lock()
	c.recordRTTLocked(rtt)
	c.mu.Unlock()

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytesResponseBytes+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(data)) > maxBytesResponseBytes {
		return nil, "", fmt.Errorf("api: binary response exceeds maximum allowed size (%d bytes)", maxBytesResponseBytes)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", parseAPIError(resp.StatusCode, data)
	}
	return data, resp.Header.Get("Content-Type"), nil
}

// OpenSSE opens a long-lived Server-Sent Events stream using the shared TLS-pinned
// transport without the request timeout.
func (c *Client) OpenSSE(ctx context.Context, path string) (*http.Response, error) {
	fullURL, err := c.resolveRequestURL(path)
	if err != nil {
		return nil, err
	}
	req, err := c.buildRequest(ctx, http.MethodGet, fullURL, nil, map[string]string{
		"Accept":        "text/event-stream",
		"Cache-Control": "no-cache",
	})
	if err != nil {
		return nil, err
	}
	resp, err := c.sseHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		defer resp.Body.Close()
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		return nil, parseAPIError(resp.StatusCode, raw)
	}
	return resp, nil
}

func parseAPIError(statusCode int, raw []byte) *APIError {
	var envelope struct {
		Error *APIError `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err == nil && envelope.Error != nil {
		envelope.Error.StatusCode = statusCode
		envelope.Error.Message = redactSensitiveErrorText(envelope.Error.Message)
		return envelope.Error
	}
	msg := redactSensitiveErrorText(strings.TrimSpace(string(raw)))
	runes := []rune(msg)
	if len(runes) > 240 {
		msg = string(runes[:240])
	}
	return &APIError{
		StatusCode: statusCode,
		Code:       http.StatusText(statusCode),
		Message:    msg,
	}
}

// BuildQuery builds a URL-encoded query string from non-empty key/value pairs.
func BuildQuery(params url.Values) string {
	encoded := params.Encode()
	if encoded == "" {
		return ""
	}
	return "?" + encoded
}
