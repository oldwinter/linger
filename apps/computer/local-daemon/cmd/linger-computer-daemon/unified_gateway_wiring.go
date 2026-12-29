package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type piSpecLookup interface {
	PiSpecForModel(piModel string) (localmodels.DirectPiModelSpec, bool)
}

type localModelsCatalogAdapter struct {
	library        *localmodels.Library
	omlxBackend    func() *localmodels.OMLXBackend
	localModelsDir string
	speech         unifiedgateway.SpeechProvider
	tts            unifiedgateway.TTSProvider
	images         unifiedgateway.ImageProvider
	localMedia     *daemon.LocalMediaService

	// auxMu protects fallback active-use leases and unload barriers when an
	// auxiliary oMLX embedding model is served outside Library's backend list.
	auxMu        sync.Mutex
	auxLeases    map[string]int
	auxUnloading map[string]int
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

func (a *localModelsCatalogAdapter) resolveOMLXEmbedding(b *localmodels.OMLXBackend, modelID string) (localmodels.OMLXEmbeddingModel, bool) {
	if b == nil {
		return localmodels.OMLXEmbeddingModel{}, false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return localmodels.OMLXEmbeddingModel{}, false
	}
	for _, em := range b.EmbeddingModels() {
		if em.ID == trimmed || em.ServedModel == trimmed || localmodels.NormalizeOMLXModelID(em.ServedModel) == trimmed {
			return em, true
		}
	}
	if desc, ok := b.RuntimeDescriptor(); ok {
		served := strings.TrimSpace(desc.EmbeddingModel)
		if served != "" && (served == trimmed || localmodels.NormalizeOMLXModelID(served) == trimmed) {
			id := localmodels.NormalizeOMLXModelID(served)
			if id == "" {
				id = served
			}
			return localmodels.OMLXEmbeddingModel{
				ID:          id,
				ServedModel: served,
				BaseURL:     strings.TrimSpace(desc.BaseURL),
				State:       "loaded",
			}, true
		}
	}
	return localmodels.OMLXEmbeddingModel{}, false
}

func (a *localModelsCatalogAdapter) resolveOMLXEmbeddingServed(b *localmodels.OMLXBackend, modelID string) (string, bool) {
	em, ok := a.resolveOMLXEmbedding(b, modelID)
	if !ok {
		return "", false
	}
	return strings.TrimSpace(em.ServedModel), true
}

func (a *localModelsCatalogAdapter) memoryArbiter() *multimodal.MemoryArbiter {
	if a == nil || a.localMedia == nil {
		return nil
	}
	return a.localMedia.Arbiter()
}

func mapArbiterGatewayError(err error) error {
	if err == nil {
		return nil
	}
	if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
		return &unifiedgateway.GatewayError{
			Code:    arbCode,
			Message: localmodels.MemoryArbiterSafeMessage(arbCode),
			Status:  http.StatusServiceUnavailable,
		}
	}
	return err
}

func refreshOMLXCatalogSnapshot(ctx context.Context, b *localmodels.OMLXBackend) {
	if b == nil {
		return
	}
	refreshCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, _, _ = b.Snapshot(refreshCtx, time.Now())
}

func (a *localModelsCatalogAdapter) resolveOMLXEmbeddingFootprint(
	em localmodels.OMLXEmbeddingModel,
	canonID, served string,
) uint64 {
	est := localmodels.EstimateEmbeddingMemoryBytes(em)
	if a.library != nil {
		if libEst := a.library.EstimateModelMemoryBytesForID(canonID); libEst > est {
			est = libEst
		}
		if served != "" && served != canonID {
			if libEst := a.library.EstimateModelMemoryBytesForID(served); libEst > est {
				est = libEst
			}
		}
	}
	if est == 0 {
		var dirs []string
		if strings.TrimSpace(a.localModelsDir) != "" {
			dirs = append(dirs, strings.TrimSpace(a.localModelsDir))
		}
		if a.library != nil {
			if snap := a.library.Snapshot(); snap != nil && snap.Host != nil && strings.TrimSpace(snap.Host.ModelsDir) != "" {
				dirs = append(dirs, strings.TrimSpace(snap.Host.ModelsDir))
			}
		}
		if diskBytes := localmodels.EstimateLocalModelDiskBytes(dirs, served, canonID); diskBytes > est {
			est = diskBytes
		}
	}
	if est == 0 && strings.EqualFold(strings.TrimSpace(em.State), "loaded") {
		// Already-loaded auxiliary model (for example discovered via
		// omlx-runtime.json fallback without size fields): match
		// Library.LoadedAuxiliaryModels conservative non-zero footprint.
		est = localmodels.DefaultAuxiliaryModelFallbackBytes
	}
	return est
}

func (a *localModelsCatalogAdapter) auxEmbeddingKeys(b *localmodels.OMLXBackend, embedID string) (keys []string, loaded bool, pinned bool) {
	trimmed := strings.TrimSpace(embedID)
	if trimmed == "" {
		return nil, false, false
	}
	addKey := func(s string) {
		s = strings.TrimSpace(s)
		if s == "" {
			return
		}
		if !slices.Contains(keys, s) {
			keys = append(keys, s)
		}
	}
	if b != nil {
		if em, ok := a.resolveOMLXEmbedding(b, trimmed); ok {
			canon := strings.TrimSpace(em.ID)
			served := strings.TrimSpace(em.ServedModel)
			if canon == "" {
				canon = localmodels.NormalizeOMLXModelID(served)
			}
			if canon == "" {
				canon = served
			}
			addKey(canon)
			addKey(served)
			addKey(trimmed)
			state := strings.TrimSpace(em.State)
			loaded = state == "" || state == "loaded"
			pinned = b.IsAuxiliaryModelPinned(canon) || (served != "" && b.IsAuxiliaryModelPinned(served))
			return keys, loaded, pinned
		}
	}
	addKey(trimmed)
	if a.library != nil {
		pinned = a.library.IsModelPinned(trimmed)
	}
	return keys, true, pinned
}

func (a *localModelsCatalogAdapter) EnsureLoaded(ctx context.Context, modelID string) error {
	if a == nil {
		return nil
	}
	if a.omlxBackend != nil {
		if b := a.omlxBackend(); b != nil {
			if em, ok := a.resolveOMLXEmbedding(b, modelID); ok {
				served := strings.TrimSpace(em.ServedModel)
				canonID := strings.TrimSpace(em.ID)
				if canonID == "" {
					canonID = localmodels.NormalizeOMLXModelID(served)
				}
				if canonID == "" {
					canonID = served
				}
				estBytes := a.resolveOMLXEmbeddingFootprint(em, canonID, served)
				pinned := b.IsAuxiliaryModelPinned(canonID) || (served != "" && b.IsAuxiliaryModelPinned(served))
				if arb := a.memoryArbiter(); arb != nil {
					// Direct oMLX embedding loads are explicitly gated through
					// MemoryArbiter with their resolved footprint (blocking during
					// active ExclusiveLease and enforcing constrained budgets).
					grant, admErr := arb.AdmitModelLoad(ctx, localmodels.MemoryAdmissionRequest{
						ModelID:        canonID,
						EstimatedBytes: estBytes,
						Pinned:         pinned,
					})
					if admErr != nil {
						return mapArbiterGatewayError(admErr)
					}
					defer grant.Release()
				}
				if err := b.LoadAuxiliaryModel(ctx, served); err != nil {
					return mapArbiterGatewayError(err)
				}
				refreshOMLXCatalogSnapshot(ctx, b)
				return nil
			}
		}
	}
	if a.library == nil {
		return nil
	}
	if err := a.library.EnsureLoadedByID(ctx, modelID); err != nil {
		return mapArbiterGatewayError(err)
	}
	return nil
}

func (a *localModelsCatalogAdapter) AcquireLease(piModel string) (func(), bool) {
	rel, err := a.AcquireLeaseWithError(piModel)
	return rel, err == nil
}

func (a *localModelsCatalogAdapter) AcquireLeaseWithError(piModel string) (func(), error) {
	if a == nil {
		return func() {}, errors.New("local model catalog is unavailable")
	}
	// Embedding models on oMLX sit outside Library's Pi chat lease table;
	// hold a real reference-counted active use lease in the shared
	// MemoryArbiter lease registry (and Library when registered) so neither
	// MemoryArbiter ExclusiveLease/SoftYield nor explicit UnloadModel can evict
	// the model mid-request, while preserving typed arbiter refusals.
	if strings.HasPrefix(piModel, "omlx-embed:") {
		embedID := strings.TrimSpace(strings.TrimPrefix(piModel, "omlx-embed:"))
		if embedID == "" {
			return func() {}, errors.New("embedding model id is empty")
		}
		var b *localmodels.OMLXBackend
		if a.omlxBackend != nil {
			b = a.omlxBackend()
		}
		keys, loaded, pinned := a.auxEmbeddingKeys(b, embedID)
		if !loaded {
			return func() {}, errors.New("embedding model is not loaded")
		}
		arb := a.memoryArbiter()
		if arb != nil {
			if err := arb.AllowModelExecution(embedID, pinned); err != nil {
				return func() {}, err
			}
		}
		if a.library != nil && a.library.HasAuxiliaryModel(embedID) {
			libRelease, err := a.library.AcquireAuxiliaryUseCheckedWithError(embedID)
			if err != nil {
				return func() {}, err
			}
			if arb != nil {
				arbRelease, arbErr := arb.AcquireModelUseLease(keys, pinned)
				if arbErr != nil {
					libRelease()
					return func() {}, arbErr
				}
				var once sync.Once
				return func() {
					once.Do(func() {
						arbRelease()
						libRelease()
					})
				}, nil
			}
			return libRelease, nil
		}
		if a.library != nil {
			if err := a.library.CheckModelExecutionAllowed(embedID); err != nil {
				return func() {}, err
			}
		}
		if arb != nil {
			return arb.AcquireModelUseLease(keys, pinned)
		}
		a.auxMu.Lock()
		for _, k := range keys {
			if a.auxUnloading[k] > 0 {
				a.auxMu.Unlock()
				return func() {}, errors.New("embedding model is unloading")
			}
		}
		if a.auxLeases == nil {
			a.auxLeases = make(map[string]int, len(keys))
		}
		for _, k := range keys {
			a.auxLeases[k]++
		}
		a.auxMu.Unlock()

		var once sync.Once
		release := func() {
			once.Do(func() {
				a.auxMu.Lock()
				for _, k := range keys {
					if a.auxLeases[k] > 1 {
						a.auxLeases[k]--
					} else {
						delete(a.auxLeases, k)
					}
				}
				a.auxMu.Unlock()
			})
		}
		return release, nil
	}
	if a.library == nil {
		return func() {}, errors.New("local model library is unavailable")
	}
	_, release, err := a.library.AcquireUseCheckedWithError(piModel)
	return release, err
}

func (a *localModelsCatalogAdapter) LoadModel(ctx context.Context, modelID string) error {
	return a.EnsureLoaded(ctx, modelID)
}

func (a *localModelsCatalogAdapter) UnloadModel(ctx context.Context, modelID string) error {
	if a == nil {
		return errors.New("local model library is unavailable")
	}
	if a.library != nil && a.library.HasAuxiliaryModel(modelID) {
		deadline := time.Now().Add(45 * time.Second)
		if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
			deadline = d
		}
		refusal, answered := a.library.Act(ctx, localmodels.Action{
			Name:  localmodels.ActionUnload,
			Model: modelID,
		}, deadline)
		if !answered {
			return &unifiedgateway.GatewayError{
				Code:    "UNLOAD_TIMEOUT",
				Message: "Timed out waiting for local model unload.",
				Status:  http.StatusGatewayTimeout,
			}
		}
		if refusal != nil {
			return mapLibraryRefusalError(refusal)
		}
		if a.omlxBackend != nil {
			refreshOMLXCatalogSnapshot(ctx, a.omlxBackend())
		}
		return nil
	}
	if a.omlxBackend != nil {
		if b := a.omlxBackend(); b != nil {
			if served, ok := a.resolveOMLXEmbeddingServed(b, modelID); ok {
				keys, _, _ := a.auxEmbeddingKeys(b, modelID)
				if arb := a.memoryArbiter(); arb != nil {
					finishUnload, busyErr := arb.BeginModelUnload(keys)
					if busyErr != nil {
						return &unifiedgateway.GatewayError{
							Code:    localmodels.CodeModelBusy,
							Message: "Model has active inference requests or an unload in progress.",
							Status:  http.StatusConflict,
						}
					}
					defer finishUnload()
				} else {
					a.auxMu.Lock()
					for _, k := range keys {
						if a.auxLeases[k] > 0 || a.auxUnloading[k] > 0 {
							a.auxMu.Unlock()
							return &unifiedgateway.GatewayError{
								Code:    localmodels.CodeModelBusy,
								Message: "Model has active inference requests or an unload in progress.",
								Status:  http.StatusConflict,
							}
						}
					}
					if a.auxUnloading == nil {
						a.auxUnloading = make(map[string]int, len(keys))
					}
					for _, k := range keys {
						a.auxUnloading[k]++
					}
					a.auxMu.Unlock()
					defer func() {
						a.auxMu.Lock()
						for _, k := range keys {
							if a.auxUnloading[k] > 1 {
								a.auxUnloading[k]--
							} else {
								delete(a.auxUnloading, k)
							}
						}
						a.auxMu.Unlock()
					}()
				}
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
		return &unifiedgateway.GatewayError{
			Code:    "UNLOAD_TIMEOUT",
			Message: "Timed out waiting for local model unload.",
			Status:  http.StatusGatewayTimeout,
		}
	}
	if refusal != nil {
		return mapLibraryRefusalError(refusal)
	}
	return nil
}

func (a *localModelsCatalogAdapter) CatalogSnapshot(ctx context.Context, refresh bool) unifiedgateway.CatalogSnapshot {
	if a == nil {
		return unifiedgateway.CatalogSnapshot{
			Available:         false,
			UnavailableReason: "local_models_unavailable",
			Models:            []unifiedgateway.CatalogModelEntry{},
		}
	}
	var snap *wire.LocalModelsSnapshot
	if a.library != nil {
		snap = a.library.Snapshot()
		if snap == nil || refresh {
			refreshCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			refreshed := a.library.Refresh(refreshCtx)
			cancel()
			snap = &refreshed
		}
	}
	entries := make([]unifiedgateway.CatalogModelEntry, 0, 16)
	seen := make(map[string]struct{})
	available := false
	unavailableReason := ""
	if snap != nil {
		available = snap.Available
		if !snap.Available && snap.Reason != nil {
			unavailableReason = strings.TrimSpace(snap.Reason.Code)
		}
		for _, m := range snap.Models {
			id := strings.TrimSpace(m.ID)
			if id == "" {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			info := buildGatewayModelInfo(m, a.library)
			var dl *unifiedgateway.CatalogModelDownload
			if m.Download != nil {
				pct := 0
				if m.Download.TotalBytes > 0 {
					pct = int((m.Download.DoneBytes * 100) / m.Download.TotalBytes)
					if pct > 100 {
						pct = 100
					}
				}
				dl = &unifiedgateway.CatalogModelDownload{
					Step:           m.Download.Step,
					DoneBytes:      m.Download.DoneBytes,
					TotalBytes:     m.Download.TotalBytes,
					BytesPerSecond: m.Download.BytesPerSecond,
					Percent:        pct,
				}
			}
			var modelErr *unifiedgateway.CatalogModelError
			if m.Error != nil {
				modelErr = &unifiedgateway.CatalogModelError{
					Code:   m.Error.Code,
					Detail: m.Error.Detail,
				}
			}
			bestForHost := m.BestForHost != nil && *m.BestForHost
			entries = append(entries, unifiedgateway.CatalogModelEntry{
				ID:            info.ID,
				Name:          info.Name,
				Description:   strings.TrimSpace(m.Description),
				Kind:          info.EffectiveKind(),
				Capabilities:  info.EffectiveCapabilities(),
				State:         m.State,
				Installed:     info.Installed,
				Engine:        info.Engine,
				Quant:         strings.TrimSpace(m.Quant),
				QuantFidelity: strings.TrimSpace(m.QuantFidelity),
				ContextTokens: info.ContextTokens,
				DownloadBytes: m.DownloadBytes,
				MemoryBytes:   m.MemoryBytes,
				VRAMBytes:     info.VRAMBytes,
				Fit:           strings.TrimSpace(m.Fit),
				Downloadable:  m.Availability.Downloadable,
				Recommended:   m.Recommended,
				BestForHost:   bestForHost,
				Vision:        info.Vision,
				Reasoning:     info.Reasoning,
				Download:      dl,
				Error:         modelErr,
			})
		}
	}
	appendAux := func(list []unifiedgateway.ModelInfo) {
		for _, m := range list {
			id := strings.TrimSpace(m.ID)
			if id == "" {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			available = true
			entries = append(entries, unifiedgateway.CatalogModelEntry{
				ID:            id,
				Name:          m.Name,
				Kind:          m.EffectiveKind(),
				Capabilities:  m.EffectiveCapabilities(),
				State:         m.State,
				Installed:     m.Installed,
				Engine:        m.Engine,
				ContextTokens: m.ContextTokens,
				DownloadBytes: m.SizeBytes,
				VRAMBytes:     m.VRAMBytes,
				Downloadable:  false,
				Vision:        m.Vision,
				Reasoning:     m.Reasoning,
			})
		}
	}
	appendAux(a.embeddingModels())
	if a.speech != nil {
		appendAux(a.speech.ListSpeechModels(ctx))
	}
	if a.tts != nil {
		appendAux(a.tts.ListTTSModels(ctx))
	}
	if a.images != nil {
		appendAux(a.images.ListImageModels(ctx))
	}
	return unifiedgateway.CatalogSnapshot{
		Available:         available,
		UnavailableReason: unavailableReason,
		Models:            entries,
	}
}

func (a *localModelsCatalogAdapter) DownloadModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if !localmodels.ValidModelID(id) {
		return &unifiedgateway.GatewayError{
			Code:    "INVALID_MODEL_ID",
			Message: "Invalid model ID.",
			Status:  http.StatusBadRequest,
		}
	}
	if airgap.Enabled() {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, networkactivity.SourceModel, "download", id)
		return &unifiedgateway.GatewayError{
			Code:    "AIRGAP_BLOCKED",
			Message: "Air-Gapped Mode is active: downloading local models from the internet is blocked.",
			Status:  http.StatusForbidden,
		}
	}
	if a == nil || a.library == nil {
		return &unifiedgateway.GatewayError{
			Code:    "LIBRARY_UNAVAILABLE",
			Message: "Local model library is unavailable on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	deadline := time.Now().Add(45 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.library.Act(ctx, localmodels.Action{
		Name:  localmodels.ActionDownload,
		Model: id,
	}, deadline)
	if !answered {
		return &unifiedgateway.GatewayError{
			Code:    "DOWNLOAD_START_TIMEOUT",
			Message: "Timed out waiting for local model download to start.",
			Status:  http.StatusGatewayTimeout,
		}
	}
	if refusal != nil {
		return mapLibraryRefusalError(refusal)
	}
	return nil
}

func (a *localModelsCatalogAdapter) CancelModelDownload(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if !localmodels.ValidModelID(id) {
		return &unifiedgateway.GatewayError{
			Code:    "INVALID_MODEL_ID",
			Message: "Invalid model ID.",
			Status:  http.StatusBadRequest,
		}
	}
	if a == nil || a.library == nil {
		return &unifiedgateway.GatewayError{
			Code:    "LIBRARY_UNAVAILABLE",
			Message: "Local model library is unavailable on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	deadline := time.Now().Add(30 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.library.Act(ctx, localmodels.Action{
		Name:  localmodels.ActionCancel,
		Model: id,
	}, deadline)
	if !answered {
		return &unifiedgateway.GatewayError{
			Code:    "CANCEL_TIMEOUT",
			Message: "Timed out waiting for download cancellation.",
			Status:  http.StatusGatewayTimeout,
		}
	}
	if refusal != nil {
		return mapLibraryRefusalError(refusal)
	}
	return nil
}

func (a *localModelsCatalogAdapter) RemoveModel(ctx context.Context, modelID string) error {
	id := strings.TrimSpace(modelID)
	if !localmodels.ValidModelID(id) {
		return &unifiedgateway.GatewayError{
			Code:    "INVALID_MODEL_ID",
			Message: "Invalid model ID.",
			Status:  http.StatusBadRequest,
		}
	}
	if a == nil || a.library == nil {
		return &unifiedgateway.GatewayError{
			Code:    "LIBRARY_UNAVAILABLE",
			Message: "Local model library is unavailable on this computer.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	deadline := time.Now().Add(45 * time.Second)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	refusal, answered := a.library.RemoveModelIfIdle(ctx, id, deadline)
	if !answered {
		return &unifiedgateway.GatewayError{
			Code:    "REMOVE_TIMEOUT",
			Message: "Timed out waiting for local model removal.",
			Status:  http.StatusGatewayTimeout,
		}
	}
	if refusal != nil {
		return mapLibraryRefusalError(refusal)
	}
	return nil
}

func mapLibraryRefusalError(refusal *wire.LocalModelActionRefusal) error {
	if localmodels.IsMemoryArbiterRefusalCode(refusal.Code) {
		return &unifiedgateway.GatewayError{
			Code:    refusal.Code,
			Message: localmodels.MemoryArbiterSafeMessage(refusal.Code),
			Status:  http.StatusServiceUnavailable,
		}
	}
	status := http.StatusBadRequest
	switch refusal.Code {
	case localmodels.CodeToolNotInstalled:
		status = http.StatusServiceUnavailable
	case localmodels.CodeModelBusy:
		status = http.StatusConflict
	}
	msg := strings.TrimSpace(refusal.Detail)
	if msg == "" {
		msg = refusal.Code
	}
	return &unifiedgateway.GatewayError{
		Code:    refusal.Code,
		Message: msg,
		Status:  status,
	}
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
		if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
			return unifiedgateway.SpeechTranscribeOutput{}, &unifiedgateway.GatewayError{
				Code:    strings.ToLower(arbCode),
				Message: localmodels.MemoryArbiterSafeMessage(arbCode),
				Status:  http.StatusServiceUnavailable,
			}
		}
		var spErr *localmodels.SpeechTranscribeError
		if errors.As(err, &spErr) {
			if localmodels.IsMemoryArbiterRefusalCode(spErr.Code) {
				return unifiedgateway.SpeechTranscribeOutput{}, &unifiedgateway.GatewayError{
					Code:    strings.ToLower(strings.TrimSpace(spErr.Code)),
					Message: localmodels.MemoryArbiterSafeMessage(spErr.Code),
					Status:  http.StatusServiceUnavailable,
				}
			}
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
		if localmodels.IsMemoryArbiterRefusalCode(refusal.Code) {
			return &unifiedgateway.GatewayError{
				Code:    strings.ToUpper(strings.TrimSpace(refusal.Code)),
				Message: localmodels.MemoryArbiterSafeMessage(refusal.Code),
				Status:  http.StatusServiceUnavailable,
			}
		}
		if strings.EqualFold(strings.TrimSpace(refusal.Code), "MEMORY_INSUFFICIENT") {
			return &unifiedgateway.GatewayError{
				Code:    "MEMORY_INSUFFICIENT",
				Message: localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterInsufficientHeadroom),
				Status:  http.StatusServiceUnavailable,
			}
		}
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
		if localmodels.IsMemoryArbiterRefusalCode(refusal.Code) {
			return &unifiedgateway.GatewayError{
				Code:    strings.ToUpper(strings.TrimSpace(refusal.Code)),
				Message: localmodels.MemoryArbiterSafeMessage(refusal.Code),
				Status:  http.StatusServiceUnavailable,
			}
		}
		if strings.EqualFold(strings.TrimSpace(refusal.Code), "MEMORY_INSUFFICIENT") {
			return &unifiedgateway.GatewayError{
				Code:    "MEMORY_INSUFFICIENT",
				Message: localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterInsufficientHeadroom),
				Status:  http.StatusServiceUnavailable,
			}
		}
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
	if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
		return &unifiedgateway.GatewayError{
			Code:    strings.ToLower(arbCode),
			Message: localmodels.MemoryArbiterSafeMessage(arbCode),
			Status:  http.StatusServiceUnavailable,
		}
	}
	var ttsErr *localmodels.TtsSynthesizeError
	if errors.As(err, &ttsErr) {
		if localmodels.IsMemoryArbiterRefusalCode(ttsErr.Code) {
			return &unifiedgateway.GatewayError{
				Code:    strings.ToLower(strings.TrimSpace(ttsErr.Code)),
				Message: localmodels.MemoryArbiterSafeMessage(ttsErr.Code),
				Status:  http.StatusServiceUnavailable,
			}
		}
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

type imageGatewayAdapter struct {
	media *daemon.LocalMediaService
}

func (a *imageGatewayAdapter) ListImageModels(_ context.Context) []unifiedgateway.ModelInfo {
	if a == nil || a.media == nil {
		return nil
	}
	st := a.media.ImageStatus()
	out := make([]unifiedgateway.ModelInfo, 0, len(st.Presets))
	for _, preset := range st.Presets {
		installed := st.Attached || st.PresetAvailability[preset.ID]
		if !installed {
			continue
		}
		state := "idle"
		var vram uint64
		if st.Running && (st.ActiveModel == preset.ID || st.Attached) {
			state = "loaded"
			vram = preset.EstimatedPeakBytes
		}
		out = append(out, unifiedgateway.ModelInfo{
			ID:             preset.ID,
			Name:           preset.Name,
			Kind:           unifiedgateway.ModelKindImageGeneration,
			Capabilities:   []string{unifiedgateway.CapabilityImageGeneration},
			State:          state,
			Engine:         "mflux",
			SizeBytes:      preset.EstimatedDiskBytes,
			VRAMBytes:      vram,
			MaxConcurrency: 1,
			Installed:      true,
		})
	}
	return out
}

func (a *imageGatewayAdapter) GenerateImages(ctx context.Context, req unifiedgateway.ImageGenerateInput) (unifiedgateway.ImageGenerateOutput, error) {
	if a == nil || a.media == nil {
		return unifiedgateway.ImageGenerateOutput{}, &unifiedgateway.GatewayError{
			Code:    "image_generation_unavailable",
			Message: "Local image generation engine is unavailable.",
			Status:  http.StatusServiceUnavailable,
		}
	}
	n := req.N
	if n <= 0 {
		n = 1
	}
	items := make([]unifiedgateway.ImageGenerateItem, 0, n)
	var created int64
	for i := 0; i < n; i++ {
		if ctx.Err() != nil {
			return unifiedgateway.ImageGenerateOutput{}, ctx.Err()
		}
		res, err := a.media.GenerateImage(ctx, multimodal.ImageGenerateRequest{
			Model:  req.ModelID,
			Prompt: req.Prompt,
			Width:  req.Width,
			Height: req.Height,
		})
		if err != nil {
			return unifiedgateway.ImageGenerateOutput{}, mapImageGatewayErr(err)
		}
		if created == 0 && !res.CreatedAt.IsZero() {
			created = res.CreatedAt.Unix()
		}
		items = append(items, unifiedgateway.ImageGenerateItem{
			B64JSON: base64.StdEncoding.EncodeToString(res.ImageBytes),
		})
	}
	if created == 0 {
		created = time.Now().Unix()
	}
	return unifiedgateway.ImageGenerateOutput{
		Created: created,
		Model:   req.ModelID,
		Data:    items,
	}, nil
}

func mapImageGatewayErr(err error) error {
	if arbCode, _, isArb := multimodal.ArbiterErrorCode(err); isArb {
		return &unifiedgateway.GatewayError{
			Code:    strings.ToLower(arbCode),
			Message: localmodels.MemoryArbiterSafeMessage(arbCode),
			Status:  http.StatusServiceUnavailable,
		}
	}
	switch {
	case errors.Is(err, multimodal.ErrMFluxNotInstalled):
		return &unifiedgateway.GatewayError{
			Code:    "image_engine_not_installed",
			Message: err.Error(),
			Status:  http.StatusServiceUnavailable,
		}
	case errors.Is(err, multimodal.ErrUnknownImagePreset):
		return &unifiedgateway.GatewayError{
			Code:    "model_not_found",
			Message: err.Error(),
			Status:  http.StatusNotFound,
		}
	case errors.Is(err, multimodal.ErrInvalidImageRequest):
		return &unifiedgateway.GatewayError{
			Code:    "invalid_request",
			Message: err.Error(),
			Status:  http.StatusBadRequest,
		}
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	default:
		return &unifiedgateway.GatewayError{
			Code:    "image_generation_failed",
			Message: "Local image generation failed.",
			Status:  http.StatusBadGateway,
		}
	}
}

func newDaemonUnifiedGateway(
	stateDir string,
	localModels *localmodels.Library,
	omlxBackend func() *localmodels.OMLXBackend,
	localModelsDir string,
	localSpeech *localmodels.SpeechLibrary,
	localTts *localmodels.TtsLibrary,
	localMedia *daemon.LocalMediaService,
) (*unifiedgateway.Service, http.Handler) {
	var speechProvider unifiedgateway.SpeechProvider
	if localSpeech != nil {
		speechProvider = &speechGatewayAdapter{speech: localSpeech}
	}
	var ttsProvider unifiedgateway.TTSProvider
	if localTts != nil {
		ttsProvider = &ttsGatewayAdapter{tts: localTts}
	}
	var imageProvider unifiedgateway.ImageProvider
	if localMedia != nil {
		imageProvider = &imageGatewayAdapter{media: localMedia}
	}
	var ocrProvider unifiedgateway.OCRProvider
	if strings.TrimSpace(stateDir) != "" {
		ocrProvider = &ocrGatewayAdapter{
			stateDir: stateDir,
			client:   newLoopbackOnlyGatewayClient(65 * time.Second),
		}
	}
	catalog := &localModelsCatalogAdapter{
		library:        localModels,
		omlxBackend:    omlxBackend,
		localModelsDir: localModelsDir,
		speech:         speechProvider,
		tts:            ttsProvider,
		images:         imageProvider,
		localMedia:     localMedia,
	}
	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory: stateDir,
		Catalog:        catalog,
		Speech:         speechProvider,
		TTS:            ttsProvider,
		Images:         imageProvider,
		OCR:            ocrProvider,
		Lifecycle:      catalog,
		LibraryManager: catalog,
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
