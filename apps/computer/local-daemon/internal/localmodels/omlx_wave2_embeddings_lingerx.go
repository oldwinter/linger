package localmodels

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
)

const maxOMLXEmbeddingDimensions = 65536

// OMLXEmbeddingCapabilityInput carries read-only discovery metadata for one
// local oMLX embedding model (without touching internal/localmodels/multimodal).
type OMLXEmbeddingCapabilityInput struct {
	ModelID         string
	ServedModel     string
	State           string
	ModelType       string
	ConfigModelType string
	Modalities      []string
	Capabilities    []string
	Dimensions      int
	ContextLength   uint64
}

// OMLXEmbeddingCapability describes the structured read-only embedding and
// multimodal-embedding capability profile of one discovered local oMLX model.
type OMLXEmbeddingCapability struct {
	ModelID       string   `json:"model_id"`
	ServedModel   string   `json:"served_model,omitempty"`
	State         string   `json:"state,omitempty"`
	Family        string   `json:"family,omitempty"`
	Multimodal    bool     `json:"multimodal"`
	Modalities    []string `json:"modalities"`
	Capabilities  []string `json:"capabilities"`
	Dimensions    int      `json:"dimensions,omitempty"`
	ContextLength uint64   `json:"context_length,omitempty"`
}

// OMLXEmbeddingCapabilitiesResult is the bounded read-only response for
// GET /v1/local-models/omlx/embedding-capabilities.
type OMLXEmbeddingCapabilitiesResult struct {
	Supported  bool                      `json:"supported"`
	Reason     string                    `json:"reason,omitempty"`
	Models     []OMLXEmbeddingCapability `json:"models"`
	ObservedAt string                    `json:"observed_at,omitempty"`
}

func normalizeOMLXModalityToken(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "text", "txt":
		return "text"
	case "image", "img", "vision", "visual":
		return "image"
	case "audio", "speech", "sound":
		return "audio"
	case "video":
		return "video"
	default:
		return ""
	}
}

func canonicalModalityOrder(mods map[string]bool) []string {
	order := []string{"text", "image", "audio", "video"}
	out := make([]string, 0, len(mods))
	for _, m := range order {
		if mods[m] {
			out = append(out, m)
		}
	}
	if len(out) == 0 {
		out = append(out, "text")
	}
	return out
}

type knownMultimodalEmbeddingSpec struct {
	family            string
	modalities        []string
	defaultDimensions int
}

func lookupKnownMultimodalEmbeddingSpec(modelID, servedModel, configModelType string) (knownMultimodalEmbeddingSpec, bool) {
	candidates := []string{
		strings.ToLower(strings.TrimSpace(configModelType)),
		strings.ToLower(strings.TrimSpace(servedModel)),
		strings.ToLower(strings.TrimSpace(modelID)),
	}
	for _, cand := range candidates {
		if cand == "" {
			continue
		}
		// Jina Embeddings v5 omni (text + image + audio)
		if (strings.Contains(cand, "jina") && (strings.Contains(cand, "v5") || strings.Contains(cand, "-5-"))) &&
			(strings.Contains(cand, "omni") || strings.Contains(cand, "embed") || strings.Contains(cand, "multimodal")) {
			mods := []string{"text", "image"}
			if strings.Contains(cand, "omni") {
				mods = []string{"text", "image", "audio"}
			}
			return knownMultimodalEmbeddingSpec{
				family:            "jina-v5-omni",
				modalities:        mods,
				defaultDimensions: 1024,
			}, true
		}
		// Jina Embeddings v4 / Jina CLIP multimodal (text + image)
		if strings.Contains(cand, "jina") && (strings.Contains(cand, "v4") || strings.Contains(cand, "clip")) {
			return knownMultimodalEmbeddingSpec{
				family:            "jina-multimodal",
				modalities:        []string{"text", "image"},
				defaultDimensions: 1024,
			}, true
		}
		// EmbeddingGemma 2 (text + image multimodal embedding)
		if strings.Contains(cand, "embeddinggemma-2") ||
			strings.Contains(cand, "embeddinggemma_2") ||
			strings.Contains(cand, "embedding-gemma-2") ||
			strings.Contains(cand, "embeddinggemma2") ||
			strings.Contains(cand, "gemma-embedding-2") ||
			strings.Contains(cand, "gemma_embedding_2") {
			return knownMultimodalEmbeddingSpec{
				family:            "embeddinggemma-2",
				modalities:        []string{"text", "image"},
				defaultDimensions: 768,
			}, true
		}
		// Qwen3-VL-Embedding / SigLIP / CLIP multimodal embeddings
		if (strings.Contains(cand, "vl-embed") || strings.Contains(cand, "vl_embed") || strings.Contains(cand, "siglip")) &&
			!strings.Contains(cand, "rerank") {
			return knownMultimodalEmbeddingSpec{
				family:            "vision-embedding",
				modalities:        []string{"text", "image"},
				defaultDimensions: 0,
			}, true
		}
	}
	return knownMultimodalEmbeddingSpec{}, false
}

// DetectOMLXEmbeddingCapability derives the structured read-only embedding and
// multimodal-embedding capability metadata from upstream oMLX discovery fields
// with safe fallback for unknown or text-only embedding models.
func DetectOMLXEmbeddingCapability(in OMLXEmbeddingCapabilityInput) OMLXEmbeddingCapability {
	mods := map[string]bool{"text": true}
	explicitMultimodal := false

	for _, rawMod := range in.Modalities {
		if norm := normalizeOMLXModalityToken(rawMod); norm != "" {
			mods[norm] = true
			if norm != "text" {
				explicitMultimodal = true
			}
		}
	}

	capsSet := map[string]bool{"embedding": true}
	for _, rawCap := range in.Capabilities {
		lower := strings.ToLower(strings.TrimSpace(rawCap))
		switch lower {
		case "embedding", "embeddings", "text_embedding", "text-embedding":
			capsSet["embedding"] = true
		case "multimodal_embedding", "multimodal-embedding", "multimodal_embeddings", "omni_embedding", "omni-embedding":
			capsSet["multimodal_embedding"] = true
			explicitMultimodal = true
		case "image", "vision", "image_embedding", "image-embedding":
			mods["image"] = true
			explicitMultimodal = true
		case "audio", "audio_embedding", "audio-embedding":
			mods["audio"] = true
			explicitMultimodal = true
		case "video", "video_embedding", "video-embedding":
			mods["video"] = true
			explicitMultimodal = true
		}
	}

	mtLower := strings.ToLower(strings.TrimSpace(in.ModelType))
	if strings.Contains(mtLower, "multimodal") || strings.Contains(mtLower, "omni") || strings.Contains(mtLower, "vlm") {
		explicitMultimodal = true
		capsSet["multimodal_embedding"] = true
		if len(mods) == 1 {
			mods["image"] = true
		}
	}

	dims := in.Dimensions
	if dims < 0 || dims > maxOMLXEmbeddingDimensions {
		dims = 0
	}

	family := ""
	if spec, matched := lookupKnownMultimodalEmbeddingSpec(in.ModelID, in.ServedModel, in.ConfigModelType); matched {
		family = spec.family
		if !explicitMultimodal {
			for _, m := range spec.modalities {
				mods[m] = true
			}
		}
		if dims == 0 && spec.defaultDimensions > 0 {
			dims = spec.defaultDimensions
		}
		explicitMultimodal = true
	}

	modalities := canonicalModalityOrder(mods)
	hasNonText := false
	for _, m := range modalities {
		if m != "text" {
			hasNonText = true
			break
		}
	}
	multimodal := explicitMultimodal || hasNonText
	if multimodal {
		capsSet["multimodal_embedding"] = true
	}

	caps := make([]string, 0, len(capsSet))
	for k := range capsSet {
		caps = append(caps, k)
	}
	slices.Sort(caps)

	modelID := sanitizeOMLXDisplayString(in.ModelID, 256)
	served := sanitizeOMLXDisplayString(in.ServedModel, 256)
	if modelID == "" {
		modelID = served
	}
	return OMLXEmbeddingCapability{
		ModelID:       modelID,
		ServedModel:   served,
		State:         sanitizeOMLXDisplayString(in.State, 32),
		Family:        family,
		Multimodal:    multimodal,
		Modalities:    modalities,
		Capabilities:  caps,
		Dimensions:    dims,
		ContextLength: in.ContextLength,
	}
}

// FetchEmbeddingCapabilities inspects discovered oMLX embedding models (using
// cached Snapshot metadata and falling back to a bounded read-only loopback
// catalog probe when no cached snapshot is present) and returns structured
// multimodal-embedding capability descriptors.
func (b *OMLXBackend) FetchEmbeddingCapabilities(ctx context.Context, filterModelID string) (OMLXEmbeddingCapabilitiesResult, error) {
	trimmedFilter := strings.TrimSpace(filterModelID)
	if trimmedFilter != "" && !ValidOMLXServedModelPathSegment(trimmedFilter) {
		return OMLXEmbeddingCapabilitiesResult{Models: []OMLXEmbeddingCapability{}}, ErrInvalidOMLXModelPathSegment
	}
	if b == nil || b.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(b.currentBaseURL()) == "" {
		return OMLXEmbeddingCapabilitiesResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Models:    []OMLXEmbeddingCapability{},
		}, nil
	}

	cached := b.EmbeddingModels()
	var items []OMLXEmbeddingCapability
	if len(cached) > 0 {
		items = make([]OMLXEmbeddingCapability, 0, len(cached))
		for _, em := range cached {
			capItem := DetectOMLXEmbeddingCapability(OMLXEmbeddingCapabilityInput{
				ModelID:         em.ID,
				ServedModel:     em.ServedModel,
				State:           em.State,
				ModelType:       em.ModelType,
				ConfigModelType: em.ConfigModelType,
				Modalities:      em.Modalities,
				Capabilities:    em.Capabilities,
				Dimensions:      em.Dimensions,
				ContextLength:   em.ContextLength,
			})
			if trimmedFilter != "" && capItem.ModelID != trimmedFilter && capItem.ServedModel != trimmedFilter {
				continue
			}
			items = append(items, capItem)
		}
	} else {
		probed, err := b.probeEmbeddingCatalogEntries(ctx)
		if err != nil {
			if errors.Is(err, ErrOMLXRedirectBlocked) {
				return OMLXEmbeddingCapabilitiesResult{Models: []OMLXEmbeddingCapability{}}, err
			}
			return OMLXEmbeddingCapabilitiesResult{
				Supported: false,
				Reason:    OMLXDegradeReasonNotRunning,
				Models:    []OMLXEmbeddingCapability{},
			}, nil
		}
		items = make([]OMLXEmbeddingCapability, 0, len(probed))
		for _, entry := range probed {
			role := classifyOMLXModelRole(entry.ModelType, entry.EngineType, entry.ID)
			if role != "embedding" {
				continue
			}
			wireID := normalizeOMLXWireModelID(entry.ID)
			if wireID == "" {
				wireID = entry.ID
			}
			state := "loaded"
			if entry.HasLoadState {
				switch {
				case entry.Loaded:
					state = "loaded"
				case entry.IsLoading:
					state = "loading"
				default:
					state = "idle"
				}
			}
			capItem := DetectOMLXEmbeddingCapability(OMLXEmbeddingCapabilityInput{
				ModelID:         wireID,
				ServedModel:     entry.ID,
				State:           state,
				ModelType:       entry.ModelType,
				ConfigModelType: entry.ConfigModelType,
				Modalities:      entry.effectiveModalities(),
				Capabilities:    entry.Capabilities,
				Dimensions:      entry.EmbeddingDimensions,
				ContextLength:   entry.effectiveContextTokens(),
			})
			if trimmedFilter != "" && capItem.ModelID != trimmedFilter && capItem.ServedModel != trimmedFilter {
				continue
			}
			items = append(items, capItem)
		}
	}

	return OMLXEmbeddingCapabilitiesResult{
		Supported:  true,
		Models:     items,
		ObservedAt: time.Now().UTC().Format(time.RFC3339),
	}, nil
}

func buildOMLXEmbeddingModel(wireID, servedID, v1URL, apiKey, state string, entry omlxCatalogEntry, vramBytes uint64) OMLXEmbeddingModel {
	return OMLXEmbeddingModel{
		ID:              wireID,
		ServedModel:     servedID,
		BaseURL:         v1URL,
		APIKey:          apiKey,
		State:           state,
		SizeBytes:       entry.effectiveMemoryBytes(false),
		VRAMBytes:       vramBytes,
		ModelType:       entry.ModelType,
		ConfigModelType: entry.ConfigModelType,
		Modalities:      entry.effectiveModalities(),
		Capabilities:    slices.Clone(entry.Capabilities),
		Dimensions:      entry.EmbeddingDimensions,
		ContextLength:   entry.effectiveContextTokens(),
	}
}

func (e omlxCatalogEntry) effectiveModalities() []string {
	if len(e.Modalities) == 0 && len(e.SupportedModalities) == 0 && len(e.InputModalities) == 0 {
		return nil
	}
	out := make([]string, 0, len(e.Modalities)+len(e.SupportedModalities)+len(e.InputModalities))
	out = append(out, e.Modalities...)
	out = append(out, e.SupportedModalities...)
	out = append(out, e.InputModalities...)
	return out
}

func (b *OMLXBackend) probeEmbeddingCatalogEntries(ctx context.Context) ([]omlxCatalogEntry, error) {
	base := validatedLoopbackURL(omlxPublishedOpenAIBaseURL(b.currentBaseURL()))
	if base == "" {
		return nil, ErrInvalidOMLXModelPathSegment
	}
	base = strings.TrimSuffix(base, "/v1")

	for _, pathSuffix := range []string{"/admin/api/models", "/v1/models"} {
		body, statusCode, err := doOMLXWave2LoopbackRequest(
			ctx,
			http.MethodGet,
			base+pathSuffix,
			b.apiKey,
			nil,
			b.client,
			defaultOMLXWave2Timeout,
			maxOMLXWave2ResponseBytes,
		)
		if err != nil {
			if errors.Is(err, ErrOMLXRedirectBlocked) {
				return nil, err
			}
			continue
		}
		if statusCode != http.StatusOK {
			continue
		}
		if pathSuffix == "/admin/api/models" {
			if entries, _, ok := decodeOMLXModelsStatus(body); ok {
				return entries, nil
			}
		} else {
			if entries, ok := decodeOMLXLegacyModelsList(body); ok {
				return entries, nil
			}
		}
	}
	return nil, nil
}
