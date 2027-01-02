package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// libraryModelIDPattern matches localmodels.ValidModelID so control-plane
// download/cancel/remove commands never pass flags (e.g. --help) or path
// traversal segments into the Python localmodels CLI.
var libraryModelIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$`)

func isValidLibraryModelID(id string) bool {
	return libraryModelIDPattern.MatchString(id)
}

type ocrLifecycleController interface {
	LoadModel(ctx context.Context, modelID string) error
	UnloadModel(ctx context.Context, modelID string) error
}

func (s *Service) listCatalogModels(ctx context.Context) []ModelInfo {
	if s.catalog == nil {
		return nil
	}
	return s.catalog.ListModels(ctx)
}

// listAllModels merges installed LLM/Embedding models from ModelCatalog with
// installed ASR models from SpeechProvider, TTS models from TTSProvider, local
// image generation models from ImageProvider, and local OCR models from
// OCRProvider.
func (s *Service) listAllModels(ctx context.Context) []ModelInfo {
	models, _ := s.listModelsForID(ctx, "")
	return models
}

// A canonical match already wins over any alias. OCR is appended last and
// deduplicated by ID, so probing its loopback endpoint cannot change that match.
// Full listings and alias lookups still need all providers.
func (s *Service) listModelsForID(ctx context.Context, requestedID string) ([]ModelInfo, error) {
	return s.listModelsForIDWithOptions(ctx, requestedID, true)
}

func (s *Service) listModelsForResolution(ctx context.Context, requestedID string) ([]ModelInfo, error) {
	return s.listModelsForIDWithOptions(ctx, requestedID, false)
}

func (s *Service) listModelsForIDWithOptions(ctx context.Context, requestedID string, includeImageStatus bool) ([]ModelInfo, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	trimmedID := strings.TrimSpace(requestedID)
	var out []ModelInfo
	seen := make(map[string]struct{})
	appendUnique := func(items []ModelInfo) {
		for _, m := range items {
			id := strings.TrimSpace(m.ID)
			if id == "" {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			out = append(out, m)
		}
	}
	if s.catalog != nil {
		// Preserve duplicate-ID rows emitted by the primary catalog so
		// FindCanonicalModel / ResolveUniqueModel still fail closed on
		// catalog ambiguity in unit tests and production.
		primary := s.catalog.ListModels(ctx)
		out = append(out, primary...)
		for _, m := range primary {
			if id := strings.TrimSpace(m.ID); id != "" {
				seen[id] = struct{}{}
			}
		}
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if s.speech != nil {
		appendUnique(s.speech.ListSpeechModels(ctx))
	}
	if s.tts != nil {
		appendUnique(s.tts.ListTTSModels(ctx))
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if _, known := seen[trimmedID]; s.images != nil && !known {
		if resolver, ok := s.images.(ImageModelResolver); ok {
			appendUnique(resolver.ResolveImageModels(ctx, trimmedID, includeImageStatus))
		} else {
			appendUnique(s.images.ListImageModels(ctx))
		}
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var ocrErr error
	if _, known := seen[trimmedID]; s.ocr != nil && !known {
		var ocrModels []ModelInfo
		ocrModels, ocrErr = s.ocr.ListOCRModels(ctx)
		if ocrErr == nil {
			s.recordKnownOCRModels(ocrModels)
			appendUnique(ocrModels)
		}
	}
	return out, ocrErr
}

func (s *Service) recordKnownOCRModels(models []ModelInfo) {
	next := make(map[string]struct{}, len(models))
	for _, m := range models {
		if !isValidCatalogModel(m) {
			continue
		}
		for _, candidate := range []string{m.ID, m.PiModel, m.ServedModel} {
			if norm := strings.ToLower(strings.TrimSpace(candidate)); norm != "" {
				next[norm] = struct{}{}
			}
		}
	}
	s.ocrModelMu.Lock()
	s.knownOCRModels = next
	s.ocrSnapshotObserved = true
	s.ocrModelMu.Unlock()
}

func (s *Service) isRecognizedOCRModelID(modelID string) bool {
	norm := strings.ToLower(strings.TrimSpace(modelID))
	if norm == "" {
		return false
	}
	s.ocrModelMu.RLock()
	observed := s.ocrSnapshotObserved
	_, ok := s.knownOCRModels[norm]
	s.ocrModelMu.RUnlock()
	if observed {
		return ok
	}
	return norm == defaultOCRModelID
}

// Models returns valid installed models (canonical ID <= 160 bytes) with
// exposure status, capabilities, and live request counts.
func (s *Service) Models(ctx context.Context) []ModelEntry {
	cfg := s.Config()
	all := s.listAllModels(ctx)
	entries := make([]ModelEntry, 0, len(all))
	for _, m := range all {
		if !isValidCatalogModel(m) {
			continue
		}
		entries = append(entries, ModelEntry{
			ID:                 m.ID,
			Name:               m.Name,
			Kind:               m.EffectiveKind(),
			Capabilities:       m.EffectiveCapabilities(),
			PiModel:            m.PiModel,
			State:              m.State,
			Engine:             m.Engine,
			ContextTokens:      m.ContextTokens,
			SizeBytes:          m.SizeBytes,
			VRAMBytes:          m.VRAMBytes,
			Vision:             m.Vision,
			Reasoning:          m.Reasoning,
			Efforts:            m.Efforts,
			Voices:             m.Voices,
			DefaultVoice:       m.DefaultVoice,
			MaxConcurrency:     m.EffectiveMaxConcurrency(),
			Exposed:            cfg.IsModelExposed(m.ID),
			ActiveRequests:     s.limiter.ActiveFor(m.ID),
			ImageSecurityFloor: m.ImageSecurityFloor,
			ImageModelFeatures: m.ImageModelFeatures,
		})
	}
	return entries
}

// Catalog returns the full local model catalog (installed, downloading, and
// downloadable models) with current gateway exposure flags for zero-DB
// standalone Gateway Console management.
func (s *Service) Catalog(ctx context.Context, refresh bool) CatalogSnapshot {
	cfg := s.Config()
	airgapBlocked := s.isAirgapActive()
	if s.libraryManager != nil {
		snap := s.libraryManager.CatalogSnapshot(ctx, refresh)
		snap.AirgapBlocked = airgapBlocked
		for i := range snap.Models {
			snap.Models[i].Exposed = cfg.IsModelExposed(snap.Models[i].ID)
		}
		if snap.Models == nil {
			snap.Models = []CatalogModelEntry{}
		}
		return snap
	}
	installed := s.listAllModels(ctx)
	entries := make([]CatalogModelEntry, 0, len(installed))
	for _, m := range installed {
		if !isValidCatalogModel(m) {
			continue
		}
		entries = append(entries, CatalogModelEntry{
			ID:                 m.ID,
			Name:               m.Name,
			Kind:               m.EffectiveKind(),
			Capabilities:       m.EffectiveCapabilities(),
			State:              m.State,
			Installed:          m.Installed,
			Engine:             m.Engine,
			ContextTokens:      m.ContextTokens,
			DownloadBytes:      m.SizeBytes,
			VRAMBytes:          m.VRAMBytes,
			Downloadable:       false,
			Vision:             m.Vision,
			Reasoning:          m.Reasoning,
			Exposed:            cfg.IsModelExposed(m.ID),
			ImageSecurityFloor: m.ImageSecurityFloor,
			ImageModelFeatures: m.ImageModelFeatures,
		})
	}
	return CatalogSnapshot{
		Available:     true,
		AirgapBlocked: airgapBlocked,
		Models:        entries,
	}
}

// DownloadModel initiates a local model download over control.sock with zero
// TeamHub dependency, honoring Air-Gapped Mode and networkactivity accounting.
func (s *Service) DownloadModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if !isValidLibraryModelID(id) {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	if s.isAirgapActive() {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "download", id)
		return &GatewayError{
			Code:    "AIRGAP_BLOCKED",
			Message: "Air-Gapped Mode is active: downloading local models from the internet is blocked.",
			Status:  403,
		}
	}
	if s.libraryManager == nil {
		return &GatewayError{Code: "LIBRARY_UNAVAILABLE", Message: "Local model download manager is unavailable.", Status: 503}
	}
	return s.libraryManager.DownloadModel(ctx, id)
}

// CancelModelDownload cancels an in-progress local model download over control.sock.
func (s *Service) CancelModelDownload(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if !isValidLibraryModelID(id) {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	if s.libraryManager == nil {
		return &GatewayError{Code: "LIBRARY_UNAVAILABLE", Message: "Local model download manager is unavailable.", Status: 503}
	}
	return s.libraryManager.CancelModelDownload(ctx, id)
}

// RemoveModel deletes an installed local model from disk over control.sock.
func (s *Service) RemoveModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if !isValidLibraryModelID(id) {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	if s.limiter != nil && s.limiter.ActiveFor(id) > 0 {
		return &GatewayError{
			Code:    "MODEL_BUSY",
			Message: "Model has active inference requests and cannot be removed right now.",
			Status:  http.StatusConflict,
		}
	}
	if s.libraryManager == nil {
		return &GatewayError{Code: "LIBRARY_UNAVAILABLE", Message: "Local model download manager is unavailable.", Status: 503}
	}
	return s.libraryManager.RemoveModel(ctx, id)
}

// LoadModel loads an installed LLM, embedding, ASR, TTS, or OCR model directly
// via the Daemon without requiring TeamHub (used by the standalone Gateway Console).
func (s *Service) LoadModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if id == "" || len(id) > maxModelIDBytes {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	models, probeErr := s.listModelsForResolution(ctx, id)
	model, found, ambiguous := ResolveUniqueModel(models, id)
	if ambiguous {
		return &GatewayError{Code: "AMBIGUOUS_MODEL", Message: "Model ID matches multiple installed models.", Status: 400}
	}
	if !found && probeErr != nil {
		if errors.Is(probeErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
			return context.Canceled
		}
		if s.isRecognizedOCRModelID(id) {
			return normalizeOCRProbeError(ctx, probeErr)
		}
	}
	if !found && s.ocr == nil && s.isRecognizedOCRModelID(id) {
		return &GatewayError{Code: "ocr_unavailable", Message: "Local OCR runtime is unavailable on this computer.", Status: http.StatusServiceUnavailable}
	}
	if !found || !model.Installed {
		return &GatewayError{Code: "MODEL_NOT_FOUND", Message: fmt.Sprintf("Model %q is not installed.", id), Status: 404}
	}
	switch model.EffectiveKind() {
	case ModelKindAudioTranscription:
		if s.speech == nil {
			return &GatewayError{Code: "SPEECH_UNAVAILABLE", Message: "Local speech engine is unavailable.", Status: 503}
		}
		return s.speech.LoadModel(ctx, model.ID)
	case ModelKindAudioSpeech:
		if s.tts == nil {
			return &GatewayError{Code: "TTS_UNAVAILABLE", Message: "Local TTS engine is unavailable.", Status: 503}
		}
		return s.tts.LoadModel(ctx, model.ID)
	case ModelKindImageGeneration:
		return &GatewayError{
			Code:    "LOAD_UNSUPPORTED",
			Message: "Manual load is not supported for local image generation models; they run on demand.",
			Status:  http.StatusNotImplemented,
		}
	case ModelKindOCR:
		if s.ocr == nil {
			return &GatewayError{Code: "OCR_UNAVAILABLE", Message: "Local OCR engine is unavailable.", Status: 503}
		}
		if lc, ok := s.ocr.(ocrLifecycleController); ok {
			return lc.LoadModel(ctx, model.ID)
		}
		return &GatewayError{
			Code:    "LOAD_UNSUPPORTED",
			Message: "Manual load is not supported for local OCR models; they load lazily on demand.",
			Status:  http.StatusNotImplemented,
		}
	default:
		if s.lifecycle != nil {
			return s.lifecycle.LoadModel(ctx, model.ID)
		}
		if s.catalog != nil {
			return s.catalog.EnsureLoaded(ctx, model.ID)
		}
		return &GatewayError{Code: "LOCAL_MODELS_UNAVAILABLE", Message: "Local model library is unavailable.", Status: 503}
	}
}

// UnloadModel unloads a loaded LLM, embedding, ASR, TTS, or OCR model directly
// via the Daemon without requiring TeamHub (used by the standalone Gateway Console).
func (s *Service) UnloadModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if id == "" || len(id) > maxModelIDBytes {
		return &GatewayError{Code: "INVALID_MODEL_ID", Message: "Invalid model ID.", Status: 400}
	}
	models, probeErr := s.listModelsForResolution(ctx, id)
	model, found, ambiguous := ResolveUniqueModel(models, id)
	if ambiguous {
		return &GatewayError{Code: "AMBIGUOUS_MODEL", Message: "Model ID matches multiple installed models.", Status: 400}
	}
	if !found && probeErr != nil {
		if errors.Is(probeErr, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
			return context.Canceled
		}
		if s.isRecognizedOCRModelID(id) {
			return normalizeOCRProbeError(ctx, probeErr)
		}
	}
	if !found && s.ocr == nil && s.isRecognizedOCRModelID(id) {
		return &GatewayError{Code: "ocr_unavailable", Message: "Local OCR runtime is unavailable on this computer.", Status: http.StatusServiceUnavailable}
	}
	if !found || !model.Installed {
		return &GatewayError{Code: "MODEL_NOT_FOUND", Message: fmt.Sprintf("Model %q is not installed.", id), Status: 404}
	}
	switch model.EffectiveKind() {
	case ModelKindAudioTranscription:
		if s.speech == nil {
			return &GatewayError{Code: "SPEECH_UNAVAILABLE", Message: "Local speech engine is unavailable.", Status: 503}
		}
		return s.speech.UnloadModel(ctx, model.ID)
	case ModelKindAudioSpeech:
		if s.tts == nil {
			return &GatewayError{Code: "TTS_UNAVAILABLE", Message: "Local TTS engine is unavailable.", Status: 503}
		}
		return s.tts.UnloadModel(ctx, model.ID)
	case ModelKindImageGeneration:
		return &GatewayError{
			Code:    "UNLOAD_UNSUPPORTED",
			Message: "Manual unload is not supported for local image generation models; memory is reclaimed after each generation.",
			Status:  http.StatusNotImplemented,
		}
	case ModelKindOCR:
		if s.ocr == nil {
			return &GatewayError{Code: "OCR_UNAVAILABLE", Message: "Local OCR engine is unavailable.", Status: 503}
		}
		if lc, ok := s.ocr.(ocrLifecycleController); ok {
			return lc.UnloadModel(ctx, model.ID)
		}
		return &GatewayError{
			Code:    "UNLOAD_UNSUPPORTED",
			Message: "Manual unload is not supported for local OCR models; idle memory is reclaimed automatically.",
			Status:  http.StatusNotImplemented,
		}
	default:
		if s.lifecycle != nil {
			return s.lifecycle.UnloadModel(ctx, model.ID)
		}
		return &GatewayError{Code: "UNLOAD_UNSUPPORTED", Message: "Local model unload controller is unavailable.", Status: 503}
	}
}
