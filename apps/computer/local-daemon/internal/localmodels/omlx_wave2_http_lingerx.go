package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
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

// OMLXSelectiveDownloadRequest is the control-socket payload for
// POST /v1/local-models/omlx/download.
type OMLXSelectiveDownloadRequest struct {
	ModelID       string   `json:"model_id"`
	SelectedFiles []string `json:"selected_files,omitempty"`
}

// OMLXSelectiveDownloadResult is the control-socket response payload for
// POST /v1/local-models/omlx/download.
type OMLXSelectiveDownloadResult struct {
	Supported     bool     `json:"supported"`
	Reason        string   `json:"reason,omitempty"`
	ModelID       string   `json:"model_id"`
	Accepted      bool     `json:"accepted"`
	SelectedFiles []string `json:"selected_files,omitempty"`
	WeightsDir    string   `json:"weights_dir,omitempty"`
}

// NewOMLXWave2HTTPHandler mounts the owner-only control-socket endpoints for
// oMLX Wave 2 (OM4 + OM5):
//
//	GET  /v1/local-models/omlx/hf-recommendations
//	GET  /v1/local-models/omlx/moe-offload-fit?model_id=<id>
//	POST /v1/local-models/omlx/hot-cache/clear
//	POST /v1/local-models/omlx/ssd-cache/clear
//	POST /v1/local-models/omlx/cache/probe
//	POST /v1/local-models/omlx/download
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
		case "/v1/local-models/omlx/download":
			if r.Method != http.MethodPost {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for oMLX selective model download.")
				return
			}
			handleOMLXSelectiveDownload(w, r, opts)
		default:
			writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown oMLX control endpoint.")
		}
	})
}

func resolveOMLXWave2HostBackend(opts OMLXWave2HTTPOptions) *OMLXBackend {
	if opts.StandaloneBackend != nil {
		return opts.StandaloneBackend
	}
	if opts.Library == nil {
		return nil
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

// resolveOMLXWave2ModelOwner resolves the unique oMLX backend that owns
// modelID for model-scoped Wave 2 calls (moe-offload-fit and model-scoped
// cache/probe). Non-oMLX models and ambiguous multi-owner IDs return an
// explicit degradation reason instead of falling through to the first backend.
func resolveOMLXWave2ModelOwner(opts OMLXWave2HTTPOptions, modelID string) (*OMLXBackend, string) {
	if opts.StandaloneBackend != nil {
		if opts.StandaloneBackend.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(opts.StandaloneBackend.BaseURL()) == "" {
			return nil, OMLXDegradeReasonNotRunning
		}
		return opts.StandaloneBackend, ""
	}
	if opts.Library == nil {
		return nil, OMLXDegradeReasonNotRunning
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil, OMLXDegradeReasonNotRunning
	}
	if opts.Library.IsAmbiguousModelID(id) {
		return nil, OMLXDegradeReasonAmbiguousModelOwner
	}

	omlxList := opts.Library.OMLXBackends()
	if producer := opts.Library.backendProducerForModel(id); producer != nil {
		omlx, ok := producer.(*OMLXBackend)
		if !ok || omlx == nil {
			return nil, OMLXDegradeReasonModelNotOMLX
		}
		if omlx.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(omlx.BaseURL()) == "" {
			return nil, OMLXDegradeReasonNotRunning
		}
		return omlx, ""
	}

	var (
		row        *wire.LocalModel
		rowMatches int
	)
	if snap := opts.Library.Snapshot(); snap != nil {
		for i := range snap.Models {
			if snap.Models[i].ID == id {
				rowMatches++
				if row == nil {
					copied := snap.Models[i]
					row = &copied
				}
			}
		}
	}
	if rowMatches > 1 {
		return nil, OMLXDegradeReasonAmbiguousModelOwner
	}
	if row != nil {
		var matched *OMLXBackend
		for _, b := range omlxList {
			if b != nil && b.HandlesModel(*row) {
				if matched != nil {
					return nil, OMLXDegradeReasonAmbiguousModelOwner
				}
				matched = b
			}
		}
		if matched != nil {
			if matched.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(matched.BaseURL()) == "" {
				return nil, OMLXDegradeReasonNotRunning
			}
			return matched, ""
		}
		if row.Endpoint != nil && strings.TrimSpace(row.Endpoint.BaseURL) != "" {
			want := normalizeEndpointURL(row.Endpoint.BaseURL)
			var byURL *OMLXBackend
			for _, b := range omlxList {
				if b != nil && normalizeEndpointURL(b.BaseURL()+"/v1") == want {
					if byURL != nil {
						return nil, OMLXDegradeReasonAmbiguousModelOwner
					}
					byURL = b
				}
			}
			if byURL != nil {
				if byURL.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(byURL.BaseURL()) == "" {
					return nil, OMLXDegradeReasonNotRunning
				}
				return byURL, ""
			}
		}
		if !isStrictOMLXEngine(row.Engine) {
			return nil, OMLXDegradeReasonModelNotOMLX
		}
		if len(omlxList) == 1 && omlxList[0] != nil {
			if omlxList[0].IsExplicitlyStoppedOrClosed() || strings.TrimSpace(omlxList[0].BaseURL()) == "" {
				return nil, OMLXDegradeReasonNotRunning
			}
			return omlxList[0], ""
		}
		if len(omlxList) > 1 {
			return nil, OMLXDegradeReasonAmbiguousModelOwner
		}
		return nil, OMLXDegradeReasonNotRunning
	}

	// Uncatalogued model ID (for example pre-download MoE sizing): only safe
	// when a single unambiguous oMLX backend is registered.
	if len(omlxList) == 0 {
		return nil, OMLXDegradeReasonNotRunning
	}
	if len(omlxList) > 1 {
		return nil, OMLXDegradeReasonAmbiguousModelOwner
	}
	only := omlxList[0]
	if only == nil || only.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(only.BaseURL()) == "" {
		return nil, OMLXDegradeReasonNotRunning
	}
	return only, ""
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
	backend := resolveOMLXWave2HostBackend(opts)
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
	if opts.Library != nil && res.Supported {
		res = ResolveOMLXRecommendationCatalogModelIDs(res, opts.Library.Snapshot())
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
	backend, unavailableReason := resolveOMLXWave2ModelOwner(opts, modelID)
	if backend == nil {
		if unavailableReason == "" {
			unavailableReason = OMLXDegradeReasonNotRunning
		}
		writeLocalModelsControlOK(w, OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    unavailableReason,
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
	backend := resolveOMLXWave2HostBackend(opts)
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
		switch {
		case errors.Is(err, ErrReadOnlyExternalEngine):
			writeLocalModelsControlError(
				w,
				http.StatusForbidden,
				OMLXDegradeReasonReadOnlyExternalEngine,
				"External read-only attached oMLX instances cannot have their prefix cache cleared by LingerX.",
			)
		case errors.Is(err, errOMLXGenerationChanged), errors.Is(err, errOMLXProcessExited), errors.Is(err, errOMLXDeliberateStop):
			writeLocalModelsControlError(
				w,
				http.StatusConflict,
				"omlx_generation_changed",
				"Local oMLX restarted or stopped while cache clear was in flight; retry against the active instance.",
			)
		case errors.Is(err, ErrOMLXRedirectBlocked):
			writeLocalModelsControlError(w, http.StatusBadGateway, "upstream_redirect_blocked", "Refused upstream redirect from oMLX endpoint.")
		default:
			writeLocalModelsControlError(w, http.StatusBadGateway, "cache_clear_failed", "Local oMLX cache clear request failed.")
		}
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

func decodeOMLXCacheProbeRequest(body io.Reader) (OMLXCacheProbeRequest, int, string, string) {
	if body == nil {
		return OMLXCacheProbeRequest{}, http.StatusBadRequest, "invalid_request", "Cache probe request body is required."
	}
	limited := &io.LimitedReader{R: body, N: maxOMLXCacheProbeHTTPBodyBytes + 1}
	dec := json.NewDecoder(limited)
	var req OMLXCacheProbeRequest
	if err := dec.Decode(&req); err != nil {
		if limited.N == 0 {
			return OMLXCacheProbeRequest{}, http.StatusRequestEntityTooLarge, "prompt_too_large", "Cache probe request exceeds maximum allowed size."
		}
		return OMLXCacheProbeRequest{}, http.StatusBadRequest, "invalid_json", "Cache probe request body must be a valid JSON object."
	}
	if limited.N == 0 {
		return OMLXCacheProbeRequest{}, http.StatusRequestEntityTooLarge, "prompt_too_large", "Cache probe request exceeds maximum allowed size."
	}
	// Reject trailing tokens or trailing whitespace past the raw envelope cap.
	// Check limited.N == 0 even when Decode returns io.EOF, because trailing
	// whitespace exhausting LimitedReader terminates in EOF without a token.
	var trailing any
	trailingErr := dec.Decode(&trailing)
	if limited.N == 0 {
		return OMLXCacheProbeRequest{}, http.StatusRequestEntityTooLarge, "prompt_too_large", "Cache probe request exceeds maximum allowed size."
	}
	if trailingErr != io.EOF {
		return OMLXCacheProbeRequest{}, http.StatusBadRequest, "invalid_json", "Cache probe request body must contain a single JSON object."
	}
	if len(req.Prompt) > MaxOMLXCacheProbePromptBytes {
		return OMLXCacheProbeRequest{}, http.StatusRequestEntityTooLarge, "prompt_too_large", "Cache probe prompt exceeds maximum allowed size."
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return OMLXCacheProbeRequest{}, http.StatusBadRequest, "invalid_request", "Cache probe prompt must not be empty."
	}
	return req, 0, "", ""
}

func handleOMLXCacheProbe(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	req, errStatus, errCode, errMsg := decodeOMLXCacheProbeRequest(r.Body)
	if errStatus != 0 {
		writeLocalModelsControlError(w, errStatus, errCode, errMsg)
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
	var (
		backend           *OMLXBackend
		unavailableReason string
	)
	if modelID != "" {
		backend, unavailableReason = resolveOMLXWave2ModelOwner(opts, modelID)
	} else {
		backend = resolveOMLXWave2HostBackend(opts)
		if backend == nil || backend.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(backend.BaseURL()) == "" {
			backend = nil
			unavailableReason = OMLXDegradeReasonNotRunning
		}
	}
	if backend == nil {
		if unavailableReason == "" {
			unavailableReason = OMLXDegradeReasonNotRunning
		}
		writeLocalModelsControlOK(w, OMLXCacheProbeResult{
			Supported: false,
			Reason:    unavailableReason,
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

func handleOMLXSelectiveDownload(w http.ResponseWriter, r *http.Request, opts OMLXWave2HTTPOptions) {
	if r.Body == nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Download request body is required.")
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxOMLXDownloadHTTPBodyBytes+1))
	if err != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Could not read download request body.")
		return
	}
	if len(raw) > maxOMLXDownloadHTTPBodyBytes {
		writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Download request body is too large.")
		return
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	var req OMLXSelectiveDownloadRequest
	if err := dec.Decode(&req); err != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_json", "Download request body must be a valid JSON object.")
		return
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_json", "Download request body must contain a single JSON object.")
		return
	}
	modelID := strings.TrimSpace(req.ModelID)
	if !ValidModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid local model identifier.")
		return
	}
	validFiles, filesErr := NormalizeOMLXActionSelectedFiles(req.SelectedFiles)
	if filesErr != nil {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_selected_files", "selected_files contains an invalid or disallowed relative filename.")
		return
	}
	if !isAppleSiliconPlatform(opts.HostPlatform, opts.HostArch) {
		writeLocalModelsControlOK(w, OMLXSelectiveDownloadResult{
			Supported: false,
			Reason:    OMLXDegradeReasonUnsupportedPlatform,
			ModelID:   modelID,
			Accepted:  false,
		})
		return
	}
	if airgap.Enabled() {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "download", modelID)
		writeLocalModelsControlError(w, http.StatusForbidden, "airgap_blocked", "Air-Gapped Mode is active: downloading local models from the internet is blocked.")
		return
	}
	if opts.Library == nil {
		writeLocalModelsControlError(w, http.StatusServiceUnavailable, "library_unavailable", "Local model library is unavailable on this computer.")
		return
	}
	catalogRow, errCode, errMsg := resolveOMLXDownloadCatalogRow(r.Context(), opts.Library, modelID)
	if errCode != "" {
		writeLocalModelsControlError(w, http.StatusBadRequest, errCode, errMsg)
		return
	}
	modelsDir := opts.Library.ModelsDir()
	destDir := modelsDir
	if modelsDir != "" && len(validFiles) > 0 {
		resolvedDir, targetErr := ValidateSelectedDownloadTargetsForModel(modelsDir, modelID, catalogRow, validFiles)
		if targetErr != nil {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_selected_files", "selected_files resolves outside the owning model weights directory or through a symlink.")
			return
		}
		destDir = resolvedDir
	} else if modelsDir != "" {
		if resolvedDir, _, resolveErr := ResolveSelectiveDownloadModelDir(modelsDir, modelID, catalogRow); resolveErr == nil {
			destDir = resolvedDir
		}
	}
	deadline := time.Now().Add(45 * time.Second)
	if d, ok := r.Context().Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := opts.Library.Act(r.Context(), Action{
		Name:          ActionDownload,
		Model:         modelID,
		SelectedFiles: validFiles,
	}, deadline)
	if !answered {
		writeLocalModelsControlError(w, http.StatusGatewayTimeout, "download_start_timeout", "Timed out waiting for local model download to start.")
		return
	}
	if refusal != nil {
		status := http.StatusBadGateway
		code := strings.ToLower(strings.TrimSpace(refusal.Code))
		switch refusal.Code {
		case "INVALID_SELECTED_FILES":
			status = http.StatusBadRequest
		case "MODEL_UNKNOWN":
			status = http.StatusNotFound
		case CodeToolNotInstalled:
			status = http.StatusServiceUnavailable
		case CodeModelBusy:
			status = http.StatusConflict
		}
		if code == "" {
			code = "download_refused"
		}
		msg := strings.TrimSpace(refusal.Detail)
		if msg == "" {
			msg = "Local model download was refused."
		}
		writeLocalModelsControlError(w, status, code, msg)
		return
	}
	writeLocalModelsControlOK(w, OMLXSelectiveDownloadResult{
		Supported:     true,
		ModelID:       modelID,
		Accepted:      true,
		SelectedFiles: validFiles,
		WeightsDir:    destDir,
	})
}

// resolveOMLXDownloadCatalogRow verifies pre-dispatch that modelID uniquely
// matches an oMLX-eligible entry in the live local model catalog before Act.
func resolveOMLXDownloadCatalogRow(ctx context.Context, lib *Library, modelID string) (*wire.LocalModel, string, string) {
	if lib == nil {
		return nil, "invalid_model_id", "Local model catalog is unavailable."
	}
	if lib.IsAmbiguousModelID(modelID) {
		return nil, "ambiguous_model_id", "Model identifier is served by multiple local model entries."
	}
	snap := lib.Snapshot()
	if snap == nil {
		lib.Refresh(ctx)
		snap = lib.Snapshot()
	}
	if snap == nil {
		return nil, "invalid_model_id", "Model identifier is not present in the local model catalog."
	}
	var (
		matched *wire.LocalModel
		count   int
	)
	for i := range snap.Models {
		if snap.Models[i].ID == modelID {
			count++
			if matched == nil {
				copied := snap.Models[i]
				matched = &copied
			}
		}
	}
	if count > 1 {
		return nil, "ambiguous_model_id", "Model identifier is ambiguous across multiple local catalog entries."
	}
	if count == 0 || matched == nil {
		return nil, "invalid_model_id", "Model identifier is not present in the local model catalog."
	}
	if producer := lib.backendProducerForModel(modelID); producer != nil {
		if _, isOMLX := producer.(*OMLXBackend); !isOMLX {
			return nil, "model_not_omlx", "Model identifier is owned by a non-oMLX engine."
		}
		return matched, "", ""
	}
	if !isStrictOMLXEngine(matched.Engine) {
		return nil, "model_not_omlx", "Model identifier is not an oMLX-owned catalog entry."
	}
	return matched, "", ""
}
