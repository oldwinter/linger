package unifiedgateway

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	// maxInferenceBodyBytes caps inbound JSON requests and non-stream responses
	// (32 MiB accommodates multi-turn tool contexts and base64 screenshots).
	maxInferenceBodyBytes = 32 << 20
	// maxImageDecodedBytes caps each inline base64 image after decoding.
	maxImageDecodedBytes = 16 << 20
	// maxImageBase64Chars caps raw base64 characters before decoding.
	maxImageBase64Chars = 24 << 20
	// maxUpstreamErrorBytes caps error payloads read from loopback engines.
	maxUpstreamErrorBytes = 64 << 10
	// maxSSELineBytes bounds a single SSE line from upstream to prevent OOM.
	maxSSELineBytes = 4 << 20
	// maxSSEEventBytes bounds accumulated multi-line SSE event payloads.
	maxSSEEventBytes = 8 << 20
)

// sseKeepaliveInterval emits SSE keepalive comments during cold-start wakes
// so external SDKs do not time out while a local model loads weights.
// Defined as a package var so tests can shorten the tick deterministically.
var sseKeepaliveInterval = 5 * time.Second

var (
	errPayloadTooLarge            = errors.New("request payload exceeds gateway limit")
	errUpstreamPayloadTooLarge    = errors.New("local model response exceeds gateway size limit")
	errSSEFrameTooLarge           = errors.New("local model SSE frame exceeds size limit")
	errUpstreamPrematureEOF       = errors.New("local model stream ended prematurely without [DONE]")
	errUpstreamMalformedJSON      = errors.New("local model stream emitted malformed JSON")
	errUpstreamEmptyStream        = errors.New("local model stream completed with no choices")
	errUpstreamIncompleteToolArgs = errors.New("local model stream emitted incomplete tool call arguments")
)

type upstreamStreamError struct {
	Type    string
	Code    string
	Message string
}

func (e *upstreamStreamError) Error() string {
	if e != nil && e.Message != "" {
		return e.Message
	}
	return "local model backend reported a stream error"
}

// newLoopbackHTTPClient builds an HTTP client locked strictly to loopback
// targets with ambient HTTP(S)_PROXY inheritance disabled so local inference
// never leaks outbound even under Airgap or system proxy settings.
func newLoopbackHTTPClient() *http.Client {
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{
			MaxIdleConns:        64,
			IdleConnTimeout:     90 * time.Second,
			TLSHandshakeTimeout: 10 * time.Second,
		}
	}
	tr.Proxy = nil
	tr.DialContext = netaddr.DialContext(netaddr.PolicyLoopbackOnly, 15*time.Second)
	return &http.Client{
		Transport: tr,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// validateLoopbackBaseURL verifies that baseURL is a direct loopback HTTP URL
// (with no userinfo, query string, or fragment) and returns a canonical string
// that lowercases ONLY scheme and host while preserving exact escaped path
// semantics (never decoding %2F or altering path case).
func validateLoopbackBaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("upstream model endpoint is empty")
	}
	if strings.ContainsAny(trimmed, "?#") {
		return "", errors.New("upstream model endpoint must not include query parameters or fragments")
	}
	// Strip only literal trailing '/' bytes — never decode percent-escapes like %2F.
	trimmed = strings.TrimRight(trimmed, "/")
	if trimmed == "" {
		return "", errors.New("upstream model endpoint is empty")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "http") || parsed.Host == "" || parsed.User != nil {
		return "", errors.New("upstream model endpoint must be a direct loopback HTTP URL")
	}
	if parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" {
		return "", errors.New("upstream model endpoint must not include query parameters or fragments")
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return "", errors.New("upstream model endpoint must bind a loopback address")
	}
	// Reassemble using EscapedPath() so raw percent-encodings (%2F / %2f) and
	// path case (/v1 vs /V1) are preserved identically to the HTTP wire request.
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host) + parsed.EscapedPath(), nil
}

// chatCompletionsURL builds the authoritative loopback /chat/completions target
// URI from a model's baseURL. Both upstream forwarding and endpoint-drift
// locking share this exact function so equal normalized keys guarantee
// byte-identical upstream request URIs.
func chatCompletionsURL(baseURL string) (string, error) {
	clean, err := validateLoopbackBaseURL(baseURL)
	if err != nil {
		return "", err
	}
	if strings.HasSuffix(clean, "/chat/completions") {
		return clean, nil
	}
	if strings.HasSuffix(clean, "/v1") {
		return clean + "/chat/completions", nil
	}
	return clean + "/v1/chat/completions", nil
}

// embeddingsURL builds the authoritative loopback /embeddings target URI from
// a model's baseURL. Both upstream forwarding and endpoint-drift locking share
// this exact function so equal normalized keys guarantee byte-identical URIs.
func embeddingsURL(baseURL string) (string, error) {
	clean, err := validateLoopbackBaseURL(baseURL)
	if err != nil {
		return "", err
	}
	if strings.HasSuffix(clean, "/embeddings") {
		return clean, nil
	}
	if strings.HasSuffix(clean, "/v1") {
		return clean + "/embeddings", nil
	}
	return clean + "/v1/embeddings", nil
}

// validateAllowedImageMediaType enforces the strict unified image MIME
// whitelist across all three protocols (OpenAI Chat, Responses, Anthropic).
func validateAllowedImageMediaType(mediaType string) (string, error) {
	norm := strings.ToLower(strings.TrimSpace(mediaType))
	switch norm {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return norm, nil
	default:
		return "", fmt.Errorf("unsupported image media type %q; allowed types are image/png, image/jpeg, image/webp, image/gif", mediaType)
	}
}

// detectAllowedImageMIME inspects magic header bytes to verify the decoded
// binary payload truly matches one of the four permitted raster image formats.
func detectAllowedImageMIME(data []byte) string {
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		return "image/png"
	}
	if len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		return "image/jpeg"
	}
	if len(data) >= 6 && (bytes.Equal(data[:6], []byte("GIF87a")) || bytes.Equal(data[:6], []byte("GIF89a"))) {
		return "image/gif"
	}
	if len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return "image/webp"
	}
	return ""
}

// validateBase64Image validates MIME type, base64 encoding, decoded size bounds,
// and real image magic bytes matching the declared MIME type.
func validateBase64Image(mediaType, rawBase64 string) (string, string, error) {
	normType, err := validateAllowedImageMediaType(mediaType)
	if err != nil {
		return "", "", err
	}
	cleaned := strings.TrimSpace(rawBase64)
	if cleaned == "" {
		return "", "", errors.New("base64 image payload is empty")
	}
	if len(cleaned) > maxImageBase64Chars {
		return "", "", errors.New("base64 image payload exceeds gateway size limit")
	}
	compact := strings.Map(func(r rune) rune {
		if r == '\r' || r == '\n' {
			return -1
		}
		return r
	}, cleaned)
	if compact == "" {
		return "", "", errors.New("base64 image payload is empty")
	}
	decoded, decErr := base64.StdEncoding.DecodeString(compact)
	if decErr != nil {
		decoded, decErr = base64.RawStdEncoding.DecodeString(compact)
		if decErr != nil {
			return "", "", errors.New("image data is not valid base64")
		}
	}
	if len(decoded) == 0 || len(decoded) > maxImageDecodedBytes {
		return "", "", errors.New("decoded image size is out of allowed bounds")
	}
	if actualMIME := detectAllowedImageMIME(decoded); actualMIME != normType {
		return "", "", fmt.Errorf("decoded image magic bytes do not match declared media type %q", normType)
	}
	return normType, compact, nil
}

// validateDataImageURL accepts ONLY inline base64 data:image/{png,jpeg,webp,gif};base64,...
// URIs and rejects remote http(s)://, file://, SVG, forged MIME, or invalid base64 fail-closed.
func validateDataImageURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("image URL is empty")
	}
	lower := strings.ToLower(trimmed)
	if !strings.HasPrefix(lower, "data:") {
		return "", errors.New("remote or non-base64 image URLs are rejected by the local gateway; send inline base64 data:image/* URIs only")
	}
	header, payload, ok := strings.Cut(trimmed, ",")
	if !ok {
		return "", errors.New("malformed base64 image data URI")
	}
	lowerHeader := strings.ToLower(strings.TrimSpace(header))
	if !strings.HasSuffix(lowerHeader, ";base64") {
		return "", errors.New("image data URI must be base64-encoded")
	}
	mediaType := strings.TrimSuffix(strings.TrimPrefix(lowerHeader, "data:"), ";base64")
	normType, compact, err := validateBase64Image(mediaType, payload)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("data:%s;base64,%s", normType, compact), nil
}

func isCompleteToolArgsJSON(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return true
	}
	return json.Valid([]byte(trimmed))
}

func randomID(prefix string) string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return prefix + hex.EncodeToString(b[:])
}

type apiProtocol string

const (
	protoOpenAIChat      apiProtocol = "openai-chat"
	protoOpenAIResponses apiProtocol = "openai-responses"
	protoAnthropic       apiProtocol = "anthropic"
)

// marshalJSONResponse encodes v to a newline-terminated JSON byte slice before
// HTTP headers are committed so encoding failures (such as non-finite floats)
// never leave clients with a truncated or empty 200 OK response.
func marshalJSONResponse(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return append(raw, '\n'), nil
}

func isRetryableArbiterErrorCode(status int, code string) bool {
	if status != http.StatusServiceUnavailable {
		return false
	}
	return localmodels.IsMemoryArbiterRefusalCode(code) || strings.EqualFold(strings.TrimSpace(code), "memory_insufficient")
}

func writeProtocolError(w http.ResponseWriter, proto apiProtocol, status int, errType, code, msg string) {
	retryable := isRetryableArbiterErrorCode(status, code)
	var payload any
	if proto == protoAnthropic {
		anthType := mapAnthropicErrorType(status, errType)
		errObj := map[string]any{
			"type":    anthType,
			"message": msg,
		}
		if retryable {
			errObj["retryable"] = true
			if code != "" {
				errObj["code"] = code
			}
		}
		payload = map[string]any{
			"type":  "error",
			"error": errObj,
		}
	} else {
		errObj := map[string]any{
			"message": msg,
			"type":    errType,
		}
		if code != "" {
			errObj["code"] = code
		}
		if retryable {
			errObj["retryable"] = true
		}
		payload = map[string]any{"error": errObj}
	}
	raw, err := marshalJSONResponse(payload)
	if err != nil {
		raw = []byte(`{"error":{"type":"api_error","code":"encode_failed","message":"Failed to encode error response."}}` + "\n")
	}
	w.Header().Set("Content-Type", "application/json")
	if status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable {
		w.Header().Set("Retry-After", "2")
	}
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

// writeSSEErrorEvent writes a protocol-appropriate SSE error frame after HTTP
// 200 SSE headers have already been committed (e.g. after cold-load keepalives).
func writeSSEErrorEvent(cw *countingResponseWriter, proto apiProtocol, status int, errType, code, msg string) {
	retryable := isRetryableArbiterErrorCode(status, code)
	switch proto {
	case protoAnthropic:
		anthType := mapAnthropicErrorType(status, errType)
		errObj := map[string]any{
			"type":    anthType,
			"message": msg,
		}
		if retryable {
			errObj["retryable"] = true
			if code != "" {
				errObj["code"] = code
			}
		}
		payload, _ := json.Marshal(map[string]any{
			"type":  "error",
			"error": errObj,
		})
		_, _ = io.WriteString(cw, "event: error\ndata: ")
		_, _ = cw.Write(payload)
		_, _ = io.WriteString(cw, "\n\n")
		_ = cw.Flush()
	case protoOpenAIResponses:
		errObj := map[string]any{
			"type":    "error",
			"code":    code,
			"message": msg,
		}
		if retryable {
			errObj["retryable"] = true
		}
		payload, _ := json.Marshal(errObj)
		_, _ = io.WriteString(cw, "event: error\ndata: ")
		_, _ = cw.Write(payload)
		_, _ = io.WriteString(cw, "\n\n")
		_ = cw.Flush()
	default:
		errObj := map[string]any{
			"message": msg,
			"type":    errType,
		}
		if code != "" {
			errObj["code"] = code
		}
		if retryable {
			errObj["retryable"] = true
		}
		payload, _ := json.Marshal(map[string]any{"error": errObj})
		_, _ = io.WriteString(cw, "data: ")
		_, _ = cw.Write(payload)
		_, _ = io.WriteString(cw, "\n\n")
		_ = cw.Flush()
	}
}

func mapAnthropicErrorType(status int, fallback string) string {
	switch status {
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusForbidden:
		return "permission_error"
	case http.StatusNotFound:
		return "not_found_error"
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge:
		return "invalid_request_error"
	case http.StatusTooManyRequests:
		return "rate_limit_error"
	case http.StatusServiceUnavailable:
		return "overloaded_error"
	default:
		if fallback != "" {
			return fallback
		}
		return "api_error"
	}
}

func readBoundedJSONObjectBodyWithDeadline(w http.ResponseWriter, r *http.Request, maxBytes int64, timeout time.Duration) ([]byte, error) {
	if r.Body == nil {
		return nil, errors.New("request body is empty")
	}
	if w != nil && timeout > 0 {
		rc := http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(timeout))
		defer func() {
			_ = rc.SetReadDeadline(time.Time{})
		}()
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, errPayloadTooLarge
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("request body is empty")
	}
	if trimmed[0] != '{' {
		return nil, errors.New("request body must be a JSON object")
	}
	return trimmed, nil
}

func readBoundedUpstreamBody(body io.Reader, maxBytes int64) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, errUpstreamPayloadTooLarge
	}
	return raw, nil
}

// idleTimeoutReader enforces a renewable per-read idle timeout on an upstream
// response body so a wedged local engine cannot hold concurrency slots and
// model leases forever.
type idleTimeoutReader struct {
	r        io.Reader
	timeout  time.Duration
	cancel   context.CancelFunc
	mu       sync.Mutex
	timer    *time.Timer
	readGen  uint64
	inRead   bool
	stopped  bool
	timedOut bool
}

func newIdleTimeoutReader(r io.Reader, timeout time.Duration, cancel context.CancelFunc) *idleTimeoutReader {
	return &idleTimeoutReader{
		r:       r,
		timeout: timeout,
		cancel:  cancel,
	}
}

func (ir *idleTimeoutReader) Read(p []byte) (int, error) {
	ir.mu.Lock()
	if ir.stopped {
		ir.mu.Unlock()
		return ir.r.Read(p)
	}
	ir.readGen++
	gen := ir.readGen
	ir.inRead = true
	if !ir.timedOut && ir.timeout > 0 && ir.cancel != nil {
		if ir.timer != nil {
			ir.timer.Stop()
		}
		ir.timer = time.AfterFunc(ir.timeout, func() {
			ir.mu.Lock()
			if ir.stopped || !ir.inRead || ir.readGen != gen {
				ir.mu.Unlock()
				return
			}
			ir.timedOut = true
			ir.mu.Unlock()
			ir.cancel()
		})
	}
	ir.mu.Unlock()

	n, err := ir.r.Read(p)

	ir.mu.Lock()
	ir.inRead = false
	if ir.timer != nil {
		ir.timer.Stop()
		ir.timer = nil
	}
	if errors.Is(err, io.EOF) {
		ir.stopped = true
	}
	timedOut := ir.timedOut
	ir.mu.Unlock()

	if err != nil && timedOut {
		return n, errors.New("upstream model stream timed out waiting for data")
	}
	return n, err
}

func (ir *idleTimeoutReader) TimedOut() bool {
	ir.mu.Lock()
	defer ir.mu.Unlock()
	return ir.timedOut
}

func (ir *idleTimeoutReader) Stop() {
	ir.mu.Lock()
	ir.stopped = true
	if ir.timer != nil {
		ir.timer.Stop()
		ir.timer = nil
	}
	ir.mu.Unlock()
}

// openAIStreamDelta represents the delta payload of one streaming choice.
type openAIStreamDelta struct {
	Role             string `json:"role,omitempty"`
	Content          string `json:"content,omitempty"`
	ReasoningContent string `json:"reasoning_content,omitempty"`
	Reasoning        string `json:"reasoning,omitempty"`
	Refusal          string `json:"refusal,omitempty"`
	ToolCalls        []struct {
		Index    int    `json:"index"`
		ID       string `json:"id,omitempty"`
		Type     string `json:"type,omitempty"`
		Function struct {
			Name      string `json:"name,omitempty"`
			Arguments string `json:"arguments,omitempty"`
		} `json:"function"`
	} `json:"tool_calls,omitempty"`
}

// openAIStreamChoice represents one choice entry inside a streaming chunk.
// Using pointer elements in openAIStreamChunk.Choices ensures JSON `null`
// entries (`choices: [null]`) decode to nil and are rejected fail-closed.
type openAIStreamChoice struct {
	Index        int                `json:"index"`
	Delta        *openAIStreamDelta `json:"delta"`
	FinishReason *string            `json:"finish_reason"`
}

// openAIStreamChunk represents one parsed OpenAI Chat Completions SSE data payload.
type openAIStreamChunk struct {
	ID      string                `json:"id"`
	Object  string                `json:"object"`
	Created int64                 `json:"created"`
	Model   string                `json:"model"`
	Choices []*openAIStreamChoice `json:"choices"`
	Usage   *openAIUsage          `json:"usage,omitempty"`
	Timings *openAITimings        `json:"timings,omitempty"`
}

// findJSONKeysFold collects every entry in m whose key matches target
// case-insensitively, matching Go encoding/json struct decoding semantics and
// exposing duplicate differently-cased keys (e.g. "choices" + "Choices").
func findJSONKeysFold(m map[string]any, target string) ([]any, bool) {
	if m == nil {
		return nil, false
	}
	var matches []any
	for k, v := range m {
		if strings.EqualFold(k, target) {
			matches = append(matches, v)
		}
	}
	return matches, len(matches) > 0
}

// lookupJSONKeyFold resolves target in m using exact match first, falling back
// to case-insensitive match (matching Go encoding/json struct decoding).
func lookupJSONKeyFold(m map[string]any, target string) (any, bool) {
	if m == nil {
		return nil, false
	}
	if v, ok := m[target]; ok {
		return v, true
	}
	for k, v := range m {
		if strings.EqualFold(k, target) {
			return v, true
		}
	}
	return nil, false
}

const maxJSONNestingDepth = 64

// canonicalEqualFoldKey maps every rune to the smallest rune in its
// unicode.SimpleFold equivalence cycle, producing a linear-time canonical key
// mathematically equivalent to strings.EqualFold (so "i" != "İ" while
// "k" == "K" == "\u212a" and "s" == "S" == "\u017f").
func canonicalEqualFoldKey(s string) string {
	var sb strings.Builder
	sb.Grow(len(s))
	for _, r := range s {
		minR := r
		for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
			if f < minR {
				minR = f
			}
		}
		sb.WriteRune(minR)
	}
	return sb.String()
}

// validateStrictUpstreamJSONObject walks the raw JSON token stream before any
// map/struct decoding and rejects duplicate keys (exact or strings.EqualFold
// equivalent) at every object nesting level in O(N) time, enforces a 64-level
// container nesting limit (scalars inside level 64 are permitted), and rejects
// trailing tokens.
func validateStrictUpstreamJSONObject(raw []byte) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	firstTok, err := dec.Token()
	if err != nil {
		return errUpstreamMalformedJSON
	}
	delim, ok := firstTok.(json.Delim)
	if !ok || delim != '{' {
		return errUpstreamMalformedJSON
	}
	if err := validateStrictJSONValue(dec, firstTok, 1); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errUpstreamMalformedJSON
	}
	return nil
}

func validateStrictJSONValue(dec *json.Decoder, tok json.Token, depth int) error {
	delim, ok := tok.(json.Delim)
	if !ok {
		// Scalar values do not increase container nesting depth.
		return nil
	}
	if depth > maxJSONNestingDepth {
		return errUpstreamMalformedJSON
	}
	switch delim {
	case '{':
		seen := make(map[string]struct{})
		for dec.More() {
			keyTok, err := dec.Token()
			if err != nil {
				return errUpstreamMalformedJSON
			}
			key, ok := keyTok.(string)
			if !ok {
				return errUpstreamMalformedJSON
			}
			canon := canonicalEqualFoldKey(key)
			if _, dup := seen[canon]; dup {
				return errUpstreamMalformedJSON
			}
			seen[canon] = struct{}{}

			valTok, err := dec.Token()
			if err != nil {
				return errUpstreamMalformedJSON
			}
			if err := validateStrictJSONValue(dec, valTok, depth+1); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil || endTok != json.Delim('}') {
			return errUpstreamMalformedJSON
		}
		return nil
	case '[':
		for dec.More() {
			elemTok, err := dec.Token()
			if err != nil {
				return errUpstreamMalformedJSON
			}
			if err := validateStrictJSONValue(dec, elemTok, depth+1); err != nil {
				return err
			}
		}
		endTok, err := dec.Token()
		if err != nil || endTok != json.Delim(']') {
			return errUpstreamMalformedJSON
		}
		return nil
	default:
		return errUpstreamMalformedJSON
	}
}

// rejectNonCanonicalReservedKeys rejects any JSON object key matching one of
// the canonical OpenAI protocol keys with non-canonical casing (e.g. "Choices",
// "Delta", "Message", "Content", "Finish_Reason", "Usage") so Go encoding/json
// case-folding can never silently accept or forward uppercase variants that
// standard lowercase-reading OpenAI clients fail to parse.
func rejectNonCanonicalReservedKeys(m map[string]any, reserved ...string) error {
	for k := range m {
		for _, canon := range reserved {
			if k != canon && strings.EqualFold(k, canon) {
				return errUpstreamMalformedJSON
			}
		}
	}
	return nil
}

func validateCanonicalUsageMap(doc map[string]any) error {
	rawUsage, ok := doc["usage"]
	if !ok || rawUsage == nil {
		return nil
	}
	usageMap, ok := rawUsage.(map[string]any)
	if !ok {
		return errUpstreamMalformedJSON
	}
	if err := rejectNonCanonicalReservedKeys(
		usageMap,
		"prompt_tokens",
		"completion_tokens",
		"total_tokens",
		"prompt_tokens_details",
		"completion_tokens_details",
	); err != nil {
		return err
	}
	if rawPromptDetails, hasPromptDetails := usageMap["prompt_tokens_details"]; hasPromptDetails && rawPromptDetails != nil {
		if detailsMap, ok := rawPromptDetails.(map[string]any); ok {
			if err := rejectNonCanonicalReservedKeys(detailsMap, "cached_tokens", "audio_tokens"); err != nil {
				return err
			}
		}
	}
	if rawCompDetails, hasCompDetails := usageMap["completion_tokens_details"]; hasCompDetails && rawCompDetails != nil {
		detailsMap, ok := rawCompDetails.(map[string]any)
		if !ok {
			return errUpstreamMalformedJSON
		}
		if err := rejectNonCanonicalReservedKeys(
			detailsMap,
			"reasoning_tokens",
			"audio_tokens",
			"accepted_prediction_tokens",
			"rejected_prediction_tokens",
		); err != nil {
			return err
		}
	}
	return nil
}

func validateCanonicalToolCallsSlice(container map[string]any) error {
	rawTCs, hasTCs := container["tool_calls"]
	if !hasTCs || rawTCs == nil {
		return nil
	}
	tcs, ok := rawTCs.([]any)
	if !ok {
		return errUpstreamMalformedJSON
	}
	for _, rawTC := range tcs {
		tc, ok := rawTC.(map[string]any)
		if !ok || tc == nil {
			return errUpstreamMalformedJSON
		}
		if err := rejectNonCanonicalReservedKeys(tc, "index", "id", "type", "function"); err != nil {
			return err
		}
		if rawFn, hasFn := tc["function"]; hasFn && rawFn != nil {
			fn, ok := rawFn.(map[string]any)
			if !ok {
				return errUpstreamMalformedJSON
			}
			if err := rejectNonCanonicalReservedKeys(fn, "name", "arguments"); err != nil {
				return err
			}
		}
	}
	return nil
}

func hasSubstantiveStreamDeltaMap(delta map[string]any) bool {
	if delta == nil {
		return false
	}
	if role, ok := delta["role"].(string); ok && strings.TrimSpace(role) != "" {
		return true
	}
	// Explicitly present string content (including legitimate empty string ""
	// paired with finish_reason: "stop") counts as valid delta progress.
	if _, ok := delta["content"].(string); ok {
		return true
	}
	if hasNonEmptyString(delta["reasoning_content"]) ||
		hasNonEmptyString(delta["reasoning"]) ||
		hasNonEmptyString(delta["refusal"]) {
		return true
	}
	if tcs, ok := delta["tool_calls"].([]any); ok {
		for _, rawTC := range tcs {
			tc, ok := rawTC.(map[string]any)
			if !ok || tc == nil {
				continue
			}
			if hasNonEmptyString(tc["id"]) || hasNonEmptyString(tc["type"]) {
				return true
			}
			if fn, ok := tc["function"].(map[string]any); ok {
				if hasNonEmptyString(fn["name"]) || hasNonEmptyString(fn["arguments"]) {
					return true
				}
			}
		}
	}
	return false
}

type streamChunkValidation struct {
	firstChoiceDeltaProgress bool
	anyChoiceDeltaProgress   bool
}

// validateStreamChunkChoicesRaw validates every SSE chunk's choices array
// per-frame with strict canonical lowercase protocol key enforcement:
//   - Rejects ANY non-canonical casing of reserved protocol keys (such as
//     "Choices", "Delta", "Message", "Content", "Finish_Reason", "Usage") so
//     neither Go struct case-folding nor Chat pass-through can accept uppercase
//     keys that standard OpenAI clients cannot read.
//   - Every choice element must be a non-null JSON object.
//   - Streaming choices must NEVER carry a "message" field.
//   - Every streaming choice must include a valid "delta" object or a valid
//     non-empty "finish_reason" string (hollow choices:[{}] fails immediately!).
//   - Tracks choices[0] delta progress separately from any-choice progress so
//     single-choice translators (Responses, Anthropic) never let choices[1:]
//     mask an empty choices[0].
//
// decodeJSONObjectUseNumber decodes a JSON object while preserving arbitrary
// legal JSON number literals (such as 1e400) as json.Number so per-field
// telemetry sanitizers can omit overflowing optional metrics instead of
// failing the entire response decode.
func decodeJSONObjectUseNumber(raw []byte) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var doc map[string]any
	if err := dec.Decode(&doc); err != nil || doc == nil {
		return nil, errUpstreamMalformedJSON
	}
	return doc, nil
}

func validateStreamChunkChoicesRaw(raw []byte) (streamChunkValidation, error) {
	var out streamChunkValidation
	if err := validateStrictUpstreamJSONObject(raw); err != nil {
		return out, err
	}
	doc, jsonErr := decodeJSONObjectUseNumber(raw)
	if jsonErr != nil {
		return out, errUpstreamMalformedJSON
	}
	if err := rejectNonCanonicalReservedKeys(doc, "id", "object", "created", "model", "choices", "usage", "timings", "error", "type"); err != nil {
		return out, err
	}
	if err := validateCanonicalUsageMap(doc); err != nil {
		return out, err
	}
	if err := validateCanonicalTimingsMap(doc); err != nil {
		return out, err
	}
	rawChoices, hasChoices := doc["choices"]
	if !hasChoices || rawChoices == nil {
		return out, nil
	}
	choices, ok := rawChoices.([]any)
	if !ok {
		return out, errUpstreamMalformedJSON
	}
	if len(choices) == 0 {
		return out, nil
	}
	for i, rc := range choices {
		choice, ok := rc.(map[string]any)
		if !ok || choice == nil {
			return out, errUpstreamMalformedJSON
		}
		if err := rejectNonCanonicalReservedKeys(choice, "index", "delta", "message", "finish_reason", "logprobs"); err != nil {
			return out, err
		}
		if _, hasMsg := choice["message"]; hasMsg {
			return out, errUpstreamMalformedJSON
		}
		hasValidDeltaObj := false
		if rawDelta, hasDelta := choice["delta"]; hasDelta && rawDelta != nil {
			deltaMap, ok := rawDelta.(map[string]any)
			if !ok {
				return out, errUpstreamMalformedJSON
			}
			if err := rejectNonCanonicalReservedKeys(deltaMap, "role", "content", "reasoning_content", "reasoning", "refusal", "tool_calls"); err != nil {
				return out, err
			}
			if err := validateCanonicalToolCallsSlice(deltaMap); err != nil {
				return out, err
			}
			hasValidDeltaObj = true
			if hasSubstantiveStreamDeltaMap(deltaMap) {
				out.anyChoiceDeltaProgress = true
				if i == 0 {
					out.firstChoiceDeltaProgress = true
				}
			}
		}
		hasValidFinish := false
		if rawFR, hasFR := choice["finish_reason"]; hasFR && rawFR != nil {
			fr, ok := rawFR.(string)
			if !ok {
				return out, errUpstreamMalformedJSON
			}
			if strings.TrimSpace(fr) != "" {
				hasValidFinish = true
			}
		}
		if !hasValidDeltaObj && !hasValidFinish {
			return out, errUpstreamMalformedJSON
		}
	}
	return out, nil
}

func hasSubstantiveNonStreamMessage(msg map[string]any) bool {
	if msg == nil {
		return false
	}
	// Explicitly present string content (including legitimate empty string ""
	// paired with finish_reason: "stop") counts as substantive structure.
	if _, ok := msg["content"].(string); ok {
		return true
	}
	if parts, ok := msg["content"].([]any); ok && len(parts) > 0 {
		return true
	}
	if tcs, ok := msg["tool_calls"].([]any); ok && len(tcs) > 0 {
		return true
	}
	if hasNonEmptyString(msg["reasoning_content"]) || hasNonEmptyString(msg["reasoning"]) {
		return true
	}
	if hasNonEmptyString(msg["refusal"]) {
		return true
	}
	return false
}

// validateNonStreamChoices enforces strict upstream response structure and
// canonical lowercase protocol keys across all three protocols so uppercase
// variants (e.g. "Choices", "Message", "Content"), `choices: [null]`,
// `choices: [{}]`, and hollow `choices: [{"message":{}}]` are all rejected as
// 502 upstream errors.
func validateNonStreamChoices(raw []byte) error {
	if err := validateStrictUpstreamJSONObject(raw); err != nil {
		return errors.New("upstream returned malformed JSON or duplicate object keys")
	}
	doc, err := decodeJSONObjectUseNumber(raw)
	if err != nil {
		return errors.New("upstream returned invalid JSON")
	}
	if err := rejectNonCanonicalReservedKeys(doc, "id", "object", "created", "model", "choices", "usage", "timings", "error", "type"); err != nil {
		return errors.New("upstream returned non-canonical protocol key casing")
	}
	if err := validateCanonicalUsageMap(doc); err != nil {
		return errors.New("upstream returned malformed usage object")
	}
	if err := validateCanonicalTimingsMap(doc); err != nil {
		return errors.New("upstream returned malformed timings object")
	}
	rawChoices, exists := doc["choices"]
	if !exists || rawChoices == nil {
		return errors.New("upstream returned response with no choices")
	}
	choices, ok := rawChoices.([]any)
	if !ok || len(choices) == 0 {
		return errors.New("upstream returned response with no choices")
	}
	for _, rc := range choices {
		choice, ok := rc.(map[string]any)
		if !ok || choice == nil {
			return errors.New("upstream returned malformed null or non-object choice")
		}
		if err := rejectNonCanonicalReservedKeys(choice, "index", "delta", "message", "finish_reason", "logprobs"); err != nil {
			return errors.New("upstream returned non-canonical choice key casing")
		}
		msg, ok := choice["message"].(map[string]any)
		if !ok || msg == nil {
			return errors.New("upstream returned choice without a valid message object")
		}
		if err := rejectNonCanonicalReservedKeys(msg, "role", "content", "reasoning_content", "reasoning", "refusal", "tool_calls"); err != nil {
			return errors.New("upstream returned non-canonical message key casing")
		}
		if err := validateCanonicalToolCallsSlice(msg); err != nil {
			return errors.New("upstream returned malformed tool_calls")
		}
		if !hasSubstantiveNonStreamMessage(msg) {
			return errors.New("upstream returned empty assistant message without content, tool_calls, reasoning, or refusal")
		}
	}
	return nil
}

type openAIUsage struct {
	PromptTokens      int                        `json:"prompt_tokens"`
	CompletionTokens  int                        `json:"completion_tokens"`
	TotalTokens       int                        `json:"total_tokens"`
	PromptDetails     *openAIPromptTokensDetails `json:"prompt_tokens_details,omitempty"`
	CompletionDetails *struct {
		ReasoningTokens int `json:"reasoning_tokens,omitempty"`
	} `json:"completion_tokens_details,omitempty"`
}

func readBoundedLine(reader *bufio.Reader, maxLen int) ([]byte, error) {
	var buf []byte
	for {
		frag, err := reader.ReadSlice('\n')
		if len(buf)+len(frag) > maxLen {
			return nil, errSSEFrameTooLarge
		}
		buf = append(buf, frag...)
		if err == nil {
			return buf, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		return buf, err
	}
}

// extractUpstreamErrorFromPayload detects structured or string-valued "error"
// fields as well as {"type":"error", ...} payloads returned by local engines.
func extractUpstreamErrorFromPayload(payload []byte) *upstreamStreamError {
	errType, errCode, errMsg, found := parseUpstreamErrorFields(payload)
	if !found {
		return nil
	}
	return &upstreamStreamError{
		Type:    errType,
		Code:    errCode,
		Message: errMsg,
	}
}

func parseUpstreamErrorFields(payload []byte) (errType, errCode, errMsg string, found bool) {
	var raw map[string]any
	if json.Unmarshal(payload, &raw) == nil && raw != nil {
		topMsg := ""
		if msgVal, ok := lookupJSONKeyFold(raw, "message"); ok {
			topMsg, _ = msgVal.(string)
			topMsg = strings.TrimSpace(topMsg)
		}

		if errVals, exists := findJSONKeysFold(raw, "error"); exists {
			for _, errVal := range errVals {
				if errVal == nil {
					continue
				}
				switch ev := errVal.(type) {
				case map[string]any:
					msg := ""
					if mv, ok := lookupJSONKeyFold(ev, "message"); ok {
						msg, _ = mv.(string)
						msg = strings.TrimSpace(msg)
					}
					if msg == "" {
						msg = topMsg
					}
					if msg == "" {
						msg = "local model backend returned a stream error"
					}
					typ := ""
					if tv, ok := lookupJSONKeyFold(ev, "type"); ok {
						typ, _ = tv.(string)
					}
					codeStr := ""
					if cv, ok := lookupJSONKeyFold(ev, "code"); ok && cv != nil {
						codeStr = fmt.Sprintf("%v", cv)
					}
					return strings.TrimSpace(typ), codeStr, msg, true
				case string:
					msg := strings.TrimSpace(ev)
					if msg == "" {
						msg = topMsg
					}
					if msg == "" {
						msg = "local model backend returned an error"
					}
					return "api_error", "", msg, true
				default:
					return "api_error", "", fmt.Sprintf("local model backend returned error: %v", ev), true
				}
			}
		}

		if typVal, ok := lookupJSONKeyFold(raw, "type"); ok {
			if typ, _ := typVal.(string); strings.EqualFold(strings.TrimSpace(typ), "error") {
				msg := topMsg
				if msg == "" {
					msg = "local model backend returned an error event"
				}
				return "error", "", msg, true
			}
		}
	}
	return "", "", "", false
}

// readOpenAISSE iterates SSE data frames from an upstream /v1/chat/completions
// stream with strict line/event size bounds, upstream error-event detection
// (including empty-data `event: error`, `{"type":"error"}`, and string errors),
// strict JSON-object validation (rejecting `data: null` / primitives / arrays),
// and mandatory [DONE] termination verification.
func readOpenAISSE(ctx context.Context, body io.Reader, onData func(data []byte) error) error {
	reader := bufio.NewReaderSize(body, 64*1024)
	var (
		eventName   string
		dataLines   [][]byte
		bufferedLen int
		sawDone     bool
	)
	flushEvent := func() (done bool, err error) {
		defer func() {
			eventName = ""
			dataLines = dataLines[:0]
			bufferedLen = 0
		}()
		payload := bytes.TrimSpace(bytes.Join(dataLines, []byte("\n")))
		if strings.EqualFold(eventName, "error") {
			if len(payload) > 0 {
				if payload[0] == '{' {
					if err := validateStrictUpstreamJSONObject(payload); err != nil {
						return false, err
					}
				}
				if uErr := extractUpstreamErrorFromPayload(payload); uErr != nil {
					return false, uErr
				}
				msg := string(payload)
				if len(msg) > 512 {
					msg = msg[:512]
				}
				return false, &upstreamStreamError{Type: "error", Message: msg}
			}
			return false, &upstreamStreamError{Type: "error", Message: "local model backend emitted an error event"}
		}
		if len(payload) == 0 {
			return false, nil
		}
		if bytes.Equal(payload, []byte("[DONE]")) {
			sawDone = true
			return true, nil
		}
		if payload[0] != '{' {
			return false, errUpstreamMalformedJSON
		}
		if err := validateStrictUpstreamJSONObject(payload); err != nil {
			return false, err
		}
		if uErr := extractUpstreamErrorFromPayload(payload); uErr != nil {
			return false, uErr
		}
		if err := ctx.Err(); err != nil {
			return false, err
		}
		return false, onData(payload)
	}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		line, err := readBoundedLine(reader, maxSSELineBytes)
		if len(line) > 0 {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			trimmed := bytes.TrimRight(line, "\r\n")
			if len(trimmed) == 0 {
				done, cbErr := flushEvent()
				if cbErr != nil {
					return cbErr
				}
				if done {
					return nil
				}
			} else if bytes.HasPrefix(trimmed, []byte("event:")) {
				eventName = strings.TrimSpace(string(bytes.TrimPrefix(trimmed, []byte("event:"))))
			} else if bytes.HasPrefix(trimmed, []byte("data:")) {
				val := bytes.TrimPrefix(trimmed, []byte("data:"))
				if len(val) > 0 && val[0] == ' ' {
					val = val[1:]
				}
				bufferedLen += len(val) + 1
				if bufferedLen > maxSSEEventBytes {
					return errSSEFrameTooLarge
				}
				cp := make([]byte, len(val))
				copy(cp, val)
				dataLines = append(dataLines, cp)
			}
		}
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, io.EOF) {
				done, cbErr := flushEvent()
				if cbErr != nil {
					return cbErr
				}
				if done || sawDone {
					return nil
				}
				return errUpstreamPrematureEOF
			}
			return err
		}
	}
}

// applyThinkingCompatibility adapts standard reasoning_effort or thinking
// preferences for local llama.cpp / PolyStrata templates (matching pi_profile.go).
func applyThinkingCompatibility(payload map[string]any, model ModelInfo, requestedEffort string, disableThinking *bool) {
	isQwenTemplate := strings.EqualFold(strings.TrimSpace(model.ThinkingControl), "qwen-chat-template")
	if disableThinking != nil {
		if isQwenTemplate {
			kwargs, _ := payload["chat_template_kwargs"].(map[string]any)
			if kwargs == nil {
				kwargs = map[string]any{}
			}
			kwargs["enable_thinking"] = !*disableThinking
			payload["chat_template_kwargs"] = kwargs
			delete(payload, "reasoning_effort")
			return
		}
		if *disableThinking {
			payload["reasoning_effort"] = "none"
			return
		}
	}
	effort := strings.ToLower(strings.TrimSpace(requestedEffort))
	if effort == "" {
		return
	}
	if isQwenTemplate {
		kwargs, _ := payload["chat_template_kwargs"].(map[string]any)
		if kwargs == nil {
			kwargs = map[string]any{}
		}
		kwargs["enable_thinking"] = effort != "none" && effort != "off"
		payload["chat_template_kwargs"] = kwargs
		delete(payload, "reasoning_effort")
		return
	}
	payload["reasoning_effort"] = effort
}

// countingResponseWriter wraps an http.ResponseWriter with renewable write
// deadlines via http.ResponseController, byte counting, Flush error
// propagation, and immediate upstream cancellation on client write/flush errors.
type countingResponseWriter struct {
	http.ResponseWriter
	rc           *http.ResponseController
	writeTimeout time.Duration
	written      int64
	writeErr     error
	onWriteError func()
}

func newCountingResponseWriter(w http.ResponseWriter, writeTimeout time.Duration, onWriteError func()) *countingResponseWriter {
	return &countingResponseWriter{
		ResponseWriter: w,
		rc:             http.NewResponseController(w),
		writeTimeout:   writeTimeout,
		onWriteError:   onWriteError,
	}
}

func (w *countingResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *countingResponseWriter) refreshWriteDeadline() {
	if w.rc != nil && w.writeTimeout > 0 {
		_ = w.rc.SetWriteDeadline(time.Now().Add(w.writeTimeout))
	}
}

func (w *countingResponseWriter) recordError(err error) {
	if err == nil {
		return
	}
	if w.writeErr == nil {
		w.writeErr = err
	}
	if w.onWriteError != nil {
		w.onWriteError()
	}
}

func (w *countingResponseWriter) Write(p []byte) (int, error) {
	w.refreshWriteDeadline()
	n, err := w.ResponseWriter.Write(p)
	w.written += int64(n)
	if err != nil {
		w.recordError(err)
	}
	return n, err
}

func (w *countingResponseWriter) Flush() error {
	w.refreshWriteDeadline()
	if w.rc != nil {
		err := w.rc.Flush()
		if err != nil && !errors.Is(err, http.ErrNotSupported) {
			w.recordError(err)
			return err
		}
		return nil
	}
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
	return nil
}

func (w *countingResponseWriter) WriteString(s string) (int, error) {
	return w.Write([]byte(s))
}

func forwardUpstreamChatRequestWithTimeout(
	ctx context.Context,
	cancel context.CancelFunc,
	client *http.Client,
	model ModelInfo,
	bodyBytes []byte,
	headerTimeout time.Duration,
) (*http.Response, bool, error) {
	targetURL, err := chatCompletionsURL(model.BaseURL)
	if err != nil {
		return nil, false, err
	}
	return forwardUpstreamJSONRequestWithTimeout(ctx, cancel, client, model, targetURL, bodyBytes, headerTimeout)
}

func forwardUpstreamEmbeddingsRequestWithTimeout(
	ctx context.Context,
	cancel context.CancelFunc,
	client *http.Client,
	model ModelInfo,
	bodyBytes []byte,
	headerTimeout time.Duration,
) (*http.Response, bool, error) {
	targetURL, err := embeddingsURL(model.BaseURL)
	if err != nil {
		return nil, false, err
	}
	return forwardUpstreamJSONRequestWithTimeout(ctx, cancel, client, model, targetURL, bodyBytes, headerTimeout)
}

func isClientCancelled(clientCtx context.Context, cw *countingResponseWriter) bool {
	if clientCtx != nil && clientCtx.Err() != nil {
		return true
	}
	return cw != nil && cw.writeErr != nil
}

func isUpstreamTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func forwardUpstreamJSONRequestWithTimeout(
	ctx context.Context,
	cancel context.CancelFunc,
	client *http.Client,
	model ModelInfo,
	targetURL string,
	bodyBytes []byte,
	headerTimeout time.Duration,
) (*http.Response, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Content-Type", "application/json")
	if key := strings.TrimSpace(model.APIKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	var timedOut atomic.Bool
	var headerDone atomic.Bool
	var timer *time.Timer
	if headerTimeout > 0 && cancel != nil {
		timer = time.AfterFunc(headerTimeout, func() {
			if headerDone.CompareAndSwap(false, true) {
				timedOut.Store(true)
				cancel()
			}
		})
	}
	resp, doErr := client.Do(req)
	wonHeader := headerDone.CompareAndSwap(false, true)
	if timer != nil {
		timer.Stop()
	}
	if !wonHeader {
		// The header timeout callback won the race and is cancelling ctx, so
		// never hand back a response body bound to an already-cancelled context.
		// If the late response belongs to oMLX with a valid request ID header,
		// trigger the shared one-shot async abort before closing it so oMLX
		// stops generating on the orphaned request.
		if fireAbort := newOMLXAbortLauncher(ctx, client, model, resp); fireAbort != nil {
			fireAbort()
		}
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		return nil, true, context.DeadlineExceeded
	}
	if doErr != nil && resp != nil {
		if ctx.Err() != nil {
			if fireAbort := newOMLXAbortLauncher(ctx, client, model, resp); fireAbort != nil {
				fireAbort()
			}
		}
		if resp.Body != nil {
			_ = resp.Body.Close()
		}
		return nil, timedOut.Load(), doErr
	}
	if doErr == nil && resp != nil && resp.Body != nil {
		resp.Body = newCancelClosingReadCloser(ctx, resp.Body)
	}
	return resp, timedOut.Load(), doErr
}

type cancelClosingReadCloser struct {
	ctx       context.Context
	body      io.ReadCloser
	closeOnce sync.Once
	closeErr  error
	stop      func() bool
}

func newCancelClosingReadCloser(ctx context.Context, body io.ReadCloser) io.ReadCloser {
	if ctx == nil || body == nil {
		return body
	}
	c := &cancelClosingReadCloser{ctx: ctx, body: body}
	c.stop = context.AfterFunc(ctx, func() {
		_ = c.closeUnderlying()
	})
	return c
}

func (c *cancelClosingReadCloser) closeUnderlying() error {
	c.closeOnce.Do(func() {
		c.closeErr = c.body.Close()
	})
	return c.closeErr
}

func (c *cancelClosingReadCloser) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		_ = c.closeUnderlying()
		return 0, err
	}
	n, err := c.body.Read(p)
	if err != nil && c.ctx.Err() != nil {
		_ = c.closeUnderlying()
		return n, c.ctx.Err()
	}
	return n, err
}

func (c *cancelClosingReadCloser) Close() error {
	if c.stop != nil {
		_ = c.stop()
	}
	return c.closeUnderlying()
}

// isValidOMLXRequestID enforces the same strict unmodified request-ID grammar
// as localmodels.AbortOMLXRequest: non-empty, <= 256 bytes, unchanged by
// strings.TrimSpace (rejecting ASCII and non-ASCII whitespace such as U+00A0,
// U+0085, U+2000, and U+3000), no dot-segment traversal, and ASCII allowlist
// [A-Za-z0-9._:-].
func isValidOMLXRequestID(requestID string) bool {
	trimmed := strings.TrimSpace(requestID)
	if trimmed == "" || len(trimmed) > 256 || trimmed == "." || trimmed == ".." || trimmed != requestID {
		return false
	}
	if strings.Contains(trimmed, "..") {
		return false
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '.' && c != '_' && c != ':' && c != '-' {
			return false
		}
	}
	return true
}

// newOMLXAbortLauncher returns a sync.Once-guarded async launcher that posts a
// single-request /abort to a local oMLX server when the response belongs to
// oMLX and carries a valid, unmodified X-oMLX-Request-ID header.
func newOMLXAbortLauncher(
	ctx context.Context,
	client *http.Client,
	model ModelInfo,
	resp *http.Response,
) func() {
	if resp == nil {
		return nil
	}
	if !strings.EqualFold(strings.TrimSpace(model.Engine), localmodels.EngineOMLX) {
		return nil
	}
	reqID := resp.Header.Get(localmodels.OMLXRequestIDHeader)
	if !isValidOMLXRequestID(reqID) {
		return nil
	}
	var abortOnce sync.Once
	return func() {
		abortOnce.Do(func() {
			go func() {
				_ = localmodels.AbortOMLXRequest(ctx, client, model.BaseURL, model.APIKey, model.ServedModel, reqID)
			}()
		})
	}
}

// omlxStreamAbort coordinates asynchronous single-request oMLX aborts between
// context.AfterFunc and deferred handler cleanup so a cancelled stream never
// drops an abort when cancelClosingReadCloser wakes Read before AfterFunc runs,
// while guaranteeing zero spurious aborts once normal upstream completion is
// confirmed.
type omlxStreamAbort struct {
	upCtx             context.Context
	fireAbortOnce     func()
	stopAfterFunc     func() bool
	completedNormally atomic.Bool
}

func newOMLXStreamAbort(
	upCtx context.Context,
	client *http.Client,
	model ModelInfo,
	resp *http.Response,
) *omlxStreamAbort {
	g := &omlxStreamAbort{upCtx: upCtx}
	if upCtx == nil {
		return g
	}
	fireAbortOnce := newOMLXAbortLauncher(upCtx, client, model, resp)
	if fireAbortOnce == nil {
		return g
	}
	g.fireAbortOnce = fireAbortOnce
	g.stopAfterFunc = context.AfterFunc(upCtx, func() {
		if g.completedNormally.Load() {
			return
		}
		fireAbortOnce()
	})
	return g
}

// MarkCompleted confirms normal upstream terminal completion and disarms the
// cancellation callback so slow final downstream writes or later cancellation
// never trigger a spurious oMLX /abort request.
func (g *omlxStreamAbort) MarkCompleted() {
	if g == nil {
		return
	}
	g.completedNormally.Store(true)
	if g.stopAfterFunc != nil {
		g.stopAfterFunc()
	}
}

// Disarm stops the cancellation callback on handler exit. When upCtx is already
// cancelled or timed out and normal upstream completion was not confirmed,
// Disarm invokes the shared sync.Once-guarded fireAbortOnce launcher so closing
// the response body on cancel can never suppress the oMLX /abort POST.
func (g *omlxStreamAbort) Disarm() {
	if g == nil {
		return
	}
	if g.stopAfterFunc != nil {
		g.stopAfterFunc()
	}
	if g.fireAbortOnce == nil || g.upCtx == nil || g.completedNormally.Load() {
		return
	}
	if g.upCtx.Err() != nil {
		g.fireAbortOnce()
	}
}

// armOMLXStreamAbort registers a cancellation callback on upCtx when the
// upstream response belongs to a local oMLX server and returned
// X-oMLX-Request-ID. On normal completion, callers invoke the returned disarm
// function before cancelling upCtx so no abort request is spawned; on cancelled
// exit, disarm still guarantees the one-shot abort fires even when closing the
// response body woke Read before AfterFunc began executing.
func armOMLXStreamAbort(
	upCtx context.Context,
	client *http.Client,
	model ModelInfo,
	resp *http.Response,
) func() {
	guard := newOMLXStreamAbort(upCtx, client, model, resp)
	return func() {
		if guard.upCtx != nil && guard.upCtx.Err() == nil {
			guard.MarkCompleted()
			return
		}
		guard.Disarm()
	}
}

func readUpstreamErrorMessage(statusCode int, body io.Reader) (string, error) {
	if body == nil {
		return "local model backend error", nil
	}
	raw, err := io.ReadAll(io.LimitReader(body, maxUpstreamErrorBytes))
	if err != nil {
		return fmt.Sprintf("local model backend returned HTTP %d", statusCode), err
	}
	if _, _, msg, found := parseUpstreamErrorFields(raw); found {
		return msg, nil
	}
	var parsed struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &parsed) == nil {
		if msg := strings.TrimSpace(parsed.Message); msg != "" {
			return msg, nil
		}
	}
	return fmt.Sprintf("local model backend returned HTTP %d", statusCode), nil
}
