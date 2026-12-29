package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// HeaderAirlockFallback reports whether Privacy Airlock diverted a blocked
	// cloud request to a verified loopback local runtime ("local") or failed
	// closed when local fallback could not proceed ("failed_closed").
	HeaderAirlockFallback = "X-Linger-Airlock-Fallback"
	// AirlockFallbackValueLocal indicates the request was served by a verified
	// loopback local model runtime with zero cloud egress.
	AirlockFallbackValueLocal = "local"
	// AirlockFallbackValueFailedClosed indicates local fallback was requested
	// under Privacy Airlock but failed closed with zero cloud egress.
	AirlockFallbackValueFailedClosed = "failed_closed"
	// HeaderAirlockFallbackModel reports the served loopback model ID used for
	// local fallback when non-empty and header-safe.
	HeaderAirlockFallbackModel = "X-Linger-Airlock-Fallback-Model"

	// CodeAirlockFallbackLocalUnavailable is returned when Privacy Airlock
	// blocks cloud egress under local-fallback mode and the local loopback
	// runtime is unavailable, non-loopback, unreachable, or rejects the call.
	CodeAirlockFallbackLocalUnavailable = "PRIVACY_AIRLOCK_FALLBACK_LOCAL_UNAVAILABLE"
	// CodeAirlockRemoteMediaBlocked is returned when a local-fallback payload
	// embeds a remote non-loopback multimodal URL that could trigger indirect
	// outbound network fetches from a local VLM runtime.
	CodeAirlockRemoteMediaBlocked = "PRIVACY_AIRLOCK_REMOTE_MEDIA_BLOCKED"

	maxLocalFallbackURLBytes     = 2048
	maxLocalFallbackModelIDBytes = 256
	maxLocalFallbackAPIKeyBytes  = 4096
	maxLocalFallbackDrainBytes   = 4096
	localFallbackAnthropicVer    = "2023-06-01"
)

// LocalFallbackTarget describes a verified loopback local model endpoint
// eligible to serve a Privacy Airlock DecisionFallbackLocal request without
// outbound cloud egress.
type LocalFallbackTarget struct {
	// BaseURL must point to a strict loopback address (127.0.0.1, ::1, or
	// localhost), such as "http://127.0.0.1:18302/v1".
	BaseURL string
	// ModelID is the served model identifier expected by the local runtime.
	// When non-empty, the outbound JSON "model" field is rewritten to ModelID.
	ModelID string
	// APIKey is an optional loopback bearer token required by the local runtime
	// (such as managed headless oMLX --api-key). Inbound cloud credentials are
	// always stripped regardless of whether APIKey is set.
	APIKey string
	// Engine optionally names the local runtime engine (for example "omlx") for
	// secret-free audit and structured log telemetry.
	Engine string
	// Protocols lists wire protocols natively supported by the loopback target.
	// When empty, only ProtocolOpenAIChat (/v1/chat/completions) is permitted.
	Protocols []WireProtocol
	// Release optionally releases an active-use local model lease (such as a
	// Library/MemoryArbiter checked use lease) once the fallback call and any
	// streaming response body close.
	Release func()
}

// LocalFallbackResolver resolves the active, loaded loopback local model target
// for a request diverted by DecisionFallbackLocal. Returning ok=false or a
// non-nil error causes Privacy Airlock to fail closed with zero cloud egress.
type LocalFallbackResolver func(ctx context.Context, proto WireProtocol) (LocalFallbackTarget, bool, error)

// LocalFallbackMetricsSnapshot captures secret-free counters for Privacy
// Airlock local-fallback execution.
type LocalFallbackMetricsSnapshot struct {
	Attempted    uint64 `json:"attempted"`
	Succeeded    uint64 `json:"succeeded"`
	FailedClosed uint64 `json:"failed_closed"`
}

type localFallbackMetrics struct {
	attempted    atomic.Uint64
	succeeded    atomic.Uint64
	failedClosed atomic.Uint64
}

func (m *localFallbackMetrics) snapshot() LocalFallbackMetricsSnapshot {
	if m == nil {
		return LocalFallbackMetricsSnapshot{}
	}
	return LocalFallbackMetricsSnapshot{
		Attempted:    m.attempted.Load(),
		Succeeded:    m.succeeded.Load(),
		FailedClosed: m.failedClosed.Load(),
	}
}

type closeIdler interface {
	CloseIdleConnections()
}

var defaultLocalFallbackLoopbackTransport = sync.OnceValue(newLocalFallbackLoopbackTransport)

func newLocalFallbackLoopbackTransport() *http.Transport {
	var transport *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		transport = base.Clone()
	} else {
		transport = &http.Transport{}
	}
	// Never inherit ambient HTTP(S)_PROXY variables, keep standard HTTP/1.1
	// framing (no implicit "Connection: close" on outbound requests) so local
	// HTTP/1.1 servers keep background disconnect detection active during SSE
	// streaming and cancel r.Context() immediately when a stream aborts, and
	// verify every resolved IP is loopback right before dialing.
	transport.Proxy = nil
	transport.MaxIdleConns = 4
	transport.MaxIdleConnsPerHost = 2
	transport.IdleConnTimeout = 15 * time.Second
	transport.ResponseHeaderTimeout = 0
	transport.DialContext = newStrictLoopbackFallbackDialContext(nil, nil)
	return transport
}

func newStrictLoopbackFallbackDialContext(
	lookup func(ctx context.Context, host string) ([]net.IPAddr, error),
	dial func(ctx context.Context, network, address string) (net.Conn, error),
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	if lookup == nil {
		lookup = net.DefaultResolver.LookupIPAddr
	}
	if dial == nil {
		dialer := &net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		dial = dialer.DialContext
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid local fallback address %q", addr)
		}
		if strings.Contains(host, "%") {
			return nil, fmt.Errorf("zoned local fallback host %q is not allowed", host)
		}
		if parsedIP, parseErr := netip.ParseAddr(strings.TrimSpace(host)); parseErr == nil {
			unmapped := parsedIP.Unmap()
			if !parsedIP.IsValid() || parsedIP.Zone() != "" || !unmapped.IsLoopback() {
				return nil, fmt.Errorf("local fallback IP %q is not loopback", host)
			}
			return dial(ctx, network, net.JoinHostPort(unmapped.String(), port))
		}
		normHost := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
		if normHost != "localhost" {
			return nil, fmt.Errorf("local fallback host %q is not strict loopback", host)
		}
		ipAddrs, err := lookup(ctx, "localhost")
		if err != nil {
			return nil, fmt.Errorf("resolve localhost for local fallback: %w", err)
		}
		if len(ipAddrs) == 0 {
			return nil, fmt.Errorf("localhost resolved to zero addresses")
		}
		v4 := make([]string, 0, len(ipAddrs))
		v6 := make([]string, 0, len(ipAddrs))
		for _, rec := range ipAddrs {
			addrIP, ok := netip.AddrFromSlice(rec.IP)
			if !ok || !addrIP.IsValid() || rec.Zone != "" {
				return nil, fmt.Errorf("localhost resolved to invalid address")
			}
			unmapped := addrIP.Unmap()
			if !unmapped.IsLoopback() {
				return nil, fmt.Errorf("localhost resolved to non-loopback address %s", unmapped.String())
			}
			if unmapped.Is4() {
				v4 = append(v4, unmapped.String())
			} else {
				v6 = append(v6, unmapped.String())
			}
		}
		v4 = append(v4, v6...)
		var lastErr error
		for _, ipStr := range v4 {
			conn, dialErr := dial(ctx, network, net.JoinHostPort(ipStr, port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func isStrictLoopbackFallbackHost(hostname string) bool {
	h := strings.TrimRight(strings.ToLower(strings.TrimSpace(hostname)), ".")
	if h == "" || strings.Contains(h, "%") {
		return false
	}
	if h == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(h)
	if err != nil || !addr.IsValid() || addr.Zone() != "" {
		return false
	}
	return addr.Unmap().IsLoopback()
}

func hasASCIIControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func validateAndBuildLocalFallbackURL(
	target LocalFallbackTarget,
	proto WireProtocol,
	auditEndpoint string,
) (endpointURL, targetHost, failReason string, ok bool) {
	supported := target.Protocols
	if len(supported) == 0 {
		supported = []WireProtocol{ProtocolOpenAIChat}
	}
	if !slices.Contains(supported, proto) {
		return "", "", "local_fallback_protocol_unsupported", false
	}

	modelID := strings.TrimSpace(target.ModelID)
	if len(modelID) > maxLocalFallbackModelIDBytes || hasASCIIControlChars(modelID) {
		return "", "", "local_fallback_invalid_model", false
	}
	apiKey := strings.TrimSpace(target.APIKey)
	if len(apiKey) > maxLocalFallbackAPIKeyBytes || hasASCIIControlChars(apiKey) {
		return "", "", "local_fallback_invalid_credentials", false
	}

	rawURL := strings.TrimSpace(target.BaseURL)
	if rawURL == "" || len(rawURL) > maxLocalFallbackURLBytes || hasASCIIControlChars(rawURL) || strings.Contains(rawURL, "#") {
		return "", "", "local_fallback_invalid_url", false
	}
	for i := 0; i < len(rawURL); i++ {
		if rawURL[i] == ' ' || rawURL[i] == '\\' {
			return "", "", "local_fallback_invalid_url", false
		}
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Host == "" || strings.HasSuffix(parsed.Host, ":") ||
		parsed.User != nil || parsed.ForceQuery || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", "", "local_fallback_invalid_url", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", "local_fallback_invalid_url", false
	}
	if portStr := parsed.Port(); portStr != "" {
		port, portErr := strconv.Atoi(portStr)
		if portErr != nil || port < 1 || port > 65535 {
			return "", "", "local_fallback_invalid_url", false
		}
	}
	if !isStrictLoopbackFallbackHost(parsed.Hostname()) {
		return "", "", "local_fallback_non_loopback_rejected", false
	}
	for _, seg := range strings.Split(parsed.Path, "/") {
		if seg == ".." || seg == "." {
			return "", "", "local_fallback_invalid_url", false
		}
	}

	basePath := strings.TrimRight(parsed.Path, "/")
	var fullPath string
	switch proto {
	case ProtocolOpenAIChat:
		switch {
		case strings.HasSuffix(basePath, "/chat/completions"):
			fullPath = basePath
		case strings.HasSuffix(basePath, "/v1"):
			fullPath = basePath + "/chat/completions"
		default:
			fullPath = basePath + "/v1/chat/completions"
		}
	case ProtocolOpenAIResponses:
		switch {
		case strings.HasSuffix(basePath, "/responses"):
			fullPath = basePath
		case strings.HasSuffix(basePath, "/v1"):
			fullPath = basePath + "/responses"
		default:
			fullPath = basePath + "/v1/responses"
		}
	case ProtocolAnthropicMessages:
		wantCountTokens := strings.HasSuffix(strings.TrimSpace(auditEndpoint), "/count_tokens")
		leaf := "/messages"
		if wantCountTokens {
			leaf = "/messages/count_tokens"
		}
		switch {
		case strings.HasSuffix(basePath, "/messages/count_tokens"):
			if wantCountTokens {
				fullPath = basePath
			} else {
				fullPath = strings.TrimSuffix(basePath, "/count_tokens")
			}
		case strings.HasSuffix(basePath, "/messages"):
			if wantCountTokens {
				fullPath = basePath + "/count_tokens"
			} else {
				fullPath = basePath
			}
		case strings.HasSuffix(basePath, "/v1"):
			fullPath = basePath + leaf
		default:
			fullPath = basePath + "/v1" + leaf
		}
	default:
		return "", "", "local_fallback_protocol_unsupported", false
	}

	outURL := url.URL{
		Scheme: scheme,
		Host:   parsed.Host,
		Path:   fullPath,
	}
	return outURL.String(), strings.ToLower(parsed.Hostname()), "", true
}

// findRemoteMultimodalFetchURL scans structured multimodal attachment fields
// (image_url, file_url, audio_url, source.url) for non-loopback network URLs
// so a local multimodal model cannot be induced to fetch external resources.
func findRemoteMultimodalFetchURL(doc map[string]any) (string, bool) {
	return scanRemoteMultimodalValue(doc, 0)
}

func scanRemoteMultimodalValue(v any, depth int) (string, bool) {
	if depth > 64 {
		return "max_depth", true
	}
	switch typed := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			val := typed[k]
			switch k {
			case "image_url", "imageUrl", "file_url", "fileUrl", "audio_url", "audioUrl":
				if isDisallowedRemoteMediaFieldValue(val) {
					return k, true
				}
			case "source":
				if srcMap, isMap := val.(map[string]any); isMap {
					if rawURL, hasURL := srcMap["url"].(string); hasURL && isRemoteNonLoopbackMediaURL(rawURL) {
						return "source.url", true
					}
				}
			}
			if field, blocked := scanRemoteMultimodalValue(val, depth+1); blocked {
				return field, true
			}
		}
	case []any:
		for _, item := range typed {
			if field, blocked := scanRemoteMultimodalValue(item, depth+1); blocked {
				return field, true
			}
		}
	}
	return "", false
}

func isDisallowedRemoteMediaFieldValue(v any) bool {
	switch typed := v.(type) {
	case string:
		return isRemoteNonLoopbackMediaURL(typed)
	case map[string]any:
		if rawURL, ok := typed["url"].(string); ok && isRemoteNonLoopbackMediaURL(rawURL) {
			return true
		}
	}
	return false
}

func isRemoteNonLoopbackMediaURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || isDataURI(trimmed) {
		return false
	}
	if strings.HasPrefix(trimmed, "//") {
		return true
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return true
	}
	if parsed.Scheme == "" && parsed.Host == "" {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return true
	}
	return parsed.User != nil || !isStrictLoopbackFallbackHost(parsed.Hostname())
}

func collectConnectionHopHeaders(src http.Header) map[string]struct{} {
	if len(src) == 0 {
		return nil
	}
	var out map[string]struct{}
	for _, raw := range src.Values("Connection") {
		for _, tok := range strings.Split(raw, ",") {
			name := strings.ToLower(strings.TrimSpace(tok))
			if name == "" {
				continue
			}
			if out == nil {
				out = make(map[string]struct{}, 4)
			}
			out[name] = struct{}{}
		}
	}
	return out
}

func buildSafeLocalFallbackHeaders(
	src http.Header,
	proto WireProtocol,
	apiKey string,
	bodyLen int,
) http.Header {
	dst := make(http.Header, 8)
	connHop := collectConnectionHopHeaders(src)

	copyAllowed := func(canonicalName string) {
		lower := strings.ToLower(canonicalName)
		if _, isHop := connHop[lower]; isHop {
			return
		}
		for _, v := range src.Values(canonicalName) {
			trimmed := strings.TrimSpace(v)
			if trimmed == "" || hasASCIIControlChars(trimmed) {
				continue
			}
			dst.Add(canonicalName, trimmed)
		}
	}

	for _, allowed := range []string{
		"Accept",
		"User-Agent",
		"X-Request-Id",
		"X-Correlation-Id",
		"X-Client-Request-Id",
		"Traceparent",
		"Tracestate",
		"Idempotency-Key",
		HeaderOMLXCacheStore,
	} {
		copyAllowed(allowed)
	}
	if proto == ProtocolAnthropicMessages {
		copyAllowed("Anthropic-Version")
		if dst.Get("Anthropic-Version") == "" {
			dst.Set("Anthropic-Version", localFallbackAnthropicVer)
		}
		copyAllowed("Anthropic-Beta")
	}

	dst.Set("Content-Type", "application/json")
	dst.Set("Content-Length", strconv.Itoa(bodyLen))
	if trimmedKey := strings.TrimSpace(apiKey); trimmedKey != "" {
		dst.Set("Authorization", "Bearer "+trimmedKey)
	}
	return dst
}

func sanitizeLocalFallbackResponseHeaders(hdr http.Header) {
	if len(hdr) == 0 {
		return
	}
	for name := range collectConnectionHopHeaders(hdr) {
		hdr.Del(name)
	}
	for _, strip := range []string{
		"Connection",
		"Proxy-Connection",
		"Keep-Alive",
		"Transfer-Encoding",
		"TE",
		"Trailer",
		"Upgrade",
		"Location",
		"Set-Cookie",
		"Set-Cookie2",
		"WWW-Authenticate",
		"Proxy-Authenticate",
	} {
		hdr.Del(strip)
	}
}

func sanitizeHeaderToken(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxLocalFallbackModelIDBytes || hasASCIIControlChars(trimmed) {
		return ""
	}
	return trimmed
}

func drainAndCloseResponseBody(body io.ReadCloser) {
	if body == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(body, maxLocalFallbackDrainBytes))
	_ = body.Close()
}

func (c *airlockCore) buildLocalFallbackFailedResponse(
	req *http.Request,
	inspected *inspectedRequest,
	reason string,
) *http.Response {
	c.fallbackMetrics.failedClosed.Add(1)
	inspected.resolved.Reason = reason
	c.emitAudit(inspected, 0, 0)

	payload := map[string]any{
		"error": map[string]any{
			"code":    CodeAirlockFallbackLocalUnavailable,
			"message": "Privacy Airlock blocked cloud egress and the local loopback model runtime is unavailable; failing closed.",
			"details": map[string]any{
				"session_id":    inspected.sessionID,
				"reason":        reason,
				"entity_counts": inspected.decision.CategoryCounts,
			},
		},
	}
	raw, _ := json.Marshal(payload)
	headers := map[string]string{
		"Content-Type":         "application/json",
		HeaderAirlockAction:    string(ActionBlock),
		HeaderAirlockFallback:  AirlockFallbackValueFailedClosed,
		HeaderSessionID:        inspected.sessionID,
		"X-Linger-Privacy-Msg": reason,
	}
	return buildSyntheticResponse(req, http.StatusServiceUnavailable, raw, headers)
}

func (c *airlockCore) roundTripLocalFallback(
	req *http.Request,
	inspected *inspectedRequest,
) (*http.Response, error) {
	c.fallbackMetrics.attempted.Add(1)
	ctx := req.Context()
	if err := ctx.Err(); err != nil {
		c.fallbackMetrics.failedClosed.Add(1)
		inspected.resolved.Reason = "local_fallback_canceled"
		c.emitAudit(inspected, 0, 0)
		return nil, err
	}

	target, ok, resolveErr := c.localFallbackResolver(ctx, inspected.protocol)
	var releaseOnce sync.Once
	releaseTarget := func() {
		releaseOnce.Do(func() {
			if target.Release != nil {
				target.Release()
			}
		})
	}
	handedLeaseToBody := false
	defer func() {
		if !handedLeaseToBody {
			releaseTarget()
		}
	}()

	if err := ctx.Err(); err != nil {
		c.fallbackMetrics.failedClosed.Add(1)
		inspected.resolved.Reason = "local_fallback_canceled"
		c.emitAudit(inspected, 0, 0)
		return nil, err
	}
	if resolveErr != nil || !ok {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_unavailable"), nil
	}

	endpointURL, localHost, failReason, valid := validateAndBuildLocalFallbackURL(target, inspected.protocol, inspected.endpoint)
	if !valid {
		return c.buildLocalFallbackFailedResponse(req, inspected, failReason), nil
	}
	if inspected.fallbackDoc == nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_missing_payload"), nil
	}

	if trimmedModel := strings.TrimSpace(target.ModelID); trimmedModel != "" {
		inspected.fallbackDoc["model"] = trimmedModel
	}
	localBody, encErr := encodeCanonicalJSON(inspected.fallbackDoc)
	if encErr != nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_encode_failed"), nil
	}

	parsedTarget, parseErr := url.Parse(endpointURL)
	if parseErr != nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_invalid_url"), nil
	}
	localReq, reqErr := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(localBody))
	if reqErr != nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_invalid_url"), nil
	}
	localReq.Host = parsedTarget.Host
	localReq.ContentLength = int64(len(localBody))
	localReq.Header = buildSafeLocalFallbackHeaders(req.Header, inspected.protocol, target.APIKey, len(localBody))

	resp, rtErr := c.localFallbackTransport.RoundTrip(localReq)
	if rtErr != nil {
		if err := ctx.Err(); err != nil {
			c.fallbackMetrics.failedClosed.Add(1)
			inspected.resolved.Reason = "local_fallback_canceled"
			c.emitAudit(inspected, 0, 0)
			return nil, err
		}
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_unreachable"), nil
	}

	// Never follow or expose redirects from a local endpoint; fail closed immediately.
	if (resp.StatusCode >= http.StatusMultipleChoices && resp.StatusCode < http.StatusBadRequest) ||
		strings.TrimSpace(resp.Header.Get("Location")) != "" {
		drainAndCloseResponseBody(resp.Body)
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_redirect_blocked"), nil
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		statusCode := resp.StatusCode
		drainAndCloseResponseBody(resp.Body)
		return c.buildLocalFallbackFailedResponse(req, inspected, fmt.Sprintf("local_fallback_upstream_http_%d", statusCode)), nil
	}

	inspected.targetHost = localHost
	inspected.domainClass = DomainClassLoopback
	inspected.bytesSent = int64(len(localBody))

	sanitizeLocalFallbackResponseHeaders(resp.Header)
	resp.Header.Set(HeaderAirlockAction, string(DecisionFallbackLocal))
	resp.Header.Set(HeaderAirlockFallback, AirlockFallbackValueLocal)
	resp.Header.Set(HeaderSessionID, inspected.sessionID)
	resp.Header.Set(HeaderAirlockMaskedCount, "0")
	if safeModel := sanitizeHeaderToken(target.ModelID); safeModel != "" {
		resp.Header.Set(HeaderAirlockFallbackModel, safeModel)
	} else {
		resp.Header.Del(HeaderAirlockFallbackModel)
	}

	rawBody := resp.Body
	if rawBody == nil {
		rawBody = http.NoBody
	}
	guardedBody := newAirlockCancelClosingBody(ctx, rawBody, releaseTarget)
	handedLeaseToBody = true

	needsRehydration := c.vault != nil && c.vault.HasSession(inspected.sessionID)
	ct := strings.ToLower(resp.Header.Get("Content-Type"))

	if strings.Contains(ct, "text/event-stream") {
		c.fallbackMetrics.succeeded.Add(1)
		c.logLocalFallbackRouted(inspected, target)
		resp.Header.Del("Content-Length")
		resp.ContentLength = -1
		if needsRehydration {
			countedBody := &countingReadCloser{src: guardedBody}
			var auditOnce sync.Once
			emitOnce := func(rehydrated int) {
				auditOnce.Do(func() {
					c.emitAudit(inspected, rehydrated, countedBody.Count())
				})
			}
			sseReader := NewRehydratingSSEReader(
				countedBody,
				c.vault,
				inspected.sessionID,
				inspected.protocol,
				emitOnce,
			)
			resp.Body = &callbackOnCloseReadCloser{
				ReadCloser: sseReader,
				onClose:    func() { emitOnce(0) },
			}
			return resp, nil
		}
		resp.Body = newAuditCountingReadCloser(guardedBody, func(bytesRead int64) {
			c.emitAudit(inspected, 0, bytesRead)
		})
		return resp, nil
	}

	if strings.Contains(ct, "application/json") || isJSONContentType(ct) {
		rawResp, readErr := io.ReadAll(io.LimitReader(guardedBody, c.maxPayloadBytes+1))
		if readErr != nil {
			_ = guardedBody.Close()
			if err := ctx.Err(); err != nil {
				c.fallbackMetrics.failedClosed.Add(1)
				inspected.resolved.Reason = "local_fallback_canceled"
				c.emitAudit(inspected, 0, 0)
				return nil, err
			}
			return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_read_failed"), nil
		}
		if int64(len(rawResp)) > c.maxPayloadBytes {
			c.fallbackMetrics.succeeded.Add(1)
			c.logLocalFallbackRouted(inspected, target)
			streamed := newAuditCountingReadCloser(
				&multiReadCloser{
					Reader: io.MultiReader(bytes.NewReader(rawResp), guardedBody),
					closer: guardedBody,
				},
				func(bytesRead int64) {
					c.emitAudit(inspected, 0, bytesRead)
				},
			)
			resp.Body = streamed
			return resp, nil
		}
		_ = guardedBody.Close()
		rehydrated := rawResp
		rehydratedCount := 0
		if needsRehydration {
			rehydrated, rehydratedCount = c.rehydrateJSONBody(inspected.sessionID, inspected.protocol, rawResp)
		}
		c.fallbackMetrics.succeeded.Add(1)
		c.logLocalFallbackRouted(inspected, target)
		resp.Body = io.NopCloser(bytes.NewReader(rehydrated))
		resp.ContentLength = int64(len(rehydrated))
		resp.Header.Set("Content-Length", strconv.Itoa(len(rehydrated)))
		c.emitAudit(inspected, rehydratedCount, int64(len(rawResp)))
		return resp, nil
	}

	c.fallbackMetrics.succeeded.Add(1)
	c.logLocalFallbackRouted(inspected, target)
	resp.Body = newAuditCountingReadCloser(guardedBody, func(bytesRead int64) {
		c.emitAudit(inspected, 0, bytesRead)
	})
	return resp, nil
}

func (c *airlockCore) logLocalFallbackRouted(inspected *inspectedRequest, target LocalFallbackTarget) {
	c.logger.Info(
		"privacy.airlock_local_fallback_routed",
		"session_id", inspected.sessionID,
		"protocol", string(inspected.protocol),
		"endpoint", inspected.endpoint,
		"local_host", inspected.targetHost,
		"local_engine", strings.TrimSpace(target.Engine),
		"local_model", sanitizeHeaderToken(target.ModelID),
	)
}

func (c *airlockCore) serveLocalFallbackHTTP(
	w http.ResponseWriter,
	r *http.Request,
	inspected *inspectedRequest,
) {
	resp, err := c.roundTripLocalFallback(r, inspected)
	if err != nil || resp == nil {
		w.Header().Set("Connection", "close")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(HeaderAirlockAction, string(ActionBlock))
		w.Header().Set(HeaderAirlockFallback, AirlockFallbackValueFailedClosed)
		w.Header().Set(HeaderSessionID, inspected.sessionID)
		w.WriteHeader(http.StatusRequestTimeout)
		_, _ = io.WriteString(w, `{"error":{"code":"PRIVACY_AIRLOCK_FALLBACK_LOCAL_CANCELED","message":"Local fallback request was canceled before completion."}}`)
		return
	}
	defer func() { _ = resp.Body.Close() }()

	copyHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	flusher, canFlush := w.(http.Flusher)
	isStream := strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream")
	if isStream && canFlush {
		flusher.Flush()
	}

	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if isStream && canFlush {
				flusher.Flush()
			}
		}
		if readErr != nil {
			return
		}
	}
}

func (c *airlockCore) closeIdleLocalConnections() {
	if c == nil || c.localFallbackTransport == nil {
		return
	}
	if idler, ok := c.localFallbackTransport.(closeIdler); ok {
		idler.CloseIdleConnections()
	}
}

type airlockCancelClosingBody struct {
	ctx       context.Context
	body      io.ReadCloser
	onClose   func()
	closeOnce sync.Once
	closeErr  error
	stopWatch func() bool
}

func newAirlockCancelClosingBody(ctx context.Context, body io.ReadCloser, onClose func()) *airlockCancelClosingBody {
	b := &airlockCancelClosingBody{
		ctx:     ctx,
		body:    body,
		onClose: onClose,
	}
	b.stopWatch = context.AfterFunc(ctx, func() {
		_ = b.closeUnderlying()
	})
	return b
}

func (b *airlockCancelClosingBody) closeUnderlying() error {
	b.closeOnce.Do(func() {
		if b.body != nil {
			b.closeErr = b.body.Close()
		}
		if b.onClose != nil {
			b.onClose()
		}
	})
	return b.closeErr
}

func (b *airlockCancelClosingBody) Read(p []byte) (int, error) {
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

func (b *airlockCancelClosingBody) Close() error {
	if b.stopWatch != nil {
		b.stopWatch()
	}
	return b.closeUnderlying()
}

type callbackOnCloseReadCloser struct {
	io.ReadCloser
	once    sync.Once
	onClose func()
}

func (c *callbackOnCloseReadCloser) Close() error {
	err := c.ReadCloser.Close()
	c.once.Do(func() {
		if c.onClose != nil {
			c.onClose()
		}
	})
	return err
}

type auditCountingReadCloser struct {
	src     io.ReadCloser
	bytes   atomic.Int64
	once    sync.Once
	onAudit func(bytesRead int64)
}

func newAuditCountingReadCloser(src io.ReadCloser, onAudit func(bytesRead int64)) *auditCountingReadCloser {
	return &auditCountingReadCloser{
		src:     src,
		onAudit: onAudit,
	}
}

func (r *auditCountingReadCloser) emitOnce() {
	r.once.Do(func() {
		if r.onAudit != nil {
			r.onAudit(r.bytes.Load())
		}
	})
}

func (r *auditCountingReadCloser) Read(p []byte) (int, error) {
	n, err := r.src.Read(p)
	if n > 0 {
		r.bytes.Add(int64(n))
	}
	if err != nil {
		r.emitOnce()
	}
	return n, err
}

func (r *auditCountingReadCloser) Close() error {
	err := r.src.Close()
	r.emitOnce()
	return err
}
