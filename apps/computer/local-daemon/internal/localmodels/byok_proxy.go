package localmodels

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func wireProtocolForByok(protocol string) privacy.WireProtocol {
	switch protocol {
	case "openai-responses":
		return privacy.ProtocolOpenAIResponses
	case "anthropic":
		return privacy.ProtocolAnthropicMessages
	default:
		return privacy.ProtocolOpenAIChat
	}
}

// DirectPiByokTarget determines whether Pi can call creds directly without an
// intermediate path-rewriting proxy. Standard OpenAI and Anthropic paths map
// directly; non-standard custom endpoints (for example a custom chat path or
// an Anthropic endpoint without /v1 before /messages) return direct=false.
func DirectPiByokTarget(creds ByokCredentials) (baseURL, api string, direct bool) {
	api = piAPIForProtocol(creds.Protocol)
	switch creds.Protocol {
	case "openai-chat":
		if creds.Endpoint == "/chat/completions" {
			return creds.BaseURL + creds.Path, api, true
		}
	case "openai-responses":
		if creds.Endpoint == "/responses" {
			return creds.BaseURL + creds.Path, api, true
		}
	case "anthropic":
		// Pi's Anthropic SDK appends /v1/messages to baseUrl.
		if creds.Endpoint == "/messages" {
			prefix := creds.BaseURL + creds.Path
			if trimmed, ok := strings.CutSuffix(prefix, "/v1"); ok {
				if parsed, err := url.Parse(trimmed); err == nil && parsed.Host != "" {
					return trimmed, api, true
				}
			}
		}
	}
	return "", api, false
}

type activeByokProxyEntry struct {
	providerID string
	piBaseURL  string
}

var (
	activeByokProxiesMu sync.RWMutex
	activeByokProxies   = map[*byokPathProxy]activeByokProxyEntry{}
)

func registerActiveByokProxy(p *byokPathProxy) {
	if p == nil {
		return
	}
	activeByokProxiesMu.Lock()
	activeByokProxies[p] = activeByokProxyEntry{
		providerID: p.creds.providerID(),
		piBaseURL:  p.PiBaseURL(p.creds.Protocol),
	}
	activeByokProxiesMu.Unlock()
}

func unregisterActiveByokProxy(p *byokPathProxy) {
	if p == nil {
		return
	}
	activeByokProxiesMu.Lock()
	delete(activeByokProxies, p)
	activeByokProxiesMu.Unlock()
}

func isLiveByokProxyBaseURL(providerID, baseURL string) bool {
	if providerID == "" || baseURL == "" {
		return false
	}
	activeByokProxiesMu.RLock()
	defer activeByokProxiesMu.RUnlock()
	for _, entry := range activeByokProxies {
		if entry.providerID == providerID && entry.piBaseURL == baseURL {
			return true
		}
	}
	return false
}

// byokPathProxy is an in-process loopback reverse proxy used when a BYOK user
// specifies a non-standard custom endpoint path or when the Privacy Airlock is
// active for outbound cloud traffic.
type byokPathProxy struct {
	addr            string
	capabilityToken string
	airlockActive   bool
	airlockRT       *privacy.AirlockRoundTripper
	creds           ByokCredentials
	listener        net.Listener
	server          *http.Server
	serveDone       chan struct{}
	closeOnce       sync.Once
	transport       *http.Transport
}

func startByokPathProxy(creds ByokCredentials, transport http.RoundTripper) (*byokPathProxy, error) {
	return startByokPathProxyWithAirlock(creds, transport, nil)
}

func generateRandomHexToken(byteLen int) (string, error) {
	buf := make([]byte, byteLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func startByokPathProxyWithAirlock(
	creds ByokCredentials,
	transport http.RoundTripper,
	airlock *privacy.AirlockConfig,
) (*byokPathProxy, error) {
	reqURL, err := url.Parse(creds.RequestURL())
	if err != nil || reqURL.Scheme == "" || reqURL.Host == "" {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	modelsURL, err := url.Parse(creds.ModelsURL())
	if err != nil || modelsURL.Scheme == "" || modelsURL.Host == "" {
		return nil, &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Endpoint URL format is invalid."}
	}
	if _, err := ValidateByokURL(creds.BaseURL); err != nil {
		return nil, err
	}
	capabilityToken, err := generateRandomHexToken(32)
	if err != nil {
		return nil, &ModelSourceError{
			Code:      "BYOK_GATEWAY_FAILED",
			Message:   "Could not initialize capability token for the local BYOK proxy.",
			Retryable: true,
		}
	}

	var ownedTransport *http.Transport
	if transport == nil {
		ownedTransport = byokTransport(reqURL)
		transport = ownedTransport
	}
	transport = cancelClosingRoundTripper{base: transport}
	transport = networkactivity.DeviceTransport(transport, "model", "unknown", true)
	airlockActive := airlock != nil
	var airlockRT *privacy.AirlockRoundTripper
	if airlock != nil {
		cfg := *airlock
		if cfg.DefaultProtocol == "" || cfg.DefaultProtocol == privacy.ProtocolUnknown {
			cfg.DefaultProtocol = wireProtocolForByok(creds.Protocol)
		}
		if cfg.SessionIDFunc == nil {
			// Bind to a proxy-owned opaque session ID (distinct from the capability
			// token) so unauthenticated client X-Linger-Privacy-Session headers are ignored.
			sessHex, sessErr := generateRandomHexToken(16)
			if sessErr != nil {
				return nil, &ModelSourceError{
					Code:      "BYOK_GATEWAY_FAILED",
					Message:   "Could not initialize session scope for the local BYOK proxy.",
					Retryable: true,
				}
			}
			proxySessionID := "byok-proxy-" + sessHex
			cfg.SessionIDFunc = func(*http.Request) string { return proxySessionID }
		}
		airlockRT = privacy.NewAirlockRoundTripper(transport, cfg)
		transport = airlockRT
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, &ModelSourceError{
			Code:      "BYOK_GATEWAY_FAILED",
			Message:   "Could not bind a local loopback port for the custom BYOK endpoint.",
			Retryable: true,
		}
	}
	boundAddr := listener.Addr().String()
	_, boundPort, _ := net.SplitHostPort(boundAddr)
	targetBase := &url.URL{Scheme: reqURL.Scheme, Host: reqURL.Host}
	proxy := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(targetBase)
			pr.Out.Host = targetBase.Host
			pr.Out.URL.RawQuery = sanitizeByokQuery(pr.In.URL.Path, pr.In.URL.RawQuery)
			pr.Out.URL.ForceQuery = false
			pr.Out.Header.Del("Trailer")
			pr.Out.Trailer = nil
			sanitizeByokAuthHeaders(pr, creds)
			switch pr.In.URL.Path {
			case "/v1/models", "/models":
				pr.Out.URL.Path = modelsURL.Path
				pr.Out.URL.RawPath = modelsURL.RawPath
			case "/v1/messages/count_tokens", "/messages/count_tokens":
				pr.Out.URL.Path = reqURL.Path + "/count_tokens"
				pr.Out.URL.RawPath = ""
			default:
				pr.Out.URL.Path = reqURL.Path
				pr.Out.URL.RawPath = reqURL.RawPath
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			if resp.StatusCode >= 300 && resp.StatusCode < 400 {
				return fmt.Errorf("upstream redirect (%d) is not allowed", resp.StatusCode)
			}
			if resp.StatusCode >= 400 &&
				(resp.Header.Get(privacy.HeaderAirlockAction) == string(privacy.ActionBlock) ||
					resp.Header.Get(privacy.HeaderAirlockAction) == string(privacy.DecisionFallbackLocal)) &&
				resp.Request != nil && (resp.Request.ContentLength != 0 || len(resp.Request.TransferEncoding) > 0) {
				resp.Header.Set("Connection", "close")
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() != nil {
				return
			}
			closeProxyConnIfUnread(w, r)
			if isUpstreamTimeoutError(err) {
				w.WriteHeader(http.StatusGatewayTimeout)
				return
			}
			w.WriteHeader(http.StatusBadGateway)
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackProxyHost(r.Host, boundPort) {
			closeProxyConnIfUnread(w, r)
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		if len(r.Header.Values("Origin")) > 0 {
			closeProxyConnIfUnread(w, r)
			http.Error(w, "cross-origin requests are not allowed", http.StatusForbidden)
			return
		}
		if len(r.Header.Values("Upgrade")) > 0 {
			w.Header().Set("Connection", "close")
			http.Error(w, "protocol upgrade requests are not allowed", http.StatusForbidden)
			return
		}
		if r.URL.Path == "/health" {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				writeProxyMethodNotAllowed(w, r)
				return
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		strippedPath, ok := stripCapabilityPrefix(r.URL.Path, capabilityToken)
		if !ok {
			closeProxyConnIfUnread(w, r)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if airgap.Enabled() && airgap.CheckURL(creds.BaseURL) != nil {
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, "model", "prompt", reqURL.Hostname())
			closeProxyConnIfUnread(w, r)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"` + airgap.ErrorCodeCloudModelBlocked + `","message":"Air-Gapped Mode is active: remote BYOK endpoints are blocked. Switch to a local loopback model to continue.","suggested_action":"switch_local_model"}}`))
			return
		}
		switch r.Method {
		case http.MethodGet, http.MethodPost, http.MethodHead:
		default:
			writeProxyMethodNotAllowed(w, r)
			return
		}
		isInferencePath := false
		switch strippedPath {
		case "/v1/models", "/models":
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				writeProxyMethodNotAllowed(w, r)
				return
			}
		case "/v1/chat/completions", "/chat/completions",
			"/v1/responses", "/responses",
			"/v1/messages", "/messages",
			"/v1/messages/count_tokens", "/messages/count_tokens":
			if r.Method != http.MethodPost {
				writeProxyMethodNotAllowed(w, r)
				return
			}
			isInferencePath = true
		default:
			closeProxyConnIfUnread(w, r)
			http.NotFound(w, r)
			return
		}

		reqCtx := r.Context()
		if isInferencePath {
			wireProto := wireProtocolForByok(creds.Protocol)
			switch strippedPath {
			case "/v1/responses", "/responses":
				wireProto = privacy.ProtocolOpenAIResponses
			case "/v1/messages", "/messages", "/v1/messages/count_tokens", "/messages/count_tokens":
				wireProto = privacy.ProtocolAnthropicMessages
			}
			reqCtx = privacy.WithWireProtocol(reqCtx, wireProto)
			reqCtx = privacy.WithAuditEndpoint(reqCtx, strippedPath)
		} else {
			reqCtx = privacy.WithAuditEndpoint(reqCtx, strippedPath)
		}

		expectedAuth := "authorization"
		if creds.Protocol == "anthropic" {
			expectedAuth = "x-api-key"
		}
		reqCtx = privacy.WithExpectedProxyAuthHeader(reqCtx, expectedAuth)

		// Strip the /p/<token> prefix before routing, upstream forwarding, and
		// Airlock audit recording so the capability token is never leaked.
		// Sanitize client query strings across all routes (only exact ?beta=true
		// is retained on Anthropic messages routes) so unexpected query
		// parameters cannot smuggle secrets past Airlock to cloud upstreams.
		cleanReq := r.Clone(reqCtx)
		cleanReq.URL.Path = strippedPath
		cleanReq.URL.RawPath = ""
		cleanReq.URL.RawQuery = sanitizeByokQuery(strippedPath, r.URL.RawQuery)
		cleanReq.URL.ForceQuery = false
		cleanReq.RequestURI = ""
		if airlockRT != nil {
			var handled bool
			cleanReq, handled = airlockRT.PrepareServerRequest(w, r, cleanReq, targetBase)
			if handled {
				return
			}
		}
		cleanReq = privacy.DetachServerProxyRequestBody(cleanReq)
		proxy.ServeHTTP(w, cleanReq)
	})

	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 30 * time.Second,
		// ReadTimeout bounds request body reads and post-flush unread body
		// cleanup; Go's net/http clears the read deadline on body EOF so long
		// SSE response streams (WriteTimeout == 0) remain unaffected.
		ReadTimeout: 30 * time.Second,
	}
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = server.Serve(listener)
	}()
	p := &byokPathProxy{
		addr:            boundAddr,
		capabilityToken: capabilityToken,
		airlockActive:   airlockActive,
		airlockRT:       airlockRT,
		creds:           creds,
		listener:        listener,
		server:          server,
		serveDone:       serveDone,
		transport:       ownedTransport,
	}
	registerActiveByokProxy(p)
	return p, nil
}

// closeProxyConnIfUnread sets Connection: close before an early proxy rejection
// whenever the client request carries a framed or streaming body, preventing
// net/http's pre-reply drain loop from stalling error responses until ReadTimeout.
func closeProxyConnIfUnread(w http.ResponseWriter, r *http.Request) {
	if r != nil && (r.ContentLength != 0 || len(r.TransferEncoding) > 0) {
		w.Header().Set("Connection", "close")
	}
}

func writeProxyMethodNotAllowed(w http.ResponseWriter, r *http.Request) {
	closeProxyConnIfUnread(w, r)
	http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
}

// sanitizeByokAuthHeaders strips all inbound provider auth headers,
// Proxy-Authorization, and Cookie before injecting only the configured target
// protocol's credential (or a single matching client header when creds.APIKey
// is unset) so unused or multi-value auth headers never leak upstream.
func sanitizeByokAuthHeaders(pr *httputil.ProxyRequest, creds ByokCredentials) {
	var preservedAuth string
	if creds.APIKey == "" {
		if creds.Protocol == "anthropic" {
			if vals := pr.In.Header.Values("X-Api-Key"); len(vals) == 1 {
				preservedAuth = vals[0]
			}
		} else if vals := pr.In.Header.Values("Authorization"); len(vals) == 1 {
			preservedAuth = vals[0]
		}
	}
	for _, hdr := range []string{
		"Authorization",
		"Proxy-Authorization",
		"X-Api-Key",
		"Api-Key",
		"X-Goog-Api-Key",
		"Cookie",
	} {
		pr.Out.Header.Del(hdr)
	}
	if creds.Protocol == "anthropic" {
		if creds.APIKey != "" {
			pr.Out.Header.Set("x-api-key", creds.APIKey)
		} else if preservedAuth != "" {
			pr.Out.Header.Set("x-api-key", preservedAuth)
		}
		return
	}
	if creds.APIKey != "" {
		pr.Out.Header.Set("Authorization", "Bearer "+creds.APIKey)
	} else if preservedAuth != "" {
		pr.Out.Header.Set("Authorization", preservedAuth)
	}
}

// sanitizeByokQuery drops client query parameters on all BYOK proxy routes
// except the exact Anthropic beta flag (?beta=true) on messages endpoints,
// preventing query strings from smuggling secrets past Privacy Airlock.
func sanitizeByokQuery(strippedPath, rawQuery string) string {
	if rawQuery == "" {
		return ""
	}
	switch strippedPath {
	case "/v1/messages", "/messages", "/v1/messages/count_tokens", "/messages/count_tokens":
		q, err := url.ParseQuery(rawQuery)
		if err != nil {
			return ""
		}
		if vals, ok := q["beta"]; ok && len(vals) == 1 && vals[0] == "true" {
			return "beta=true"
		}
	}
	return ""
}

// stripCapabilityPrefix validates /p/<token>/<rest> with constant-time compare
// and returns the stripped route "/<rest>" without echoing the token.
func stripCapabilityPrefix(rawPath, expectedToken string) (string, bool) {
	rest, ok := strings.CutPrefix(rawPath, "/p/")
	if !ok {
		return "", false
	}
	candidate, tail, hasSlash := strings.Cut(rest, "/")
	if !hasSlash || candidate == "" {
		return "", false
	}
	if subtle.ConstantTimeCompare([]byte(candidate), []byte(expectedToken)) != 1 {
		return "", false
	}
	return "/" + tail, true
}

func isLoopbackProxyHost(requestHost, boundPort string) bool {
	if requestHost == "" {
		return false
	}
	host, port, err := net.SplitHostPort(requestHost)
	if err != nil {
		host = requestHost
		port = ""
	}
	if port != "" && boundPort != "" && port != boundPort {
		return false
	}
	lowered := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	return lowered == "127.0.0.1" || lowered == "localhost" || lowered == "::1"
}

// GatewayURL returns the secret-free loopback root URL of the proxy (without
// capability prefix or path). Safe to persist in model-source.json and expose
// in ModelSourceStatus.
func (p *byokPathProxy) GatewayURL() string {
	if p == nil {
		return ""
	}
	return fmt.Sprintf("http://%s", p.addr)
}

// PiBaseURL returns the capability-authenticated baseUrl written only to
// owner-only (0600) Pi models.json to reach this proxy for protocol.
func (p *byokPathProxy) PiBaseURL(protocol string) string {
	if p == nil {
		return ""
	}
	prefix := fmt.Sprintf("http://%s/p/%s", p.addr, p.capabilityToken)
	if protocol == "anthropic" {
		return prefix
	}
	return prefix + "/v1"
}

// IsLocalPiProxy checks the actual upstream of a managed Pi proxy. The
// Privacy Airlock can wrap local inference and remote providers alike.
func (m *ModelSource) IsLocalPiProxy(baseURL string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.byokProxies {
		if p != nil && p.PiBaseURL(p.creds.Protocol) == baseURL {
			target, err := url.Parse(p.creds.RequestURL())
			return err == nil && isLoopbackHostname(target.Hostname())
		}
	}
	return false
}

// Matches reports whether this proxy serves the exact same BYOK target and
// Privacy Airlock activation state.
func (p *byokPathProxy) Matches(creds ByokCredentials, airlockActive bool) bool {
	if p == nil {
		return false
	}
	return p.airlockActive == airlockActive &&
		p.creds.Protocol == creds.Protocol &&
		p.creds.BaseURL == creds.BaseURL &&
		p.creds.Path == creds.Path &&
		p.creds.Endpoint == creds.Endpoint
}

// Close shuts down the loopback proxy server, synchronously closing the
// listening socket and joining the Serve goroutine so immediate dials fail and
// port rebinds succeed deterministically even under GOMAXPROCS=1.
func (p *byokPathProxy) Close() {
	if p == nil {
		return
	}
	p.closeOnce.Do(func() {
		unregisterActiveByokProxy(p)
		if p.listener != nil {
			_ = p.listener.Close()
		}
		if p.server != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := p.server.Shutdown(ctx); err != nil {
				_ = p.server.Close()
			}
		}
		if p.serveDone != nil {
			<-p.serveDone
		}
		if p.airlockRT != nil {
			p.airlockRT.CloseIdleConnections()
		}
		if p.transport != nil {
			p.transport.CloseIdleConnections()
		}
	})
}

// isUpstreamTimeoutError reports whether an upstream transport error represents
// any timeout (context deadline, OS I/O deadline, or net.Error timeout such as
// *net.OpError wrapping ETIMEDOUT) so proxies consistently return HTTP 504.
func isUpstreamTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

// cancelClosingRoundTripper wraps an upstream RoundTripper so that whenever
// the request context is canceled, the upstream response body is closed
// immediately rather than waiting for a blocked Read or ReverseProxy copy loop
// to wake up. It wraps inside DeviceTransport and AirlockRoundTripper so
// higher layers observe cancellation sequentially on their own goroutines.
type cancelClosingRoundTripper struct {
	base http.RoundTripper
}

func (t cancelClosingRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	resp, err := base.RoundTrip(req)
	if err != nil || resp == nil || resp.Body == nil || resp.Body == http.NoBody {
		return resp, err
	}
	resp.Body = newCancelClosingBody(req.Context(), resp.Body)
	return resp, nil
}

type cancelClosingBody struct {
	ctx       context.Context
	body      io.ReadCloser
	closeOnce sync.Once
	closeErr  error
	stopWatch func() bool
}

func newCancelClosingBody(ctx context.Context, body io.ReadCloser) *cancelClosingBody {
	b := &cancelClosingBody{
		ctx:  ctx,
		body: body,
	}
	b.stopWatch = context.AfterFunc(ctx, func() {
		_ = b.closeUnderlying()
	})
	return b
}

func (b *cancelClosingBody) closeUnderlying() error {
	b.closeOnce.Do(func() {
		b.closeErr = b.body.Close()
	})
	return b.closeErr
}

func (b *cancelClosingBody) Read(p []byte) (int, error) {
	if err := b.ctx.Err(); err != nil {
		_ = b.closeUnderlying()
		return 0, err
	}
	n, err := b.body.Read(p)
	if err != nil && b.ctx.Err() != nil {
		_ = b.closeUnderlying()
		return n, b.ctx.Err()
	}
	return n, err
}

func (b *cancelClosingBody) Close() error {
	if b.stopWatch != nil {
		b.stopWatch()
	}
	return b.closeUnderlying()
}
