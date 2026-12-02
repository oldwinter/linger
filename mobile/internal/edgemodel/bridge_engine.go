package edgemodel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// ErrBridgeNotLoopback rejects non-local inference URLs so on-device private
// data never leaks outside the handset or local loopback IPC bridge.
var ErrBridgeNotLoopback = errors.New("edgemodel: local bridge URL must target loopback or unix socket")

// DefaultLocalBridgeURL is the conventional loopback port for an optional
// on-device llama.cpp / Apple Foundation Models / MLX-Swift / LiteRT bridge.
const DefaultLocalBridgeURL = "http://127.0.0.1:11435"

// LocalBridgeEngine connects to an optional on-device loopback HTTP or Unix-socket
// inference runner (llama.cpp server, MLX-Swift bridge, Apple Foundation Models
// bridge, or LiteRT bridge) using OpenAI-compatible local endpoints.
type LocalBridgeEngine struct {
	kind       BackendKind
	baseURL    string
	httpClient *http.Client
}

// ValidateLoopbackBridgeURL ensures rawURL targets loopback (127.0.0.1, ::1,
// localhost) or a unix:// socket path. Empty rawURL is allowed (disables bridge).
func ValidateLoopbackBridgeURL(rawURL string) (string, error) {
	uStr := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	if uStr == "" {
		return "", nil
	}
	if strings.HasPrefix(strings.ToLower(uStr), "unix://") {
		sock := strings.TrimPrefix(uStr, "unix://")
		if strings.TrimSpace(sock) == "" {
			return "", ErrBridgeNotLoopback
		}
		return uStr, nil
	}
	u, err := url.Parse(uStr)
	if err != nil {
		return "", fmt.Errorf("edgemodel: invalid bridge URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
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
	cleaned, err := ValidateLoopbackBridgeURL(rawURL)
	if err != nil {
		return nil, err
	}
	if kind == "" || kind == BackendAuto || kind == BackendBuiltin {
		kind = BackendLlamaCpp
	}
	tr := &http.Transport{
		DisableKeepAlives:     false,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       30 * time.Second,
		ResponseHeaderTimeout: 3 * time.Second,
	}
	baseURL := cleaned
	if strings.HasPrefix(strings.ToLower(cleaned), "unix://") {
		sockPath := strings.TrimPrefix(cleaned, "unix://")
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sockPath)
		}
		baseURL = "http://localhost"
	}
	return &LocalBridgeEngine{
		kind:    kind,
		baseURL: baseURL,
		httpClient: &http.Client{
			Transport: tr,
			Timeout:   4 * time.Second,
		},
	}, nil
}

// Name returns the configured local bridge backend kind.
func (e *LocalBridgeEngine) Name() BackendKind {
	return e.kind
}

// Probe queries GET /v1/models on the local loopback bridge within a tight timeout.
func (e *LocalBridgeEngine) Probe(ctx context.Context) (ProbeResult, error) {
	if e == nil || e.baseURL == "" {
		return ProbeResult{Reachable: false, Backend: e.kind}, errors.New("edgemodel: bridge URL not configured")
	}
	start := time.Now()
	pCtx, cancel := context.WithTimeout(ctx, 450*time.Millisecond)
	defer cancel()

	req, err := http.NewRequestWithContext(pCtx, http.MethodGet, e.baseURL+"/v1/models", nil)
	if err != nil {
		return ProbeResult{Reachable: false, Backend: e.kind}, err
	}
	req.Header.Set("X-Linger-Edge-Backend", string(e.kind))
	resp, err := e.httpClient.Do(req)
	if err != nil {
		return ProbeResult{Reachable: false, Backend: e.kind, LatencyMs: time.Since(start).Milliseconds()}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ProbeResult{Reachable: false, Backend: e.kind, LatencyMs: time.Since(start).Milliseconds()}, fmt.Errorf("edgemodel: bridge probe HTTP %d", resp.StatusCode)
	}
	var payload struct {
		Backend string `json:"backend,omitempty"`
		Data    []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&payload); err != nil {
		return ProbeResult{Reachable: false, Backend: e.kind, LatencyMs: time.Since(start).Milliseconds()}, err
	}
	models := make([]string, 0, len(payload.Data))
	for _, item := range payload.Data {
		if strings.TrimSpace(item.ID) != "" {
			models = append(models, item.ID)
		}
	}
	detected := e.kind
	switch BackendKind(strings.ToLower(strings.TrimSpace(payload.Backend))) {
	case BackendLlamaCpp, BackendAppleFM, BackendMLXSwift, BackendLiteRT:
		detected = BackendKind(strings.ToLower(strings.TrimSpace(payload.Backend)))
	}
	return ProbeResult{
		Reachable: true,
		Backend:   detected,
		Models:    models,
		LatencyMs: time.Since(start).Milliseconds(),
	}, nil
}

// GenerateText calls POST /v1/chat/completions on the local bridge.
func (e *LocalBridgeEngine) GenerateText(ctx context.Context, req TextRequest) (TextResponse, error) {
	if e == nil || e.baseURL == "" {
		return TextResponse{}, errors.New("edgemodel: bridge URL not configured")
	}
	start := time.Now()
	messages := make([]map[string]string, 0, 2)
	if strings.TrimSpace(req.SystemPrompt) != "" {
		messages = append(messages, map[string]string{"role": "system", "content": req.SystemPrompt})
	}
	messages = append(messages, map[string]string{"role": "user", "content": req.Prompt})
	maxTok := req.MaxTokens
	if maxTok <= 0 {
		maxTok = 256
	}
	body, err := json.Marshal(map[string]any{
		"model":       string(req.Model),
		"messages":    messages,
		"max_tokens":  maxTok,
		"temperature": req.Temperature,
		"stream":      false,
	})
	if err != nil {
		return TextResponse{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, e.baseURL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return TextResponse{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("X-Linger-Edge-Backend", string(e.kind))
	resp, err := e.httpClient.Do(httpReq)
	if err != nil {
		return TextResponse{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return TextResponse{}, fmt.Errorf("edgemodel: bridge generate HTTP %d", resp.StatusCode)
	}
	var out struct {
		Model   string `json:"model"`
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&out); err != nil {
		return TextResponse{}, err
	}
	if len(out.Choices) == 0 || strings.TrimSpace(out.Choices[0].Message.Content) == "" {
		return TextResponse{}, errors.New("edgemodel: bridge returned empty completion")
	}
	return TextResponse{
		Text:      strings.TrimSpace(out.Choices[0].Message.Content),
		Backend:   e.kind,
		Model:     out.Model,
		LatencyMs: time.Since(start).Milliseconds(),
	}, nil
}

// Embed calls POST /v1/embeddings on the local bridge.
func (e *LocalBridgeEngine) Embed(ctx context.Context, texts []string) ([][]float32, error) {
	if e == nil || e.baseURL == "" {
		return nil, errors.New("edgemodel: bridge URL not configured")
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
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, e.baseURL+"/v1/embeddings", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("X-Linger-Edge-Backend", string(e.kind))
	resp, err := e.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("edgemodel: bridge embed HTTP %d", resp.StatusCode)
	}
	var out struct {
		Data []struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&out); err != nil {
		return nil, err
	}
	if len(out.Data) != len(texts) {
		return nil, fmt.Errorf("edgemodel: bridge returned %d embeddings for %d inputs", len(out.Data), len(texts))
	}
	vecs := make([][]float32, len(texts))
	for i, item := range out.Data {
		idx := item.Index
		if idx < 0 || idx >= len(vecs) {
			idx = i
		}
		if len(item.Embedding) == 0 {
			return nil, errors.New("edgemodel: bridge returned empty embedding vector")
		}
		vecs[idx] = item.Embedding
	}
	return vecs, nil
}
