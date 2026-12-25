package localmodels

import (
	"context"
	"fmt"
	"slices"
	"strings"
)

// PresetStore returns the Library's shared ModelPresetStore rooted at its
// effective state directory.
func (l *Library) PresetStore() *ModelPresetStore {
	if l == nil {
		return nil
	}
	stateDir := l.effectiveStateDir()
	if stateDir == "" {
		return nil
	}
	store := NewModelPresetStore(stateDir, nil)
	l.mu.Lock()
	l.presetStore = store
	l.mu.Unlock()
	return store
}

// ResolveClampedPresetForModel reads the persisted preset for modelID from the
// shared store, propagates any disk read/parse error, and clamps it against
// current host memory and the model's unclamped native capabilities.
func (l *Library) ResolveClampedPresetForModel(modelID string) (*ModelPreset, ModelPresetCapabilities, error) {
	_, _, caps, _ := resolveModelPresetContext(ModelPresetsHTTPOptions{Library: l}, modelID, "")
	if caps.ReadOnly {
		return nil, caps, nil
	}
	store := l.PresetStore()
	if store == nil {
		return nil, caps, nil
	}
	raw, found, err := store.Get(modelID)
	if err != nil {
		return nil, caps, err
	}
	if !found || raw.IsEmpty() {
		return nil, caps, nil
	}
	clamped, _, err := ClampAndValidateModelPreset(raw, caps)
	if err != nil {
		return nil, caps, err
	}
	if clamped.IsEmpty() {
		return nil, caps, nil
	}
	return &clamped, caps, nil
}

// PresetForModel returns the clamped saved preset for a catalog model ID if
// present and valid.
func (l *Library) PresetForModel(modelID string) (ModelPreset, bool) {
	clamped, _, err := l.ResolveClampedPresetForModel(modelID)
	if err != nil || clamped == nil {
		return ModelPreset{}, false
	}
	return *clamped, true
}

func (l *Library) nextPresetGenerationLocked(id string) uint64 {
	l.nextPresetGen++
	gen := l.nextPresetGen
	if l.activePresetGen == nil {
		l.activePresetGen = make(map[string]uint64)
	}
	l.activePresetGen[id] = gen
	return gen
}

func (l *Library) isPresetGenerationCurrentLocked(id string, gen uint64) bool {
	return gen != 0 && l.activePresetGen != nil && l.activePresetGen[id] == gen
}

// BeginPresetReload allocates a fresh monotonic generation token for modelID
// so late background loads cannot commit after cancellation or rollback.
func (l *Library) BeginPresetReload(modelID string) uint64 {
	if l == nil {
		return 0
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.nextPresetGenerationLocked(id)
}

// AdvancePresetGeneration invalidates any in-flight background load holding an
// older preset generation token for modelID.
func (l *Library) AdvancePresetGeneration(modelID string) uint64 {
	return l.BeginPresetReload(modelID)
}

// InvalidatePresetGenerationIf invalidates expectedGen for modelID only if it
// is still the active generation token, preventing one failed attempt from
// invalidating a newer attempt while keeping activePresetGen bounded.
func (l *Library) InvalidatePresetGenerationIf(modelID string, expectedGen uint64) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" || expectedGen == 0 {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.isPresetGenerationCurrentLocked(id, expectedGen) {
		return false
	}
	if _, hasFrozen := l.activeLoadedPresets[id]; hasFrozen {
		l.nextPresetGenerationLocked(id)
	} else {
		delete(l.activePresetGen, id)
	}
	return true
}

func (l *Library) isPresetGenerationCurrent(modelID string, gen uint64) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.isPresetGenerationCurrentLocked(id, gen)
}

// FreezeLoadedPreset records the active runtime preset snapshot bound to a
// loaded model session (nil means loaded with clean defaults), advancing the
// model's preset generation and decoupling subsequent next_load disk edits
// from the currently running session.
func (l *Library) FreezeLoadedPreset(modelID string, preset *ModelPreset) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	l.nextPresetGenerationLocked(id)
	l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	l.mu.Unlock()
}

// FreezeLoadedPresetIfGeneration records preset for modelID only if gen still
// matches the model's current preset generation. Late completions from
// cancelled or rolled-back reloads return false without mutating frozen state.
func (l *Library) FreezeLoadedPresetIfGeneration(modelID string, gen uint64, preset *ModelPreset) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.isPresetGenerationCurrentLocked(id, gen) {
		return false
	}
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	return true
}

// EnsureLoadedPresetFrozen freezes preset for modelID only if the loaded
// session does not already have a frozen snapshot.
func (l *Library) EnsureLoadedPresetFrozen(modelID string, preset *ModelPreset) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	if _, exists := l.activeLoadedPresets[id]; !exists {
		l.nextPresetGenerationLocked(id)
		l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	}
	l.mu.Unlock()
}

func (l *Library) clearLoadedPresetLocked(id string) {
	if id == "" {
		return
	}
	delete(l.activeLoadedPresets, id)
	delete(l.activePresetGen, id)
}

func (l *Library) clearAllLoadedPresetsLocked() {
	clear(l.activeLoadedPresets)
	clear(l.activePresetGen)
}

// ClearLoadedPreset removes the active loaded session snapshot for modelID and
// releases its generation token when the model unloads or is removed.
func (l *Library) ClearLoadedPreset(modelID string) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	l.clearLoadedPresetLocked(id)
	l.mu.Unlock()
}

// SnapshotLoadedPresets returns a deep copy of all frozen loaded model presets.
func (l *Library) SnapshotLoadedPresets() map[string]*ModelPreset {
	return l.activeLoadedPresetsSnapshot()
}

// SnapshotLoadedPresetEntry returns a deep copy of the single frozen loaded
// preset entry for modelID and whether modelID was tracked.
func (l *Library) SnapshotLoadedPresetEntry(modelID string) (preset *ModelPreset, tracked bool) {
	return l.snapshotLoadedPresetEntry(modelID)
}

// RestoreLoadedPresetEntry restores only modelID's frozen loaded preset entry
// without touching sibling models' frozen sessions.
func (l *Library) RestoreLoadedPresetEntry(modelID string, preset *ModelPreset, tracked bool) {
	l.restoreLoadedPresetEntry(modelID, preset, tracked)
}

// ClearAllLoadedPresets snapshots and removes every frozen loaded model preset
// while clearing generations so late reloads cannot repopulate stale entries.
// It reports the previous snapshot and whether any non-nil preset was cleared.
func (l *Library) ClearAllLoadedPresets() (prev map[string]*ModelPreset, hadNonNil bool) {
	if l == nil {
		return nil, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.activeLoadedPresets) > 0 {
		prev = make(map[string]*ModelPreset, len(l.activeLoadedPresets))
		for k, v := range l.activeLoadedPresets {
			if v != nil && !v.IsEmpty() {
				hadNonNil = true
			}
			prev[k] = cloneModelPresetPtr(v)
		}
	}
	l.clearAllLoadedPresetsLocked()
	return prev, hadNonNil
}

// RestoreLoadedPresets replaces all frozen loaded model presets with prev and
// advances generations so stale background tasks remain fenced.
func (l *Library) RestoreLoadedPresets(prev map[string]*ModelPreset) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.clearAllLoadedPresetsLocked()
	if len(prev) == 0 {
		return
	}
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset, len(prev))
	}
	for k, v := range prev {
		l.nextPresetGenerationLocked(k)
		l.activeLoadedPresets[k] = cloneModelPresetPtr(v)
	}
}

func (l *Library) snapshotLoadedPresetEntry(modelID string) (preset *ModelPreset, tracked bool) {
	if l == nil {
		return nil, false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.activeLoadedPresets == nil {
		return nil, false
	}
	p, ok := l.activeLoadedPresets[id]
	if !ok {
		return nil, false
	}
	return cloneModelPresetPtr(p), true
}

func (l *Library) restoreLoadedPresetEntry(modelID string, preset *ModelPreset, tracked bool) {
	if l == nil {
		return
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !tracked {
		delete(l.activeLoadedPresets, id)
		delete(l.activePresetGen, id)
		return
	}
	l.nextPresetGenerationLocked(id)
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
}

func (l *Library) activeLoadedPresetsSnapshot() map[string]*ModelPreset {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.activeLoadedPresets) == 0 {
		return nil
	}
	out := make(map[string]*ModelPreset, len(l.activeLoadedPresets))
	for k, v := range l.activeLoadedPresets {
		out[k] = cloneModelPresetPtr(v)
	}
	return out
}

// PresetForRuntimeModel resolves the active clamped preset for a loaded local
// model identified by either catalog model ID or Pi selector. When the loaded
// session has a frozen snapshot (including explicit defaults), pending
// next_load edits on disk are ignored until the model reloads. Output
// max_tokens is clamped against the model's effective context window.
func (l *Library) PresetForRuntimeModel(model string) (ModelPreset, bool) {
	if l == nil {
		return ModelPreset{}, false
	}
	trimmed := strings.TrimSpace(model)
	if trimmed == "" {
		return ModelPreset{}, false
	}
	normalized := NormalizeLocalPiModel(trimmed)
	candidateIDs := []string{trimmed}
	var effectiveCtx uint64
	l.mu.Lock()
	if l.current != nil {
		for _, row := range l.current.Models {
			if row.ID == trimmed || sameLocalPiModel(row.PiModel, normalized) {
				if !slices.Contains(candidateIDs, row.ID) {
					candidateIDs = append(candidateIDs, row.ID)
				}
				if effectiveCtx == 0 && row.ContextTokens > 0 {
					effectiveCtx = row.ContextTokens
				}
			}
		}
	}
	for _, spec := range l.specs {
		if spec.Model == trimmed || sameLocalPiModel(spec.PiModel, normalized) {
			if spec.ModelID != "" && !slices.Contains(candidateIDs, spec.ModelID) {
				candidateIDs = append(candidateIDs, spec.ModelID)
			}
			if spec.Model != "" && !slices.Contains(candidateIDs, spec.Model) {
				candidateIDs = append(candidateIDs, spec.Model)
			}
			if spec.ContextTokens > 0 {
				effectiveCtx = spec.ContextTokens
			}
		}
	}
	if _, served, ok := strings.Cut(normalized, "/"); ok && served != "" {
		if !slices.Contains(candidateIDs, served) {
			candidateIDs = append(candidateIDs, served)
		}
	}
	clampForRuntime := func(p ModelPreset) ModelPreset {
		if p.MaxTokens != nil && *p.MaxTokens > 0 {
			ctxWin := effectiveCtx
			if p.ContextLength != nil && *p.ContextLength > 0 {
				ctxWin = *p.ContextLength
			}
			clamped := ClampPresetMaxTokensToContext(*p.MaxTokens, ctxWin)
			p.MaxTokens = &clamped
		}
		return p
	}
	// Check frozen active session snapshots first so apply_now=false edits
	// never leak into an already-loaded model's next inference call.
	for _, id := range candidateIDs {
		if l.activeLoadedPresets != nil {
			if frozen, tracked := l.activeLoadedPresets[id]; tracked {
				out := cloneModelPresetPtr(frozen)
				l.mu.Unlock()
				if out == nil {
					return ModelPreset{}, false
				}
				return clampForRuntime(*out), true
			}
		}
	}
	l.mu.Unlock()

	for _, id := range candidateIDs {
		if preset, ok := l.PresetForModel(id); ok {
			return clampForRuntime(preset), true
		}
	}
	return ModelPreset{}, false
}

// validateAndResolvePresetForToolLoad strictly reads and clamps any persisted
// preset for modelID before a legacy localmodels tool or generic managed
// backend starts unloading or loading. A 0-byte, corrupt, non-object,
// symlinked, or oversized presets file always fails closed with a non-nil error.
func (l *Library) validateAndResolvePresetForToolLoad(modelID string) (*ModelPreset, error) {
	if l == nil {
		return nil, nil
	}
	row, totalMemBytes, caps, _ := resolveModelPresetContext(ModelPresetsHTTPOptions{Library: l}, modelID, "")
	if row != nil && caps.ReadOnly {
		return nil, nil
	}
	store := l.PresetStore()
	if store == nil {
		return nil, nil
	}
	raw, found, err := store.Get(modelID)
	if err != nil {
		return nil, fmt.Errorf("read model preset for %s: %w", modelID, err)
	}
	if !found || raw.IsEmpty() {
		return nil, nil
	}
	clampCaps := caps
	if clampCaps.ReadOnly {
		// Pre-snapshot load on an installed managed tool: validate against
		// managed llama.cpp bounds so corrupt presets never silently pass.
		clampCaps = ResolveModelPresetCapabilities("llama.cpp", true, totalMemBytes, 0, modelID)
	}
	clamped, _, err := ClampAndValidateModelPreset(raw, clampCaps)
	if err != nil {
		return nil, fmt.Errorf("validate model preset for %s: %w", modelID, err)
	}
	if clamped.IsEmpty() {
		return nil, nil
	}
	return &clamped, nil
}

// applyModelPresetBeforeBackendLoad strictly validates persisted presets for
// any managed LoadableBackend and, for managed oMLX backends, merges process
// limits onto the backend's pure global tuning baseline before LoadModel runs.
func (l *Library) applyModelPresetBeforeBackendLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	allowRestart bool,
) (*ModelPreset, error) {
	if omlx, ok := backend.(*OMLXBackend); ok {
		return l.applyModelPresetBeforeOMLXLoad(ctx, modelID, omlx, allowRestart)
	}
	return l.validateAndResolvePresetForToolLoad(modelID)
}

// applyExplicitPresetBeforeBackendLoad applies an immutable caller-bound
// candidate preset (or nil for clean defaults) directly without re-reading
// disk, ensuring queued immediate operations cannot silently load a later
// deferred disk edit while still reporting their original candidate.
func (l *Library) applyExplicitPresetBeforeBackendLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	candidate *ModelPreset,
	allowRestart bool,
) (*ModelPreset, error) {
	var clamped *ModelPreset
	if omlx, ok := backend.(*OMLXBackend); ok && omlx != nil {
		if !omlx.IsManaged() {
			return nil, nil
		}
		if candidate != nil && !candidate.IsEmpty() {
			directCaps := ResolveModelPresetCapabilities(
				EngineOMLX,
				true,
				omlx.Config().TotalMemoryBytes,
				omlx.NativeContextTokens(modelID),
				modelID,
			)
			normalized, _, clampErr := ClampAndValidateModelPreset(*candidate, directCaps)
			if clampErr != nil {
				return nil, fmt.Errorf("validate model preset for %s: %w", modelID, clampErr)
			}
			if !normalized.IsEmpty() {
				clamped = &normalized
			}
		}
		if err := omlx.ApplyEffectivePresetBeforeLoad(ctx, l.environment, modelID, clamped, allowRestart, OMLXRestartTuningOptions{}); err != nil {
			return nil, err
		}
		return clamped, nil
	}
	if candidate != nil && !candidate.IsEmpty() {
		clamped = cloneModelPresetPtr(candidate)
	}
	return clamped, nil
}

// applyModelPresetBeforeOMLXLoad resolves and clamps the preset for modelID
// (or nil for clean defaults) and merges it against the managed oMLX backend's
// current global tuning baseline before LoadModel executes. Context overrides
// stay isolated per model while process-level memory/KV limits apply to the
// shared backend. Any disk-read or backend restart failure fails closed.
func (l *Library) applyModelPresetBeforeOMLXLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	allowRestart bool,
) (*ModelPreset, error) {
	omlx, ok := backend.(*OMLXBackend)
	if !ok || omlx == nil || !omlx.IsManaged() {
		return nil, nil
	}
	store := l.PresetStore()
	var clamped *ModelPreset
	if store != nil {
		raw, found, readErr := store.Get(modelID)
		if readErr != nil {
			return nil, fmt.Errorf("read/clamp model preset for %s: %w", modelID, readErr)
		}
		if found && !raw.IsEmpty() {
			directCaps := ResolveModelPresetCapabilities(
				EngineOMLX,
				true,
				omlx.Config().TotalMemoryBytes,
				omlx.NativeContextTokens(modelID),
				modelID,
			)
			normalized, _, clampErr := ClampAndValidateModelPreset(raw, directCaps)
			if clampErr != nil {
				return nil, fmt.Errorf("read/clamp model preset for %s: %w", modelID, clampErr)
			}
			if !normalized.IsEmpty() {
				clamped = &normalized
			}
		}
	}
	if err := omlx.ApplyEffectivePresetBeforeLoad(ctx, l.environment, modelID, clamped, allowRestart, OMLXRestartTuningOptions{}); err != nil {
		return nil, err
	}
	return clamped, nil
}
