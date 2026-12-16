package webaccess

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// publicProxy is a loopback HTTP/CONNECT proxy backed by publicOnlyDialContext.
// Both CH2 (headless Chromium) and CH3 (zero-CDP real window) route all browser
// traffic through it so every DNS lookup, redirect, iframe, WebSocket, and
// Service Worker connection is enforced at one public-only network boundary.
type publicProxy struct {
	addr       string
	server     *http.Server
	transport  *http.Transport
	baseCancel context.CancelFunc
	closeOnce  sync.Once

	closed      bool
	unsubscribe func()
	authorize   func(*http.Request) bool
	connMu      sync.Mutex
	conns       map[net.Conn]struct{}
}

func startPublicProxy() (*publicProxy, error) {
	return startProxyWithPeerCheck(managedProxyPeer)
}

func startProxyWithPeerCheck(authorize func(*http.Request) bool) (*publicProxy, error) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           publicOnlyDialContext(15 * time.Second),
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          64,
		IdleConnTimeout:       30 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
	p := &publicProxy{
		authorize:  authorize,
		addr:       "http://" + listener.Addr().String(),
		transport:  transport,
		baseCancel: baseCancel,
		conns:      make(map[net.Conn]struct{}),
	}
	p.server = &http.Server{
		Handler:           p,
		ConnState:         p.connectionState,
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return baseCtx },
	}
	p.unsubscribe = airgap.OnChange(func(enabled bool) {
		if enabled {
			p.disconnect(false)
		}
	})
	go func() { _ = p.server.Serve(listener) }()
	return p, nil
}

func (p *publicProxy) URL() string {
	if p == nil {
		return ""
	}
	return p.addr
}

func (p *publicProxy) Close() error {
	if p == nil {
		return nil
	}
	var closeErr error
	p.closeOnce.Do(func() {
		p.baseCancel()
		p.unsubscribe()
		p.disconnect(true)
		closeErr = p.server.Close()
	})
	return closeErr
}

func (p *publicProxy) disconnect(closing bool) {
	p.connMu.Lock()
	p.closed = p.closed || closing
	for c := range p.conns {
		_ = c.Close()
		delete(p.conns, c)
	}
	p.connMu.Unlock()
	p.transport.CloseIdleConnections()
}

// Track client sockets even while waiting for the first request or an
// HTTP keep-alive. After hijack, handleConnect owns both tunnel endpoints.
func (p *publicProxy) connectionState(c net.Conn, state http.ConnState) {
	p.connMu.Lock()
	defer p.connMu.Unlock()
	switch state {
	case http.StateNew:
		if p.closed {
			_ = c.Close()
			return
		}
		p.conns[c] = struct{}{}
	case http.StateClosed, http.StateHijacked:
		delete(p.conns, c)
	}
}

func (p *publicProxy) trackConn(c net.Conn) func() {
	p.connMu.Lock()
	if p.closed || airgap.Enabled() {
		_ = c.Close()
	} else {
		p.conns[c] = struct{}{}
	}
	p.connMu.Unlock()
	return func() {
		p.connMu.Lock()
		delete(p.conns, c)
		p.connMu.Unlock()
	}
}

func (p *publicProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ctx, release, err := onlineContext(r.Context(), networkactivity.SourceBrowser, "")
	if err != nil {
		http.Error(w, "offline", http.StatusForbidden)
		return
	}
	defer release()
	r = r.WithContext(ctx)
	if !p.authorize(r) {
		http.Error(w, "managed browser required", http.StatusForbidden)
		return
	}
	if r.Method == http.MethodConnect {
		p.handleConnect(w, r)
		return
	}
	p.handleHTTP(w, r)
}

func (p *publicProxy) handleConnect(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.Host)
	if target == "" {
		http.Error(w, "missing CONNECT target", http.StatusBadRequest)
		return
	}
	host, port, err := net.SplitHostPort(target)
	if err != nil || host == "" || (port != "80" && port != "443") {
		w.Header().Set("X-Linger-Blocked", "intranet_not_allowed")
		http.Error(w, "web ports only", http.StatusForbidden)
		return
	}
	if strings.TrimSpace(host) == "" {
		http.Error(w, "invalid CONNECT target", http.StatusBadRequest)
		return
	}
	dialCtx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	upstream, err := p.transport.DialContext(dialCtx, "tcp", net.JoinHostPort(host, port))
	cancel()
	if err != nil {
		if errors.Is(err, ErrIntranetAddress) {
			w.Header().Set("X-Linger-Blocked", "intranet_not_allowed")
			http.Error(w, "intranet address blocked", http.StatusForbidden)
			return
		}
		if errors.Is(err, ErrInvalidURL) {
			http.Error(w, "invalid target host", http.StatusBadRequest)
			return
		}
		http.Error(w, "upstream connect failed", http.StatusBadGateway)
		return
	}
	if r.Context().Err() != nil {
		_ = upstream.Close()
		return
	}
	networkactivity.RecordBrowserNavigation(networkactivity.Scope{}, "https://"+target, "active")
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		_ = upstream.Close()
		http.Error(w, "hijacking unsupported", http.StatusInternalServerError)
		return
	}
	clientConn, bufRW, err := hijacker.Hijack()
	if err != nil {
		_ = upstream.Close()
		return
	}
	untrackUp := p.trackConn(upstream)
	untrackClient := p.trackConn(clientConn)
	defer func() {
		untrackUp()
		untrackClient()
		_ = upstream.Close()
		_ = clientConn.Close()
	}()

	if _, err := clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n")); err != nil {
		return
	}
	done := make(chan struct{}, 2)
	go func() {
		if bufRW != nil && bufRW.Reader.Buffered() > 0 {
			_, _ = io.CopyN(upstream, bufRW.Reader, int64(bufRW.Reader.Buffered()))
		}
		_, _ = io.Copy(upstream, clientConn)
		if tc, ok := upstream.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(clientConn, upstream)
		if tc, ok := clientConn.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
		done <- struct{}{}
	}()
	// Wait for both directions to finish so TCP half-close drains cleanly;
	// bound the remaining direction after the first EOF so hung peers close.
	<-done
	drainDeadline := time.Now().Add(2 * time.Second)
	_ = upstream.SetReadDeadline(drainDeadline)
	_ = clientConn.SetReadDeadline(drainDeadline)
	<-done
}

var hopByHopHeaders = []string{
	"Connection",
	"Keep-Alive",
	"Proxy-Authenticate",
	"Proxy-Authorization",
	"Proxy-Connection",
	"Te",
	"Trailer",
	"Transfer-Encoding",
	"Upgrade",
}

func (p *publicProxy) handleHTTP(w http.ResponseWriter, r *http.Request) {
	targetURL := r.URL
	if !targetURL.IsAbs() {
		if r.Host == "" {
			http.Error(w, "absolute URL required", http.StatusBadRequest)
			return
		}
		copied := *r.URL
		copied.Scheme = "http"
		copied.Host = r.Host
		targetURL = &copied
	}
	scheme := strings.ToLower(targetURL.Scheme)
	if scheme != "http" && scheme != "https" {
		http.Error(w, "unsupported scheme", http.StatusForbidden)
		return
	}
	if port := targetURL.Port(); port != "" && port != "80" && port != "443" {
		w.Header().Set("X-Linger-Blocked", "intranet_not_allowed")
		http.Error(w, "web ports only", http.StatusForbidden)
		return
	}
	if targetURL.User != nil {
		http.Error(w, "credentials in URL are not allowed", http.StatusBadRequest)
		return
	}
	outURL := &url.URL{
		Scheme:   scheme,
		Host:     targetURL.Host,
		Path:     targetURL.Path,
		RawPath:  targetURL.RawPath,
		RawQuery: targetURL.RawQuery,
	}
	outReq, err := http.NewRequestWithContext(r.Context(), r.Method, outURL.String(), r.Body)
	if err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	outReq.Header = r.Header.Clone()
	stripHopByHop(outReq.Header)
	outReq.ContentLength = r.ContentLength

	resp, err := networkactivity.DeviceTransport(p.transport, networkactivity.SourceBrowser, "url", false).RoundTrip(outReq)
	if err != nil {
		if errors.Is(err, ErrIntranetAddress) {
			w.Header().Set("X-Linger-Blocked", "intranet_not_allowed")
			http.Error(w, "intranet address blocked", http.StatusForbidden)
			return
		}
		if errors.Is(err, ErrInvalidURL) {
			http.Error(w, "invalid target host", http.StatusBadRequest)
			return
		}
		http.Error(w, "upstream request failed", http.StatusBadGateway)
		return
	}
	defer func() { _ = resp.Body.Close() }()

	dst := w.Header()
	for k, vals := range resp.Header {
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
	stripHopByHop(dst)
	dst.Del("X-Linger-Blocked")
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func stripHopByHop(h http.Header) {
	if conn := h.Get("Connection"); conn != "" {
		for _, field := range strings.Split(conn, ",") {
			if name := strings.TrimSpace(field); name != "" {
				h.Del(name)
			}
		}
	}
	for _, name := range hopByHopHeaders {
		h.Del(name)
	}
}
