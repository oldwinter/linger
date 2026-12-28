package localmodels

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
)

// OMLXWave2HTTPOptions configures the owner-only control-socket HTTP handler
// for oMLX Wave 2 (OM4 + OM5) endpoints.
type OMLXWave2HTTPOptions struct {
	Library *Library
	// StandaloneBackend allows standalone unit tests without a Library to
	// target a specific managed or external attached OMLXBackend directly.
	StandaloneBackend *OMLXBackend
	// HostPlatform and HostArch optionally override runtime.GOOS / runtime.GOARCH
	// in cross-platform tests to verify non-darwin/arm64 degradation deterministically.
	HostPlatform string
	HostArch     string
}

// NewOMLXWave2HTTPHandler mounts the owner-only control-socket endpoints for
// oMLX Wave 2 (OM4 + OM5):
//
//	GET  /v1/local-models/omlx/hf-recommendations
//	GET  /v1/local-models/omlx/moe-offload-fit?model_id=<id>
//	POST /v1/local-models/omlx/hot-cache/clear
//	POST /v1/local-models/omlx/ssd-cache/clear
//	POST /v1/local-models/omlx/cache/probe
func NewOMLXWave2HTTPHandler(opts OMLXWave2HTTPOptions) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/local-models/omlx/hf-recommendations":
			if r.Method != http.MethodGet {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET is allowed for oMLX recommendations.")
				return
			}
			handleOMLXHFRecommendations(w, r, opts)
		case "/v1/local-models/omlx/moe-offload-fit":
			if r.Method != http.MethodGet {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET is allowed for oMLX MoE offload fit.")
				return
			}
			handleOMLXMoEOffloadFit(w, r, opts)
		case "/v1/local-models/omlx/hot-cache/clear":
			if r.Method != http.MethodPost {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for hot-cache clear.")
				return
			}
			handleOMLXCacheClear(w, r, opts, OMLXCacheScopeHot)
		case "/v1/local-models/omlx/ssd-cache/clear":
			if r.Method != http.MethodPost {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for ssd-cache clear.")
				return
			}
			handleOMLXCacheClear(w, r, opts, OMLXCacheScopeSSD)
		case "/v1/local-models/omlx/cache/probe":
			if r.Method != http.MethodPost {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for cache probe.")
				return
			}
			handleOMLXCacheProbe(w, r, opts)
		default:
			writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown oMLX control endpoint.")
		}
	})
}

func resolveOMLXWave2Backend(opts OMLXWave2HTTPOptions, modelID string) *OMLXBackend {
	if opts.StandaloneBackend != nil {
		return opts.StandaloneBackend
	}
	if opts.Library == nil {
		return nil
	}
	if trimmed := strings.TrimSpace(modelID); trimmed != "" {
		if b := opts.Library.omlxBackendForModel(trimmed, nil); b != nil {
			return b
		}
	}
	if b := opts.Library.OMLXBackend(); b != nil {
		return b
	}
	for _, cand := range opts.Library.OMLXBackends() {
		if cand != nil {
			return cand
		}
	}
	return nil
}

func handleOMLXHFRecommendations(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeLocalModelsControlOK(w, OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonUnsupportedPlatform,
			Recommendations: []OMLXHFRecommendationItem{},
		})
		return
	}
	backend := resolveOMLXWave2Backend(opts, "")
	if backend == nil || backend.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(backend.BaseURL()) == "" {
		writeLocalModelsControlOK(w, OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonNotRunning,
			Recommendations: []OMLXHFRecommendationItem{},
		})
		return
	}
	res, err := backend.FetchHFRecommendations(r.Context())
	if err != nil {
		if errors.Is(err, ErrOMLXRedirectBlocked) {
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
			return
		}
		writeLocalModelsControlOK(w, OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonNotRunning,
			Recommendations: []OMLXHFRecommendationItem{},
		})
		return
	}
	writeLocalModelsControlOK(w, res)
}

func handleOMLXMoEOffloadFit(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	modelID := r.URL.Query().Get("model_id")
	if !ValidOMLXServedModelPathSegment(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier.")
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeLocalModelsControlOK(w, OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			ModelID:   modelID,
		})
		return
	}
	backend := resolveOMLXWave2Backend(opts, modelID)
	if backend == nil || backend.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(backend.BaseURL()) == "" {
		writeLocalModelsControlOK(w, OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   modelID,
		})
		return
	}
	res, err := backend.FetchMoEOffloadFit(r.Context(), modelID)
	if err != nil {
		if errors.Is(err, ErrInvalidOMLXModelPathSegment) {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier.")
			return
		}
		if errors.Is(err, ErrOMLXRedirectBlocked) {
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
			return
		}
		writeLocalModelsControlOK(w, OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   modelID,
		})
		return
	}
	writeLocalModelsControlOK(w, res)
}

func handleOMLXCacheClear(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions, scope string) {
	if r.Body != nil {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4096+1))
		if err != nil {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Could not read cache clear request body.")
			return
		}
		if len(raw) > 4096 {
			writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Cache clear request body is too large.")
			return
		}
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeLocalModelsControlOK(w, OMLXCacheClearResult{
			Supported: false,
			Cleared:   false,
			Scope:     scope,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
		})
		return
	}
	backend := resolveOMLXWave2Backend(opts, "")
	if backend == nil || strings.TrimSpace(backend.BaseURL()) == "" {
		writeLocalModelsControlOK(w, OMLXCacheClearResult{
			Supported: false,
			Cleared:   false,
			Scope:     scope,
			Reason:    OMLXDegradeReasonNotRunning,
		})
		return
	}
	if !backend.CanAdminWrite() {
		writeLocalModelsControlError(
			w,
			http.StatusForbidden,
			OMLXDegradeReasonReadOnlyExternalEngine,
			"External read-only attached oMLX instances cannot have their prefix cache cleared by LingerX.",
		)
		return
	}
	if backend.IsExplicitlyStoppedOrClosed() {
		writeLocalModelsControlOK(w, OMLXCacheClearResult{
			Supported: false,
			Cleared:   false,
			Scope:     scope,
			Reason:    OMLXDegradeReasonNotRunning,
		})
		return
	}
	var (
		res OMLXCacheClearResult
		err error
	)
	if scope == OMLXCacheScopeHot {
		res, err = backend.ClearHotCache(r.Context())
	} else {
		res, err = backend.ClearSSDCache(r.Context())
	}
	if err != nil {
		if errors.Is(err, ErrReadOnlyExternalEngine) {
			writeLocalModelsControlError(
				w,
				http.StatusForbidden,
				OMLXDegradeReasonReadOnlyExternalEngine,
				"External read-only attached oMLX instances cannot have their prefix cache cleared by LingerX.",
			)
			return
		}
		if errors.Is(err, ErrOMLXRedirectBlocked) {
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
			return
		}
		writeLocalModelsControlError(w, http.StatusBadGateway, "cache_clear_failed", "Local oMLX cache clear request failed.")
		return
	}
	slog.Info("local_models.omlx_cache_cleared",
		"scope", scope,
		"supported", res.Supported,
		"cleared", res.Cleared,
		"freed_bytes", res.FreedBytes,
		"cleared_entries", res.ClearedEntries,
	)
	writeLocalModelsControlOK(w, res)
}

func handleOMLXCacheProbe(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	if r.Body == nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Cache probe request body is required.")
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxOMLXCacheProbeHTTPBodyBytes+1))
	if err != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Could not read cache probe request body.")
		return
	}
	if len(raw) > maxOMLXCacheProbeHTTPBodyBytes {
		writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "prompt_too_large", "Cache probe request exceeds maximum allowed size.")
		return
	}
	var req OMLXCacheProbeRequest
	if json.Unmarshal(raw, &req) != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_json", "Cache probe request body must be a valid JSON object.")
		return
	}
	if len(req.Prompt) > MaxOMLXCacheProbePromptBytes {
		writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "prompt_too_large", "Cache probe prompt exceeds maximum allowed size.")
		return
	}
	if strings.TrimSpace(req.Prompt) == "" {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Cache probe prompt must not be empty.")
		return
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID != "" && !ValidOMLXServedModelPathSegment(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier.")
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeLocalModelsControlOK(w, OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			ModelID:   modelID,
		})
		return
	}
	backend := resolveOMLXWave2Backend(opts, modelID)
	if backend == nil || backend.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(backend.BaseURL()) == "" {
		writeLocalModelsControlOK(w, OMLXCacheProbeResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   modelID,
		})
		return
	}
	res, err := backend.ProbeCache(r.Context(), OMLXCacheProbeRequest{
		Prompt:  req.Prompt,
		ModelID: modelID,
	})
	if err != nil {
		switch {
		case errors.Is(err, ErrOMLXCacheProbePromptTooLarge):
			writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "prompt_too_large", "Cache probe prompt exceeds maximum allowed size.")
		case errors.Is(err, ErrInvalidOMLXCacheProbeRequest):
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Cache probe prompt must not be empty.")
		case errors.Is(err, ErrInvalidOMLXModelPathSegment):
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid oMLX model identifier.")
		case errors.Is(err, ErrOMLXRedirectBlocked):
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
		default:
			writeLocalModelsControlOK(w, OMLXCacheProbeResult{
				Supported: false,
				Reason:    OMLXDegradeReasonNotRunning,
				ModelID:   modelID,
			})
		}
		return
	}
	// Privacy hard invariant: log only non-sensitive metadata (never prompt text).
	slog.Info("local_models.omlx_cache_probed",
		"supported", res.Supported,
		"prompt_bytes", len(req.Prompt),
		"total_tokens", res.TotalTokens,
		"total_blocks", res.TotalBlocks,
	)
	writeLocalModelsControlOK(w, res)
}
