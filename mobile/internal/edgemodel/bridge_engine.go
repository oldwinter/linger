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
	"strings"
	"sync"
	"time"
)

// ErrBridgeNotLoopback rejects non-local inference URLs so on-device private
// data never leaks outside the handset or local loopback IPC bridge.
var ErrBridgeNotLoopback = errors.New("edgemodel: local bridge URL must target loopback or unix socket")

// ErrNoLocalBridgeFound indicates that auto-discovery found no reachable local loopback bridge.
var ErrNoLocalBridgeFound = errors.New("edgemodel: no reachable local loopback bridge found")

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
	mu          sync.RWMutex
	kind        BackendKind
	rawURL      string
	baseURL     string
	bearerToken string
	httpClient  *http.Client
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
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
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
	if norm, ok := NormalizeBridgeBackend(string(kind)); ok {
		kind = norm
	} else if kind == "" || kind == BackendAuto || kind == BackendBuiltin {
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
		sockPath := cleaned[len("unix://"):]
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sockPath)
		}
		baseURL = "http://localhost"
	} else if cleaned != "" {
		tr.DialContext = dialLoopbackOnly
	}
	return &LocalBridgeEngine{
		kind:        kind,
		rawURL:      cleaned,
		baseURL:     baseURL,
		bearerToken: strings.TrimSpace(bearerToken),
		httpClient: &http.Client{
			Transport: tr,
			Timeout:   4 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

// dialLoopbackOnly verifies that the resolved destination IP is strictly loopback
// before opening any TCP socket, preventing DNS rebinding escapes.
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
	var d net.Dialer
	for _, resolved := range ips {
		if resolved.IP != nil && resolved.IP.IsLoopback() {
			return d.DialContext(ctx, network, net.JoinHostPort(resolved.IP.String(), port))
		}
	}
	return nil, ErrBridgeNotLoopback
}

// Close releases idle HTTP/Unix-socket connections held by this bridge engine.
func (e *LocalBridgeEngine) Close() {
	if e == nil || e.httpClient == nil {
		return
	}
	e.httpClient.CloseIdleConnections()
}

// SetBearerToken configures or clears the optional per-process Bearer token.
func (e *LocalBridgeEngine) SetBearerToken(token string) {
	if e == nil {
		return
	}
	e.mu.Lock()
	e.bearerToken = strings.TrimSpace(token)
	e.mu.Unlock()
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

// Probe queries GET /v1/health (optional) and GET /v1/models on the local
// loopback bridge within a tight timeout. Standard llama.cpp servers that do
// not implement /v1/health gracefully fall back to /v1/models.
func (e *LocalBridgeEngine) Probe(ctx context.Context) (ProbeResult, error) {
	if e == nil || e.baseURL == "" {
		return ProbeResult{Reachable: false, Backend: e.Name()}, errors.New("edgemodel: bridge URL not configured")
	}
	start := time.Now()
	pCtx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()

	configuredKind := e.Name()
	rawURL := e.URL()

	// Step 1: Optional native bridge health check (GET /v1/health).
	health, healthStatus, healthTransportErr := e.probeHealth(pCtx)
	if healthTransportErr != nil {
		return ProbeResult{
			Reachable: false,
			URL:       rawURL,
			Backend:   configuredKind,
			LatencyMs: time.Since(start).Milliseconds(),
		}, healthTransportErr
	}
	if healthStatus == http.StatusUnauthorized || healthStatus == http.StatusForbidden {
		return ProbeResult{
			Reachable: false,
			URL:       rawURL,
			Backend:   configuredKind,
			LatencyMs: time.Since(start).Milliseconds(),
		}, fmt.Errorf("edgemodel: bridge probe unauthorized HTTP %d", healthStatus)
	}
	if health != nil {
		switch health.Status {
		case "unavailable", "error", "down":
			detected := configuredKind
			if health.Backend != "" {
				detected = health.Backend
			}
			return ProbeResult{
				Reachable: false,
				URL:       rawURL,
				Backend:   detected,
				Health:    health,
				LatencyMs: time.Since(start).Milliseconds(),
			}, fmt.Errorf("edgemodel: bridge health status %q", health.Status)
		}
	}

	// Step 2: OpenAI-compatible model catalog (GET /v1/models).
	modelsBackend, modelIDs, modelDetails, modelsStatus, modelsErr := e.probeModels(pCtx)
	if modelsErr != nil {
		// Allow health-only bridges when /v1/health reported ready/ok/degraded/throttled
		// and /v1/models is not implemented (404/405/501).
		if health != nil && (modelsStatus == http.StatusNotFound || modelsStatus == http.StatusMethodNotAllowed || modelsStatus == http.StatusNotImplemented) {
			detected := resolveDetectedBackend(configuredKind, "", health.Backend)
			e.setDetectedKind(detected)
			mergedIDs, mergedDetails := mergeBridgeModels(nil, nil, health.LoadedModels)
			return ProbeResult{
				Reachable:    true,
				URL:          rawURL,
				Backend:      detected,
				Models:       mergedIDs,
				ModelDetails: mergedDetails,
				Health:       health,
				LatencyMs:    time.Since(start).Milliseconds(),
			}, nil
		}
		return ProbeResult{
			Reachable: false,
			URL:       rawURL,
			Backend:   configuredKind,
			Health:    health,
			LatencyMs: time.Since(start).Milliseconds(),
		}, modelsErr
	}

	var healthBackend BackendKind
	var healthLoaded []string
	if health != nil {
		healthBackend = health.Backend
		healthLoaded = health.LoadedModels
	}
	detected := resolveDetectedBackend(configuredKind, modelsBackend, healthBackend)
	e.setDetectedKind(detected)
	mergedIDs, mergedDetails := mergeBridgeModels(modelIDs, modelDetails, healthLoaded)

	return ProbeResult{
		Reachable:    true,
		URL:          rawURL,
		Backend:      detected,
		Models:       mergedIDs,
		ModelDetails: mergedDetails,
		Health:       health,
		LatencyMs:    time.Since(start).Milliseconds(),
	}, nil
}

func (e *LocalBridgeEngine) setDetectedKind(kind BackendKind) {
	if _, ok := NormalizeBridgeBackend(string(kind)); !ok {
		return
	}
	e.mu.Lock()
	e.kind = kind
	e.mu.Unlock()
}

func resolveDetectedBackend(configured, fromModels, fromHealth BackendKind) BackendKind {
	if norm, ok := NormalizeBridgeBackend(string(fromModels)); ok {
		return norm
	}
	if norm, ok := NormalizeBridgeBackend(string(fromHealth)); ok {
		return norm
	}
	return configured
}

func (e *LocalBridgeEngine) probeHealth(ctx context.Context) (*BridgeHealth, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.baseURL+"/v1/health", nil)
	if err != nil {
		return nil, 0, err
	}
	e.applyHeaders(req)
	resp, err := e.httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Drain tiny body so keep-alive connection can be reused for /v1/models.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, resp.StatusCode, nil
	}

	var raw struct {
		Status        string   `json:"status"`
		Backend       string   `json:"backend"`
		ThermalState  string   `json:"thermal_state"`
		BatterySafe   *bool    `json:"battery_safe"`
		MemoryLimitMB int      `json:"memory_limit_mb"`
		LoadedModels  []string `json:"loaded_models"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 256<<10)).Decode(&raw); err != nil {
		// Gracefully fall back to /v1/models if an unrecognized server returned non-JSON.
		return nil, resp.StatusCode, nil
	}
	status := strings.ToLower(strings.TrimSpace(raw.Status))
	if status == "" {
		status = "ok"
	}
	health := &BridgeHealth{
		Status:        status,
		BatterySafe:   raw.BatterySafe,
		MemoryLimitMB: raw.MemoryLimitMB,
	}
	if backend, ok := NormalizeBridgeBackend(raw.Backend); ok {
		health.Backend = backend
	}
	if thermal, ok := NormalizeThermalState(raw.ThermalState); ok {
		health.ThermalState = thermal
	}
	if len(raw.LoadedModels) > 0 {
		loaded := make([]string, 0, len(raw.LoadedModels))
		for _, id := range raw.LoadedModels {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				loaded = append(loaded, trimmed)
			}
		}
		health.LoadedModels = loaded
	}
	return health, resp.StatusCode, nil
}

func (e *LocalBridgeEngine) probeModels(ctx context.Context) (BackendKind, []string, []BridgeModelInfo, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.baseURL+"/v1/models", nil)
	if err != nil {
		return "", nil, nil, 0, err
	}
	e.applyHeaders(req)
	resp, err := e.httpClient.Do(req)
	if err != nil {
		return "", nil, nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return "", nil, nil, resp.StatusCode, fmt.Errorf("edgemodel: bridge probe HTTP %d", resp.StatusCode)
	}
	var payload struct {
		Backend string `json:"backend,omitempty"`
		Data    []struct {
			ID           string `json:"id"`
			Quantization string `json:"quantization,omitempty"`
			MemoryMB     int    `json:"memory_mb,omitempty"`
			Status       string `json:"status,omitempty"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&payload); err != nil {
		return "", nil, nil, resp.StatusCode, err
	}
	models := make([]string, 0, len(payload.Data))
	details := make([]BridgeModelInfo, 0, len(payload.Data))
	seen := make(map[string]struct{}, len(payload.Data))
	for _, item := range payload.Data {
		id := strings.TrimSpace(item.ID)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		models = append(models, id)
		info := BridgeModelInfo{
			ID:           id,
			Quantization: strings.TrimSpace(item.Quantization),
			MemoryMB:     item.MemoryMB,
		}
		if st, ok := NormalizeModelState(item.Status); ok {
			info.Status = st
		}
		details = append(details, info)
	}
	var detected BackendKind
	if norm, ok := NormalizeBridgeBackend(payload.Backend); ok {
		detected = norm
	}
	return detected, models, details, resp.StatusCode, nil
}

func mergeBridgeModels(ids []string, details []BridgeModelInfo, healthLoaded []string) ([]string, []BridgeModelInfo) {
	outIDs := append([]string(nil), ids...)
	outDetails := append([]BridgeModelInfo(nil), details...)
	indexByID := make(map[string]int, len(outDetails))
	for i, d := range outDetails {
		indexByID[d.ID] = i
	}
	for _, rawID := range healthLoaded {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if idx, exists := indexByID[id]; exists {
			if outDetails[idx].Status == "" {
				outDetails[idx].Status = ModelStateLoaded
			}
			continue
		}
		indexByID[id] = len(outDetails)
		outIDs = append(outIDs, id)
		outDetails = append(outDetails, BridgeModelInfo{
			ID:     id,
			Status: ModelStateLoaded,
		})
	}
	return outIDs, outDetails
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
	e.applyHeaders(httpReq)
	resp, err := e.httpClient.Do(httpReq)
	if err != nil {
		return TextResponse{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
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
		Backend:   e.Name(),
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
	e.applyHeaders(httpReq)
	resp, err := e.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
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
