package mcpproxy

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
)

var validCredentialServerIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

const (
	defaultCredentialSessionTTL = 12 * time.Hour
	credentialRoutePrefix       = "/mcp/s/"
)

// CredentialServerSpec configures one external HTTP/SSE MCP server whose real
// authentication headers remain strictly inside CredentialProxy and are never
// exposed to Agent processes, prompts, or environment variables.
type CredentialServerSpec struct {
	ID          string
	Name        string
	Transport   string // "streamable_http" (default) or "sse"
	UpstreamURL string
	AuthHeaders map[string]string
	ExpiresAt   time.Time
}

// ProxyEndpoint is the secret-free loopback endpoint returned to an Agent
// runtime. It carries only the ephemeral session token valid against the local
// 127.0.0.1 proxy, never the real upstream credentials.
type ProxyEndpoint struct {
	ID           string
	Name         string
	Transport    string
	LocalURL     string
	SessionToken string
	ExpiresAt    time.Time
}

// MCPConfigEntry formats the endpoint for a Runtime's {"mcpServers":{...}}
// document without revealing any upstream secret.
func (e ProxyEndpoint) MCPConfigEntry() map[string]any {
	kind := "http"
	if strings.EqualFold(e.Transport, "sse") {
		kind = "sse"
	}
	return map[string]any{
		"type": kind,
		"url":  e.LocalURL,
		"headers": map[string]any{
			"Authorization": "Bearer " + e.SessionToken,
		},
	}
}

// CredentialProxyOption customizes a CredentialProxy instance.
type CredentialProxyOption func(*credentialProxyConfig)

type credentialProxyConfig struct {
	allowUnsafeTargetsForTest bool
	requestTimeout            time.Duration
	now                       func() time.Time
	baselineStore             *ToolBaselineStore
}

// WithAllowUnsafeTargetsForTest permits plain HTTP and loopback upstreams in
// unit tests. Production callers must never enable this option.
func WithAllowUnsafeTargetsForTest() CredentialProxyOption {
	return func(cfg *credentialProxyConfig) {
		cfg.allowUnsafeTargetsForTest = true
	}
}

// WithCredentialProxyTimeout overrides the per-request upstream timeout.
func WithCredentialProxyTimeout(timeout time.Duration) CredentialProxyOption {
	return func(cfg *credentialProxyConfig) {
		if timeout > 0 {
			cfg.requestTimeout = timeout
		}
	}
}

// WithCredentialProxyClock overrides the wall clock used for token expiry checks.
func WithCredentialProxyClock(now func() time.Time) CredentialProxyOption {
	return func(cfg *credentialProxyConfig) {
		if now != nil {
			cfg.now = now
		}
	}
}

type credentialRoute struct {
	id          string
	name        string
	transport   string
	upstream    *url.URL
	authHeaders http.Header
	tokenDigest [sha256.Size]byte
	expiresAt   time.Time
	ctx         context.Context
	cancel      context.CancelFunc
	slots       chan struct{}
	baseline    *proxyBaselineGuard
}

// CredentialProxy exposes a loopback-only HTTP/SSE MCP proxy on 127.0.0.1 that
// authenticates Agent requests with short-lived session tokens, dynamically
// injects encrypted upstream credentials at the forwarding layer, enforces
// dial-time SSRF rules, and immediately cancels in-flight requests on revoke.
type CredentialProxy struct {
	cfg       credentialProxyConfig
	listener  net.Listener
	server    *http.Server
	client    *http.Client
	baseURL   string
	rootCtx   context.Context
	cancelAll context.CancelFunc

	mu     sync.RWMutex
	routes map[string]*credentialRoute
	closed bool
}

// NewCredentialProxy starts a loopback MCP credential-injection proxy bound to
// an ephemeral 127.0.0.1 port.
func NewCredentialProxy(opts ...CredentialProxyOption) (*CredentialProxy, error) {
	cfg := credentialProxyConfig{
		requestTimeout: requestTimeout,
		now:            time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	rootCtx, cancelAll := context.WithCancel(context.Background())
	transport := NewSSRFGuardedTransport(cfg.allowUnsafeTargetsForTest)
	p := &CredentialProxy{
		cfg:      cfg,
		listener: listener,
		baseURL:  "http://" + listener.Addr().String(),
		client: &http.Client{
			Transport: transport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("external MCP redirect is forbidden")
			},
		},
		rootCtx:   rootCtx,
		cancelAll: cancelAll,
		routes:    make(map[string]*credentialRoute),
	}
	p.server = &http.Server{
		Handler:           http.HandlerFunc(p.serveHTTP),
		ReadHeaderTimeout: 2 * time.Second,
	}
	go func() { _ = p.server.Serve(listener) }()
	return p, nil
}

// Register creates or replaces a zero-secret loopback proxy route for spec and
// returns the ephemeral session-token endpoint safe to hand to an Agent.
func (p *CredentialProxy) Register(spec CredentialServerSpec) (ProxyEndpoint, error) {
	if p == nil {
		return ProxyEndpoint{}, errors.New("credential proxy is nil")
	}
	id := strings.TrimSpace(spec.ID)
	if !validCredentialServerIDPattern.MatchString(id) {
		return ProxyEndpoint{}, errors.New("external MCP server ID is invalid")
	}
	if err := ValidateMCPServerName(spec.Name); err != nil {
		return ProxyEndpoint{}, err
	}
	transportKind := strings.ToLower(strings.TrimSpace(spec.Transport))
	if transportKind == "" {
		transportKind = "streamable_http"
	}
	if transportKind != "streamable_http" && transportKind != "sse" {
		return ProxyEndpoint{}, fmt.Errorf("unsupported HTTP MCP transport %q", spec.Transport)
	}
	upstream, err := ValidateExternalMCPURL(spec.UpstreamURL, p.cfg.allowUnsafeTargetsForTest)
	if err != nil {
		return ProxyEndpoint{}, err
	}
	authHeaders, err := sanitizeAuthHeaders(spec.AuthHeaders)
	if err != nil {
		return ProxyEndpoint{}, err
	}
	now := p.cfg.now()
	expiresAt := spec.ExpiresAt
	if expiresAt.IsZero() {
		expiresAt = now.Add(defaultCredentialSessionTTL)
	}
	if !expiresAt.After(now) {
		return ProxyEndpoint{}, errors.New("external MCP session expiry must be in the future")
	}
	token, digest, err := generateSessionToken()
	if err != nil {
		return ProxyEndpoint{}, err
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return ProxyEndpoint{}, errors.New("credential proxy is closed")
	}
	// Evict any expired routes on registration so stale upstream secrets do
	// not accumulate in memory.
	var evicted []*credentialRoute
	for existingID, existing := range p.routes {
		if existingID == id || !existing.expiresAt.After(now) {
			evicted = append(evicted, existing)
			delete(p.routes, existingID)
		}
	}
	routeCtx, cancel := context.WithCancel(p.rootCtx)
	route := &credentialRoute{
		id:          id,
		name:        spec.Name,
		transport:   transportKind,
		upstream:    upstream,
		authHeaders: authHeaders,
		tokenDigest: digest,
		expiresAt:   expiresAt,
		ctx:         routeCtx,
		cancel:      cancel,
		slots:       make(chan struct{}, maxActiveRequests),
	}
	route.baseline = newCredentialRouteBaselineGuard(p.cfg.baselineStore, route)
	p.routes[id] = route
	p.mu.Unlock()
	for _, old := range evicted {
		old.cancel()
	}

	return ProxyEndpoint{
		ID:           id,
		Name:         spec.Name,
		Transport:    transportKind,
		LocalURL:     p.baseURL + credentialRoutePrefix + url.PathEscape(id),
		SessionToken: token,
		ExpiresAt:    expiresAt,
	}, nil
}

// Revoke removes serverID from the proxy and immediately cancels all in-flight
// HTTP and SSE requests associated with it. It returns true when an active
// route was revoked.
func (p *CredentialProxy) Revoke(serverID string) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	route := p.routes[serverID]
	if route != nil {
		delete(p.routes, serverID)
	}
	p.mu.Unlock()
	if route == nil {
		return false
	}
	route.cancel()
	return true
}

// revokeRouteIfCurrent removes expected from p.routes only if it is still the
// exact route instance registered under serverID, preventing an expired stale
// request from revoking a newer replacement route registered concurrently.
func (p *CredentialProxy) revokeRouteIfCurrent(serverID string, expected *credentialRoute) bool {
	if p == nil || expected == nil {
		return false
	}
	p.mu.Lock()
	matched := p.routes[serverID] == expected
	if matched {
		delete(p.routes, serverID)
	}
	p.mu.Unlock()
	if !matched {
		return false
	}
	expected.cancel()
	return true
}

// Close terminates all active routes, cancels every in-flight upstream stream,
// and shuts down the loopback listener.
func (p *CredentialProxy) Close() error {
	if p == nil {
		return nil
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	routes := make([]*credentialRoute, 0, len(p.routes))
	for _, r := range p.routes {
		routes = append(routes, r)
	}
	p.routes = make(map[string]*credentialRoute)
	p.mu.Unlock()

	for _, r := range routes {
		r.cancel()
	}
	p.cancelAll()
	p.client.CloseIdleConnections()
	err := p.server.Close()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (p *CredentialProxy) lookupRoute(id string) *credentialRoute {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.closed {
		return nil
	}
	return p.routes[id]
}

func (p *CredentialProxy) serveHTTP(writer http.ResponseWriter, request *http.Request) {
	if !strings.HasPrefix(request.URL.Path, credentialRoutePrefix) {
		writer.WriteHeader(http.StatusNotFound)
		return
	}
	serverID := strings.TrimPrefix(request.URL.Path, credentialRoutePrefix)
	if serverID == "" || strings.Contains(serverID, "/") {
		writer.WriteHeader(http.StatusNotFound)
		return
	}
	route := p.lookupRoute(serverID)
	if route == nil {
		writer.WriteHeader(http.StatusNotFound)
		return
	}
	if !route.expiresAt.After(p.cfg.now()) {
		p.revokeRouteIfCurrent(serverID, route)
		writer.WriteHeader(http.StatusUnauthorized)
		return
	}
	if !verifyBearerSessionToken(request.Header.Get("Authorization"), route.tokenDigest) {
		writer.WriteHeader(http.StatusUnauthorized)
		return
	}
	if request.Method != http.MethodGet && request.Method != http.MethodPost && request.Method != http.MethodDelete {
		writer.Header().Set("Allow", "GET, POST, DELETE")
		writer.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if request.Method == http.MethodPost && mediaType(request.Header.Get("Content-Type")) != "application/json" {
		writer.WriteHeader(http.StatusUnsupportedMediaType)
		return
	}
	select {
	case route.slots <- struct{}{}:
		defer func() { <-route.slots }()
	default:
		writer.WriteHeader(http.StatusServiceUnavailable)
		return
	}

	body, err := readBodyWithContext(route.ctx, request)
	if err != nil {
		if errors.Is(err, errBodyLimit) {
			writer.WriteHeader(http.StatusRequestEntityTooLarge)
		} else if route.ctx.Err() != nil {
			writer.WriteHeader(http.StatusServiceUnavailable)
		} else {
			writer.WriteHeader(http.StatusBadGateway)
		}
		return
	}
	blockBaseline, interceptBaselineList, baselineRPC := route.baseline.shouldInterceptRequest(request.Method, body)
	if blockBaseline {
		route.baseline.writeBlockedRPC(writer, baselineRPC.singleRPCID)
		return
	}

	upstreamCtx, cancel := context.WithCancel(route.ctx)
	defer cancel()
	stopClient := context.AfterFunc(request.Context(), cancel)
	defer stopClient()
	// Non-GET requests use a bounded timeout; GET SSE streams stay open until
	// the route is revoked, expires, or the client disconnects.
	if request.Method != http.MethodGet {
		var timeoutCancel context.CancelFunc
		upstreamCtx, timeoutCancel = context.WithTimeout(upstreamCtx, p.cfg.requestTimeout)
		defer timeoutCancel()
	}
	remaining := route.expiresAt.Sub(p.cfg.now())
	if remaining <= 0 {
		p.revokeRouteIfCurrent(serverID, route)
		writer.WriteHeader(http.StatusUnauthorized)
		return
	}
	var expCancel context.CancelFunc
	upstreamCtx, expCancel = context.WithTimeout(upstreamCtx, remaining)
	defer expCancel()

	targetURL := *route.upstream
	if request.URL.RawQuery != "" {
		if targetURL.RawQuery == "" {
			targetURL.RawQuery = request.URL.RawQuery
		} else {
			targetURL.RawQuery += "&" + request.URL.RawQuery
		}
	}
	var bodyReader io.Reader
	if len(body) > 0 {
		bodyReader = bytes.NewReader(body)
	}
	upstreamReq, err := http.NewRequestWithContext(upstreamCtx, request.Method, targetURL.String(), bodyReader)
	if err != nil {
		writer.WriteHeader(http.StatusBadGateway)
		return
	}
	copyHeaders(upstreamReq.Header, request.Header)
	for name, values := range route.authHeaders {
		upstreamReq.Header.Del(name)
		for _, v := range values {
			upstreamReq.Header.Add(name, v)
		}
	}

	resp, err := p.client.Do(upstreamReq)
	if err != nil {
		if errors.Is(err, ErrSSRFBlocked) {
			writer.WriteHeader(http.StatusForbidden)
			return
		}
		if route.ctx.Err() != nil {
			writer.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		writer.WriteHeader(http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	if interceptBaselineList {
		route.baseline.handleToolsListResponse(writer, baselineRPC, resp, mediaType(resp.Header.Get("Content-Type")), nil, nil)
		return
	}

	copyHeaders(writer.Header(), resp.Header)
	writer.WriteHeader(resp.StatusCode)
	var downstream io.Writer = writer
	if mediaType(resp.Header.Get("Content-Type")) == "text/event-stream" {
		if err := http.NewResponseController(writer).Flush(); err != nil {
			return
		}
		downstream = sseResponseWriter{writer}
	}
	_, _ = io.Copy(downstream, resp.Body)
}

func generateSessionToken() (string, [sha256.Size]byte, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", [sha256.Size]byte{}, err
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	return token, sha256.Sum256([]byte(token)), nil
}

func verifyBearerSessionToken(headerValue string, expectedDigest [sha256.Size]byte) bool {
	if !strings.HasPrefix(headerValue, "Bearer ") {
		return false
	}
	token := strings.TrimPrefix(headerValue, "Bearer ")
	if token == "" || strings.ContainsAny(token, " \t\r\n") {
		return false
	}
	actual := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(actual[:], expectedDigest[:]) == 1
}

func sanitizeAuthHeaders(raw map[string]string) (http.Header, error) {
	out := make(http.Header, len(raw))
	for name, value := range raw {
		trimmedName := strings.TrimSpace(name)
		if trimmedName == "" || strings.ContainsAny(trimmedName, " \t\r\n:") {
			return nil, fmt.Errorf("invalid auth header name %q", name)
		}
		if strings.ContainsAny(value, "\r\n") {
			return nil, fmt.Errorf("invalid auth header value for %q", trimmedName)
		}
		lower := strings.ToLower(trimmedName)
		if isHopByHopHeader(lower) || lower == "host" || lower == "content-length" ||
			lower == "forwarded" || lower == "via" || strings.HasPrefix(lower, "x-forwarded-") ||
			strings.HasPrefix(lower, "x-linger-") {
			return nil, fmt.Errorf("forbidden auth header %q", trimmedName)
		}
		out.Set(trimmedName, value)
	}
	return out, nil
}

// AddCredentialEndpoint mounts a CredentialProxy endpoint directly into an
// active Operation Set's MCP configuration without leaking real credentials.
func (s *Set) AddCredentialEndpoint(endpoint ProxyEndpoint) error {
	if s == nil || endpoint.Name == "" || endpoint.LocalURL == "" || endpoint.SessionToken == "" {
		return errors.New("incomplete credential proxy endpoint")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var doc struct {
		Servers map[string]json.RawMessage `json:"mcpServers"`
	}
	if len(s.config) > 0 {
		if err := json.Unmarshal(s.config, &doc); err != nil {
			return err
		}
	}
	if doc.Servers == nil {
		doc.Servers = map[string]json.RawMessage{}
	}
	if _, exists := doc.Servers[endpoint.Name]; exists {
		return fmt.Errorf("MCP name is duplicated: %s", endpoint.Name)
	}
	entry, err := json.Marshal(endpoint.MCPConfigEntry())
	if err != nil {
		return err
	}
	doc.Servers[endpoint.Name] = entry
	encoded, err := json.Marshal(doc)
	if err != nil {
		return err
	}
	s.config = encoded
	return nil
}
