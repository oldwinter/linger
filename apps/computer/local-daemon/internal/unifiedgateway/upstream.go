package unifiedgateway

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

const (
	// maxInferenceBodyBytes caps inbound JSON requests (32 MiB accommodates
	// multi-turn tool contexts and base64-encoded screenshots).
	maxInferenceBodyBytes = 32 << 20
	// maxUpstreamErrorBytes caps error payloads read from loopback engines.
	maxUpstreamErrorBytes = 64 << 10
	// sseKeepaliveInterval emits SSE keepalive comments during cold-start wakes
	// so external SDKs do not time out while a local model loads weights.
	sseKeepaliveInterval = 5 * time.Second
)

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
// before forwarding any inference request.
func validateLoopbackBaseURL(raw string) (string, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" {
		return "", errors.New("upstream model endpoint is empty")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil {
		return "", errors.New("upstream model endpoint must be a direct loopback HTTP URL")
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return "", errors.New("upstream model endpoint must bind a loopback address")
	}
	return trimmed, nil
}

// chatCompletionsURL builds the loopback /chat/completions target from a
// DirectPiModelSpec baseURL (which may already end with /v1).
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

// validateDataImageURL accepts ONLY inline base64 data:image/* URIs and
// rejects remote http(s):// or file:// URLs fail-closed to prevent SSRF and
// Airgap bypasses.
func validateDataImageURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return errors.New("image URL is empty")
	}
	lower := strings.ToLower(trimmed)
	if !strings.HasPrefix(lower, "data:image/") {
		return errors.New("remote or non-base64 image URLs are rejected by the local gateway; send inline base64 data:image/* URIs only")
	}
	header, payload, ok := strings.Cut(trimmed, ",")
	if !ok || strings.TrimSpace(payload) == "" {
		return errors.New("malformed base64 image data URI")
	}
	if !strings.HasSuffix(strings.ToLower(header), ";base64") {
		return errors.New("image data URI must be base64-encoded")
	}
	return nil
}

// validateAnthropicImageMediaType permits standard image MIME types for base64 blocks.
func validateAnthropicImageMediaType(mediaType string) bool {
	switch strings.ToLower(strings.TrimSpace(mediaType)) {
	case "image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp":
		return true
	default:
		return false
	}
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

func writeProtocolError(w http.ResponseWriter, proto apiProtocol, status int, errType, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	if status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable {
		w.Header().Set("Retry-After", "2")
	}
	w.WriteHeader(status)
	if proto == protoAnthropic {
		anthType := mapAnthropicErrorType(status, errType)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type": "error",
			"error": map[string]any{
				"type":    anthType,
				"message": msg,
			},
		})
		return
	}
	errObj := map[string]any{
		"message": msg,
		"type":    errType,
	}
	if code != "" {
		errObj["code"] = code
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"error": errObj})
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

func readBoundedJSONBody(r *http.Request, maxBytes int64) ([]byte, error) {
	if r.Body == nil {
		return nil, errors.New("request body is empty")
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, errPayloadTooLarge
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, errors.New("request body is empty")
	}
	return raw, nil
}

var errPayloadTooLarge = errors.New("request payload exceeds gateway limit")

// sseChunk represents one parsed OpenAI Chat Completions SSE data payload.
type openAIStreamChunk struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Created int64  `json:"created"`
	Model   string `json:"model"`
	Choices []struct {
		Index int `json:"index"`
		Delta struct {
			Role             string `json:"role,omitempty"`
			Content          string `json:"content,omitempty"`
			ReasoningContent string `json:"reasoning_content,omitempty"`
			Reasoning        string `json:"reasoning,omitempty"`
			ToolCalls        []struct {
				Index    int    `json:"index"`
				ID       string `json:"id,omitempty"`
				Type     string `json:"type,omitempty"`
				Function struct {
					Name      string `json:"name,omitempty"`
					Arguments string `json:"arguments,omitempty"`
				} `json:"function"`
			} `json:"tool_calls,omitempty"`
		} `json:"delta"`
		FinishReason *string `json:"finish_reason"`
	} `json:"choices"`
	Usage *openAIUsage `json:"usage,omitempty"`
}

type openAIUsage struct {
	PromptTokens      int `json:"prompt_tokens"`
	CompletionTokens  int `json:"completion_tokens"`
	TotalTokens       int `json:"total_tokens"`
	CompletionDetails *struct {
		ReasoningTokens int `json:"reasoning_tokens,omitempty"`
	} `json:"completion_tokens_details,omitempty"`
}

// readOpenAISSE iterates SSE data frames from an upstream /v1/chat/completions
// stream until [DONE] or EOF, invoking onData for each raw JSON data payload.
func readOpenAISSE(ctx context.Context, body io.Reader, onData func(data []byte) error) error {
	reader := bufio.NewReaderSize(body, 64*1024)
	var dataLines [][]byte
	flushEvent := func() (done bool, err error) {
		if len(dataLines) == 0 {
			return false, nil
		}
		payload := bytes.TrimSpace(bytes.Join(dataLines, []byte("\n")))
		dataLines = dataLines[:0]
		if len(payload) == 0 {
			return false, nil
		}
		if bytes.Equal(payload, []byte("[DONE]")) {
			return true, nil
		}
		return false, onData(payload)
	}
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimRight(line, "\r\n")
			if len(trimmed) == 0 {
				done, cbErr := flushEvent()
				if cbErr != nil {
					return cbErr
				}
				if done {
					return nil
				}
			} else if bytes.HasPrefix(trimmed, []byte("data:")) {
				val := bytes.TrimPrefix(trimmed, []byte("data:"))
				if len(val) > 0 && val[0] == ' ' {
					val = val[1:]
				}
				cp := make([]byte, len(val))
				copy(cp, val)
				dataLines = append(dataLines, cp)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				_, cbErr := flushEvent()
				return cbErr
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

// countingWriter wraps an http.ResponseWriter to track written response bytes
// for metadata-only networkactivity logging while preserving http.Flusher.
type countingResponseWriter struct {
	http.ResponseWriter
	written int64
}

func (w *countingResponseWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	w.written += int64(n)
	return n, err
}

func (w *countingResponseWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func forwardUpstreamChatRequest(ctx context.Context, client *http.Client, model ModelInfo, bodyBytes []byte) (*http.Response, error) {
	targetURL, err := chatCompletionsURL(model.BaseURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if key := strings.TrimSpace(model.APIKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	return client.Do(req)
}

func readUpstreamErrorMessage(resp *http.Response) string {
	if resp == nil || resp.Body == nil {
		return "local model backend error"
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, maxUpstreamErrorBytes))
	var parsed struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &parsed) == nil {
		if msg := strings.TrimSpace(parsed.Error.Message); msg != "" {
			return msg
		}
		if msg := strings.TrimSpace(parsed.Message); msg != "" {
			return msg
		}
	}
	return fmt.Sprintf("local model backend returned HTTP %d", resp.StatusCode)
}
