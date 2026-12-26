package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

type piSpecLookup interface {
	PiSpecForModel(piModel string) (localmodels.DirectPiModelSpec, bool)
}

type localModelsCatalogAdapter struct {
	library        *localmodels.Library
	omlxBackend    func() *localmodels.OMLXBackend
	localModelsDir string
}

func (a *localModelsCatalogAdapter) ListModels(_ context.Context) []unifiedgateway.ModelInfo {
	if a == nil {
		return nil
	}
	var out []unifiedgateway.ModelInfo
	seenIDs := make(map[string]struct{})
	seenServed := make(map[string]struct{})
	if a.library != nil {
		if snap := a.library.Snapshot(); snap != nil && snap.Available {
			for _, m := range snap.Models {
				info := buildGatewayModelInfo(m, a.library)
				out = append(out, info)
				seenIDs[info.ID] = struct{}{}
				if served := strings.TrimSpace(info.ServedModel); served != "" {
					seenServed[served] = struct{}{}
				}
			}
		}
	}
	for _, emb := range a.embeddingModels() {
		if _, exists := seenIDs[emb.ID]; exists {
			continue
		}
		if served := strings.TrimSpace(emb.ServedModel); served != "" {
			if _, exists := seenServed[served]; exists {
				continue
			}
			seenServed[served] = struct{}{}
		}
		seenIDs[emb.ID] = struct{}{}
		out = append(out, emb)
	}
	return out
}

func (a *localModelsCatalogAdapter) embeddingModels() []unifiedgateway.ModelInfo {
	var out []unifiedgateway.ModelInfo
	seenIDs := make(map[string]struct{})
	seenServed := make(map[string]struct{})
	if a.omlxBackend != nil {
		if b := a.omlxBackend(); b != nil {
			for _, em := range b.EmbeddingModels() {
				served := strings.TrimSpace(em.ServedModel)
				id := strings.TrimSpace(em.ID)
				if id == "" {
					id = localmodels.NormalizeOMLXModelID(served)
				}
				if id == "" {
					id = served
				}
				if id == "" {
					continue
				}
				if _, dup := seenIDs[id]; dup {
					continue
				}
				if served != "" {
					if _, dup := seenServed[served]; dup {
						continue
					}
					seenServed[served] = struct{}{}
				}
				seenIDs[id] = struct{}{}
				state := strings.TrimSpace(em.State)
				if state == "" {
					state = "loaded"
				}
				out = append(out, unifiedgateway.ModelInfo{
					ID:             id,
					Name:           served,
					Kind:           unifiedgateway.ModelKindEmbedding,
					Capabilities:   []string{unifiedgateway.CapabilityEmbedding},
					PiModel:        "omlx-embed:" + id,
					State:          state,
					Engine:         "omlx",
					BaseURL:        strings.TrimSpace(em.BaseURL),
					ServedModel:    served,
					APIKey:         strings.TrimSpace(em.APIKey),
					SizeBytes:      em.SizeBytes,
					VRAMBytes:      em.VRAMBytes,
					MaxConcurrency: localmodels.OMLXDefaultMaxConcurrentRequests,
					Installed:      state == "loaded" || state == "idle" || state == "loading",
				})
			}
			// Only fall back to the runtime descriptor when the live embedding
			// catalog returned no entries, preventing canonical vs raw-name
			// duplicates.
			if len(out) == 0 {
				if desc, ok := b.RuntimeDescriptor(); ok && strings.TrimSpace(desc.EmbeddingModel) != "" {
					a.appendDescriptorEmbedding(&out, seenIDs, seenServed, desc)
				}
			}
		}
	}
	if len(out) == 0 && strings.TrimSpace(a.localModelsDir) != "" {
		if desc, ok := readOMLXRuntimeDescriptorFile(filepath.Join(a.localModelsDir, "omlx-runtime.json")); ok {
			a.appendDescriptorEmbedding(&out, seenIDs, seenServed, desc)
		}
	}
	return out
}

func (a *localModelsCatalogAdapter) appendDescriptorEmbedding(
	out *[]unifiedgateway.ModelInfo,
	seenIDs map[string]struct{},
	seenServed map[string]struct{},
	desc localmodels.OMLXRuntimeDescriptor,
) {
	served := strings.TrimSpace(desc.EmbeddingModel)
	baseURL := strings.TrimSpace(desc.BaseURL)
	if served == "" || baseURL == "" {
		return
	}
	id := localmodels.NormalizeOMLXModelID(served)
	if id == "" {
		id = served
	}
	if _, dup := seenIDs[id]; dup {
		return
	}
	if _, dup := seenServed[served]; dup {
		return
	}
	seenIDs[id] = struct{}{}
	seenServed[served] = struct{}{}
	apiKey := strings.TrimSpace(desc.APIKey)
	if apiKey == "" && strings.TrimSpace(desc.APIKeyFile) != "" {
		apiKey = readRegularSecretFile(desc.APIKeyFile)
	}
	*out = append(*out, unifiedgateway.ModelInfo{
		ID:             id,
		Name:           served,
		Kind:           unifiedgateway.ModelKindEmbedding,
		Capabilities:   []string{unifiedgateway.CapabilityEmbedding},
		PiModel:        "omlx-embed:" + id,
		State:          "loaded",
		Engine:         "omlx",
		BaseURL:        baseURL,
		ServedModel:    served,
		APIKey:         apiKey,
		MaxConcurrency: localmodels.OMLXDefaultMaxConcurrentRequests,
		Installed:      true,
	})
}

func readOMLXRuntimeDescriptorFile(path string) (localmodels.OMLXRuntimeDescriptor, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 128<<10 {
		return localmodels.OMLXRuntimeDescriptor{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return localmodels.OMLXRuntimeDescriptor{}, false
	}
	var desc localmodels.OMLXRuntimeDescriptor
	if err := json.Unmarshal(raw, &desc); err != nil {
		return localmodels.OMLXRuntimeDescriptor{}, false
	}
	return desc, strings.TrimSpace(desc.BaseURL) != ""
}

func (a *localModelsCatalogAdapter) ResolveModel(ctx context.Context, requestedID string) (unifiedgateway.ModelInfo, bool) {
	model, found, _ := unifiedgateway.ResolveUniqueModel(a.ListModels(ctx), requestedID)
	return model, found
}

func (a *localModelsCatalogAdapter) resolveOMLXEmbeddingServed(b *localmodels.OMLXBackend, modelID string) (string, bool) {
	if b == nil {
		return "", false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return "", false
	}
	for _, em := range b.EmbeddingModels() {
		if em.ID == trimmed || em.ServedModel == trimmed || localmodels.NormalizeOMLXModelID(em.ServedModel) == trimmed {
			return strings.TrimSpace(em.ServedModel), true
		}
	}
	if desc, ok := b.RuntimeDescriptor(); ok {
		served := strings.TrimSpace(desc.EmbeddingModel)
		if served != "" && (served == trimmed || localmodels.NormalizeOMLXModelID(served) == trimmed) {
			return served, true
		}
	}
	return "", false
}

func refreshOMLXCatalogSnapshot(ctx context.Context, b *localmodels.OMLXBackend) {
	if b == nil {
		return
	}
	refreshCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, _, _ = b.Snapshot(refreshCtx, time.Now())
}

func (a *localModelsCatalogAdapter) EnsureLoaded(ctx context.Context, modelID string) error {
	if a == nil {
		return nil
	}
	if a.omlxBackend != nil {
		if b := a.omlxBackend(); b != nil {
			if served, ok := a.resolveOMLXEmbeddingServed(b, modelID); ok {
				if err := b.LoadModel(ctx, served); err != nil {
					return err
				}
				refreshOMLXCatalogSnapshot(ctx, b)
				return nil
			}
		}
	}
	if a.library == nil {
		return nil
	}
	return a.library.EnsureLoadedByID(ctx, modelID)
}

func (a *localModelsCatalogAdapter) AcquireLease(piModel string) (func(), bool) {
	if a == nil {
		return func() {}, false
	}
	// Embedding models on oMLX are pinned/lightweight auxiliary models outside
	// Library's Pi lease table; verify the backend is still present and return
	// a lightweight lease guard.
	if strings.HasPrefix(piModel, "omlx-embed:") {
		return func() {}, true
	}
	if a.library == nil {
		return func() {}, false
	}
	_, release, ok := a.library.AcquireUseChecked(piModel)
	return release, ok
}

func (a *localModelsCatalogAdapter) LoadModel(ctx context.Context, modelID string) error {
	return a.EnsureLoaded(ctx, modelID)
}

func (a *localModelsCatalogAdapter) UnloadModel(ctx context.Context, modelID string) error {
	if a == nil {
		return errors.New("local model library is unavailable")
	}
	if a.omlxBackend != nil {
		if b := a.omlxBackend(); b != nil {
			if served, ok := a.resolveOMLXEmbeddingServed(b, modelID); ok {
				if err := b.UnloadModel(ctx, served); err != nil {
					return err
				}
				refreshOMLXCatalogSnapshot(ctx, b)
				return nil
			}
		}
	}
	if a.library == nil {
		return errors.New("local model library is unavailable")
	}
	deadline := time.Now().Add(45 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.library.Act(ctx, localmodels.Action{
		Name:  localmodels.ActionUnload,
		Model: modelID,
	}, deadline)
	if !answered {
		return errors.New("timed out waiting for local model unload")
	}
	if refusal != nil {
		return fmt.Errorf("%s: %s", refusal.Code, refusal.Detail)
	}
	return nil
}

type speechGatewayAdapter struct {
	speech *localmodels.SpeechLibrary
}

func (a *speechGatewayAdapter) ListSpeechModels(ctx context.Context) []unifiedgateway.ModelInfo {
	if a == nil || a.speech == nil {
		return nil
	}
	snap := a.speech.Snapshot()
	if snap == nil {
		probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		refreshed := a.speech.RefreshRuntime(probeCtx)
		cancel()
		snap = &refreshed
	}
	if snap == nil || !snap.Available {
		return nil
	}
	out := make([]unifiedgateway.ModelInfo, 0, len(snap.Models))
	for _, m := range snap.Models {
		installed := m.State == "loaded" || m.State == "idle" || m.State == "loading"
		if !installed {
			continue
		}
		name := strings.TrimSpace(m.Name)
		if name == "" {
			name = m.ID
		}
		var vram uint64
		if m.State == "loaded" {
			vram = m.VramEstimateBytes
			if vram == 0 {
				vram = m.RamEstimateBytes
			}
		}
		out = append(out, unifiedgateway.ModelInfo{
			ID:             m.ID,
			Name:           name,
			Kind:           unifiedgateway.ModelKindAudioTranscription,
			Capabilities:   []string{unifiedgateway.CapabilityAudioTranscription},
			State:          m.State,
			Engine:         m.Engine,
			SizeBytes:      m.DiskSizeBytes,
			VRAMBytes:      vram,
			MaxConcurrency: 2,
			Installed:      true,
		})
	}
	return out
}

func (a *speechGatewayAdapter) Transcribe(ctx context.Context, req unifiedgateway.SpeechTranscribeInput) (unifiedgateway.SpeechTranscribeOutput, error) {
	if a == nil || a.speech == nil {
		return unifiedgateway.SpeechTranscribeOutput{}, &unifiedgateway.GatewayError{
			Code:    "speech_unavailable",
			Message: "Local speech engine is unavailable.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	if strings.TrimSpace(req.Prompt) != "" {
		return unifiedgateway.SpeechTranscribeOutput{}, &unifiedgateway.GatewayError{
			Code:    "unsupported_parameter",
			Message: "Field 'prompt' is not supported by the local speech transcription engine.",
			Status:  http.StatusBadRequest,
		}
	}
	res, err := a.speech.Transcribe(ctx, localmodels.SpeechTranscribeRequest{
		ModelID:        req.ModelID,
		Language:       req.Language,
		AudioWavBase64: base64.StdEncoding.EncodeToString(req.Audio),
	})
	if err != nil {
		var spErr *localmodels.SpeechTranscribeError
		if errors.As(err, &spErr) {
			status := http.StatusBadGateway
			if spErr.Code == "INVALID_AUDIO" || spErr.Code == "MODEL_UNKNOWN" {
				status = http.StatusBadRequest
			} else if spErr.Code == localmodels.CodeToolNotInstalled {
				status = http.StatusServiceUnavailable
			}
			return unifiedgateway.SpeechTranscribeOutput{}, &unifiedgateway.GatewayError{
				Code:    strings.ToLower(spErr.Code),
				Message: spErr.Message,
				Status:  status,
			}
		}
		return unifiedgateway.SpeechTranscribeOutput{}, err
	}
	segments := make([]unifiedgateway.SpeechTranscribeSegment, 0, len(res.Segments))
	for _, seg := range res.Segments {
		segments = append(segments, unifiedgateway.SpeechTranscribeSegment{
			Start: seg.Start,
			End:   seg.End,
			Text:  seg.Text,
		})
	}
	return unifiedgateway.SpeechTranscribeOutput{
		Text:     res.Text,
		Language: res.Language,
		Duration: res.Duration,
		Model:    res.Model,
		Segments: segments,
	}, nil
}

func (a *speechGatewayAdapter) LoadModel(ctx context.Context, modelID string) error {
	if a == nil || a.speech == nil {
		return errors.New("local speech engine is unavailable")
	}
	deadline := time.Now().Add(45 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.speech.Act(ctx, localmodels.SpeechAction{
		Name:  localmodels.SpeechActionLoad,
		Model: modelID,
	}, deadline)
	if !answered {
		return errors.New("timed out waiting for speech model load")
	}
	if refusal != nil {
		return fmt.Errorf("%s: %s", refusal.Code, refusal.Detail)
	}
	return nil
}

func (a *speechGatewayAdapter) UnloadModel(ctx context.Context, _ string) error {
	if a == nil || a.speech == nil {
		return errors.New("local speech engine is unavailable")
	}
	deadline := time.Now().Add(30 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.speech.Act(ctx, localmodels.SpeechAction{
		Name: localmodels.SpeechActionUnload,
	}, deadline)
	if !answered {
		return errors.New("timed out waiting for speech model unload")
	}
	if refusal != nil {
		return fmt.Errorf("%s: %s", refusal.Code, refusal.Detail)
	}
	return nil
}

type ttsGatewayAdapter struct {
	tts *localmodels.TtsLibrary
}

func (a *ttsGatewayAdapter) ListTTSModels(ctx context.Context) []unifiedgateway.ModelInfo {
	if a == nil || a.tts == nil {
		return nil
	}
	snap := a.tts.Snapshot()
	if snap == nil {
		probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		refreshed := a.tts.RefreshRuntime(probeCtx)
		cancel()
		snap = &refreshed
	}
	if snap == nil || !snap.Available {
		return nil
	}
	out := make([]unifiedgateway.ModelInfo, 0, len(snap.Models))
	for _, m := range snap.Models {
		installed := m.State == "loaded" || m.State == "idle" || m.State == "loading"
		if !installed {
			continue
		}
		name := strings.TrimSpace(m.Name)
		if name == "" {
			name = m.ID
		}
		voices := make([]string, 0, len(m.Voices))
		for _, v := range m.Voices {
			if id := strings.TrimSpace(v.ID); id != "" {
				voices = append(voices, id)
			}
		}
		var vram uint64
		if m.State == "loaded" {
			vram = m.VramEstimateBytes
			if vram == 0 {
				vram = m.RamEstimateBytes
			}
		}
		out = append(out, unifiedgateway.ModelInfo{
			ID:             m.ID,
			Name:           name,
			Kind:           unifiedgateway.ModelKindAudioSpeech,
			Capabilities:   []string{unifiedgateway.CapabilityAudioSpeech},
			State:          m.State,
			Engine:         m.Engine,
			SizeBytes:      m.DiskSizeBytes,
			VRAMBytes:      vram,
			Voices:         voices,
			DefaultVoice:   strings.TrimSpace(m.DefaultVoice),
			MaxConcurrency: 2,
			Installed:      true,
		})
	}
	return out
}

func (a *ttsGatewayAdapter) Synthesize(ctx context.Context, req unifiedgateway.TTSSynthesizeInput) (unifiedgateway.TTSSynthesizeOutput, error) {
	if a == nil || a.tts == nil {
		return unifiedgateway.TTSSynthesizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "tts_unavailable",
			Message: "Local TTS engine is unavailable.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	res, err := a.tts.Synthesize(ctx, localmodels.TtsSynthesizeRequest{
		Input:          req.Input,
		ModelID:        req.ModelID,
		Voice:          req.Voice,
		Speed:          req.Speed,
		ResponseFormat: req.ResponseFormat,
	})
	if err != nil {
		return unifiedgateway.TTSSynthesizeOutput{}, mapTtsGatewayErr(err)
	}
	audioBytes, decErr := base64.StdEncoding.DecodeString(res.AudioWavBase64)
	if decErr != nil {
		return unifiedgateway.TTSSynthesizeOutput{}, errors.New("local TTS engine returned malformed audio encoding")
	}
	return unifiedgateway.TTSSynthesizeOutput{
		Audio:       audioBytes,
		ContentType: res.ContentType,
		SampleRate:  res.SampleRate,
		Model:       res.Model,
		Voice:       res.Voice,
	}, nil
}

func (a *ttsGatewayAdapter) SynthesizeStream(
	ctx context.Context,
	req unifiedgateway.TTSSynthesizeInput,
	onChunk func(meta unifiedgateway.TTSStreamChunkMeta, pcm []byte) error,
) (uint64, error) {
	if a == nil || a.tts == nil {
		return 0, &unifiedgateway.GatewayError{
			Code:    "tts_unavailable",
			Message: "Local TTS engine is unavailable.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	res, err := a.tts.SynthesizeStream(ctx, localmodels.TtsSynthesizeRequest{
		Input:          req.Input,
		ModelID:        req.ModelID,
		Voice:          req.Voice,
		Speed:          req.Speed,
		ResponseFormat: "pcm",
	}, func(meta localmodels.TtsStreamMeta, pcm []byte) error {
		return onChunk(unifiedgateway.TTSStreamChunkMeta{
			SampleRate: meta.SampleRate,
			Model:      meta.Model,
			Voice:      meta.Voice,
		}, pcm)
	})
	if err != nil {
		return 0, mapTtsGatewayErr(err)
	}
	return res.TotalBytes, nil
}

func (a *ttsGatewayAdapter) LoadModel(ctx context.Context, modelID string) error {
	if a == nil || a.tts == nil {
		return errors.New("local TTS engine is unavailable")
	}
	deadline := time.Now().Add(45 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.tts.Act(ctx, localmodels.TtsAction{
		Name:  localmodels.TtsActionLoad,
		Model: modelID,
	}, deadline)
	if !answered {
		return errors.New("timed out waiting for TTS model load")
	}
	if refusal != nil {
		return fmt.Errorf("%s: %s", refusal.Code, refusal.Detail)
	}
	return nil
}

func (a *ttsGatewayAdapter) UnloadModel(ctx context.Context, _ string) error {
	if a == nil || a.tts == nil {
		return errors.New("local TTS engine is unavailable")
	}
	deadline := time.Now().Add(30 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.tts.Act(ctx, localmodels.TtsAction{
		Name: localmodels.TtsActionUnload,
	}, deadline)
	if !answered {
		return errors.New("timed out waiting for TTS model unload")
	}
	if refusal != nil {
		return fmt.Errorf("%s: %s", refusal.Code, refusal.Detail)
	}
	return nil
}

func mapTtsGatewayErr(err error) error {
	var ttsErr *localmodels.TtsSynthesizeError
	if errors.As(err, &ttsErr) {
		status := http.StatusBadGateway
		if ttsErr.Code == "INVALID_INPUT" || ttsErr.Code == "MODEL_UNKNOWN" || ttsErr.Code == "VOICE_UNKNOWN" {
			status = http.StatusBadRequest
		} else if ttsErr.Code == localmodels.CodeToolNotInstalled {
			status = http.StatusServiceUnavailable
		}
		return &unifiedgateway.GatewayError{
			Code:    strings.ToLower(ttsErr.Code),
			Message: ttsErr.Message,
			Status:  status,
		}
	}
	return err
}

// buildGatewayModelInfo resolves direct serving metadata strictly by exact
// normalized PiModel via Library.PiSpecForModel — never by BaseURL fallback —
// so multiple models sharing an oMLX endpoint (e.g. 127.0.0.1:8000) can never
// cross-route or expose a hidden model under another model's identity.
func buildGatewayModelInfo(m wire.LocalModel, lookup piSpecLookup) unifiedgateway.ModelInfo {
	name := strings.TrimSpace(m.DisplayName)
	if name == "" {
		name = strings.TrimSpace(m.Name)
	}
	if name == "" {
		name = m.ID
	}
	normalizedPiModel := localmodels.NormalizeLocalPiModel(m.PiModel)
	installed := m.State == "loaded" || m.State == "idle" || m.State == "loading"
	isEmbeddingOnly := slices.Contains(m.Capabilities, "embedding") && !slices.Contains(m.Capabilities, "chat")
	kind := unifiedgateway.ModelKindLLM
	var caps []string
	if isEmbeddingOnly {
		kind = unifiedgateway.ModelKindEmbedding
		caps = []string{unifiedgateway.CapabilityEmbedding}
	} else {
		caps = []string{unifiedgateway.CapabilityChat}
		if m.Vision {
			caps = append(caps, unifiedgateway.CapabilityVision)
		}
		if slices.Contains(m.Capabilities, "reasoning") || slices.Contains(m.Capabilities, "thinking") {
			caps = append(caps, unifiedgateway.CapabilityReasoning)
		}
		if slices.Contains(m.Capabilities, "embedding") {
			caps = append(caps, unifiedgateway.CapabilityEmbedding)
		}
	}
	var vram uint64
	if m.State == "loaded" {
		vram = m.MemoryBytes
	}
	info := unifiedgateway.ModelInfo{
		ID:             m.ID,
		Name:           name,
		Kind:           kind,
		Capabilities:   caps,
		PiModel:        normalizedPiModel,
		State:          m.State,
		Engine:         m.Engine,
		ContextTokens:  m.ContextTokens,
		SizeBytes:      m.DownloadBytes,
		VRAMBytes:      vram,
		Vision:         m.Vision,
		Reasoning:      slices.Contains(m.Capabilities, "reasoning") || slices.Contains(m.Capabilities, "thinking"),
		MaxConcurrency: resolveModelConcurrency(m),
		Installed:      installed,
	}
	if lookup != nil && normalizedPiModel != "" {
		if spec, ok := lookup.PiSpecForModel(normalizedPiModel); ok {
			info.BaseURL = strings.TrimSpace(spec.BaseURL)
			info.ServedModel = strings.TrimSpace(spec.Model)
			if spec.ContextTokens > 0 && info.ContextTokens == 0 {
				info.ContextTokens = spec.ContextTokens
			}
			if spec.Vision {
				info.Vision = true
				if !slices.Contains(info.Capabilities, unifiedgateway.CapabilityVision) {
					info.Capabilities = append(info.Capabilities, unifiedgateway.CapabilityVision)
				}
			}
			if len(spec.Efforts) > 0 {
				info.Efforts = slices.Clone(spec.Efforts)
				info.Reasoning = true
				if !slices.Contains(info.Capabilities, unifiedgateway.CapabilityReasoning) {
					info.Capabilities = append(info.Capabilities, unifiedgateway.CapabilityReasoning)
				}
			}
			info.DefaultEffort = spec.DefaultEffort
			info.ThinkingControl = spec.ThinkingControl
			info.APIKey = resolveGatewaySpecAPIKey(spec)
		}
	}
	return info
}

func resolveModelConcurrency(m wire.LocalModel) int {
	if m.Concurrency != nil && *m.Concurrency > 0 {
		return int(*m.Concurrency)
	}
	if m.EffectivePosture != nil && m.EffectivePosture.Slots > 0 {
		return int(m.EffectivePosture.Slots)
	}
	if strings.EqualFold(strings.TrimSpace(m.Engine), "omlx") {
		return localmodels.OMLXDefaultMaxConcurrentRequests
	}
	// Conservative default of 1 for unprobed / small-VRAM local engines.
	return 1
}

func resolveGatewaySpecAPIKey(spec localmodels.DirectPiModelSpec) string {
	if key := strings.TrimSpace(spec.APIKey); key != "" {
		return key
	}
	return readRegularSecretFile(spec.APIKeyFile)
}

func readRegularSecretFile(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return ""
	}
	info, err := os.Lstat(trimmed)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return ""
	}
	raw, err := os.ReadFile(trimmed)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func newLoopbackOnlyGatewayClient(timeout time.Duration) *http.Client {
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{
			MaxIdleConns:    16,
			IdleConnTimeout: 60 * time.Second,
		}
	}
	tr.Proxy = nil
	tr.DialContext = netaddr.DialContext(netaddr.PolicyLoopbackOnly, 10*time.Second)
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

type ocrGatewayAdapter struct {
	stateDir string
	client   *http.Client
}

type localMediaGatewayDescriptorFile struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func (a *ocrGatewayAdapter) readLoopbackDescriptor() (endpoint string, token string, ok bool) {
	if a == nil || strings.TrimSpace(a.stateDir) == "" {
		return "", "", false
	}
	cleanState := filepath.Clean(a.stateDir)
	mediaDir := filepath.Join(cleanState, "local-media")
	if info, err := os.Lstat(mediaDir); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return "", "", false
	}
	descPath := filepath.Join(mediaDir, "gateway.json")
	info, err := os.Lstat(descPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 || info.Size() > 64<<10 {
		return "", "", false
	}
	raw, err := os.ReadFile(descPath)
	if err != nil {
		return "", "", false
	}
	var desc localMediaGatewayDescriptorFile
	if err := json.Unmarshal(raw, &desc); err != nil {
		return "", "", false
	}
	validatedURL := validateDirectLoopbackHTTPOrigin(desc.URL)
	tok := strings.TrimSpace(desc.Token)
	if validatedURL == "" || len(tok) < 16 {
		return "", "", false
	}
	return validatedURL, tok, true
}

func validateDirectLoopbackHTTPOrigin(raw string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
	if trimmed == "" || strings.ContainsAny(trimmed, "?#") {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "http") || parsed.Host == "" || parsed.User != nil {
		return ""
	}
	if parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Port() == "" {
		return ""
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return ""
	}
	return "http://" + parsed.Host
}

func (a *ocrGatewayAdapter) httpClient() *http.Client {
	if a != nil && a.client != nil {
		return a.client
	}
	return newLoopbackOnlyGatewayClient(65 * time.Second)
}

func (a *ocrGatewayAdapter) ListOCRModels(ctx context.Context) []unifiedgateway.ModelInfo {
	endpoint, token, ok := a.readLoopbackDescriptor()
	if !ok {
		return nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, endpoint+"/v1/local-media/status?scope=ocr", nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := a.httpClient().Do(req)
	if err != nil {
		return nil
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var status struct {
		OCR struct {
			Installed      bool   `json:"installed"`
			Running        bool   `json:"running"`
			Model          string `json:"model"`
			ActiveProvider string `json:"active_provider"`
		} `json:"ocr"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 512<<10)).Decode(&status); err != nil {
		return nil
	}
	if !status.OCR.Installed {
		return nil
	}
	modelID := strings.TrimSpace(status.OCR.Model)
	if modelID == "" {
		modelID = "pp-ocrv6-medium"
	}
	state := "idle"
	if status.OCR.Running {
		state = "loaded"
	}
	return []unifiedgateway.ModelInfo{{
		ID:             modelID,
		Name:           "PP-OCRv6 Medium (ONNX)",
		Kind:           unifiedgateway.ModelKindOCR,
		Capabilities:   []string{unifiedgateway.CapabilityOCR},
		State:          state,
		Engine:         "onnx-runtime",
		MaxConcurrency: 2,
		Installed:      true,
	}}
}

func (a *ocrGatewayAdapter) Recognize(ctx context.Context, req unifiedgateway.OCRRecognizeInput) (unifiedgateway.OCRRecognizeOutput, error) {
	endpoint, token, ok := a.readLoopbackDescriptor()
	if !ok {
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR runtime is unavailable on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	encoded, err := json.Marshal(map[string]any{
		"image_base64": base64.StdEncoding.EncodeToString(req.Image),
		"mime_type":    req.MimeType,
		"model":        req.ModelID,
	})
	if err != nil {
		return unifiedgateway.OCRRecognizeOutput{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+"/v1/local-media/ocr", bytes.NewReader(encoded))
	if err != nil {
		return unifiedgateway.OCRRecognizeOutput{}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := a.httpClient().Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return unifiedgateway.OCRRecognizeOutput{}, ctx.Err()
		}
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_unavailable",
			Message: "Local OCR worker on this computer is unreachable.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	defer func() { _ = resp.Body.Close() }()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if readErr != nil {
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_failed",
			Message: "Failed to read local OCR response.",
			Status:  http.StatusBadGateway,
		}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return unifiedgateway.OCRRecognizeOutput{}, mapLocalMediaOCRError(resp.StatusCode, rawBody)
	}
	var out unifiedgateway.OCRRecognizeOutput
	if err := json.Unmarshal(rawBody, &out); err != nil {
		return unifiedgateway.OCRRecognizeOutput{}, &unifiedgateway.GatewayError{
			Code:    "ocr_failed",
			Message: "Local OCR engine returned malformed JSON.",
			Status:  http.StatusBadGateway,
		}
	}
	if out.Lines == nil {
		out.Lines = []unifiedgateway.OCRLine{}
	}
	if strings.TrimSpace(out.Model) == "" {
		out.Model = req.ModelID
	}
	return out, nil
}

func mapLocalMediaOCRError(status int, rawBody []byte) error {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal(rawBody, &envelope)
	code := strings.ToLower(strings.TrimSpace(envelope.Error.Code))
	msg := strings.TrimSpace(envelope.Error.Message)
	if msg == "" {
		msg = fmt.Sprintf("Local OCR gateway returned HTTP %d.", status)
	}
	switch code {
	case "airgap_blocked":
		return &unifiedgateway.GatewayError{Code: "airgap_blocked", Message: msg, Status: http.StatusConflict}
	case "payload_too_large":
		return &unifiedgateway.GatewayError{Code: "payload_too_large", Message: msg, Status: http.StatusRequestEntityTooLarge}
	case "invalid_input", "unknown_ocr_model":
		return &unifiedgateway.GatewayError{Code: code, Message: msg, Status: http.StatusBadRequest}
	case "onnx_engine_not_installed", "ocr_model_not_installed", "model_files_missing", "ocr_unavailable", "local_media_not_installed":
		return &unifiedgateway.GatewayError{Code: code, Message: msg, Status: http.StatusServiceUnavailable}
	case "local_media_timeout":
		return &unifiedgateway.GatewayError{Code: "ocr_timeout", Message: msg, Status: http.StatusGatewayTimeout}
	case "local_media_busy":
		return &unifiedgateway.GatewayError{Code: "ocr_busy", Message: msg, Status: http.StatusTooManyRequests}
	default:
		if status < 400 || status >= 600 {
			status = http.StatusBadGateway
		}
		if code == "" {
			code = "ocr_failed"
		}
		return &unifiedgateway.GatewayError{Code: code, Message: msg, Status: status}
	}
}

func newDaemonUnifiedGateway(
	stateDir string,
	localModels *localmodels.Library,
	omlxBackend func() *localmodels.OMLXBackend,
	localModelsDir string,
	localSpeech *localmodels.SpeechLibrary,
	localTts *localmodels.TtsLibrary,
) (*unifiedgateway.Service, http.Handler) {
	catalog := &localModelsCatalogAdapter{
		library:        localModels,
		omlxBackend:    omlxBackend,
		localModelsDir: localModelsDir,
	}
	var speechProvider unifiedgateway.SpeechProvider
	if localSpeech != nil {
		speechProvider = &speechGatewayAdapter{speech: localSpeech}
	}
	var ttsProvider unifiedgateway.TTSProvider
	if localTts != nil {
		ttsProvider = &ttsGatewayAdapter{tts: localTts}
	}
	var ocrProvider unifiedgateway.OCRProvider
	if strings.TrimSpace(stateDir) != "" {
		ocrProvider = &ocrGatewayAdapter{
			stateDir: stateDir,
			client:   newLoopbackOnlyGatewayClient(65 * time.Second),
		}
	}
	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory: stateDir,
		Catalog:        catalog,
		Speech:         speechProvider,
		TTS:            ttsProvider,
		OCR:            ocrProvider,
		Lifecycle:      catalog,
		OnIdleUnloadTTLChanged: func(ttlSec int) {
			if localModels != nil {
				localModels.SetIdleUnloadTTL(time.Duration(ttlSec) * time.Second)
			}
		},
	})
	if err != nil {
		slog.Warn("unified_gateway.init_failed", "error", err)
		return nil, nil
	}
	if ttlSec := svc.Config().IdleUnloadTTLSec; ttlSec > 0 && localModels != nil {
		localModels.SetIdleUnloadTTL(time.Duration(ttlSec) * time.Second)
	}
	if err := svc.StartIfEnabled(); err != nil {
		slog.Warn("unified_gateway.autostart_failed", "error", err)
	}
	return svc, svc.ControlHTTPHandler()
}
