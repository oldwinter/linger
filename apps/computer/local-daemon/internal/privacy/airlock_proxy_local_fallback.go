package privacy

import (
	"context"
	"fmt"
	"mime"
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
	localFallbackAnthropicVer    = "2023-06-01"
)

// LocalFallbackTarget describes a verified loopback local model endpoint
// eligible to serve a Privacy Airlock DecisionFallbackLocal request without
// outbound cloud egress.
type LocalFallbackTarget struct {
	// BaseURL must target "localhost" (case-insensitive, optional trailing
	// dot, verified at dial time to resolve solely to unzoned loopback IPs) or
	// an unzoned IPv4/IPv6 loopback IP literal (127.0.0.0/8, ::1, or
	// IPv4-mapped ::ffff:127.0.0.0/104), such as "http://127.0.0.1:18302/v1".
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

// LocalFallbackMetrics returns secret-free counters for local fallback routing.
func (t *AirlockRoundTripper) LocalFallbackMetrics() LocalFallbackMetricsSnapshot {
	if t == nil || t.core == nil {
		return LocalFallbackMetricsSnapshot{}
	}
	return t.core.fallbackMetrics.snapshot()
}

// CloseIdleConnections closes idle connections on both the cloud and loopback
// local-fallback transports.
func (t *AirlockRoundTripper) CloseIdleConnections() {
	if t == nil {
		return
	}
	if idler, ok := t.next.(closeIdler); ok {
		idler.CloseIdleConnections()
	}
	if t.core != nil {
		t.core.closeIdleLocalConnections()
	}
}

// LocalFallbackMetrics returns secret-free counters for local fallback routing.
func (h *AirlockHandler) LocalFallbackMetrics() LocalFallbackMetricsSnapshot {
	if h == nil || h.core == nil {
		return LocalFallbackMetricsSnapshot{}
	}
	return h.core.fallbackMetrics.snapshot()
}

// CloseIdleConnections closes any idle connections held by the loopback
// local-fallback transport.
func (h *AirlockHandler) CloseIdleConnections() {
	if h != nil && h.core != nil {
		h.core.closeIdleLocalConnections()
	}
}

func resolveLocalFallbackTransport(cfg AirlockConfig) http.RoundTripper {
	if cfg.LocalFallbackTransport != nil {
		return cfg.LocalFallbackTransport
	}
	if cfg.LocalFallbackResolver != nil {
		return defaultLocalFallbackLoopbackTransport()
	}
	return nil
}

func enforceLocalFallbackChoicePolicy(decision PolicyDecision, resolved ResolvedDecision) ResolvedDecision {
	if resolved.FallbackLocal && len(decision.AllowedChoices) > 0 && !slices.Contains(decision.AllowedChoices, DecisionFallbackLocal) {
		return ResolvedDecision{
			Action:  ActionBlock,
			Aborted: true,
			Reason:  "fallback_local_disallowed_by_policy",
		}
	}
	return resolved
}

func (c *airlockCore) prepareLocalFallbackInspection(
	doc map[string]any,
	proto WireProtocol,
	trustedTokens opaqueTokenChecker,
	postStrictSanitizers []func(),
	out *inspectedRequest,
	reject func(status int, code, msg, reason string) (*inspectedRequest, *airlockRejection, error),
) (*inspectedRequest, *airlockRejection, bool) {
	if out.action != ActionBlock || !out.resolved.FallbackLocal || c.localFallbackResolver == nil {
		return nil, nil, false
	}
	if c.policy.Config().Mode == PolicyModeStrict {
		if field, opaque := findOpaqueMultimodalField(doc, proto, trustedTokens); opaque {
			rejOut, rej, _ := reject(
				http.StatusForbidden,
				"PRIVACY_AIRLOCK_OPAQUE_MULTIMODAL",
				"Opaque multimodal payloads cannot be statically audited while Privacy Airlock is in Strict mode.",
				"opaque_multimodal:"+field,
			)
			return rejOut, rej, true
		}
	}
	if field, remote := findRemoteMultimodalFetchURL(doc); remote {
		rejOut, rej, _ := reject(
			http.StatusForbidden,
			CodeAirlockRemoteMediaBlocked,
			"Remote multimodal URLs cannot be fetched while routing through Privacy Airlock local fallback.",
			"remote_multimodal_url:"+field,
		)
		return rejOut, rej, true
	}
	sanitizeNonStrictDataURIs(doc, postStrictSanitizers)
	out.fallbackDoc = doc
	return out, nil, true
}

var defaultLocalFallbackLoopbackTransport = sync.OnceValue(newLocalFallbackLoopbackTransport)

func newLocalFallbackLoopbackTransport() *http.Transport {
	// Construct a dedicated transport from scratch with zero dependency on
	// package-global http.DefaultTransport so mutated global state, custom
	// TLS/Dial hooks, or ambient HTTP(S)_PROXY settings can never leak into
	// loopback local fallback. Keep standard HTTP/1.1 framing (no implicit
	// "Connection: close" on outbound requests) so local HTTP/1.1 servers keep
	// background disconnect detection active during SSE streaming and cancel
	// r.Context() immediately when a stream aborts, and verify every resolved
	// IP is loopback right before dialing.
	return &http.Transport{
		Proxy:                 nil,
		DialContext:           newStrictLoopbackFallbackDialContext(nil, nil),
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          4,
		MaxIdleConnsPerHost:   2,
		IdleConnTimeout:       15 * time.Second,
		TLSHandshakeTimeout:   5 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		ResponseHeaderTimeout: 0,
	}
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
				return nil, fmt.Errorf("local fallback IP %q is not an unzoned loopback address (127.0.0.0/8, ::1, or ::ffff:127.0.0.0/104)", host)
			}
			return dial(ctx, network, net.JoinHostPort(unmapped.String(), port))
		}
		normHost := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
		if normHost != "localhost" {
			return nil, fmt.Errorf("local fallback host %q must be localhost or an unzoned loopback IP (127.0.0.0/8, ::1, or ::ffff:127.0.0.0/104)", host)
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
				return nil, fmt.Errorf("localhost resolved to non-loopback address %s (expected 127.0.0.0/8, ::1, or ::ffff:127.0.0.0/104)", unmapped.String())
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

// isStrictLoopbackFallbackHost reports whether hostname is "localhost"
// (case-insensitive, optional trailing dot) or an unzoned IPv4/IPv6 loopback
// IP literal (127.0.0.0/8, ::1, or IPv4-mapped ::ffff:127.0.0.0/104).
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
	if hasASCIIControlChars(raw) {
		return true
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return true
	}
	if isSafeDataMediaURI(trimmed) {
		return false
	}
	return !isStrictLoopbackMediaHTTPURL(trimmed)
}

func isSafeDataMediaURI(trimmed string) bool {
	if len(trimmed) < 6 || !equalFoldASCII(trimmed[:5], "data:") {
		return false
	}
	rest := trimmed[5:]
	if strings.HasPrefix(rest, "//") {
		return false
	}
	header, payload, found := strings.Cut(rest, ",")
	if !found || strings.ContainsAny(header, "\\@:") {
		return false
	}
	parts := strings.Split(header, ";")
	mediaType := strings.TrimSpace(parts[0])
	encoded := equalFoldASCII(mediaType, "base64")
	if encoded {
		mediaType = ""
	}
	params := []string{mediaType}
	for _, part := range parts[1:] {
		token := strings.TrimSpace(part)
		if equalFoldASCII(token, "base64") {
			if encoded {
				return false
			}
			encoded = true
		} else {
			if token == "" || !strings.Contains(token, "=") {
				return false
			}
			params = append(params, token)
		}
	}
	if mediaType != "" {
		if !strings.Contains(mediaType, "/") {
			return false
		}
		if _, _, err := mime.ParseMediaType(strings.Join(params, ";")); err != nil {
			return false
		}
	}
	unescaped, err := url.PathUnescape(payload)
	if err != nil {
		return false
	}
	if encoded {
		return isValidBase64MediaPayload(unescaped)
	}
	return true
}

func isValidBase64MediaPayload(s string) bool {
	if len(s) == 0 || len(s)%4 == 1 {
		return false
	}
	padCount := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '=' {
			padCount++
			if padCount > 2 {
				return false
			}
			continue
		}
		if padCount > 0 {
			return false
		}
		isAlphaNum := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '+' && c != '/' && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

func isStrictLoopbackMediaHTTPURL(trimmed string) bool {
	if len(trimmed) > maxLocalFallbackURLBytes || strings.ContainsAny(trimmed, " \\") {
		return false
	}
	hasHTTP := len(trimmed) > 7 && equalFoldASCII(trimmed[:7], "http://")
	hasHTTPS := len(trimmed) > 8 && equalFoldASCII(trimmed[:8], "https://")
	if !hasHTTP && !hasHTTPS {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" || parsed.Host == "" ||
		strings.HasSuffix(parsed.Host, ":") || parsed.User != nil {
		return false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return false
	}
	if portStr := parsed.Port(); portStr != "" {
		port, portErr := strconv.Atoi(portStr)
		if portErr != nil || port < 1 || port > 65535 {
			return false
		}
	}
	if !isStrictLoopbackFallbackHost(parsed.Hostname()) {
		return false
	}
	for _, seg := range strings.Split(parsed.Path, "/") {
		if seg == ".." || seg == "." {
			return false
		}
	}
	return true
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
