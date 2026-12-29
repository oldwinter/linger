package localmedia

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const localMediaMaxResponseHeaderBytes = 64 << 10

// resolveGatewayForComputer resolves the co-located local-media loopback
// endpoint only when the gateway explicitly belongs to targetComputerID.
// When targetComputerID is empty, when an explicit static GatewayURL lacks a
// matching non-blank GatewayComputerID, when GatewayComputerID mismatches, or
// when gateway.json lacks computer_id or belongs to a different computer, it
// fails closed with ErrComputerMismatch so callers never execute or leak state
// on a co-located daemon owned by another computer.
func (s *Service) resolveGatewayForComputer(targetComputerID string) (string, string, error) {
	target := strings.TrimSpace(targetComputerID)
	if target == "" {
		return "", "", &UpstreamError{
			Sentinel: ErrComputerMismatch,
			Code:     "LOCAL_MEDIA_COMPUTER_MISMATCH",
			Message:  "Target computer identifier is required for local media gateway routing.",
		}
	}

	cfgBoundID := strings.TrimSpace(s.cfg.GatewayComputerID)
	if cfgBoundID != "" && cfgBoundID != target {
		return "", "", &UpstreamError{
			Sentinel: ErrComputerMismatch,
			Code:     "LOCAL_MEDIA_COMPUTER_MISMATCH",
			Message:  "Target computer does not match the co-located local media gateway.",
		}
	}

	if rawURL := strings.TrimSpace(s.cfg.GatewayURL); rawURL != "" {
		if cfgBoundID == "" || cfgBoundID != target {
			return "", "", &UpstreamError{
				Sentinel: ErrComputerMismatch,
				Code:     "LOCAL_MEDIA_COMPUTER_MISMATCH",
				Message:  "Target computer does not match the co-located local media gateway.",
			}
		}
		validated := validatedLoopbackURL(rawURL)
		if validated == "" {
			return "", "", &UpstreamError{
				Sentinel: ErrUnavailable,
				Code:     "LOCAL_MEDIA_GATEWAY_INVALID",
				Message:  "Configured local media gateway URL must be a direct loopback HTTP origin with an explicit port.",
			}
		}
		tok := strings.TrimSpace(s.cfg.GatewayToken)
		if !validGatewayToken(tok) {
			return "", "", &UpstreamError{
				Sentinel: ErrUnavailable,
				Code:     "LOCAL_MEDIA_UNAVAILABLE",
				Message:  "Local media gateway token is not configured.",
			}
		}
		return validated, tok, nil
	}

	descPath := strings.TrimSpace(s.cfg.GatewayDescriptorFile)
	if descPath == "" {
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway is not configured on this TeamHub instance.",
		}
	}
	raw, err := readDescriptorFile(descPath, MaxDescriptorBytes)
	if err != nil {
		msg := "Local media gateway descriptor is not present; ensure the Local Computer Daemon is running."
		if errors.Is(err, errDescriptorInsecure) {
			msg = "Local media gateway descriptor has unsafe path, permissions, or size."
		}
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  msg,
		}
	}
	var desc struct {
		URL        string `json:"url"`
		Token      string `json:"token"`
		ComputerID string `json:"computer_id"`
	}
	if err := json.Unmarshal(raw, &desc); err != nil {
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_UNAVAILABLE",
			Message:  "Local media gateway descriptor is malformed.",
		}
	}
	validated := validatedLoopbackURL(desc.URL)
	tok := strings.TrimSpace(desc.Token)
	if validated == "" || !validGatewayToken(tok) {
		return "", "", &UpstreamError{
			Sentinel: ErrUnavailable,
			Code:     "LOCAL_MEDIA_GATEWAY_INVALID",
			Message:  "Local media gateway descriptor must name a loopback HTTP origin and Bearer token.",
		}
	}
	boundID := strings.TrimSpace(desc.ComputerID)
	if boundID == "" || boundID != target {
		return "", "", &UpstreamError{
			Sentinel: ErrComputerMismatch,
			Code:     "LOCAL_MEDIA_COMPUTER_MISMATCH",
			Message:  "Target computer does not match the co-located local media gateway.",
		}
	}
	return validated, tok, nil
}

func validGatewayToken(tok string) bool {
	if tok == "" {
		return false
	}
	for i := 0; i < len(tok); i++ {
		if tok[i] <= 0x20 || tok[i] == 0x7f {
			return false
		}
	}
	return true
}

func parseDaemonError(resp *http.Response) error {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
	_ = json.Unmarshal(body, &envelope)
	code := strings.TrimSpace(envelope.Error.Code)
	msg := sanitizeUpstreamMessage(envelope.Error.Message)
	if msg == "" {
		msg = fmt.Sprintf("Local media gateway returned HTTP %d.", resp.StatusCode)
	}
	switch code {
	case "LOCAL_MEDIA_NOT_INSTALLED":
		return &UpstreamError{Sentinel: ErrNotInstalled, Code: code, Message: msg}
	case "INVALID_INPUT":
		return &UpstreamError{Sentinel: ErrInvalidInput, Code: code, Message: msg}
	case "MEMORY_BUDGET_EXCEEDED", "SOFT_YIELD_DISALLOWED":
		return &UpstreamError{Sentinel: ErrBudgetExceeded, Code: code, Message: msg}
	case "LOCAL_MEDIA_BUSY":
		return &UpstreamError{Sentinel: ErrTooManyRequests, Code: code, Message: msg}
	case "NOT_FOUND":
		return &UpstreamError{Sentinel: ErrNotFound, Code: code, Message: msg}
	default:
		if resp.StatusCode == http.StatusTooManyRequests {
			return &UpstreamError{Sentinel: ErrTooManyRequests, Code: "LOCAL_MEDIA_BUSY", Message: msg}
		}
		if resp.StatusCode == http.StatusServiceUnavailable {
			return &UpstreamError{Sentinel: ErrUnavailable, Code: "LOCAL_MEDIA_UNAVAILABLE", Message: msg}
		}
		return &UpstreamError{Sentinel: ErrUpstreamFailed, Code: "LOCAL_MEDIA_FAILED", Message: msg}
	}
}

func sanitizeUpstreamMessage(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	count := 0
	for _, r := range trimmed {
		if count >= 1024 {
			break
		}
		if unicode.IsControl(r) {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
		count++
	}
	return strings.TrimSpace(b.String())
}

func validatedLoopbackURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.Opaque != "" || parsed.User != nil ||
		(parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return ""
	}
	host := parsed.Hostname()
	port := parsed.Port()
	if host == "" || port == "" || strings.Contains(host, "%") {
		return ""
	}
	portNum, portErr := strconv.Atoi(port)
	if portErr != nil || portNum < 1 || portNum > 65535 {
		return ""
	}
	normalizedHost := netaddr.NormalizeHost(host)
	if normalizedHost != "localhost" {
		addr, parseErr := netip.ParseAddr(normalizedHost)
		if parseErr != nil || addr.Zone() != "" || !addr.Unmap().IsLoopback() {
			return ""
		}
	}
	return parsed.Scheme + "://" + parsed.Host
}

func (s *Service) acquireGenerationSlot() (func(), error) {
	select {
	case s.inFlight <- struct{}{}:
		return func() { <-s.inFlight }, nil
	default:
		return nil, &UpstreamError{
			Sentinel: ErrTooManyRequests,
			Code:     "LOCAL_MEDIA_BUSY",
			Message:  "Too many concurrent local media generation requests are already in flight; retry once one completes.",
		}
	}
}

func (s *Service) acquireDownloadSlot() (func(), error) {
	select {
	case s.downloadInFlight <- struct{}{}:
		return func() { <-s.downloadInFlight }, nil
	default:
		return nil, &UpstreamError{
			Sentinel: ErrTooManyRequests,
			Code:     "LOCAL_MEDIA_BUSY",
			Message:  "Too many concurrent local media artifact downloads are already in flight; retry shortly.",
		}
	}
}

func dialLoopbackOnly(dialer *net.Dialer) func(ctx context.Context, network, addr string) (net.Conn, error) {
	base := &net.Dialer{Timeout: 5 * time.Second}
	if dialer != nil {
		copied := *dialer
		base = &copied
	}
	base.Control = func(_, address string, _ syscall.RawConn) error {
		addrPort, err := netip.ParseAddrPort(address)
		if err != nil || addrPort.Addr().Zone() != "" || !addrPort.Addr().Unmap().IsLoopback() {
			return fmt.Errorf("refusing non-loopback local media socket connection to %q", address)
		}
		return nil
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid local media address %q: %w", addr, err)
		}
		if strings.Contains(host, "%") {
			return nil, fmt.Errorf("refusing zoned local media host %q", host)
		}
		normalized := netaddr.NormalizeHost(host)
		if ip, parseErr := netip.ParseAddr(normalized); parseErr == nil {
			if ip.Zone() != "" || !ip.Unmap().IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback local media connection to %s", ip.String())
			}
			return base.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(ips) == 0 {
			return nil, fmt.Errorf("resolve local media host %q: %w", host, err)
		}
		allowed := make([]netip.Addr, 0, len(ips))
		for _, ip := range ips {
			if ip.Zone() != "" || !ip.Unmap().IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback resolution %s for local media host %q", ip.String(), host)
			}
			allowed = append(allowed, ip.Unmap())
		}
		var lastErr error
		for _, ip := range netaddr.PreferIPv4(allowed) {
			conn, dialErr := base.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func wrapLoopbackHTTPClient(base *http.Client, reqTimeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	if base == nil {
		return &http.Client{
			Timeout: reqTimeout,
			Transport: &http.Transport{
				Proxy:                  nil,
				DialContext:            dialLoopbackOnly(dialer),
				ResponseHeaderTimeout:  reqTimeout,
				MaxResponseHeaderBytes: localMediaMaxResponseHeaderBytes,
				MaxIdleConns:           16,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	cloned := *base
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	switch tr := base.Transport.(type) {
	case nil:
		cloned.Transport = &http.Transport{
			Proxy:                  nil,
			DialContext:            dialLoopbackOnly(dialer),
			ResponseHeaderTimeout:  reqTimeout,
			MaxResponseHeaderBytes: localMediaMaxResponseHeaderBytes,
			MaxIdleConns:           16,
		}
	case *http.Transport:
		trCopy := tr.Clone()
		trCopy.Proxy = nil
		trCopy.DialContext = dialLoopbackOnly(dialer)
		trCopy.MaxResponseHeaderBytes = localMediaMaxResponseHeaderBytes
		if trCopy.MaxIdleConns == 0 || trCopy.MaxIdleConns > 16 {
			trCopy.MaxIdleConns = 16
		}
		cloned.Transport = trCopy
	}
	return &cloned
}
