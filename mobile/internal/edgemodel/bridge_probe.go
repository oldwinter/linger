package edgemodel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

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
	health, healthStatus, healthHTTPErr, healthTransportErr := e.probeHealth(pCtx)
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
		}, healthHTTPErr
	}
	if healthStatus == http.StatusServiceUnavailable {
		detected := configuredKind
		if health != nil && health.Backend != "" {
			detected = health.Backend
		}
		return ProbeResult{
			Reachable: false,
			URL:       rawURL,
			Backend:   detected,
			Health:    health,
			LatencyMs: time.Since(start).Milliseconds(),
		}, healthHTTPErr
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
			}, fmt.Errorf("%w: bridge health status %q", ErrBridgeUnavailable, health.Status)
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

func decodeBridgeHealthPayload(rawBytes []byte, defaultStatus string) (*BridgeHealth, bool) {
	var raw struct {
		Status        string   `json:"status"`
		Backend       string   `json:"backend"`
		ThermalState  string   `json:"thermal_state"`
		BatterySafe   *bool    `json:"battery_safe"`
		MemoryLimitMB int      `json:"memory_limit_mb"`
		LoadedModels  []string `json:"loaded_models"`
	}
	if json.Unmarshal(rawBytes, &raw) != nil {
		return nil, false
	}
	status := strings.ToLower(strings.TrimSpace(raw.Status))
	hasSignal := status != "" ||
		strings.TrimSpace(raw.Backend) != "" ||
		strings.TrimSpace(raw.ThermalState) != "" ||
		raw.BatterySafe != nil ||
		raw.MemoryLimitMB != 0 ||
		len(raw.LoadedModels) > 0
	if !hasSignal && defaultStatus == "" {
		return nil, false
	}
	if status == "" {
		status = defaultStatus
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
	return health, true
}

func (e *LocalBridgeEngine) probeHealth(ctx context.Context) (*BridgeHealth, int, error, error) {
	token := e.currentBearerToken()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.baseURL+"/v1/health", nil)
	if err != nil {
		return nil, 0, nil, redactBridgeError(err, token)
	}
	e.applyHeaders(req)
	resp, err := e.httpClient.Do(req)
	if err != nil {
		return nil, 0, nil, redactBridgeError(err, token)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, resp.StatusCode, readBridgeHTTPError("probe", resp.StatusCode, resp.Body, token), nil
	}
	if resp.StatusCode == http.StatusServiceUnavailable {
		rawBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		health, _ := decodeBridgeHealthPayload(rawBytes, "")
		return health, resp.StatusCode, buildBridgeHTTPError("probe", resp.StatusCode, rawBytes, token), nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Drain tiny body so keep-alive connection can be reused for /v1/models.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, resp.StatusCode, nil, nil
	}

	rawBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if readErr != nil {
		return nil, resp.StatusCode, nil, nil
	}
	health, ok := decodeBridgeHealthPayload(rawBytes, "ok")
	if !ok {
		// Gracefully fall back to /v1/models if an unrecognized server returned non-JSON.
		return nil, resp.StatusCode, nil, nil
	}
	return health, resp.StatusCode, nil, nil
}

func (e *LocalBridgeEngine) probeModels(ctx context.Context) (BackendKind, []string, []BridgeModelInfo, int, error) {
	token := e.currentBearerToken()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.baseURL+"/v1/models", nil)
	if err != nil {
		return "", nil, nil, 0, redactBridgeError(err, token)
	}
	e.applyHeaders(req)
	resp, err := e.httpClient.Do(req)
	if err != nil {
		return "", nil, nil, 0, redactBridgeError(err, token)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", nil, nil, resp.StatusCode, readBridgeHTTPError("probe", resp.StatusCode, resp.Body, token)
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
		return "", nil, nil, resp.StatusCode, redactBridgeError(err, token)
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
