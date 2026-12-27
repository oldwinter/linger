package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	byokDetectedBackendOllama   = "ollama"
	byokDetectedBackendLMStudio = "lmstudio"
	byokDetectedBackendLlamaCpp = "llamacpp"

	byokLlamaPropsTimeout   = 1500 * time.Millisecond
	byokNativeProbeTimeout  = 1500 * time.Millisecond
	byokNativeShowTimeout   = 800 * time.Millisecond
	byokNativeMaxProbeBytes = 2 << 20
	byokMaxOllamaShowModels = 8
)

func isBuiltinDeveloperRoleCompatHost(rawBaseURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawBaseURL))
	if err != nil {
		return false
	}
	host := strings.TrimRight(strings.ToLower(parsed.Hostname()), ".")
	return host == "api.openai.com" || host == "openrouter.ai" || strings.HasSuffix(host, ".openrouter.ai")
}

func llamaPropsURL(rawBaseURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawBaseURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return ""
	}
	p := strings.TrimRight(parsed.Path, "/")
	p = strings.TrimSuffix(p, "/v1")
	parsed.Path = p + "/props"
	parsed.RawPath = ""
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String()
}

func fetchLlamaPropsDoc(ctx context.Context, client *http.Client, baseURL, apiKey string, private bool) (doc map[string]any, definitiveNonLlama bool) {
	if !private || isBuiltinDeveloperRoleCompatHost(baseURL) {
		return nil, true
	}
	propsURL := llamaPropsURL(baseURL)
	if propsURL == "" {
		return nil, false
	}
	probeCtx := ctx
	var cancel context.CancelFunc
	if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > byokLlamaPropsTimeout {
		probeCtx, cancel = context.WithTimeout(ctx, byokLlamaPropsTimeout)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, propsURL, nil)
	if err != nil {
		return nil, false
	}
	setByokHeaders(req, "openai-chat", apiKey)
	httpClient := byokHTTPClient(client, req.URL)
	if client == nil {
		defer httpClient.CloseIdleConnections()
	}
	resp, err := doObserved(httpClient, req, "probe", "metadata")
	if err != nil {
		return nil, false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusTooManyRequests ||
		(resp.StatusCode >= 500 && resp.StatusCode != http.StatusNotImplemented) {
		return nil, false
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, true
	}
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxByokProbeBytes+1))
	if readErr != nil {
		return nil, false
	}
	if len(raw) > maxByokProbeBytes {
		return nil, true
	}
	var parsed map[string]any
	if json.Unmarshal(raw, &parsed) != nil {
		return nil, true
	}
	return parsed, false
}

func extractLlamaPropsSlots(doc map[string]any, limit uint64) uint64 {
	if doc == nil {
		return 0
	}
	_, hasGenSettings := doc["default_generation_settings"].(map[string]any)
	modelPath, _ := doc["model_path"].(string)
	buildInfo, _ := doc["build_info"].(string)
	if !hasGenSettings && strings.TrimSpace(modelPath) == "" && strings.TrimSpace(buildInfo) == "" {
		return 0
	}
	slots, ok := parsePositiveUint64(doc["total_slots"], limit)
	if !ok {
		return 0
	}
	return slots
}

func parsePositiveUint64(raw any, limit uint64) (uint64, bool) {
	switch value := raw.(type) {
	case float64:
		if value < 1 || value > float64(limit) || value != float64(uint64(value)) {
			return 0, false
		}
		return uint64(value), true
	case int:
		if value < 1 || uint64(value) > limit {
			return 0, false
		}
		return uint64(value), true
	case int64:
		if value < 1 || uint64(value) > limit {
			return 0, false
		}
		return uint64(value), true
	case uint64:
		if value < 1 || value > limit {
			return 0, false
		}
		return value, true
	}
	return 0, false
}

// LlamaPropsMetadata holds extended read-only metadata extracted from a private
// llama.cpp GET /props response.
type LlamaPropsMetadata struct {
	Detected      bool
	TotalSlots    uint64
	ContextWindow uint64
	Capabilities  []string
	BuildInfo     string
}

func extractLlamaPropsMetadata(doc map[string]any, slotLimit uint64) LlamaPropsMetadata {
	if doc == nil {
		return LlamaPropsMetadata{}
	}
	genSettings, hasGenSettings := doc["default_generation_settings"].(map[string]any)
	modelPath, _ := doc["model_path"].(string)
	buildInfo, _ := doc["build_info"].(string)
	modalities, hasModalities := doc["modalities"].(map[string]any)
	if !hasGenSettings && !hasModalities && strings.TrimSpace(modelPath) == "" && strings.TrimSpace(buildInfo) == "" {
		return LlamaPropsMetadata{}
	}
	meta := LlamaPropsMetadata{
		Detected:   true,
		TotalSlots: extractLlamaPropsSlots(doc, slotLimit),
		BuildInfo:  clip(strings.TrimSpace(buildInfo), 200),
	}
	if hasGenSettings {
		if nCtx, ok := parsePositiveUint64(genSettings["n_ctx"], maxByokContextWindow); ok {
			meta.ContextWindow = nCtx
		}
	}
	if hasModalities {
		if v, ok := modalities["vision"].(bool); ok && v {
			meta.Capabilities = append(meta.Capabilities, "vision")
		}
		if a, ok := modalities["audio"].(bool); ok && a {
			meta.Capabilities = append(meta.Capabilities, "audio")
		}
	}
	return meta
}

func byokOriginURL(rawBaseURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawBaseURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil {
		return ""
	}
	return parsed.Scheme + "://" + parsed.Host
}

func byokNativeJSONRequest(
	ctx context.Context,
	client *http.Client,
	method, targetURL, apiKey string,
	private bool,
	payload any,
) (map[string]any, bool) {
	if !private {
		return nil, false
	}
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return nil, false
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return nil, false
	}
	setByokHeaders(req, "openai-chat", apiKey)
	httpClient := byokHTTPClient(client, req.URL)
	if client == nil {
		defer httpClient.CloseIdleConnections()
	}
	resp, err := doObserved(httpClient, req, "probe", "metadata")
	if err != nil {
		return nil, false
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, false
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, byokNativeMaxProbeBytes+1))
	if err != nil || len(raw) > byokNativeMaxProbeBytes {
		return nil, false
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return nil, false
	}
	return doc, true
}

func normalizeOllamaModelKey(id string) string {
	trimmed := strings.ToLower(strings.TrimSpace(id))
	return strings.TrimSuffix(trimmed, ":latest")
}

func mergeCapabilities(dst, extra []string) []string {
	out := slices.Clone(dst)
	for _, capRaw := range extra {
		c := strings.ToLower(strings.TrimSpace(capRaw))
		if c == "" || len(c) > 64 {
			continue
		}
		if !slices.Contains(out, c) && len(out) < 16 {
			out = append(out, c)
		}
	}
	return out
}

type ollamaShowInfo struct {
	Architecture     string
	ParameterSize    string
	Quantization     string
	MaxContextWindow uint64
	Capabilities     []string
}

func probeOllamaShow(ctx context.Context, client *http.Client, origin, apiKey, modelName string) (ollamaShowInfo, bool) {
	showCtx, cancel := context.WithTimeout(ctx, byokNativeShowTimeout)
	defer cancel()
	doc, ok := byokNativeJSONRequest(showCtx, client, http.MethodPost, origin+"/api/show", apiKey, true, map[string]string{
		"model": modelName,
		"name":  modelName,
	})
	if !ok {
		return ollamaShowInfo{}, false
	}
	var info ollamaShowInfo
	if rawCaps, ok := doc["capabilities"].([]any); ok {
		for _, item := range rawCaps {
			if s, ok := item.(string); ok {
				info.Capabilities = mergeCapabilities(info.Capabilities, []string{s})
			}
		}
	}
	if details, ok := doc["details"].(map[string]any); ok {
		if family, ok := details["family"].(string); ok {
			info.Architecture = clip(strings.TrimSpace(family), 64)
		}
		if paramSize, ok := details["parameter_size"].(string); ok {
			info.ParameterSize = clip(strings.TrimSpace(paramSize), 64)
		}
		if quant, ok := details["quantization_level"].(string); ok {
			info.Quantization = clip(strings.TrimSpace(quant), 64)
		}
	}
	if modelInfo, ok := doc["model_info"].(map[string]any); ok {
		if arch, ok := modelInfo["general.architecture"].(string); ok && strings.TrimSpace(arch) != "" {
			info.Architecture = clip(strings.TrimSpace(arch), 64)
		}
		for key, val := range modelInfo {
			if strings.HasSuffix(key, ".context_length") {
				if ctxLen, ok := parsePositiveUint64(val, maxByokContextWindow); ok && ctxLen > info.MaxContextWindow {
					info.MaxContextWindow = ctxLen
				}
			}
		}
	}
	return info, true
}

func probeOllamaNative(
	ctx context.Context,
	client *http.Client,
	origin, apiKey string,
	targetModelID string,
) (map[string]wire.ByokModel, bool) {
	probeCtx, cancel := context.WithTimeout(ctx, byokNativeProbeTimeout)
	defer cancel()

	var (
		psDoc, tagsDoc map[string]any
		psOK, tagsOK   bool
		wg             sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		psDoc, psOK = byokNativeJSONRequest(probeCtx, client, http.MethodGet, origin+"/api/ps", apiKey, true, nil)
	}()
	go func() {
		defer wg.Done()
		tagsDoc, tagsOK = byokNativeJSONRequest(probeCtx, client, http.MethodGet, origin+"/api/tags", apiKey, true, nil)
	}()
	wg.Wait()

	psModels, hasPSList := []any(nil), false
	if psOK {
		psModels, hasPSList = psDoc["models"].([]any)
	}
	tagsModels, hasTagsList := []any(nil), false
	if tagsOK {
		tagsModels, hasTagsList = tagsDoc["models"].([]any)
	}
	if !hasPSList && !hasTagsList {
		return nil, false
	}

	byKey := make(map[string]wire.ByokModel)
	canonicalNames := make(map[string]string)

	applyDetails := func(item *wire.ByokModel, details map[string]any) {
		if details == nil {
			return
		}
		if item.Architecture == "" {
			if fam, ok := details["family"].(string); ok {
				item.Architecture = clip(strings.TrimSpace(fam), 64)
			}
		}
		if item.ParameterSize == "" {
			if ps, ok := details["parameter_size"].(string); ok {
				item.ParameterSize = clip(strings.TrimSpace(ps), 64)
			}
		}
		if item.Quantization == "" {
			if q, ok := details["quantization_level"].(string); ok {
				item.Quantization = clip(strings.TrimSpace(q), 64)
			}
		}
	}

	// 1. Seed installed models from /api/tags (state defaults to not_loaded).
	for _, entry := range tagsModels {
		row, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		name, _ := row["name"].(string)
		if name == "" {
			name, _ = row["model"].(string)
		}
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		key := normalizeOllamaModelKey(name)
		item := wire.ByokModel{
			ID:              name,
			DetectedBackend: byokDetectedBackendOllama,
			State:           "not_loaded",
		}
		if size, ok := parsePositiveUint64(row["size"], 1<<50); ok {
			v := size
			item.SizeBytes = &v
		}
		if details, ok := row["details"].(map[string]any); ok {
			applyDetails(&item, details)
		}
		byKey[key] = item
		canonicalNames[key] = name
	}

	// 2. Overlay live resident models from /api/ps (state = loaded, VRAM, context, expiry).
	for _, entry := range psModels {
		row, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		name, _ := row["name"].(string)
		if name == "" {
			name, _ = row["model"].(string)
		}
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		key := normalizeOllamaModelKey(name)
		item, exists := byKey[key]
		if !exists {
			item = wire.ByokModel{
				ID:              name,
				DetectedBackend: byokDetectedBackendOllama,
			}
		}
		item.State = "loaded"
		if size, ok := parsePositiveUint64(row["size"], 1<<50); ok {
			v := size
			item.SizeBytes = &v
		}
		if vram, ok := parsePositiveUint64(row["size_vram"], 1<<50); ok {
			v := vram
			item.VramBytes = &v
		}
		if ctxLen, ok := parsePositiveUint64(row["context_length"], maxByokContextWindow); ok {
			v := ctxLen
			item.LoadedContextWindow = &v
			if item.ContextWindow == nil {
				c := ctxLen
				item.ContextWindow = &c
			}
		}
		if exp, ok := row["expires_at"].(string); ok && strings.TrimSpace(exp) != "" {
			item.ExpiresAt = clip(strings.TrimSpace(exp), 64)
		}
		if details, ok := row["details"].(map[string]any); ok {
			applyDetails(&item, details)
		}
		byKey[key] = item
		canonicalNames[key] = name
	}

	// 3. Best-effort POST /api/show enrichment (bounded to targetModelID or up to 8 models).
	var showKeys []string
	if targetModelID != "" {
		targetKey := normalizeOllamaModelKey(targetModelID)
		if _, ok := byKey[targetKey]; ok {
			showKeys = []string{targetKey}
		} else {
			byKey[targetKey] = wire.ByokModel{
				ID:              targetModelID,
				DetectedBackend: byokDetectedBackendOllama,
				State:           "not_loaded",
			}
			canonicalNames[targetKey] = targetModelID
			showKeys = []string{targetKey}
		}
	} else {
		// Prioritize loaded models first, then remaining models up to cap.
		for key, item := range byKey {
			if item.State == "loaded" && len(showKeys) < byokMaxOllamaShowModels {
				showKeys = append(showKeys, key)
			}
		}
		for key := range byKey {
			if len(showKeys) >= byokMaxOllamaShowModels {
				break
			}
			if !slices.Contains(showKeys, key) {
				showKeys = append(showKeys, key)
			}
		}
	}

	if len(showKeys) > 0 {
		var mu sync.Mutex
		var showWG sync.WaitGroup
		sem := make(chan struct{}, 4)
		for _, key := range showKeys {
			name := canonicalNames[key]
			if name == "" {
				continue
			}
			showWG.Add(1)
			go func(k, modelName string) {
				defer showWG.Done()
				select {
				case sem <- struct{}{}:
					defer func() { <-sem }()
				case <-probeCtx.Done():
					return
				}
				info, ok := probeOllamaShow(probeCtx, client, origin, apiKey, modelName)
				if !ok {
					return
				}
				mu.Lock()
				item := byKey[k]
				if info.Architecture != "" {
					item.Architecture = info.Architecture
				}
				if info.ParameterSize != "" && item.ParameterSize == "" {
					item.ParameterSize = info.ParameterSize
				}
				if info.Quantization != "" && item.Quantization == "" {
					item.Quantization = info.Quantization
				}
				if info.MaxContextWindow > 0 {
					v := info.MaxContextWindow
					item.MaxContextWindow = &v
					if item.ContextWindow == nil {
						c := info.MaxContextWindow
						item.ContextWindow = &c
					}
				}
				if len(info.Capabilities) > 0 {
					item.Capabilities = mergeCapabilities(item.Capabilities, info.Capabilities)
				}
				byKey[k] = item
				mu.Unlock()
			}(key, name)
		}
		showWG.Wait()
	}

	return byKey, true
}

func probeLMStudioNative(
	ctx context.Context,
	client *http.Client,
	origin, apiKey string,
) (map[string]wire.ByokModel, bool) {
	probeCtx, cancel := context.WithTimeout(ctx, byokNativeProbeTimeout)
	defer cancel()
	doc, ok := byokNativeJSONRequest(probeCtx, client, http.MethodGet, origin+"/api/v0/models", apiKey, true, nil)
	if !ok {
		return nil, false
	}
	rawRows, ok := doc["data"].([]any)
	if !ok {
		return nil, false
	}
	byID := make(map[string]wire.ByokModel, len(rawRows))
	matchedLMStudioShape := false
	for _, entry := range rawRows {
		row, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		id, _ := row["id"].(string)
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		stateRaw, _ := row["state"].(string)
		_, hasMaxCtx := row["max_context_length"]
		_, hasLoadedCtx := row["loaded_context_length"]
		_, hasCompat := row["compatibility_type"]
		if stateRaw == "loaded" || stateRaw == "not-loaded" || hasMaxCtx || hasLoadedCtx || hasCompat {
			matchedLMStudioShape = true
		}

		item := wire.ByokModel{
			ID:              id,
			DetectedBackend: byokDetectedBackendLMStudio,
		}
		switch strings.ToLower(strings.TrimSpace(stateRaw)) {
		case "loaded":
			item.State = "loaded"
		case "not-loaded", "not_loaded":
			item.State = "not_loaded"
		}
		if modelType, ok := row["type"].(string); ok && strings.TrimSpace(modelType) != "" {
			mt := strings.ToLower(strings.TrimSpace(modelType))
			item.ModelType = clip(mt, 64)
			switch mt {
			case "vlm":
				item.Capabilities = mergeCapabilities(item.Capabilities, []string{"vision"})
			case "embeddings":
				item.Capabilities = mergeCapabilities(item.Capabilities, []string{"embedding"})
			}
		}
		if pub, ok := row["publisher"].(string); ok && strings.TrimSpace(pub) != "" {
			item.Publisher = clip(strings.TrimSpace(pub), 128)
		}
		if arch, ok := row["arch"].(string); ok && strings.TrimSpace(arch) != "" {
			item.Architecture = clip(strings.TrimSpace(arch), 64)
		}
		if quant, ok := row["quantization"].(string); ok && strings.TrimSpace(quant) != "" {
			item.Quantization = clip(strings.TrimSpace(quant), 64)
		}
		if maxCtx, ok := parsePositiveUint64(row["max_context_length"], maxByokContextWindow); ok {
			v := maxCtx
			item.MaxContextWindow = &v
			c := maxCtx
			item.ContextWindow = &c
		}
		if loadedCtx, ok := parsePositiveUint64(row["loaded_context_length"], maxByokContextWindow); ok {
			v := loadedCtx
			item.LoadedContextWindow = &v
			c := loadedCtx
			item.ContextWindow = &c
		}
		byID[strings.ToLower(id)] = item
	}
	if !matchedLMStudioShape && len(rawRows) > 0 {
		return nil, false
	}
	return byID, true
}

func mergeNativeByokModel(dst *wire.ByokModel, src wire.ByokModel) {
	if dst == nil {
		return
	}
	if src.DetectedBackend != "" {
		dst.DetectedBackend = src.DetectedBackend
	}
	if src.State != "" {
		dst.State = src.State
	}
	if src.LoadedContextWindow != nil {
		v := *src.LoadedContextWindow
		dst.LoadedContextWindow = &v
		if dst.ContextWindow == nil {
			c := v
			dst.ContextWindow = &c
		}
	}
	if src.MaxContextWindow != nil {
		v := *src.MaxContextWindow
		dst.MaxContextWindow = &v
		if dst.ContextWindow == nil {
			c := v
			dst.ContextWindow = &c
		}
	}
	if src.SizeBytes != nil {
		v := *src.SizeBytes
		dst.SizeBytes = &v
	}
	if src.VramBytes != nil {
		v := *src.VramBytes
		dst.VramBytes = &v
	}
	if src.Quantization != "" {
		dst.Quantization = src.Quantization
	}
	if src.Architecture != "" {
		dst.Architecture = src.Architecture
	}
	if src.ParameterSize != "" {
		dst.ParameterSize = src.ParameterSize
	}
	if src.Publisher != "" {
		dst.Publisher = src.Publisher
	}
	if src.ModelType != "" {
		dst.ModelType = src.ModelType
	}
	if len(src.Capabilities) > 0 {
		dst.Capabilities = mergeCapabilities(dst.Capabilities, src.Capabilities)
	}
	if src.ExpiresAt != "" {
		dst.ExpiresAt = src.ExpiresAt
	}
	if src.BuildInfo != "" {
		dst.BuildInfo = src.BuildInfo
	}
}

// enrichByokModelList probes private endpoints for native Ollama, LM Studio, or
// llama.cpp metadata and merges discovered fields into rows without failing the
// primary OpenAI-compatible model list.
func enrichByokModelList(
	ctx context.Context,
	client *http.Client,
	endpoint ByokEndpoint,
	rows []wire.ByokModel,
) string {
	if !endpoint.Private || isBuiltinDeveloperRoleCompatHost(endpoint.BaseURL) {
		return ""
	}
	origin := byokOriginURL(endpoint.BaseURL)
	if origin == "" {
		return ""
	}

	// 1. Try LM Studio (/api/v0/models) and Ollama (/api/ps + /api/tags) in parallel.
	var (
		lmsModels    map[string]wire.ByokModel
		lmsOK        bool
		ollamaModels map[string]wire.ByokModel
		ollamaOK     bool
		wg           sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		lmsModels, lmsOK = probeLMStudioNative(ctx, client, origin, endpoint.APIKey)
	}()
	go func() {
		defer wg.Done()
		ollamaModels, ollamaOK = probeOllamaNative(ctx, client, origin, endpoint.APIKey, "")
	}()
	wg.Wait()

	if ollamaOK {
		for i := range rows {
			key := normalizeOllamaModelKey(rows[i].ID)
			if match, ok := ollamaModels[key]; ok {
				mergeNativeByokModel(&rows[i], match)
			} else {
				rows[i].DetectedBackend = byokDetectedBackendOllama
			}
		}
		return byokDetectedBackendOllama
	}
	if lmsOK {
		for i := range rows {
			if match, ok := lmsModels[strings.ToLower(strings.TrimSpace(rows[i].ID))]; ok {
				mergeNativeByokModel(&rows[i], match)
			} else {
				rows[i].DetectedBackend = byokDetectedBackendLMStudio
			}
		}
		return byokDetectedBackendLMStudio
	}

	// 2. Fall back to llama.cpp /props introspection.
	propsCtx, cancel := context.WithTimeout(ctx, byokLlamaPropsTimeout)
	defer cancel()
	doc, _ := fetchLlamaPropsDoc(propsCtx, client, endpoint.BaseURL+endpoint.Path, endpoint.APIKey, endpoint.Private)
	meta := extractLlamaPropsMetadata(doc, maxByokConcurrency)
	if meta.Detected {
		for i := range rows {
			rows[i].DetectedBackend = byokDetectedBackendLlamaCpp
			rows[i].State = "loaded"
			if meta.ContextWindow > 0 {
				v := meta.ContextWindow
				rows[i].LoadedContextWindow = &v
				if rows[i].ContextWindow == nil {
					c := v
					rows[i].ContextWindow = &c
				}
			}
			if len(meta.Capabilities) > 0 {
				rows[i].Capabilities = mergeCapabilities(rows[i].Capabilities, meta.Capabilities)
			}
			if meta.BuildInfo != "" {
				rows[i].BuildInfo = meta.BuildInfo
			}
		}
		return byokDetectedBackendLlamaCpp
	}
	return ""
}

// probeByokNativeModelInfo performs read-only private-network introspection
// (Ollama, LM Studio, or llama.cpp /props) for a single BYOK test target.
func probeByokNativeModelInfo(
	ctx context.Context,
	client *http.Client,
	endpoint ByokEndpoint,
) (string, *wire.ByokModel) {
	if !endpoint.Private || isBuiltinDeveloperRoleCompatHost(endpoint.BaseURL) {
		return "", nil
	}
	origin := byokOriginURL(endpoint.BaseURL)
	if origin == "" {
		return "", nil
	}

	var (
		lmsModels    map[string]wire.ByokModel
		lmsOK        bool
		ollamaModels map[string]wire.ByokModel
		ollamaOK     bool
		wg           sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		lmsModels, lmsOK = probeLMStudioNative(ctx, client, origin, endpoint.APIKey)
	}()
	go func() {
		defer wg.Done()
		ollamaModels, ollamaOK = probeOllamaNative(ctx, client, origin, endpoint.APIKey, endpoint.ModelID)
	}()
	wg.Wait()

	if ollamaOK {
		key := normalizeOllamaModelKey(endpoint.ModelID)
		if match, ok := ollamaModels[key]; ok {
			match.ID = endpoint.ModelID
			return byokDetectedBackendOllama, &match
		}
		return byokDetectedBackendOllama, &wire.ByokModel{
			ID:              endpoint.ModelID,
			DetectedBackend: byokDetectedBackendOllama,
		}
	}
	if lmsOK {
		if match, ok := lmsModels[strings.ToLower(strings.TrimSpace(endpoint.ModelID))]; ok {
			return byokDetectedBackendLMStudio, &match
		}
		return byokDetectedBackendLMStudio, &wire.ByokModel{
			ID:              endpoint.ModelID,
			DetectedBackend: byokDetectedBackendLMStudio,
		}
	}

	propsCtx, cancel := context.WithTimeout(ctx, byokLlamaPropsTimeout)
	defer cancel()
	doc, _ := fetchLlamaPropsDoc(propsCtx, client, endpoint.BaseURL+endpoint.Path, endpoint.APIKey, endpoint.Private)
	meta := extractLlamaPropsMetadata(doc, maxByokConcurrency)
	if meta.Detected {
		info := wire.ByokModel{
			ID:              endpoint.ModelID,
			DetectedBackend: byokDetectedBackendLlamaCpp,
			State:           "loaded",
			Capabilities:    meta.Capabilities,
			BuildInfo:       meta.BuildInfo,
		}
		if meta.ContextWindow > 0 {
			v := meta.ContextWindow
			info.LoadedContextWindow = &v
			c := v
			info.ContextWindow = &c
		}
		return byokDetectedBackendLlamaCpp, &info
	}
	return "", nil
}

func buildByokTestResult(
	ctx context.Context,
	client *http.Client,
	endpoint ByokEndpoint,
	creds ByokCredentials,
) wire.ByokTestResult {
	detectedBackend, modelInfo := probeByokNativeModelInfo(ctx, client, endpoint)
	ctxWindow := creds.ContextWindow
	if !endpoint.ExplicitContextWindow && modelInfo != nil {
		if modelInfo.LoadedContextWindow != nil && *modelInfo.LoadedContextWindow > 0 {
			ctxWindow = *modelInfo.LoadedContextWindow
		} else if modelInfo.MaxContextWindow != nil && *modelInfo.MaxContextWindow > 0 && ctxWindow == defaultByokContextWindow {
			ctxWindow = *modelInfo.MaxContextWindow
		}
	}
	return wire.ByokTestResult{
		Ok:              true,
		Protocol:        creds.Protocol,
		URL:             endpoint.RequestURL(),
		ModelID:         creds.ModelID,
		ContextWindow:   ctxWindow,
		DetectedBackend: detectedBackend,
		ModelInfo:       modelInfo,
	}
}
