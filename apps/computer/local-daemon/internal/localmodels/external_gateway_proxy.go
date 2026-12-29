package localmodels

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// ExternalGatewayErrAirlockProxyRequired indicates Privacy Airlock is active
	// and a bare loopback connection to Magpie was refused fail-closed.
	ExternalGatewayErrAirlockProxyRequired = "EXTGW_AIRLOCK_PROXY_REQUIRED"
	// ExternalGatewayErrAirlockUnavailable indicates Privacy Airlock reported
	// active status without providing a usable configuration.
	ExternalGatewayErrAirlockUnavailable = "PRIVACY_AIRLOCK_UNAVAILABLE"
	// ExternalGatewayErrAirlockUnsupportedProtocol marks wire protocols (such as
	// Gemini /v1beta/*) blocked fail-closed while Privacy Airlock lacks parser support.
	ExternalGatewayErrAirlockUnsupportedProtocol = "PRIVACY_AIRLOCK_UNSUPPORTED_PROTOCOL"
	// ExternalGatewayErrUnsupportedProtocol marks unsupported wire protocols outside
	// the proxy's strict OpenAI/Anthropic whitelist when Airlock is off.
	ExternalGatewayErrUnsupportedProtocol = "EXTGW_UNSUPPORTED_PROTOCOL"
	// ExternalGatewayErrEndpointForbidden marks hard-blocked or non-whitelisted paths.
	ExternalGatewayErrEndpointForbidden = "EXTGW_ENDPOINT_FORBIDDEN"
	// ExternalGatewayErrUpstreamUnavailable marks a fail-fast loopback dial/redirect error.
	ExternalGatewayErrUpstreamUnavailable = "EXTGW_UPSTREAM_UNAVAILABLE"

	externalGatewayProxyTokenBytes = 32
	externalGatewayVaultSessBytes  = 16
	externalGatewayMaxActiveLeases = 2048
	externalGatewayUpstreamDialTTL = 10 * time.Second
)

var (
	// ErrExternalGatewayAirlockProxyRequired is returned when a caller tries to
	// resolve a bare Magpie endpoint while Privacy Airlock is active.
	ErrExternalGatewayAirlockProxyRequired = errors.New("privacy airlock requires routing external gateway traffic through the local proxy")
	// ErrExternalGatewayUnsupportedProtocol is returned fail-closed for Gemini
	// and other wire protocols lacking Privacy Airlock inspection support.
	ErrExternalGatewayUnsupportedProtocol = errors.New("external gateway protocol is not supported under active privacy airlock")
	// ErrExternalGatewayProxyClosed is returned when registering a lease on a closed proxy.
	ErrExternalGatewayProxyClosed = errors.New("external gateway proxy is closed")
	// ErrExternalGatewayLeaseLimit is returned when active operation leases reach the safety cap.
	ErrExternalGatewayLeaseLimit = errors.New("external gateway proxy active lease limit reached")
	// ErrExternalGatewaySelfLoop is returned when UpstreamPort matches the proxy's own bound port.
	ErrExternalGatewaySelfLoop = errors.New("external gateway upstream port cannot match proxy listening port")
)

type extgwContextKey int

const (
	extgwCtxKeyLease extgwContextKey = iota + 1
	extgwCtxKeyProtocolFamily
)

type extgwProtocolFamily string

const (
	extgwProtoOpenAI    extgwProtocolFamily = "openai"
	extgwProtoAnthropic extgwProtocolFamily = "anthropic"
)

// ExternalGatewayProxyOptions configures ExternalGatewayProxy.
type ExternalGatewayProxyOptions struct {
	// UpstreamPort is Magpie's loopback port on 127.0.0.1 (defaults to 3425).
	UpstreamPort int
	// Airlock supplies live Privacy Airlock activation state and config.
	Airlock AirlockProvider
	// Transport optionally overrides the upstream RoundTripper in tests.
	Transport http.RoundTripper
	// Now overrides the wall clock for deterministic audit record timestamps.
	Now func() time.Time
}

// ExternalGatewayOperationSpec configures one per-Operation capability lease on
// ExternalGatewayProxy.
type ExternalGatewayOperationSpec struct {
	Activity networkactivity.Scope
	// TaskID is the admitted Daemon Operation/Task identifier for verified
	// Privacy Airlock decision provenance.
	TaskID string
	// ShortAgentID must match ^[a-z0-9-]{1,48}$ (use NormalizeShortAgentID when
	// converting raw actor IDs). Required.
	ShortAgentID string
	// ConversationSessionID is an optional logical conversation/session ID that
	// is keyed-hashed with a per-proxy random salt into a stable, PII-free
	// X-Magpie-Session header value.
	ConversationSessionID string
}

type externalGatewayLeaseRecord struct {
	activity        networkactivity.Scope
	taskID          string
	originVerified  bool
	token           string
	vaultSessionID  string
	magpieSessionID string
	attributionKey  string
	createdAt       time.Time
}

// ExternalGatewayOperationLease exposes capability-authenticated loopback proxy
// URLs for a single Operation without ever disclosing Magpie's real port.
type ExternalGatewayOperationLease struct {
	proxy           *ExternalGatewayProxy
	token           string
	vaultSessionID  string
	magpieSessionID string
	attributionKey  string
	revokeOnce      sync.Once
}

// OpenAIBaseURL returns the capability-scoped OpenAI base URL (with /v1).
func (l *ExternalGatewayOperationLease) OpenAIBaseURL() string {
	if l == nil || l.proxy == nil {
		return ""
	}
	return fmt.Sprintf("http://%s/p/%s/v1", l.proxy.addr, l.token)
}

// TokenlessOpenAIBaseURL returns the tokenless loopback OpenAI base URL (with
// /v1) for runtimes that authenticate via an env-injected Bearer capability
// token rather than embedding the lease token in an on-disk config URL.
func (l *ExternalGatewayOperationLease) TokenlessOpenAIBaseURL() string {
	if l == nil || l.proxy == nil {
		return ""
	}
	return fmt.Sprintf("http://%s/v1", l.proxy.addr)
}

// CapabilityToken returns the 32-byte per-Operation capability token for
// env-only Authorization header authentication against TokenlessOpenAIBaseURL.
func (l *ExternalGatewayOperationLease) CapabilityToken() string {
	if l == nil {
		return ""
	}
	return l.token
}

// AnthropicBaseURL returns the capability-scoped Anthropic base URL (without /v1).
func (l *ExternalGatewayOperationLease) AnthropicBaseURL() string {
	if l == nil || l.proxy == nil {
		return ""
	}
	return fmt.Sprintf("http://%s/p/%s", l.proxy.addr, l.token)
}

// ProxyAddr returns the loopback host:port of the LingerX proxy (never Magpie's port).
func (l *ExternalGatewayOperationLease) ProxyAddr() string {
	if l == nil || l.proxy == nil {
		return ""
	}
	return l.proxy.addr
}

// AttributionKey returns the validated "magpie-lingerx-<short-agent-id>" key.
func (l *ExternalGatewayOperationLease) AttributionKey() string {
	if l == nil {
		return ""
	}
	return l.attributionKey
}

// MagpieSessionID returns the opaque, PII-free X-Magpie-Session value injected server-side.
func (l *ExternalGatewayOperationLease) MagpieSessionID() string {
	if l == nil {
		return ""
	}
	return l.magpieSessionID
}

// VaultSessionID returns the server-side opaque Privacy Airlock Vault scope.
func (l *ExternalGatewayOperationLease) VaultSessionID() string {
	if l == nil {
		return ""
	}
	return l.vaultSessionID
}

// Revoke invalidates this Operation's /p/<opToken>/ capability prefix. Idempotent.
func (l *ExternalGatewayOperationLease) Revoke() {
	if l == nil || l.proxy == nil {
		return
	}
	l.revokeOnce.Do(func() {
		l.proxy.revokeToken(l.token)
	})
}

// ExternalGatewayTargetRequest asks ResolveExternalGatewayTarget for safe
// per-Operation proxy endpoints honoring Airlock fail-closed policy.
type ExternalGatewayTargetRequest struct {
	RuntimeName string
	State       *ExternalGatewayState
	Airlock     AirlockProvider
	Proxy       *ExternalGatewayProxy
	Operation   ExternalGatewayOperationSpec
}

// ExternalGatewayTarget describes the resolved, capability-scoped endpoints for
// one Tier 1 Harness Operation. It never carries Magpie's raw upstream port.
type ExternalGatewayTarget struct {
	RuntimeName            string
	OpenAIBaseURL          string
	TokenlessOpenAIBaseURL string
	AnthropicBaseURL       string
	AttributionKey         string
	CapabilityToken        string
	AirlockActive          bool
	Lease                  *ExternalGatewayOperationLease
}

// ResolveExternalGatewayTarget mints a per-Operation capability lease for M1-B
// harness child_env injection while enforcing two Critical-1 invariants:
//  1. When Privacy Airlock is active, bare connections are forbidden (proxy != nil).
//  2. Gemini wire paths remain fail-closed until Privacy Airlock adds Gemini support.
func ResolveExternalGatewayTarget(req ExternalGatewayTargetRequest) (ExternalGatewayTarget, error) {
	rt := strings.ToLower(strings.TrimSpace(req.RuntimeName))
	if ExternalGatewayTierForRuntime(rt) != ExternalGatewayTier1 {
		return ExternalGatewayTarget{}, fmt.Errorf("%w: %q", ErrExternalGatewayInvalidRuntime, rt)
	}
	if !ExternalGatewayTakesOverRuntime(req.State, rt) {
		return ExternalGatewayTarget{}, nil
	}
	airlockActive := req.Airlock != nil && req.Airlock.AirlockActive()
	if rt == "gemini" {
		if airlockActive {
			return ExternalGatewayTarget{}, &ModelSourceError{
				Code:    ExternalGatewayErrAirlockUnsupportedProtocol,
				Message: "Privacy Airlock does not yet support the Gemini wire protocol; gateway forwarding is paused fail-closed.",
			}
		}
		return ExternalGatewayTarget{}, &ModelSourceError{
			Code:    ExternalGatewayErrUnsupportedProtocol,
			Message: "The Gemini wire protocol is not enabled on the local gateway proxy yet.",
		}
	}
	if req.Proxy == nil {
		if airlockActive {
			return ExternalGatewayTarget{}, &ModelSourceError{
				Code:      ExternalGatewayErrAirlockProxyRequired,
				Message:   "Privacy Airlock is active and requires the local multi-protocol gateway proxy before forwarding to Magpie.",
				Retryable: true,
			}
		}
		return ExternalGatewayTarget{}, &ModelSourceError{
			Code:      ExternalGatewayErrUpstreamUnavailable,
			Message:   "Local external gateway proxy is not running.",
			Retryable: true,
		}
	}
	lease, err := req.Proxy.RegisterOperation(req.Operation)
	if err != nil {
		return ExternalGatewayTarget{}, err
	}
	return ExternalGatewayTarget{
		RuntimeName:            rt,
		OpenAIBaseURL:          lease.OpenAIBaseURL(),
		TokenlessOpenAIBaseURL: lease.TokenlessOpenAIBaseURL(),
		AnthropicBaseURL:       lease.AnthropicBaseURL(),
		AttributionKey:         lease.AttributionKey(),
		CapabilityToken:        lease.CapabilityToken(),
		AirlockActive:          airlockActive,
		Lease:                  lease,
	}, nil
}

// ExternalGatewayProxy is the Airlock Plan B multi-protocol loopback reverse
// proxy placed in front of Magpie (Harness -> Airlock Proxy -> Magpie -> Cloud).
// It enforces per-Operation /p/<opToken>/ capability auth, server-side Vault
// session isolation, strict inference path whitelisting, dangerous endpoint
// blocking, dual-protocol attribution header injection, and PII-free
// X-Magpie-Session generation without exposing Magpie's real port to callers.
type ExternalGatewayProxy struct {
	addr         string
	boundPort    string
	sessionSalt  string
	airlock      AirlockProvider
	upstreamPort atomic.Int32
	server       *http.Server
	ownedTrans   *http.Transport
	now          func() time.Time
	auditSeq     atomic.Uint64

	mu     sync.RWMutex
	closed bool
	leases []*externalGatewayLeaseRecord
}

// StartExternalGatewayProxy starts a loopback-only multi-protocol proxy bound
// to 127.0.0.1:0 targeting http://127.0.0.1:<UpstreamPort>.
func StartExternalGatewayProxy(opts ExternalGatewayProxyOptions) (*ExternalGatewayProxy, error) {
	port := opts.UpstreamPort
	if port == 0 {
		port = ExternalGatewayDefaultPort
	}
	if !ValidExternalGatewayPort(port) {
		return nil, ErrExternalGatewayInvalidPort
	}
	salt, err := generateRandomHexToken(16)
	if err != nil {
		return nil, fmt.Errorf("initialize external gateway session salt: %w", err)
	}
	var ownedTrans *http.Transport
	baseTransport := opts.Transport
	if baseTransport == nil {
		t := http.DefaultTransport.(*http.Transport).Clone()
		// Always disable ambient proxy inheritance so HTTP(S)_PROXY cannot
		// bypass strict loopback DialContext checks.
		t.Proxy = nil
		t.DialContext = newStrictLoopbackDialContext(externalGatewayUpstreamDialTTL)
		ownedTrans = t
		baseTransport = t
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, &ModelSourceError{
			Code:      "EXTGW_PROXY_FAILED",
			Message:   "Could not bind a local loopback port for the external gateway proxy.",
			Retryable: true,
		}
	}
	boundAddr := listener.Addr().String()
	_, boundPort, _ := net.SplitHostPort(boundAddr)
	if strconv.Itoa(port) == boundPort {
		_ = listener.Close()
		if ownedTrans != nil {
			ownedTrans.CloseIdleConnections()
		}
		return nil, ErrExternalGatewaySelfLoop
	}

	p := &ExternalGatewayProxy{
		addr:        boundAddr,
		boundPort:   boundPort,
		sessionSalt: salt,
		airlock:     opts.Airlock,
		ownedTrans:  ownedTrans,
		now:         nowFn,
	}
	p.upstreamPort.Store(int32(port))

	rt := &dynamicExternalGatewayTransport{
		base:    networkactivity.DeviceTransport(cancelClosingRoundTripper{base: baseTransport}, "gateway", "unknown", true),
		airlock: opts.Airlock,
	}

	revProxy := &httputil.ReverseProxy{
		Transport:     rt,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			targetHost := net.JoinHostPort("127.0.0.1", strconv.Itoa(p.UpstreamPort()))
			targetBase := &url.URL{Scheme: "http", Host: targetHost}
			pr.SetURL(targetBase)
			pr.Out.Host = targetHost
			pr.Out.URL.Path = pr.In.URL.Path
			pr.Out.URL.RawPath = ""
			pr.Out.URL.RawQuery = pr.In.URL.RawQuery

			stripExternalGatewayClientHeaders(pr.Out.Header)
			pr.Out.Header.Del("Trailer")
			pr.Out.Trailer = nil

			if lease, ok := pr.In.Context().Value(extgwCtxKeyLease).(*externalGatewayLeaseRecord); ok && lease != nil {
				pr.Out.Header.Set(ExternalGatewayHeaderSession, lease.magpieSessionID)
				family, _ := pr.In.Context().Value(extgwCtxKeyProtocolFamily).(extgwProtocolFamily)
				if family == extgwProtoAnthropic {
					pr.Out.Header.Set("x-api-key", lease.attributionKey)
				} else {
					pr.Out.Header.Set("Authorization", "Bearer "+lease.attributionKey)
				}
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			if resp.StatusCode >= 300 && resp.StatusCode < 400 {
				return fmt.Errorf("upstream redirect (%d) is not allowed", resp.StatusCode)
			}
			if resp.StatusCode >= 400 && resp.Header.Get(privacy.HeaderAirlockAction) == string(privacy.ActionBlock) &&
				resp.Request != nil && (resp.Request.ContentLength != 0 || len(resp.Request.TransferEncoding) > 0) {
				resp.Header.Set("Connection", "close")
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() != nil {
				return
			}
			// Secret-free, port-free fail-fast error so Magpie's real port and
			// raw upstream transport errors never leak to sandboxed clients.
			if isUpstreamTimeoutError(err) {
				writeExternalGatewayJSONError(
					w, r,
					http.StatusGatewayTimeout,
					ExternalGatewayErrUpstreamUnavailable,
					"Local model gateway timed out.",
				)
				return
			}
			if errors.Is(err, context.Canceled) {
				writeExternalGatewayJSONError(
					w, r,
					http.StatusBadGateway,
					ExternalGatewayErrUpstreamUnavailable,
					"Local model gateway request was interrupted.",
				)
				return
			}
			writeExternalGatewayJSONError(
				w, r,
				http.StatusServiceUnavailable,
				ExternalGatewayErrUpstreamUnavailable,
				"Local model gateway is unreachable.",
			)
		},
	}

	server := &http.Server{
		Handler:           http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { p.serveHTTP(w, r, revProxy, rt) }),
		ReadHeaderTimeout: 30 * time.Second,
		ReadTimeout:       30 * time.Second,
	}
	p.server = server
	go func() {
		_ = server.Serve(listener)
	}()
	return p, nil
}

// GatewayURL returns the secret-free loopback root URL (without capability prefix).
func (p *ExternalGatewayProxy) GatewayURL() string {
	if p == nil {
		return ""
	}
	return "http://" + p.addr
}

// Addr returns the bound loopback host:port of the proxy (never Magpie's port).
func (p *ExternalGatewayProxy) Addr() string {
	if p == nil {
		return ""
	}
	return p.addr
}

// UpstreamPort returns the currently configured loopback Magpie port.
func (p *ExternalGatewayProxy) UpstreamPort() int {
	if p == nil {
		return 0
	}
	return int(p.upstreamPort.Load())
}

// SetUpstreamPort updates the loopback Magpie target port without tearing down
// active listener bindings. Rejects ports outside [1, 65535] and rejects self-loops
// against the proxy's own listening port.
func (p *ExternalGatewayProxy) SetUpstreamPort(port int) error {
	if p == nil {
		return ErrExternalGatewayProxyClosed
	}
	if !ValidExternalGatewayPort(port) {
		return ErrExternalGatewayInvalidPort
	}
	if p.boundPort != "" && strconv.Itoa(port) == p.boundPort {
		return ErrExternalGatewaySelfLoop
	}
	p.upstreamPort.Store(int32(port))
	return nil
}

// ActiveLeaseCount returns the number of currently registered operation leases.
func (p *ExternalGatewayProxy) ActiveLeaseCount() int {
	if p == nil {
		return 0
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.leases)
}

// RegisterOperation allocates an isolated 32-byte /p/<opToken>/ capability lease
// bound to its own opaque Vault session ID, PII-free X-Magpie-Session token,
// and validated magpie-lingerx-<short-agent-id> attribution key.
func (p *ExternalGatewayProxy) RegisterOperation(spec ExternalGatewayOperationSpec) (*ExternalGatewayOperationLease, error) {
	if p == nil {
		return nil, ErrExternalGatewayProxyClosed
	}
	attributionKey, err := FormatExternalGatewayAttributionKey(spec.ShortAgentID)
	if err != nil {
		return nil, err
	}
	opToken, err := generateRandomHexToken(externalGatewayProxyTokenBytes)
	if err != nil {
		return nil, fmt.Errorf("generate operation capability token: %w", err)
	}
	vaultHex, err := generateRandomHexToken(externalGatewayVaultSessBytes)
	if err != nil {
		return nil, fmt.Errorf("generate vault session id: %w", err)
	}
	magpieSess, err := p.deriveMagpieSessionID(spec.ConversationSessionID)
	if err != nil {
		return nil, err
	}
	activity := spec.Activity
	activity.Room = strings.TrimSpace(activity.Room)
	activity.Turn = strings.TrimSpace(activity.Turn)
	taskID := strings.TrimSpace(spec.TaskID)
	rec := &externalGatewayLeaseRecord{
		activity:        activity,
		taskID:          taskID,
		originVerified:  activity.Room != "" || activity.Turn != "" || taskID != "",
		token:           opToken,
		vaultSessionID:  "extgw-op-" + vaultHex,
		magpieSessionID: magpieSess,
		attributionKey:  attributionKey,
		createdAt:       p.now().UTC(),
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, ErrExternalGatewayProxyClosed
	}
	if len(p.leases) >= externalGatewayMaxActiveLeases {
		p.mu.Unlock()
		return nil, ErrExternalGatewayLeaseLimit
	}
	p.leases = append(p.leases, rec)
	p.mu.Unlock()

	return &ExternalGatewayOperationLease{
		proxy:           p,
		token:           opToken,
		vaultSessionID:  rec.vaultSessionID,
		magpieSessionID: rec.magpieSessionID,
		attributionKey:  rec.attributionKey,
	}, nil
}

func (p *ExternalGatewayProxy) deriveMagpieSessionID(conversationID string) (string, error) {
	trimmed := strings.TrimSpace(conversationID)
	if trimmed == "" {
		raw, err := generateRandomHexToken(12)
		if err != nil {
			return "", fmt.Errorf("generate magpie session id: %w", err)
		}
		return "lingerx-" + raw, nil
	}
	sum := sha256.Sum256([]byte(p.sessionSalt + "\x00" + trimmed))
	return "lingerx-" + hex.EncodeToString(sum[:12]), nil
}

func (p *ExternalGatewayProxy) lookupLease(candidate string) (*externalGatewayLeaseRecord, bool) {
	if len(candidate) != externalGatewayProxyTokenBytes*2 {
		return nil, false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.closed {
		return nil, false
	}
	var matched *externalGatewayLeaseRecord
	candBytes := []byte(candidate)
	for _, rec := range p.leases {
		if subtle.ConstantTimeCompare(candBytes, []byte(rec.token)) == 1 {
			matched = rec
		}
	}
	return matched, matched != nil
}

func (p *ExternalGatewayProxy) purgeVaultSessions(sessionIDs ...string) {
	if p == nil || p.airlock == nil || len(sessionIDs) == 0 {
		return
	}
	cfg := p.airlock.AirlockConfig()
	if cfg == nil || cfg.Vault == nil {
		return
	}
	for _, id := range sessionIDs {
		if id != "" {
			cfg.Vault.Purge(id)
		}
	}
}

func (p *ExternalGatewayProxy) revokeToken(token string) {
	var purgedSession string
	p.mu.Lock()
	tokBytes := []byte(token)
	for i, rec := range p.leases {
		if subtle.ConstantTimeCompare(tokBytes, []byte(rec.token)) == 1 {
			purgedSession = rec.vaultSessionID
			last := len(p.leases) - 1
			p.leases[i] = p.leases[last]
			p.leases[last] = nil
			p.leases = p.leases[:last]
			break
		}
	}
	p.mu.Unlock()
	if purgedSession != "" {
		p.purgeVaultSessions(purgedSession)
	}
}

// Close revokes all active leases, purges their Privacy Airlock Vault sessions,
// and shuts down the loopback proxy listener.
func (p *ExternalGatewayProxy) Close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.closed = true
	sessions := make([]string, 0, len(p.leases))
	for _, rec := range p.leases {
		if rec != nil && rec.vaultSessionID != "" {
			sessions = append(sessions, rec.vaultSessionID)
		}
	}
	clear(p.leases)
	p.leases = nil
	p.mu.Unlock()
	p.purgeVaultSessions(sessions...)

	if p.server != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := p.server.Shutdown(ctx); err != nil {
			_ = p.server.Close()
		}
	}
	if p.ownedTrans != nil {
		p.ownedTrans.CloseIdleConnections()
	}
}

func (p *ExternalGatewayProxy) serveHTTP(
	w http.ResponseWriter,
	r *http.Request,
	revProxy *httputil.ReverseProxy,
	rt *dynamicExternalGatewayTransport,
) {
	if !isExternalGatewayLoopbackHost(r.Host, p.boundPort) {
		writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Forbidden host.")
		return
	}
	if len(r.Header.Values("Origin")) > 0 {
		writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Cross-origin requests are not allowed.")
		return
	}
	if len(r.Header.Values("Upgrade")) > 0 {
		w.Header().Set("Connection", "close")
		writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Protocol upgrade requests are not allowed.")
		return
	}
	if isBrowserFetchRequest(r) {
		writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Browser fetch requests are not allowed.")
		return
	}

	rawPath := r.URL.EscapedPath()
	if hasUnsafeProxyPathSyntax(rawPath) || hasUnsafeProxyPathSyntax(r.RequestURI) {
		writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Path traversal or encoded slashes are not allowed.")
		return
	}

	if rawPath == "/health" {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeProxyMethodNotAllowed(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
		return
	}

	candidateToken, strippedPath, ok := splitCapabilityPath(rawPath)
	if !ok {
		if headerToken, hasHeader := extractHeaderCapabilityToken(r); hasHeader && isDirectCapabilityPath(rawPath) {
			candidateToken = headerToken
			strippedPath = rawPath
			ok = true
		}
	}
	if !ok {
		writeExternalGatewayJSONError(w, r, http.StatusUnauthorized, "EXTGW_UNAUTHORIZED", "Missing or malformed operation capability token.")
		return
	}
	lease, valid := p.lookupLease(candidateToken)
	if !valid {
		writeExternalGatewayJSONError(w, r, http.StatusUnauthorized, "EXTGW_UNAUTHORIZED", "Operation capability token is invalid or revoked.")
		return
	}

	// Magpie listens on 127.0.0.1 but proxies to cloud model vendors; under
	// Air-Gapped Mode refuse fail-closed with 0 bytes forwarded upstream.
	if airgap.Enabled() {
		airgap.RecordBlocked(&networkactivity.Device, lease.activity, "gateway", "prompt", "localhost")
		writeExternalGatewayJSONError(
			w, r,
			http.StatusForbidden,
			airgap.ErrorCodeCloudModelBlocked,
			"Air-Gapped Mode is active: external cloud model gateways are blocked. Switch to a local model to continue.",
		)
		return
	}

	airlockActive := p.airlock != nil && p.airlock.AirlockActive()

	// Hard-block dangerous Magpie management, native passthrough, usage exfiltration/
	// injection, and MCP hub endpoints before any other dispatch.
	if isForbiddenMagpiePath(strippedPath) {
		writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Requested gateway management endpoint is blocked.")
		return
	}

	// Gemini wire paths fail closed until Privacy Airlock implements Gemini parsing.
	if isGeminiGatewayPath(strippedPath) {
		if airlockActive {
			p.emitBlockedAudit(lease.vaultSessionID, strippedPath, "unsupported_protocol_gemini")
			w.Header().Set(privacy.HeaderAirlockAction, string(privacy.ActionBlock))
			w.Header().Set(privacy.HeaderSessionID, lease.vaultSessionID)
			writeExternalGatewayJSONError(
				w, r,
				http.StatusForbidden,
				ExternalGatewayErrAirlockUnsupportedProtocol,
				"Privacy Airlock does not yet support the Gemini wire protocol; forwarding blocked fail-closed.",
			)
			return
		}
		writeExternalGatewayJSONError(
			w, r,
			http.StatusForbidden,
			ExternalGatewayErrUnsupportedProtocol,
			"The Gemini wire protocol is not enabled on the local gateway proxy.",
		)
		return
	}

	var (
		wireProto privacy.WireProtocol
		family    extgwProtocolFamily
		rawQuery  string
	)
	switch strippedPath {
	case "/v1/models":
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeProxyMethodNotAllowed(w, r)
			return
		}
		// Reject ?kind=all (case-insensitive, e.g. ?KIND=all) or any non-chat kind
		// query so image/video/embedding models cannot be requested via the chat proxy,
		// and clear all query parameters before forwarding upstream.
		if r.URL.RawQuery != "" {
			q, parseErr := url.ParseQuery(r.URL.RawQuery)
			if parseErr != nil {
				writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Malformed query parameters are not allowed on this proxy.")
				return
			}
			for key, vals := range q {
				if strings.EqualFold(key, "kind") {
					for _, kindVal := range vals {
						norm := strings.ToLower(strings.TrimSpace(kindVal))
						if norm != "" && norm != "chat" {
							writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Non-chat model kinds are disabled on this proxy.")
							return
						}
					}
				}
			}
			rawQuery = ""
		}
		family = extgwProtoOpenAI
	case "/v1/chat/completions":
		if r.Method != http.MethodPost {
			writeProxyMethodNotAllowed(w, r)
			return
		}
		wireProto = privacy.ProtocolOpenAIChat
		family = extgwProtoOpenAI
	case "/v1/responses":
		if r.Method != http.MethodPost {
			writeProxyMethodNotAllowed(w, r)
			return
		}
		wireProto = privacy.ProtocolOpenAIResponses
		family = extgwProtoOpenAI
	case "/v1/messages", "/v1/messages/count_tokens":
		if r.Method != http.MethodPost {
			writeProxyMethodNotAllowed(w, r)
			return
		}
		// Exact query whitelist for Claude Code Anthropic beta calls (?beta=true);
		// all other query parameters are dropped.
		if r.URL.RawQuery != "" {
			if q, parseErr := url.ParseQuery(r.URL.RawQuery); parseErr == nil {
				if vals, ok := q["beta"]; ok && len(vals) == 1 && vals[0] == "true" {
					rawQuery = "beta=true"
				}
			}
		}
		wireProto = privacy.ProtocolAnthropicMessages
		family = extgwProtoAnthropic
	default:
		if airlockActive && r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
			p.emitBlockedAudit(lease.vaultSessionID, strippedPath, "unsupported_protocol")
			w.Header().Set(privacy.HeaderAirlockAction, string(privacy.ActionBlock))
			w.Header().Set(privacy.HeaderSessionID, lease.vaultSessionID)
			writeExternalGatewayJSONError(
				w, r,
				http.StatusForbidden,
				ExternalGatewayErrAirlockUnsupportedProtocol,
				"Unrecognized gateway endpoint blocked fail-closed while Privacy Airlock is active.",
			)
			return
		}
		writeExternalGatewayJSONError(w, r, http.StatusForbidden, ExternalGatewayErrEndpointForbidden, "Endpoint is not on the local gateway proxy whitelist.")
		return
	}

	reqCtx := networkactivity.Device.WithScope(r.Context(), lease.activity, nil)
	reqCtx = context.WithValue(reqCtx, extgwCtxKeyLease, lease)
	reqCtx = context.WithValue(reqCtx, extgwCtxKeyProtocolFamily, family)
	reqCtx = privacy.WithAuditEndpoint(reqCtx, strippedPath)
	if lease.originVerified {
		reqCtx = privacy.WithRequestOrigin(reqCtx, privacy.RequestOrigin{
			RoomID:   lease.activity.Room,
			RunID:    lease.activity.Turn,
			TaskID:   lease.taskID,
			Verified: true,
		})
	}
	if wireProto != "" {
		reqCtx = privacy.WithWireProtocol(reqCtx, wireProto)
	}

	// Strip /p/<opToken> before forwarding or auditing so capability tokens
	// never leave the proxy boundary.
	cleanReq := r.Clone(reqCtx)
	cleanReq.URL.Path = strippedPath
	cleanReq.URL.RawPath = ""
	cleanReq.URL.RawQuery = rawQuery
	cleanReq.RequestURI = ""
	if airlockRT, active, unavailable := rt.resolveAirlockRoundTripper(); active {
		if unavailable {
			if len(r.Header.Values("Trailer")) > 0 || len(r.Trailer) > 0 ||
				((cleanReq.Method == http.MethodGet || cleanReq.Method == http.MethodHead || cleanReq.Method == http.MethodOptions) &&
					(cleanReq.ContentLength != 0 || len(cleanReq.TransferEncoding) > 0)) {
				w.Header().Set("Connection", "close")
				closeProxyConnIfUnread(w, cleanReq)
				if r.Context().Err() != nil {
					http.Error(w, "request canceled while inspecting payload", http.StatusRequestTimeout)
					return
				}
				w.Header().Set(privacy.HeaderAirlockAction, string(privacy.ActionBlock))
				writeExternalGatewayJSONError(
					w, cleanReq,
					http.StatusServiceUnavailable,
					ExternalGatewayErrAirlockUnavailable,
					"Privacy Airlock is active but its configuration is unavailable; forwarding blocked fail-closed.",
				)
				return
			}
		} else {
			targetHost := net.JoinHostPort("127.0.0.1", strconv.Itoa(p.UpstreamPort()))
			targetBase := &url.URL{Scheme: "http", Host: targetHost}
			var handled bool
			cleanReq, handled = airlockRT.PrepareServerRequest(w, r, cleanReq, targetBase)
			if handled {
				return
			}
		}
	}
	cleanReq = privacy.DetachServerProxyRequestBody(cleanReq)
	revProxy.ServeHTTP(w, cleanReq)
}

func (p *ExternalGatewayProxy) emitBlockedAudit(vaultSessionID, endpoint, reason string) {
	if p.airlock == nil {
		return
	}
	cfg := p.airlock.AirlockConfig()
	if cfg == nil || cfg.AuditSink == nil {
		return
	}
	now := p.now().UTC()
	cfg.AuditSink.Record(privacy.AuditRecord{
		ID:            fmt.Sprintf("extgw-block-%d-%d", now.UnixMilli(), p.auditSeq.Add(1)),
		Timestamp:     now,
		SessionID:     vaultSessionID,
		Protocol:      privacy.ProtocolUnknown,
		Endpoint:      endpoint,
		Action:        privacy.ActionBlock,
		EntityCounts:  map[privacy.EntityCategory]int{},
		BlockedReason: reason,
	})
}

type airlockTransportCacheKey struct {
	detector        *privacy.HybridDetector
	policy          *privacy.PolicyEngine
	vault           *privacy.Vault
	auditSinkType   reflect.Type
	auditSinkPtr    uintptr
	auditSinkValid  bool
	resolverPtr     uintptr
	clockPtr        uintptr
	maxPayloadBytes int64
}

func makeAirlockTransportCacheKey(cfg *privacy.AirlockConfig) (airlockTransportCacheKey, bool) {
	key := airlockTransportCacheKey{
		detector:        cfg.Detector,
		policy:          cfg.Policy,
		vault:           cfg.Vault,
		maxPayloadBytes: cfg.MaxPayloadBytes,
	}
	if cfg.AuditSink != nil {
		rv := reflect.ValueOf(cfg.AuditSink)
		key.auditSinkType = rv.Type()
		switch rv.Kind() {
		case reflect.Pointer, reflect.Map, reflect.Slice, reflect.Chan, reflect.Func, reflect.UnsafePointer:
			key.auditSinkPtr = rv.Pointer()
			key.auditSinkValid = true
		default:
			return airlockTransportCacheKey{}, false
		}
	}
	if cfg.DecisionResolver != nil {
		key.resolverPtr = reflect.ValueOf(cfg.DecisionResolver).Pointer()
	}
	if cfg.Clock != nil {
		key.clockPtr = reflect.ValueOf(cfg.Clock).Pointer()
	}
	return key, true
}

func extgwLeaseVaultSessionID(r *http.Request) string {
	if lease, ok := r.Context().Value(extgwCtxKeyLease).(*externalGatewayLeaseRecord); ok && lease != nil {
		return lease.vaultSessionID
	}
	return ""
}

type dynamicExternalGatewayTransport struct {
	base    http.RoundTripper
	airlock AirlockProvider

	mu        sync.Mutex
	hasCached bool
	cachedKey airlockTransportCacheKey
	cachedRT  *privacy.AirlockRoundTripper
}

func (t *dynamicExternalGatewayTransport) resolveAirlockRoundTripper() (airlockRT *privacy.AirlockRoundTripper, active bool, unavailable bool) {
	if t == nil || t.airlock == nil || !t.airlock.AirlockActive() {
		return nil, false, false
	}
	cfg := t.airlock.AirlockConfig()
	if cfg == nil || cfg.Policy == nil || cfg.Detector == nil || cfg.Vault == nil {
		return nil, true, true
	}
	if key, cacheable := makeAirlockTransportCacheKey(cfg); cacheable {
		t.mu.Lock()
		if t.hasCached && t.cachedKey == key && t.cachedRT != nil {
			rt := t.cachedRT
			t.mu.Unlock()
			return rt, true, false
		}
		copied := *cfg
		copied.DefaultProtocol = privacy.ProtocolUnknown
		copied.SessionIDFunc = extgwLeaseVaultSessionID
		rt := privacy.NewAirlockRoundTripper(t.base, copied)
		t.cachedKey = key
		t.cachedRT = rt
		t.hasCached = true
		t.mu.Unlock()
		return rt, true, false
	}
	copied := *cfg
	// Never default an unknown protocol when routing multi-protocol gateway traffic.
	copied.DefaultProtocol = privacy.ProtocolUnknown
	// Always scope Vault entries to the server-side per-Operation lease session ID,
	// ignoring any client-supplied X-Linger-Privacy-Session header.
	copied.SessionIDFunc = extgwLeaseVaultSessionID
	return privacy.NewAirlockRoundTripper(t.base, copied), true, false
}

func (t *dynamicExternalGatewayTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	airlockRT, active, unavailable := t.resolveAirlockRoundTripper()
	if !active {
		return t.base.RoundTrip(req)
	}
	if unavailable {
		// Fail closed: never allow an uninspected bare request or fallback default
		// PolicyEngine when Airlock claims active with an incomplete config.
		payload, _ := json.Marshal(map[string]any{
			"error": map[string]any{
				"code":    ExternalGatewayErrAirlockUnavailable,
				"message": "Privacy Airlock is active but its configuration is unavailable; forwarding blocked fail-closed.",
			},
		})
		hdr := http.Header{
			"Content-Type":              []string{"application/json"},
			privacy.HeaderAirlockAction: []string{string(privacy.ActionBlock)},
		}
		return &http.Response{
			StatusCode:    http.StatusServiceUnavailable,
			Status:        "503 Service Unavailable",
			Header:        hdr,
			Body:          io.NopCloser(bytes.NewReader(payload)),
			ContentLength: int64(len(payload)),
			Request:       req,
		}, nil
	}
	return airlockRT.RoundTrip(req)
}

func splitCapabilityPath(rawPath string) (token, rest string, ok bool) {
	after, hasPrefix := strings.CutPrefix(rawPath, "/p/")
	if !hasPrefix {
		return "", "", false
	}
	tok, tail, hasSlash := strings.Cut(after, "/")
	if !hasSlash || tok == "" || tail == "" {
		return "", "", false
	}
	return tok, "/" + tail, true
}

func isDirectCapabilityPath(rawPath string) bool {
	return strings.HasPrefix(rawPath, "/v1/") && !strings.HasPrefix(rawPath, "/p/")
}

func extractHeaderCapabilityToken(r *http.Request) (string, bool) {
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
		if scheme, token, ok := strings.Cut(auth, " "); ok && strings.EqualFold(strings.TrimSpace(scheme), "Bearer") {
			trimmed := strings.TrimSpace(token)
			if len(trimmed) == externalGatewayProxyTokenBytes*2 {
				return trimmed, true
			}
		}
	}
	if apiKey := strings.TrimSpace(r.Header.Get("x-api-key")); len(apiKey) == externalGatewayProxyTokenBytes*2 {
		return apiKey, true
	}
	return "", false
}

func hasUnsafeProxyPathSyntax(raw string) bool {
	if raw == "" {
		return false
	}
	pathPart := raw
	if q := strings.IndexByte(pathPart, '?'); q >= 0 {
		pathPart = pathPart[:q]
	}
	lower := strings.ToLower(pathPart)
	if strings.Contains(lower, "..") ||
		strings.Contains(lower, "//") ||
		strings.Contains(lower, "\\") ||
		strings.Contains(lower, "%2e") ||
		strings.Contains(lower, "%2f") ||
		strings.Contains(lower, "%5c") ||
		strings.Contains(lower, "\x00") {
		return true
	}
	return false
}

func isForbiddenMagpiePath(path string) bool {
	lower := strings.ToLower(path)
	return lower == "/v1/magpie" ||
		strings.HasPrefix(lower, "/v1/magpie/") ||
		lower == "/mcp" ||
		strings.HasPrefix(lower, "/mcp/") ||
		lower == "/api" ||
		strings.HasPrefix(lower, "/api/")
}

func isGeminiGatewayPath(path string) bool {
	lower := strings.ToLower(path)
	return lower == "/v1beta" || strings.HasPrefix(lower, "/v1beta/")
}

func writeExternalGatewayJSONError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	closeProxyConnIfUnread(w, r)
	body, _ := json.Marshal(map[string]any{
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}
