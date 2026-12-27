package native

import (
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

// piKVCacheStatusKey names the fire-and-forget extension status update carrying
// per-turn KV prefix telemetry from pi-mcp.mjs before message_end settles.
const piKVCacheStatusKey = "linger.kv_cache"

const (
	piTurnKVCacheEvent                 = "pi.turn.kv_cache"
	piTurnKVCacheDegradedEvent         = "pi.turn.kv_cache.degraded"
	piModelsConfigReadBudget           = 512 << 10
	piOMLXDefaultPort                  = "8000"
	piMagpieDefaultPort                = "3425"
	piKVCacheMinDiagnosticPromptTokens = 256
	piKVCacheEvictionMinPrevCacheRead  = 512
	piKVCacheDropBaselineRatio         = 0.50
	piKVCacheSharpDropDelta            = 0.30
	piKVCacheLowHitThreshold           = 0.30
	piKVCacheConsecutiveLowHitTrigger  = 2
)

type piKVCacheMeta struct {
	TurnIndex           *int     `json:"turnIndex"`
	Provider            string   `json:"provider"`
	Model               string   `json:"model"`
	StrataPinActive     bool     `json:"strataPinActive"`
	InputTokens         *int64   `json:"inputTokens"`
	CacheReadTokens     *int64   `json:"cacheReadTokens"`
	CacheWriteTokens    *int64   `json:"cacheWriteTokens"`
	OutputTokens        *int64   `json:"outputTokens"`
	DeferredToolsLoaded *bool    `json:"deferredToolsLoaded"`
	PromptMs            *float64 `json:"promptMs,omitempty"`
	DecodeMs            *float64 `json:"decodeMs,omitempty"`
	TokensPerSecond     *float64 `json:"tokensPerSecond,omitempty"`
}

type piProviderEndpointMeta struct {
	BaseURL string `json:"baseUrl"`
	API     string `json:"api"`
}

type piTurnKVCacheDegradation struct {
	reason                 string
	prevKVHitRatio         float64
	kvHitRatioDrop         float64
	prevCacheReadTokens    int64
	consecutiveLowHitTurns int
	deferredToolsChanged   bool
}
type piTurnKVCacheObservation struct {
	operationID                string
	turnIndex                  int
	requestIndex               int
	provider                   string
	model                      string
	engine                     string
	inputTokens                int64
	cacheReadTokens            int64
	cacheWriteTokens           int64
	promptTokens               int64
	outputTokens               int64
	resolvedUsage              TokenCount
	kvHitRatio                 float64
	cumulativePromptTokens     int64
	cumulativeCacheReadTokens  int64
	cumulativeCacheWriteTokens int64
	cumulativeKVHitRatio       float64
	deferredToolsLoaded        bool
	promptMs                   *float64
	decodeMs                   *float64
	tokensPerSecond            *float64
	degraded                   *piTurnKVCacheDegradation
}

type piTurnKVCacheHistory struct {
	hasPrev                bool
	prevEngine             string
	prevModel              string
	prevKVHitRatio         float64
	prevCacheReadTokens    int64
	prevDeferredLoaded     bool
	consecutiveLowHitTurns int
	cumulativePromptTokens int64
	cumulativeCacheRead    int64
	cumulativeCacheWrite   int64
}

func normalizePiLocalEngine(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "polystrata", "strata", "strata-poly":
		return "polystrata"
	case "omlx", "o-mlx", "omlx-server", "omlx-serve":
		return "omlx"
	case "mlx", "mlx-lm":
		return "mlx"
	case "llama.cpp", "llamacpp", "llama-cpp", "llama":
		return "llama.cpp"
	default:
		return kitpolicy.Current().Family(engine)
	}
}

func piIsLocalPrefixCacheEngine(engine string) bool {
	switch engine {
	case "omlx", "mlx", "polystrata", "llama.cpp":
		return true
	default:
		return false
	}
}

// IsPolyStrataLocalEngine reports whether engine identifies a managed
// PolyStrata local serving backend.
func IsPolyStrataLocalEngine(engine string) bool {
	return normalizePiLocalEngine(engine) == "polystrata"
}

func piSaturatingAddInt64(a, b int64) int64 {
	if a <= 0 {
		return max(b, 0)
	}
	if b <= 0 {
		return a
	}
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

// piLoadProviderEndpoints snapshots non-secret provider endpoint metadata from
// Pi's models.json at launch so local loopback OpenAI-compatible endpoints are
// classified without mid-turn file reads. Symlinks, special files, and files
// exceeding piModelsConfigReadBudget are rejected fail-closed.
func piLoadProviderEndpoints(agentDir string) map[string]piProviderEndpointMeta {
	agentDir = strings.TrimSpace(agentDir)
	if agentDir == "" {
		return nil
	}
	modelsPath := filepath.Join(agentDir, "models.json")
	info, err := os.Lstat(modelsPath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() > piModelsConfigReadBudget {
		return nil
	}
	file, err := os.Open(modelsPath)
	if err != nil {
		return nil
	}
	defer file.Close()
	fstat, err := file.Stat()
	if err != nil || !fstat.Mode().IsRegular() || !os.SameFile(info, fstat) {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(file, piModelsConfigReadBudget+1))
	if err != nil || len(raw) > piModelsConfigReadBudget {
		return nil
	}
	var doc struct {
		Providers map[string]piProviderEndpointMeta `json:"providers"`
	}
	if json.Unmarshal(raw, &doc) != nil || len(doc.Providers) == 0 {
		return nil
	}
	out := make(map[string]piProviderEndpointMeta, len(doc.Providers))
	for id, meta := range doc.Providers {
		normalized := strings.ToLower(strings.TrimSpace(id))
		if normalized == "" {
			continue
		}
		out[normalized] = piProviderEndpointMeta{
			BaseURL: strings.TrimSpace(meta.BaseURL),
			API:     strings.TrimSpace(meta.API),
		}
	}
	return out
}
func piSplitProviderModel(rawProvider, rawModel, fallbackQualified string) (string, string) {
	provider := strings.TrimSpace(rawProvider)
	model := strings.TrimSpace(rawModel)
	if provider == "" && model != "" {
		if prefix, rest, ok := strings.Cut(model, "/"); ok && prefix != "" && rest != "" {
			provider, model = prefix, rest
		}
	} else if provider != "" && strings.HasPrefix(model, provider+"/") {
		model = strings.TrimPrefix(model, provider+"/")
	}
	if provider == "" && model == "" && strings.TrimSpace(fallbackQualified) != "" {
		return piSplitProviderModel("", fallbackQualified, "")
	}
	return provider, model
}

func piIsLocalModelsProvider(provider string) bool {
	return provider == "localmodels" ||
		provider == "localmodels-library" ||
		provider == "localmodels-llm" ||
		strings.HasPrefix(provider, "localmodels-lib-")
}

// IsByokPiProvider reports whether the daemon manages this Pi provider's BYOK metadata.
func IsByokPiProvider(provider string) bool {
	return provider == "localmodels-byok" || strings.HasPrefix(provider, "localmodels-byok-")
}

func piIsByokProvider(provider string) bool {
	return IsByokPiProvider(provider)
}

func piIsExternalGatewayProvider(provider string) bool {
	return provider == "extgw-magpie" ||
		strings.HasPrefix(provider, "extgw-") ||
		provider == "magpie" ||
		strings.HasPrefix(provider, "magpie-")
}

func piIsMagpieDefaultLoopbackBaseURL(rawURL string) bool {
	parsed, ok := piParseLoopbackURL(rawURL)
	return ok && parsed.Port() == piMagpieDefaultPort
}

func piIsManagedLoopbackProxyBaseURL(rawURL string) bool {
	parsed, ok := piParseLoopbackURL(rawURL)
	if !ok {
		return false
	}
	rest, hasPrefix := strings.CutPrefix(parsed.Path, "/p/")
	if !hasPrefix {
		return false
	}
	token, _, _ := strings.Cut(rest, "/")
	if len(token) < 32 {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func piParseLoopbackURL(rawURL string) (*url.URL, bool) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return nil, false
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, false
	}
	host := strings.ToLower(strings.Trim(parsed.Hostname(), "[]"))
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return nil, false
	}
	return parsed, true
}

func piIsLoopbackBaseURL(rawURL string) bool {
	_, ok := piParseLoopbackURL(rawURL)
	return ok
}

func piIsOMLXDefaultLoopbackBaseURL(rawURL string) bool {
	parsed, ok := piParseLoopbackURL(rawURL)
	return ok && parsed.Port() == piOMLXDefaultPort
}

func piIsOpenAICompatibleAPI(api string) bool {
	api = strings.ToLower(strings.TrimSpace(api))
	return api == "" || api == "openai-completions" || api == "openai-responses"
}

// piClassifyEngine classifies the serving engine purely from structured runtime
// fields: active strata_pin, library-reported localEngine, explicit provider
// IDs/aliases (including omlx, o-mlx, omlx-server, and localmodels-lib-omlx-*),
// and models.json loopback OpenAI endpoint metadata (recognizing default oMLX
// port 8000 on loopback when no non-oMLX engine is declared).
func piClassifyEngine(provider, localEngine, baseURL, api string, strataPinActive bool) string {
	if strataPinActive {
		return "polystrata"
	}
	if normalizedLocal := normalizePiLocalEngine(localEngine); normalizedLocal != "" {
		return normalizedLocal
	}
	normalizedProvider := strings.ToLower(strings.TrimSpace(provider))
	if piIsByokProvider(normalizedProvider) {
		return normalizedProvider
	}
	if piIsExternalGatewayProvider(normalizedProvider) {
		if normalizedProvider == "magpie" {
			return "extgw-magpie"
		}
		return normalizedProvider
	}
	switch {
	case normalizedProvider == "polystrata" ||
		normalizedProvider == "strata-poly" ||
		normalizedProvider == "strata" ||
		strings.HasPrefix(normalizedProvider, "polystrata-") ||
		strings.HasPrefix(normalizedProvider, "strata-poly-") ||
		strings.HasPrefix(normalizedProvider, "strata-"):
		return "polystrata"
	case normalizedProvider == "omlx" ||
		normalizedProvider == "o-mlx" ||
		normalizedProvider == "omlx-server" ||
		normalizedProvider == "omlx-serve" ||
		strings.HasPrefix(normalizedProvider, "omlx-") ||
		strings.HasPrefix(normalizedProvider, "o-mlx-") ||
		strings.HasPrefix(normalizedProvider, "localmodels-lib-omlx-"):
		return "omlx"
	case normalizedProvider == "mlx" ||
		normalizedProvider == "mlx-lm" ||
		strings.HasPrefix(normalizedProvider, "mlx-") ||
		strings.HasPrefix(normalizedProvider, "localmodels-lib-mlx-"):
		return "mlx"
	case normalizedProvider == "llama.cpp" ||
		normalizedProvider == "llamacpp" ||
		normalizedProvider == "llama-cpp":
		return "llama.cpp"
	case piIsOMLXDefaultLoopbackBaseURL(baseURL) && piIsOpenAICompatibleAPI(api):
		return "omlx"
	case piIsMagpieDefaultLoopbackBaseURL(baseURL):
		return "extgw-magpie"
	case piIsManagedLoopbackProxyBaseURL(baseURL):
		if normalizedProvider != "" {
			return normalizedProvider
		}
		return "extgw-proxy"
	case piIsLocalModelsProvider(normalizedProvider) ||
		(piIsLoopbackBaseURL(baseURL) && piIsOpenAICompatibleAPI(api)):
		return "llama.cpp"
	case normalizedProvider != "":
		return normalizedProvider
	default:
		return "cloud"
	}
}

func piKVCacheHitRatio(cacheRead, promptTokens int64) float64 {
	if promptTokens <= 0 || cacheRead <= 0 {
		return 0
	}
	if cacheRead >= promptTokens {
		return 1
	}
	return math.Round((float64(cacheRead)/float64(promptTokens))*1e6) / 1e6
}

func (t *piTurn) observeKVCache(payload string) {
	var meta piKVCacheMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.pendingKVCache = &meta
}

// calibratePiUsageCount normalizes assistant message usage and applies any
// pi-mcp.mjs timings.cache_n fallback when Pi's OpenAI parser saw zero
// cacheRead/cacheWrite because cached_tokens was omitted.
func calibratePiUsageCount(usage *piWireUsage, kvMeta *piKVCacheMeta) (TokenCount, bool) {
	if usage == nil {
		return TokenCount{}, false
	}
	count := usage.count()
	if count.CacheRead == 0 && count.CacheWrite == 0 && kvMeta != nil && kvMeta.CacheReadTokens != nil && *kvMeta.CacheReadTokens > 0 {
		count.CacheRead = *kvMeta.CacheReadTokens
		if kvMeta.InputTokens != nil {
			count.Input = max(*kvMeta.InputTokens, 0)
		}
		if kvMeta.CacheWriteTokens != nil {
			count.CacheWrite = max(*kvMeta.CacheWriteTokens, 0)
		}
	}
	return count, true
}

// buildTurnKVCacheObservationLocked combines normalized assistant message usage
// with any preceding pi-mcp.mjs linger.kv_cache snapshot, updates multi-turn
// cumulative KV totals, and detects prefix cache eviction or sustained hit-rate
// degradation signals. Callers must hold t.mu and pass fallbackModel resolved
// before taking t.mu so p.mu -> t.mu lock ordering is preserved.
func (t *piTurn) buildTurnKVCacheObservationLocked(message piWireMessage, fallbackModel string, endpoints map[string]piProviderEndpointMeta) (piTurnKVCacheObservation, bool) {
	kvMeta := t.pendingKVCache
	t.pendingKVCache = nil
	currentTurnIndex := t.turnIndex
	if !t.sawTurnStart {
		t.turnIndex++
	}
	if message.Usage == nil && kvMeta == nil {
		return piTurnKVCacheObservation{}, false
	}
	var count TokenCount
	if message.Usage != nil {
		count, _ = calibratePiUsageCount(message.Usage, kvMeta)
		// Adopt pi-mcp.mjs raw SSE usage or timings.cache_n fallback when Pi's
		// OpenAI parser saw zero cacheRead or cacheWrite.
		if kvMeta != nil {
			metaCacheRead := int64(0)
			if kvMeta.CacheReadTokens != nil && *kvMeta.CacheReadTokens > 0 {
				metaCacheRead = *kvMeta.CacheReadTokens
			}
			metaCacheWrite := int64(0)
			if kvMeta.CacheWriteTokens != nil && *kvMeta.CacheWriteTokens > 0 {
				metaCacheWrite = *kvMeta.CacheWriteTokens
			}
			if count.CacheRead == 0 && count.CacheWrite == 0 && (metaCacheRead > 0 || metaCacheWrite > 0) {
				count.CacheRead = metaCacheRead
				count.CacheWrite = metaCacheWrite
				if kvMeta.InputTokens != nil {
					count.Input = max(*kvMeta.InputTokens, 0)
				}
			} else if count.CacheWrite == 0 && metaCacheWrite > 0 {
				count.CacheWrite = metaCacheWrite
				if kvMeta.InputTokens != nil && *kvMeta.InputTokens >= 0 && *kvMeta.InputTokens < count.Input {
					count.Input = *kvMeta.InputTokens
				}
			} else if count.CacheRead == 0 && metaCacheRead > 0 {
				count.CacheRead = metaCacheRead
				if kvMeta.InputTokens != nil && *kvMeta.InputTokens >= 0 && *kvMeta.InputTokens < count.Input {
					count.Input = *kvMeta.InputTokens
				}
			} else if count.Input == 0 && count.CacheRead == 0 && count.CacheWrite == 0 && kvMeta.InputTokens != nil && *kvMeta.InputTokens > 0 {
				count.Input = *kvMeta.InputTokens
			}
			if count.Output == 0 && kvMeta.OutputTokens != nil && *kvMeta.OutputTokens > 0 {
				count.Output = *kvMeta.OutputTokens
			}
		}
	} else {
		if kvMeta.InputTokens != nil {
			count.Input = max(*kvMeta.InputTokens, 0)
		}
		if kvMeta.OutputTokens != nil {
			count.Output = max(*kvMeta.OutputTokens, 0)
		}
		if kvMeta.CacheReadTokens != nil {
			count.CacheRead = max(*kvMeta.CacheReadTokens, 0)
		}
		if kvMeta.CacheWriteTokens != nil {
			count.CacheWrite = max(*kvMeta.CacheWriteTokens, 0)
		}
	}
	var promptMs, decodeMs, tokensPerSecond *float64
	if kvMeta != nil {
		if kvMeta.PromptMs != nil && !math.IsNaN(*kvMeta.PromptMs) && !math.IsInf(*kvMeta.PromptMs, 0) && *kvMeta.PromptMs >= 0 {
			v := *kvMeta.PromptMs
			promptMs = &v
		}
		if kvMeta.DecodeMs != nil && !math.IsNaN(*kvMeta.DecodeMs) && !math.IsInf(*kvMeta.DecodeMs, 0) && *kvMeta.DecodeMs > 0 {
			v := *kvMeta.DecodeMs
			decodeMs = &v
		}
		if kvMeta.TokensPerSecond != nil && !math.IsNaN(*kvMeta.TokensPerSecond) && !math.IsInf(*kvMeta.TokensPerSecond, 0) && *kvMeta.TokensPerSecond > 0 {
			v := *kvMeta.TokensPerSecond
			tokensPerSecond = &v
		}
	}
	// Pi normalizes usage.input across OpenAI, Responses, and Anthropic by
	// subtracting cacheRead and cacheWrite from total prompt tokens, so full
	// prompt length is input + cacheRead + cacheWrite. Reject zeroed turns
	// without timing or output telemetry so bogus 0% KV entries are never
	// emitted.
	promptTokens := piSaturatingAddInt64(piSaturatingAddInt64(count.Input, count.CacheRead), count.CacheWrite)
	hasTimings := promptMs != nil || decodeMs != nil || tokensPerSecond != nil
	if promptTokens <= 0 && count.Output <= 0 && !hasTimings {
		return piTurnKVCacheObservation{}, false
	}

	turnIndex := currentTurnIndex
	if kvMeta != nil && kvMeta.TurnIndex != nil && *kvMeta.TurnIndex >= 0 {
		turnIndex = *kvMeta.TurnIndex
	}
	deferredLoaded := t.deferredToolsLoaded
	if kvMeta != nil && kvMeta.DeferredToolsLoaded != nil {
		deferredLoaded = *kvMeta.DeferredToolsLoaded
	}
	rawProvider, rawModel := message.Provider, message.Model
	if kvMeta != nil {
		if strings.TrimSpace(rawProvider) == "" {
			rawProvider = kvMeta.Provider
		}
		if strings.TrimSpace(rawModel) == "" {
			rawModel = kvMeta.Model
		}
	}
	provider, model := piSplitProviderModel(rawProvider, rawModel, fallbackModel)

	strataPinActive := kvMeta != nil && kvMeta.StrataPinActive
	var endpoint piProviderEndpointMeta
	if endpoints != nil {
		endpoint = endpoints[strings.ToLower(provider)]
	}
	engine := piClassifyEngine(provider, t.localEngine, endpoint.BaseURL, endpoint.API, strataPinActive)

	if promptTokens <= 0 {
		return piTurnKVCacheObservation{
			operationID:     t.operationID,
			turnIndex:       turnIndex,
			provider:        provider,
			model:           model,
			engine:          engine,
			outputTokens:    count.Output,
			resolvedUsage:   count,
			promptMs:        promptMs,
			decodeMs:        decodeMs,
			tokensPerSecond: tokensPerSecond,
		}, true
	}
	kvHitRatio := piKVCacheHitRatio(count.CacheRead, promptTokens)
	requestIndex := t.kvRequestIndex
	t.kvRequestIndex++
	hist := &t.kvHistory
	hist.cumulativePromptTokens = piSaturatingAddInt64(hist.cumulativePromptTokens, promptTokens)
	hist.cumulativeCacheRead = piSaturatingAddInt64(hist.cumulativeCacheRead, count.CacheRead)
	hist.cumulativeCacheWrite = piSaturatingAddInt64(hist.cumulativeCacheWrite, count.CacheWrite)
	cumulativeHitRatio := piKVCacheHitRatio(hist.cumulativeCacheRead, hist.cumulativePromptTokens)

	var degraded *piTurnKVCacheDegradation
	if !t.prefillOnly && piIsLocalPrefixCacheEngine(engine) && promptTokens >= piKVCacheMinDiagnosticPromptTokens {
		sameModel := hist.hasPrev && hist.prevEngine == engine && hist.prevModel == model
		if !sameModel {
			hist.consecutiveLowHitTurns = 0
		}
		if turnIndex >= 1 {
			if kvHitRatio < piKVCacheLowHitThreshold {
				hist.consecutiveLowHitTurns++
			} else {
				hist.consecutiveLowHitTurns = 0
			}
		} else {
			hist.consecutiveLowHitTurns = 0
		}
		var prevRatio float64
		var prevCacheRead int64
		var drop float64
		var deferredChanged bool
		var prefixEviction bool
		var sharpDrop bool
		if sameModel {
			prevRatio = hist.prevKVHitRatio
			prevCacheRead = hist.prevCacheReadTokens
			deferredChanged = !hist.prevDeferredLoaded && deferredLoaded
			if prevRatio > kvHitRatio {
				drop = math.Round((prevRatio-kvHitRatio)*1e6) / 1e6
			}
			prefixEviction = prevCacheRead >= piKVCacheEvictionMinPrevCacheRead && count.CacheRead < prevCacheRead/2
			sharpDrop = prevRatio >= piKVCacheDropBaselineRatio && drop >= piKVCacheSharpDropDelta
		}
		consecutiveLow := hist.consecutiveLowHitTurns >= piKVCacheConsecutiveLowHitTrigger
		if prefixEviction || sharpDrop || consecutiveLow {
			reason := "consecutive_low_hit"
			switch {
			case deferredChanged:
				reason = "deferred_tools_loaded"
			case prefixEviction:
				reason = "prefix_eviction"
			case sharpDrop:
				reason = "hit_ratio_drop"
			}
			degraded = &piTurnKVCacheDegradation{
				reason:                 reason,
				prevKVHitRatio:         prevRatio,
				kvHitRatioDrop:         drop,
				prevCacheReadTokens:    prevCacheRead,
				consecutiveLowHitTurns: hist.consecutiveLowHitTurns,
				deferredToolsChanged:   deferredChanged,
			}
		}
	}
	hist.hasPrev = true
	hist.prevEngine = engine
	hist.prevModel = model
	hist.prevKVHitRatio = kvHitRatio
	hist.prevCacheReadTokens = count.CacheRead
	hist.prevDeferredLoaded = deferredLoaded
	return piTurnKVCacheObservation{
		operationID:                t.operationID,
		turnIndex:                  turnIndex,
		requestIndex:               requestIndex,
		provider:                   provider,
		model:                      model,
		engine:                     engine,
		inputTokens:                count.Input,
		cacheReadTokens:            count.CacheRead,
		cacheWriteTokens:           count.CacheWrite,
		promptTokens:               promptTokens,
		outputTokens:               count.Output,
		resolvedUsage:              count,
		kvHitRatio:                 kvHitRatio,
		cumulativePromptTokens:     hist.cumulativePromptTokens,
		cumulativeCacheReadTokens:  hist.cumulativeCacheRead,
		cumulativeCacheWriteTokens: hist.cumulativeCacheWrite,
		cumulativeKVHitRatio:       cumulativeHitRatio,
		deferredToolsLoaded:        deferredLoaded,
		promptMs:                   promptMs,
		decodeMs:                   decodeMs,
		tokensPerSecond:            tokensPerSecond,
		degraded:                   degraded,
	}, true
}

func (t *piTurn) logTurnKVCache(obs piTurnKVCacheObservation) {
	if obs.promptTokens <= 0 {
		return
	}
	logger := t.logger
	if logger == nil {
		logger = slog.Default()
	}
	logger.Info(piTurnKVCacheEvent,
		"operation_id", obs.operationID,
		"turn_index", obs.turnIndex,
		"request_index", obs.requestIndex,
		"provider", obs.provider,
		"model", obs.model,
		"engine", obs.engine,
		"input_tokens", obs.inputTokens,
		"cache_read_tokens", obs.cacheReadTokens,
		"cache_write_tokens", obs.cacheWriteTokens,
		"prompt_tokens", obs.promptTokens,
		"output_tokens", obs.outputTokens,
		"kv_hit_ratio", obs.kvHitRatio,
		"cumulative_prompt_tokens", obs.cumulativePromptTokens,
		"cumulative_cache_read_tokens", obs.cumulativeCacheReadTokens,
		"cumulative_kv_hit_ratio", obs.cumulativeKVHitRatio,
		"deferred_tools_loaded", obs.deferredToolsLoaded,
	)
	if obs.degraded != nil {
		logger.Warn(piTurnKVCacheDegradedEvent,
			"operation_id", obs.operationID,
			"turn_index", obs.turnIndex,
			"provider", obs.provider,
			"model", obs.model,
			"engine", obs.engine,
			"reason", obs.degraded.reason,
			"kv_hit_ratio", obs.kvHitRatio,
			"prev_kv_hit_ratio", obs.degraded.prevKVHitRatio,
			"kv_hit_ratio_drop", obs.degraded.kvHitRatioDrop,
			"cache_read_tokens", obs.cacheReadTokens,
			"prev_cache_read_tokens", obs.degraded.prevCacheReadTokens,
			"prompt_tokens", obs.promptTokens,
			"cumulative_prompt_tokens", obs.cumulativePromptTokens,
			"cumulative_cache_read_tokens", obs.cumulativeCacheReadTokens,
			"cumulative_kv_hit_ratio", obs.cumulativeKVHitRatio,
			"consecutive_low_hit_turns", obs.degraded.consecutiveLowHitTurns,
			"deferred_tools_loaded", obs.deferredToolsLoaded,
			"deferred_tools_changed", obs.degraded.deferredToolsChanged,
		)
	}
}

// attachToModelResponse propagates structured KV prefix cache diagnostics and
// native engine timing metrics onto the turn's ModelResponse so downstream
// telemetry and UI surfaces can report hit ratios, speeds, and eviction
// warnings without scraping logs.
func (obs piTurnKVCacheObservation) attachToModelResponse(response *ModelResponse) {
	if response == nil {
		return
	}
	if obs.promptTokens > 0 {
		hitRatio := obs.kvHitRatio
		cumHitRatio := obs.cumulativeKVHitRatio
		response.KVHitRatio = &hitRatio
		response.CumulativeKVHitRatio = &cumHitRatio
		if obs.degraded != nil {
			response.KVDegradedReason = obs.degraded.reason
		}
	}
	if engine := strings.TrimSpace(obs.engine); engine != "" {
		response.Engine = engine
	}
	if obs.promptMs != nil {
		v := *obs.promptMs
		response.PromptMs = &v
	}
	if obs.decodeMs != nil {
		v := *obs.decodeMs
		response.DecodeMs = &v
	}
	if obs.tokensPerSecond != nil {
		v := *obs.tokensPerSecond
		response.TokensPerSecond = &v
	}
}
