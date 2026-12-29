package edgemodel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

// ErrBridgeNotLoopback rejects non-local inference URLs so on-device private
// data never leaks outside the handset or local loopback IPC bridge.
var ErrBridgeNotLoopback = errors.New("edgemodel: local bridge URL must target loopback or unix socket")

// ErrNoLocalBridgeFound indicates that auto-discovery found no reachable local loopback bridge.
var ErrNoLocalBridgeFound = errors.New("edgemodel: no reachable local loopback bridge found")

// ErrInvalidBridgeToken indicates a malformed local bridge Bearer token (such as
// containing whitespace, control characters, or non-printable/non-ASCII characters).
var ErrInvalidBridgeToken = errors.New("edgemodel: invalid bridge bearer token")

// ErrBridgeUnauthorized indicates the local bridge rejected authentication (HTTP 401 or 403).
var ErrBridgeUnauthorized = errors.New("edgemodel: bridge unauthorized")

// ErrBridgeUnavailable indicates the local bridge or its active inference runner is
// unavailable (HTTP 503 or unhealthy /v1/health status).
var ErrBridgeUnavailable = errors.New("edgemodel: bridge unavailable")

const bridgeErrorBodyReadTimeout = 250 * time.Millisecond

// BridgeHTTPError represents a non-2xx HTTP response from a local inference bridge.
type BridgeHTTPError struct {
	Operation  string
	StatusCode int
	Code       string
	Message    string
}

// Error formats a token-safe summary of the bridge HTTP failure.
func (e *BridgeHTTPError) Error() string {
	if e == nil {
		return ""
	}
	op := e.Operation
	if op == "" {
		op = "request"
	}
	var base string
	if op == "probe" && (e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden) {
		base = fmt.Sprintf("edgemodel: bridge probe unauthorized HTTP %d", e.StatusCode)
	} else {
		base = fmt.Sprintf("edgemodel: bridge %s HTTP %d", op, e.StatusCode)
	}
	if e.Code != "" {
		return base + " (" + e.Code + ")"
	}
	return base
}

// Unwrap maps HTTP 401/403 to ErrBridgeUnauthorized and HTTP 503 to ErrBridgeUnavailable.
func (e *BridgeHTTPError) Unwrap() error {
	if e == nil {
		return nil
	}
	switch e.StatusCode {
	case http.StatusUnauthorized, http.StatusForbidden:
		return ErrBridgeUnauthorized
	case http.StatusServiceUnavailable:
		return ErrBridgeUnavailable
	default:
		return nil
	}
}

type redactedBridgeError struct {
	err      error
	redacted string
}

func (e *redactedBridgeError) Error() string { return e.redacted }
func (e *redactedBridgeError) Unwrap() error { return e.err }

func validateBearerToken(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	for _, r := range raw {
		if unicode.IsSpace(r) || r < 0x21 || r > 0x7e {
			return "", ErrInvalidBridgeToken
		}
	}
	return raw, nil
}

func redactTokenString(s, token string) string {
	if s == "" || token == "" {
		return s
	}
	return strings.ReplaceAll(s, token, "[REDACTED]")
}

func redactBridgeError(err error, token string) error {
	if err == nil || token == "" {
		return err
	}
	msg := err.Error()
	if !strings.Contains(msg, token) {
		return err
	}
	return &redactedBridgeError{
		err:      err,
		redacted: redactTokenString(msg, token),
	}
}

func sanitizeBridgeText(s, token string, maxRunes int) string {
	s = redactTokenString(s, token)
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			b.WriteByte(' ')
			continue
		}
		b.WriteRune(r)
	}
	cleaned := strings.Join(strings.Fields(b.String()), " ")
	if maxRunes > 0 {
		if runes := []rune(cleaned); len(runes) > maxRunes {
			cleaned = strings.TrimSpace(string(runes[:maxRunes]))
		}
	}
	return cleaned
}

func parseBridgeErrorPayload(raw []byte, token string) (code, msg string) {
	if len(raw) == 0 {
		return "", ""
	}
	var nested struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &nested) == nil {
		code = nested.Error.Code
		if code == "" {
			code = nested.Code
		}
		msg = nested.Error.Message
		if msg == "" {
			msg = nested.Message
		}
	}
	if code == "" && msg == "" {
		var flat struct {
			Error   string `json:"error"`
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		if json.Unmarshal(raw, &flat) == nil {
			code = flat.Code
			if code == "" {
				code = flat.Error
			}
			msg = flat.Message
		}
	}
	if code == "" && msg == "" {
		msg = string(raw)
	}
	return sanitizeBridgeText(code, token, 64), sanitizeBridgeText(msg, token, 200)
}

func readBridgeHTTPError(operation string, statusCode int, body io.Reader, token string) *BridgeHTTPError {
	raw, _ := io.ReadAll(io.LimitReader(body, 4096))
	return buildBridgeHTTPError(operation, statusCode, raw, token)
}

// readBridgeHTTPErrorBounded bounds both byte size (4 KiB) and wall time on
// non-2xx error bodies by canceling the request context if the upstream server
// keeps the error stream open without EOF.
func readBridgeHTTPErrorBounded(cancelReq context.CancelFunc, operation string, statusCode int, body io.Reader, token string) *BridgeHTTPError {
	if cancelReq != nil {
		timer := time.AfterFunc(bridgeErrorBodyReadTimeout, cancelReq)
		defer timer.Stop()
	}
	return readBridgeHTTPError(operation, statusCode, body, token)
}

func buildBridgeHTTPError(operation string, statusCode int, raw []byte, token string) *BridgeHTTPError {
	code, msg := parseBridgeErrorPayload(raw, token)
	return &BridgeHTTPError{
		Operation:  operation,
		StatusCode: statusCode,
		Code:       code,
		Message:    msg,
	}
}

// Conventional loopback URLs for on-device inference bridges.
const (
	// DefaultLocalBridgeURL is the primary loopback port for an optional on-device
	// Apple Foundation Models, LiteRT, MLX-Swift, or llama.cpp bridge.
	DefaultLocalBridgeURL = "http://127.0.0.1:11435"
	// DefaultMLXSwiftBridgeURL is the conventional loopback port for an on-device MLX-Swift bridge.
	DefaultMLXSwiftBridgeURL = "http://127.0.0.1:11436"
	// DefaultLiteRTBridgeURL is the conventional loopback port for an on-device Android LiteRT bridge.
	DefaultLiteRTBridgeURL = "http://127.0.0.1:11437"
)

// LocalBridgeEngine connects to an optional on-device loopback HTTP or Unix-socket
// inference runner (llama.cpp server, MLX-Swift bridge, Apple Foundation Models
// bridge, or LiteRT bridge) using OpenAI-compatible local endpoints.
type LocalBridgeEngine struct {
	mu                sync.RWMutex
	kind              BackendKind
	rawURL            string
	baseURL           string
	bearerToken       string
	httpClient        *http.Client
	streamClient      *http.Client
	streamIdleTimeout time.Duration
}

// NormalizeBridgeBackend maps a backend identifier advertised by /v1/health or
// /v1/models into one of the recognized loopback bridge BackendKind constants.
func NormalizeBridgeBackend(raw string) (BackendKind, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case string(BackendAppleFM), "apple-fm", "applefm", "foundation_models", "foundation-models":
		return BackendAppleFM, true
	case string(BackendMLXSwift), "mlx-swift", "mlxswift", "mlx":
		return BackendMLXSwift, true
	case string(BackendLiteRT), "lite_rt", "lite-rt", "mediapipe", "mediapipe_litert":
		return BackendLiteRT, true
	case string(BackendLlamaCpp), "llama-cpp", "llamacpp":
		return BackendLlamaCpp, true
	default:
		return "", false
	}
}

// NormalizeThermalState maps OS/bridge thermal level names into ThermalState.
func NormalizeThermalState(raw string) (ThermalState, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case string(ThermalNominal), "none", "light", "ok":
		return ThermalNominal, true
	case string(ThermalFair), "moderate":
		return ThermalFair, true
	case string(ThermalSerious), "severe":
		return ThermalSerious, true
	case string(ThermalCritical), "emergency", "shutdown":
		return ThermalCritical, true
	default:
		return "", false
	}
}

// NormalizeModelState maps bridge per-model status strings into ModelState.
func NormalizeModelState(raw string) (ModelState, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case string(ModelStateLoaded), "active":
		return ModelStateLoaded, true
	case string(ModelStateReady), "idle":
		return ModelStateReady, true
	case string(ModelStateAvailable), "unloaded":
		return ModelStateAvailable, true
	case string(ModelStatePaused), "throttled":
		return ModelStatePaused, true
	default:
		return "", false
	}
}

// ValidateLoopbackBridgeURL ensures rawURL targets loopback (127.0.0.1, ::1,
// localhost) or a unix:// socket path. Empty rawURL is allowed (disables bridge).
func ValidateLoopbackBridgeURL(rawURL string) (string, error) {
	trimmed := strings.Trim(rawURL, " ")
	if trimmed == "" {
		return "", nil
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", ErrBridgeNotLoopback
		}
	}
	uStr := strings.TrimRight(trimmed, "/")
	if uStr == "" {
		return "", ErrBridgeNotLoopback
	}
	if strings.HasPrefix(strings.ToLower(uStr), "unix://") {
		sock := strings.TrimSpace(uStr[len("unix://"):])
		if sock == "" || strings.ContainsRune(sock, 0) {
			return "", ErrBridgeNotLoopback
		}
		return "unix://" + sock, nil
	}
	u, err := url.Parse(uStr)
	if err != nil {
		return "", fmt.Errorf("edgemodel: invalid bridge URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", ErrBridgeNotLoopback
	}
	if u.Opaque != "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.ContainsAny(uStr, "?#") {
		return "", ErrBridgeNotLoopback
	}
	if _, portStr, splitErr := net.SplitHostPort(u.Host); splitErr == nil {
		if portStr == "" {
			return "", ErrBridgeNotLoopback
		}
		port, pErr := strconv.Atoi(portStr)
		if pErr != nil || port < 1 || port > 65535 {
			return "", ErrBridgeNotLoopback
		}
	} else if strings.HasSuffix(u.Host, ":") || u.Port() != "" {
		return "", ErrBridgeNotLoopback
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "localhost" {
		return uStr, nil
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return "", ErrBridgeNotLoopback
	}
	return uStr, nil
}

// NewLocalBridgeEngine creates a loopback-confined bridge engine.
func NewLocalBridgeEngine(kind BackendKind, rawURL string) (*LocalBridgeEngine, error) {
	return NewLocalBridgeEngineWithToken(kind, rawURL, "")
}

// NewLocalBridgeEngineWithToken creates a loopback-confined bridge engine with
// an optional per-process Bearer token for local IPC authentication.
func NewLocalBridgeEngineWithToken(kind BackendKind, rawURL, bearerToken string) (*LocalBridgeEngine, error) {
	cleaned, err := ValidateLoopbackBridgeURL(rawURL)
	if err != nil {
		return nil, err
	}
	validToken, err := validateBearerToken(bearerToken)
	if err != nil {
		return nil, err
	}
	if norm, ok := NormalizeBridgeBackend(string(kind)); ok {
		kind = norm
	} else if kind == "" || kind == BackendAuto || kind == BackendBuiltin {
		kind = BackendLlamaCpp
	}
	tr := &http.Transport{
		Proxy:                 nil, // Never send loopback IPC traffic through ambient HTTP proxies.
		DisableKeepAlives:     false,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       30 * time.Second,
		ResponseHeaderTimeout: 3 * time.Second,
	}
	baseURL := cleaned
	if strings.HasPrefix(strings.ToLower(cleaned), "unix://") {
		sockPath := cleaned[len("unix://"):]
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sockPath)
		}
		baseURL = "http://localhost"
	} else if cleaned != "" {
		tr.DialContext = dialLoopbackOnly
	}
	noRedirect := func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &LocalBridgeEngine{
		kind:        kind,
		rawURL:      cleaned,
		baseURL:     baseURL,
		bearerToken: validToken,
		httpClient: &http.Client{
			Transport:     tr,
			Timeout:       4 * time.Second,
			CheckRedirect: noRedirect,
		},
		streamClient: &http.Client{
			Transport:     tr,
			CheckRedirect: noRedirect,
		},
		streamIdleTimeout: DefaultBridgeStreamIdleTimeout,
	}, nil
}

// dialLoopbackOnly verifies that the resolved destination IP is strictly loopback
// before opening any TCP socket, preventing DNS rebinding escapes while trying
// all resolved loopback addresses (e.g. IPv6 ::1 and IPv4 127.0.0.1).
func dialLoopbackOnly(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, ErrBridgeNotLoopback
	}
	if ip := net.ParseIP(host); ip != nil {
		if !ip.IsLoopback() {
			return nil, ErrBridgeNotLoopback
		}
		var d net.Dialer
		return d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
	}
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil, err
	}
	var (
		d        net.Dialer
		lastErr  error
		loopback bool
	)
	for _, resolved := range ips {
		if resolved.IP == nil || !resolved.IP.IsLoopback() {
			continue
		}
		loopback = true
		conn, dialErr := d.DialContext(ctx, network, net.JoinHostPort(resolved.IP.String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	if loopback && lastErr != nil {
		return nil, lastErr
	}
	return nil, ErrBridgeNotLoopback
}

// Close releases idle HTTP/Unix-socket connections held by this bridge engine.
func (e *LocalBridgeEngine) Close() {
	if e == nil {
		return
	}
	if e.httpClient != nil {
		e.httpClient.CloseIdleConnections()
	}
	if e.streamClient != nil && e.streamClient != e.httpClient {
		e.streamClient.CloseIdleConnections()
	}
}

// SetBearerToken configures or clears the optional per-process Bearer token.
// Invalid tokens containing whitespace, control characters, or non-printable
// ASCII fail closed by clearing the token.
func (e *LocalBridgeEngine) SetBearerToken(token string) {
	if e == nil {
		return
	}
	validToken, err := validateBearerToken(token)
	if err != nil {
		validToken = ""
	}
	e.mu.Lock()
	e.bearerToken = validToken
	e.mu.Unlock()
}

func (e *LocalBridgeEngine) currentBearerToken() string {
	if e == nil {
		return ""
	}
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.bearerToken
}

// URL returns the normalized loopback or unix:// URL configured on this bridge.
func (e *LocalBridgeEngine) URL() string {
	if e == nil {
		return ""
	}
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.rawURL
}

// Name returns the configured or discovered local bridge backend kind.
func (e *LocalBridgeEngine) Name() BackendKind {
	if e == nil {
		return BackendLlamaCpp
	}
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.kind
}

func (e *LocalBridgeEngine) applyHeaders(req *http.Request) {
	e.mu.RLock()
	kind := e.kind
	token := e.bearerToken
	e.mu.RUnlock()
	req.Header.Set("X-Linger-Edge-Backend", string(kind))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
}

func buildBridgeChatPayload(req TextRequest, stream bool) ([]byte, []string, error) {
	catalogHint := defaultCatalogFamilyForModel(req.Model)
	formatted := FormatTextRequestPrompt(req, catalogHint)
	messages := make([]map[string]string, 0, len(formatted.Messages))
	for _, m := range formatted.Messages {
		messages = append(messages, map[string]string{
			"role":    m.Role,
			"content": m.Content,
		})
	}
	maxTok := req.MaxTokens
	if maxTok <= 0 {
		maxTok = 256
	}
	payload := map[string]any{
		"model":       string(req.Model),
		"messages":    messages,
		"max_tokens":  maxTok,
		"temperature": req.Temperature,
		"stream":      stream,
	}
	if len(formatted.Stop) > 0 {
		payload["stop"] = formatted.Stop
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, nil, err
	}
	return body, formatted.Stop, nil
}

func defaultCatalogFamilyForModel(id ModelID) string {
	switch id {
	case ModelTinyText05B, ModelEdgeChat15B:
		return "qwen-edge"
	default:
		return ""
	}
}

// GenerateText calls POST /v1/chat/completions on the local bridge.
func (e *LocalBridgeEngine) GenerateText(ctx context.Context, req TextRequest) (TextResponse, error) {
	if e == nil || e.baseURL == "" {
		return TextResponse{}, errors.New("edgemodel: bridge URL not configured")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	start := time.Now()
	body, stopSeqs, err := buildBridgeChatPayload(req, false)
	if err != nil {
		return TextResponse{}, err
	}
	token := e.currentBearerToken()
	reqCtx, cancelReq := context.WithCancel(ctx)
	defer cancelReq()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, e.baseURL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return TextResponse{}, redactBridgeError(err, token)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	e.applyHeaders(httpReq)
	resp, err := e.httpClient.Do(httpReq)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return TextResponse{}, ctxErr
		}
		return TextResponse{}, redactBridgeError(err, token)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return TextResponse{}, readBridgeHTTPErrorBounded(cancelReq, "generate", resp.StatusCode, resp.Body, token)
	}
	if isEventStreamContentType(resp.Header.Get("Content-Type")) {
		return e.consumeBridgeSSE(ctx, cancelReq, resp.Body, token, stopSeqs, start, nil)
	}
	return e.decodeBridgeChatJSON(ctx, resp.Body, token, stopSeqs, start, nil)
}

// Embed calls POST /v1/embeddings on the local bridge.
func (e *LocalBridgeEngine) Embed(ctx context.Context, texts []string) ([][]float32, error) {
	if e == nil || e.baseURL == "" {
		return nil, errors.New("edgemodel: bridge URL not configured")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if len(texts) == 0 {
		return nil, nil
	}
	body, err := json.Marshal(map[string]any{
		"model": string(ModelEmbedMultilingual),
		"input": texts,
	})
	if err != nil {
		return nil, err
	}
	token := e.currentBearerToken()
	reqCtx, cancelReq := context.WithCancel(ctx)
	defer cancelReq()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, e.baseURL+"/v1/embeddings", bytes.NewReader(body))
	if err != nil {
		return nil, redactBridgeError(err, token)
	}
	httpReq.Header.Set("Content-Type", "application/json")
	e.applyHeaders(httpReq)
	resp, err := e.httpClient.Do(httpReq)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, redactBridgeError(err, token)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, readBridgeHTTPErrorBounded(cancelReq, "embed", resp.StatusCode, resp.Body, token)
	}
	var out struct {
		Data []struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&out); err != nil {
		return nil, redactBridgeError(err, token)
	}
	if len(out.Data) != len(texts) {
		return nil, fmt.Errorf("edgemodel: bridge returned %d embeddings for %d inputs", len(out.Data), len(texts))
	}
	vecs := make([][]float32, len(texts))
	seen := make([]bool, len(texts))
	expectedDim := 0
	for i, item := range out.Data {
		idx := item.Index
		if idx < 0 || idx >= len(vecs) {
			idx = i
		}
		if seen[idx] {
			return nil, fmt.Errorf("edgemodel: bridge returned duplicate embedding index %d", idx)
		}
		if len(item.Embedding) == 0 {
			return nil, errors.New("edgemodel: bridge returned empty embedding vector")
		}
		if expectedDim == 0 {
			expectedDim = len(item.Embedding)
		} else if len(item.Embedding) != expectedDim {
			return nil, fmt.Errorf("edgemodel: bridge returned mismatched embedding dimensions (%d vs %d)", len(item.Embedding), expectedDim)
		}
		for _, v := range item.Embedding {
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				return nil, errors.New("edgemodel: bridge returned non-finite embedding value")
			}
		}
		seen[idx] = true
		vecs[idx] = item.Embedding
	}
	return vecs, nil
}
