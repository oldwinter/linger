package localmodels

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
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
	return NewModelPresetStore(stateDir, nil)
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

// LoadedPresetSnapshot pairs a frozen active preset snapshot with the
// monotonic preset generation token active when the snapshot was captured.
type LoadedPresetSnapshot struct {
	Preset *ModelPreset
	Gen    uint64
}

// PresetReloadResult returns the exact generation and per-backend tuning/context
// tokens produced by a reload attempt so callers can perform atomic CAS
// rollback without overwriting a subsequent unload or fresh load.
type PresetReloadResult struct {
	PresetGen    uint64
	GenAllocated bool
	Superseded   bool
	OMLXCtxGen   map[*OMLXBackend]uint64
	OMLXTuning   map[*OMLXBackend]OMLXTuningApplyResult
}

type presetReloadCapture struct {
	mu             sync.Mutex
	omlxCtxGen     map[*OMLXBackend]uint64
	omlxTuning     map[*OMLXBackend]OMLXTuningApplyResult
	invalidated    bool
	postFailureGen uint64
	superseded     bool
}

func (c *presetReloadCapture) recordOMLX(omlx *OMLXBackend, res OMLXTuningApplyResult) {
	if c == nil || omlx == nil {
		return
	}
	c.mu.Lock()
	if res.CtxGen != 0 {
		if c.omlxCtxGen == nil {
			c.omlxCtxGen = make(map[*OMLXBackend]uint64, 1)
		}
		c.omlxCtxGen[omlx] = res.CtxGen
	}
	if res.Mutated {
		if c.omlxTuning == nil {
			c.omlxTuning = make(map[*OMLXBackend]OMLXTuningApplyResult, 1)
		}
		c.omlxTuning[omlx] = res
	}
	c.mu.Unlock()
}

func (c *presetReloadCapture) recordInvalidation(postGen uint64, superseded bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.invalidated = true
	c.postFailureGen = postGen
	c.superseded = superseded
	c.mu.Unlock()
}

func (c *presetReloadCapture) copyInto(out *PresetReloadResult) (invalidated bool, postGen uint64, superseded bool) {
	if c == nil || out == nil {
		return false, 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.omlxCtxGen) > 0 {
		out.OMLXCtxGen = make(map[*OMLXBackend]uint64, len(c.omlxCtxGen))
		for k, v := range c.omlxCtxGen {
			out.OMLXCtxGen[k] = v
		}
	}
	if len(c.omlxTuning) > 0 {
		out.OMLXTuning = make(map[*OMLXBackend]OMLXTuningApplyResult, len(c.omlxTuning))
		for k, v := range c.omlxTuning {
			out.OMLXTuning[k] = v
		}
	}
	return c.invalidated, c.postFailureGen, c.superseded
}

// InvalidatePresetGenerationIf invalidates expectedGen for modelID only if it
// is still the active generation token, preventing one failed attempt from
// invalidating a newer attempt while keeping activePresetGen bounded.
func (l *Library) InvalidatePresetGenerationIf(modelID string, expectedGen uint64) bool {
	_, ok := l.invalidatePresetGenerationIfWithNext(modelID, expectedGen)
	return ok
}

func (l *Library) invalidatePresetGenerationIfWithNext(modelID string, expectedGen uint64) (nextGen uint64, ok bool) {
	if l == nil {
		return 0, false
	}
	id := strings.TrimSpace(modelID)
	if id == "" || expectedGen == 0 {
		return 0, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.isPresetGenerationCurrentLocked(id, expectedGen) {
		return 0, false
	}
	if _, hasFrozen := l.activeLoadedPresets[id]; hasFrozen {
		return l.nextPresetGenerationLocked(id), true
	}
	delete(l.activePresetGen, id)
	return 0, true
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
// session does not already have a frozen snapshot. It never overwrites an
// in-flight reload's non-zero preset generation so concurrent deferred edits
// cannot self-cancel a reload in progress.
func (l *Library) EnsureLoadedPresetFrozen(modelID string, preset *ModelPreset) {
	_ = l.EnsureLoadedPresetFrozenWithGen(modelID, preset)
}

// EnsureLoadedPresetFrozenWithGen behaves like EnsureLoadedPresetFrozen and
// returns the model's current active preset generation under l.mu.
func (l *Library) EnsureLoadedPresetFrozenWithGen(modelID string, preset *ModelPreset) uint64 {
	if l == nil {
		return 0
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	if _, exists := l.activeLoadedPresets[id]; !exists {
		if l.activePresetGen == nil || l.activePresetGen[id] == 0 {
			l.nextPresetGenerationLocked(id)
		}
		l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	} else if l.activePresetGen == nil || l.activePresetGen[id] == 0 {
		l.nextPresetGenerationLocked(id)
	}
	return l.activePresetGen[id]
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

// SnapshotLoadedPresetsWithGen returns a deep copy of all frozen loaded model
// presets along with each entry's current preset generation under l.mu.
func (l *Library) SnapshotLoadedPresetsWithGen() map[string]LoadedPresetSnapshot {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.activeLoadedPresets) == 0 {
		return nil
	}
	out := make(map[string]LoadedPresetSnapshot, len(l.activeLoadedPresets))
	for k, v := range l.activeLoadedPresets {
		out[k] = LoadedPresetSnapshot{
			Preset: cloneModelPresetPtr(v),
			Gen:    l.activePresetGen[k],
		}
	}
	return out
}

// SnapshotLoadedPresetEntry returns a deep copy of the single frozen loaded
// preset entry for modelID and whether modelID was tracked.
func (l *Library) SnapshotLoadedPresetEntry(modelID string) (preset *ModelPreset, tracked bool) {
	snap, ok := l.SnapshotLoadedPresetEntryWithGen(modelID)
	return snap.Preset, ok
}

// SnapshotLoadedPresetEntryWithGen returns a deep copy of the single frozen
// loaded preset entry and its current generation under l.mu.
func (l *Library) SnapshotLoadedPresetEntryWithGen(modelID string) (LoadedPresetSnapshot, bool) {
	if l == nil {
		return LoadedPresetSnapshot{}, false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return LoadedPresetSnapshot{}, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.activeLoadedPresets == nil {
		return LoadedPresetSnapshot{}, false
	}
	p, ok := l.activeLoadedPresets[id]
	if !ok {
		return LoadedPresetSnapshot{}, false
	}
	return LoadedPresetSnapshot{
		Preset: cloneModelPresetPtr(p),
		Gen:    l.activePresetGen[id],
	}, true
}

// RestoreLoadedPresetEntryIfGen restores only modelID's frozen loaded preset
// entry inside l.mu ONLY when modelID's current session state still matches
// (expectedGen, expectAbsent). When expectAbsent is true (expectedGen == 0),
// restore succeeds only if modelID still has no active generation and no
// frozen entry; otherwise restore succeeds only if activePresetGen[modelID] ==
// expectedGen. A subsequent unload or fresh load changes the generation and
// prevents stale transaction rollbacks from overwriting the newer session.
func (l *Library) RestoreLoadedPresetEntryIfGen(
	modelID string,
	expectedGen uint64,
	expectAbsent bool,
	preset *ModelPreset,
	tracked bool,
) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	curGen := l.activePresetGen[id]
	_, hasFrozen := l.activeLoadedPresets[id]
	if expectAbsent {
		if curGen != 0 || hasFrozen {
			return false
		}
	} else {
		if expectedGen == 0 || curGen != expectedGen {
			return false
		}
	}
	if !tracked {
		delete(l.activeLoadedPresets, id)
		delete(l.activePresetGen, id)
		return true
	}
	l.nextPresetGenerationLocked(id)
	if l.activeLoadedPresets == nil {
		l.activeLoadedPresets = make(map[string]*ModelPreset)
	}
	l.activeLoadedPresets[id] = cloneModelPresetPtr(preset)
	return true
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
	target := DirectPiModelSpec{PiModel: normalized, Model: trimmed}
	if _, served, ok := strings.Cut(normalized, "/"); ok && served != "" {
		target.Model = served
	}
	var effectiveCtx uint64
	l.mu.Lock()
	if l.current != nil {
		for _, row := range l.current.Models {
			if row.ID == trimmed || sameLocalPiModel(row.PiModel, normalized) {
				target.ModelID = row.ID
				effectiveCtx = row.ContextTokens
				break
			}
		}
	}
	for _, spec := range l.specs {
		if spec.ModelID != trimmed && !sameLocalPiModel(canonicalSpecPiModel(spec), normalized) {
			continue
		}
		if target.ModelID == "" {
			target.ModelID = spec.ModelID
		}
		if spec.ContextTokens > 0 {
			effectiveCtx = spec.ContextTokens
		}
		break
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
	if frozen, tracked := lookupPresetForSpec(l.activeLoadedPresets, target); tracked {
		out := cloneModelPresetPtr(frozen)
		l.mu.Unlock()
		if out == nil {
			return ModelPreset{}, false
		}
		return clampForRuntime(*out), true
	}
	l.mu.Unlock()

	for _, id := range presetKeysForSpec(target) {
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

func (l *Library) isModelVLM(modelID string) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	if snap := l.Snapshot(); snap != nil {
		for i := range snap.Models {
			if snap.Models[i].ID == id {
				return isLocalModelRowVLM(&snap.Models[i])
			}
		}
	}
	for _, spec := range l.Specs() {
		if spec.ModelID == id || spec.Model == id {
			return spec.Vision
		}
	}
	return false
}

func (l *Library) validateOMLXModelPresetWithLiveConflicts(
	ctx context.Context,
	omlx *OMLXBackend,
	modelID string,
	raw ModelPreset,
	skipLiveProbe bool,
) (*ModelPreset, ModelPresetCapabilities, uint64, bool, error) {
	directCaps := ApplyModelVisionCapability(ResolveModelPresetCapabilities(
		EngineOMLX,
		true,
		omlx.Config().TotalMemoryBytes,
		omlx.NativeContextTokens(modelID),
		modelID,
	), l.isModelVLM(modelID))
	if raw.IsEmpty() {
		return nil, directCaps, 0, false, nil
	}
	var (
		validatedGen    uint64
		hasValidatedGen bool
	)
	if !skipLiveProbe && presetEnablesMutuallyExclusiveFeature(raw) {
		snap := omlx.ProbeModelLiveConflicts(ctx, modelID)
		directCaps = ApplyModelOMLXLiveConflictSnapshot(directCaps, snap, true)
		if snap.Readable {
			validatedGen = snap.ProcessGeneration
			hasValidatedGen = true
		}
	}
	normalized, _, clampErr := ClampAndValidateModelPreset(raw, directCaps)
	if clampErr != nil {
		return nil, directCaps, validatedGen, hasValidatedGen, clampErr
	}
	if normalized.IsEmpty() {
		return nil, directCaps, validatedGen, hasValidatedGen, nil
	}
	return &normalized, directCaps, validatedGen, hasValidatedGen, nil
}

func isOMLXRecoverablePreloadError(err error, omlx *OMLXBackend) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, errOMLXProcessExited) ||
		errors.Is(err, errOMLXGenerationChanged) ||
		(omlx != nil && omlx.NeedsManagedRecovery())
}

// applyExplicitPresetBeforeBackendLoad applies an immutable caller-bound
// candidate preset (or nil for clean defaults) directly without re-reading
// disk, ensuring queued immediate operations cannot silently load a later
// deferred disk edit while still reporting their original candidate. When
// preAppliedOMLX is true, it always verifies that omlx.TuningEpoch() still
// equals preAppliedOMLXEpoch (including when preAppliedOMLXEpoch == 0 on a
// no-op pre-apply) so a queued attempt never overwrites a newer sibling
// ActionLoad owner.
func (l *Library) applyExplicitPresetBeforeBackendLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	candidate *ModelPreset,
	allowRestart bool,
	preAppliedOMLX bool,
	preAppliedOMLXEpoch uint64,
) (*ModelPreset, *OMLXBackend, OMLXTuningApplyResult, error) {
	var clamped *ModelPreset
	if omlx, ok := backend.(*OMLXBackend); ok && omlx != nil {
		if !omlx.IsManaged() {
			return nil, nil, OMLXTuningApplyResult{}, nil
		}
		if !preAppliedOMLX && omlx.NeedsManagedRecovery() {
			if recErr := omlx.EnsureManagedProcessReady(ctx); recErr != nil {
				return nil, omlx, OMLXTuningApplyResult{}, fmt.Errorf("recover managed oMLX before preset apply for %s: %w", modelID, recErr)
			}
		}
		var (
			attempted       ModelPreset
			validatedCaps   ModelPresetCapabilities
			validatedGen    uint64
			hasValidatedGen bool
		)
		if candidate != nil && !candidate.IsEmpty() {
			attempted = cloneModelPreset(*candidate)
			validated, caps, gen, hasGen, clampErr := l.validateOMLXModelPresetWithLiveConflicts(ctx, omlx, modelID, attempted, preAppliedOMLX)
			if clampErr != nil {
				return nil, omlx, OMLXTuningApplyResult{}, fmt.Errorf("validate model preset for %s: %w", modelID, clampErr)
			}
			clamped = validated
			validatedCaps = caps
			validatedGen = gen
			hasValidatedGen = hasGen
		}
		if preAppliedOMLX {
			var targetCtx uint64
			if clamped != nil && clamped.ContextLength != nil && *clamped.ContextLength > 0 {
				targetCtx = *clamped.ContextLength
			}
			ctxGen, verifyErr := omlx.VerifyTuningEpochAndSetModelContext(modelID, preAppliedOMLXEpoch, targetCtx)
			if verifyErr != nil {
				return nil, omlx, OMLXTuningApplyResult{}, fmt.Errorf("verify shared oMLX tuning for %s: %w", modelID, verifyErr)
			}
			return clamped, omlx, OMLXTuningApplyResult{
				Applied: true,
				Epoch:   preAppliedOMLXEpoch,
				CtxGen:  ctxGen,
			}, nil
		}
		applyRes, err := omlx.ApplyEffectivePresetBeforeLoadWithToken(ctx, l.environment, modelID, clamped, allowRestart, OMLXRestartTuningOptions{})
		if err != nil {
			return nil, omlx, OMLXTuningApplyResult{}, err
		}
		if candidate != nil && !candidate.IsEmpty() && hasValidatedGen && (applyRes.CfgChanged || omlx.CurrentProcessGeneration() != validatedGen) {
			validated, caps, gen, hasGen, revalErr := l.validateOMLXModelPresetWithLiveConflicts(ctx, omlx, modelID, attempted, false)
			if revalErr != nil {
				return nil, omlx, applyRes, fmt.Errorf("revalidate model preset after oMLX restart for %s: %w", modelID, revalErr)
			}
			clamped = validated
			validatedCaps = caps
			validatedGen = gen
			hasValidatedGen = hasGen
		}
		var prevTrackedPtr *ModelPreset
		if tracked, ok := omlx.trackedAppliedV2Preset(modelID); ok {
			copied := cloneModelPreset(tracked)
			prevTrackedPtr = &copied
		}
		v2Report, v2Err := omlx.ApplyModelPresetV2SettingsForGeneration(ctx, modelID, clamped, nil, OMLXV2ExplicitClears{}, validatedGen, hasValidatedGen)
		if isOMLXRecoverablePreloadError(v2Err, omlx) {
			if recErr := omlx.EnsureManagedProcessReady(ctx); recErr != nil {
				return nil, omlx, applyRes, fmt.Errorf("recover managed oMLX after unexpected exit for %s: %w", modelID, recErr)
			}
			if candidate != nil && !candidate.IsEmpty() {
				validated, caps, gen, hasGen, clampErr := l.validateOMLXModelPresetWithLiveConflicts(ctx, omlx, modelID, attempted, false)
				if clampErr != nil {
					return nil, omlx, applyRes, fmt.Errorf("revalidate model preset after oMLX recovery for %s: %w", modelID, clampErr)
				}
				clamped = validated
				validatedCaps = caps
				validatedGen = gen
				hasValidatedGen = hasGen
			}
			applyRes, err = omlx.ApplyEffectivePresetBeforeLoadWithToken(ctx, l.environment, modelID, clamped, allowRestart, OMLXRestartTuningOptions{})
			if err != nil {
				return nil, omlx, OMLXTuningApplyResult{}, err
			}
			if candidate != nil && !candidate.IsEmpty() && hasValidatedGen && (applyRes.CfgChanged || omlx.CurrentProcessGeneration() != validatedGen) {
				validated, caps, gen, hasGen, revalErr := l.validateOMLXModelPresetWithLiveConflicts(ctx, omlx, modelID, attempted, false)
				if revalErr != nil {
					return nil, omlx, applyRes, fmt.Errorf("revalidate model preset after oMLX tuning restart for %s: %w", modelID, revalErr)
				}
				clamped = validated
				validatedCaps = caps
				validatedGen = gen
				hasValidatedGen = hasGen
			}
			v2Report, v2Err = omlx.ApplyModelPresetV2SettingsForGeneration(ctx, modelID, clamped, nil, OMLXV2ExplicitClears{}, validatedGen, hasValidatedGen)
		}
		if v2Err != nil {
			slog.Warn("local_models.omlx_preset_v2_preload_failed", "model", modelID, "error", redact.Text(v2Err.Error()))
			return nil, omlx, applyRes, fmt.Errorf("apply omlx v2 preset settings for %s: %w", modelID, v2Err)
		}
		if v2Report.Degraded {
			slog.Warn("local_models.omlx_preset_v2_degraded", "model", modelID, "unsupported_fields", v2Report.UnsupportedFields)
			if clamped != nil {
				stripped := StripUnsupportedPresetFields(*clamped, nil, v2Report.UnsupportedFields)
				if stripped.IsEmpty() {
					clamped = nil
				} else {
					clamped = &stripped
				}
			}
			if store := l.PresetStore(); store != nil {
				persistCaps := ApplyModelVisionCapability(ResolveModelPresetCapabilities(
					EngineOMLX,
					true,
					omlx.Config().TotalMemoryBytes,
					omlx.NativeContextTokens(modelID),
					modelID,
				), l.isModelVLM(modelID))
				persistCaps.HasActiveLoRA = validatedCaps.HasActiveLoRA
				persistCaps.MoEOffloadEnabled = validatedCaps.MoEOffloadEnabled
				persistCaps.HasActiveSpeculative = validatedCaps.HasActiveSpeculative
				if _, _, stripErr := store.StripUnsupportedFieldsForModelIfUnchanged(
					modelID,
					attempted,
					0,
					false,
					v2Report.UnsupportedFields,
					persistCaps,
				); stripErr != nil {
					if len(v2Report.AppliedGroups) > 0 {
						if _, compErr := omlx.CompensateModelPresetV2Groups(ctx, modelID, prevTrackedPtr, v2Report.AppliedGroups); compErr != nil {
							return nil, omlx, applyRes, fmt.Errorf("persist degraded preset for %s: %w (v2 rollback failed: %w)", modelID, stripErr, compErr)
						}
					}
					return nil, omlx, applyRes, fmt.Errorf("persist degraded preset for %s: %w", modelID, stripErr)
				}
			}
		}
		return clamped, omlx, applyRes, nil
	}
	if candidate != nil && !candidate.IsEmpty() {
		clamped = cloneModelPresetPtr(candidate)
	}
	return clamped, nil, OMLXTuningApplyResult{}, nil
}

// applyModelPresetBeforeOMLXLoad resolves and clamps the preset for modelID
// (or nil for clean defaults) and merges it against the managed oMLX backend's
// current global tuning baseline before LoadModel executes. Unexpected-exit
// recovery and any tuning restart complete BEFORE live conflict validation and
// generation-pinned settings PUT so process tuning, conflict validation, PUT,
// and the frozen active preset ALWAYS correspond to the exact same revision.
func (l *Library) applyModelPresetBeforeOMLXLoad(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	allowRestart bool,
) (*ModelPreset, error) {
	return l.applyModelPresetBeforeOMLXLoadWithOptions(ctx, modelID, backend, allowRestart, OMLXRestartTuningOptions{})
}

func (l *Library) applyModelPresetBeforeOMLXLoadWithOptions(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	allowRestart bool,
	restartOpts OMLXRestartTuningOptions,
) (*ModelPreset, error) {
	omlx, ok := backend.(*OMLXBackend)
	if !ok || omlx == nil || !omlx.IsManaged() {
		return nil, nil
	}
	store := l.PresetStore()
	readAndValidateLatest := func() (*ModelPreset, ModelPreset, ModelPresetCapabilities, uint64, bool, uint64, bool, error) {
		if store == nil {
			return nil, ModelPreset{}, ModelPresetCapabilities{}, 0, false, 0, false, nil
		}
		raw, found, seq, readErr := store.GetWithSeq(modelID)
		if readErr != nil {
			return nil, ModelPreset{}, ModelPresetCapabilities{}, 0, false, 0, false, fmt.Errorf("read/clamp model preset for %s: %w", modelID, readErr)
		}
		if !found || raw.IsEmpty() {
			return nil, ModelPreset{}, ModelPresetCapabilities{}, seq, true, 0, false, nil
		}
		validated, caps, gen, hasGen, clampErr := l.validateOMLXModelPresetWithLiveConflicts(ctx, omlx, modelID, raw, false)
		if clampErr != nil {
			return nil, ModelPreset{}, caps, seq, true, gen, hasGen, fmt.Errorf("read/clamp model preset for %s: %w", modelID, clampErr)
		}
		return validated, raw, caps, seq, true, gen, hasGen, nil
	}

	const maxPreloadRevisionAttempts = 4
	var (
		clamped         *ModelPreset
		attempted       ModelPreset
		validatedCaps   ModelPresetCapabilities
		expectedSeq     uint64
		hasExpectedSeq  bool
		validatedGen    uint64
		hasValidatedGen bool
		v2Report        OMLXSettingsApplyReport
		prevTrackedPtr  *ModelPreset
		converged       bool
	)
	for attempt := 0; attempt < maxPreloadRevisionAttempts; attempt++ {
		if omlx.NeedsManagedRecovery() {
			if recErr := omlx.EnsureManagedProcessReady(ctx); recErr != nil {
				return nil, fmt.Errorf("recover managed oMLX before preset apply for %s: %w", modelID, recErr)
			}
		}
		var err error
		clamped, attempted, validatedCaps, expectedSeq, hasExpectedSeq, validatedGen, hasValidatedGen, err = readAndValidateLatest()
		if err != nil {
			return nil, err
		}
		applyRes, applyErr := omlx.ApplyEffectivePresetBeforeLoadWithToken(ctx, l.environment, modelID, clamped, allowRestart, restartOpts)
		if applyErr != nil {
			return nil, applyErr
		}
		if applyRes.CfgChanged || (hasValidatedGen && omlx.CurrentProcessGeneration() != validatedGen) {
			// If a newer deferred preset revision arrived while tuning restarted
			// oMLX, re-run the entire tuning + conflict check + PUT cycle as ONE
			// atomic revision unit so process memory/context limits and applied
			// settings never split across revisions A and B.
			if store != nil && hasExpectedSeq {
				_, _, curSeq, seqErr := store.GetWithSeq(modelID)
				if seqErr != nil {
					return nil, fmt.Errorf("read/clamp model preset for %s: %w", modelID, seqErr)
				}
				if curSeq != expectedSeq {
					continue
				}
			}
			// Same revision: revalidate live conflicts for the SAME revision on
			// the new generation before issuing PUT.
			if !attempted.IsEmpty() {
				validated, caps, gen, hasGen, clampErr := l.validateOMLXModelPresetWithLiveConflicts(ctx, omlx, modelID, attempted, false)
				if clampErr != nil {
					return nil, fmt.Errorf("read/clamp model preset for %s: %w", modelID, clampErr)
				}
				clamped = validated
				validatedCaps = caps
				validatedGen = gen
				hasValidatedGen = hasGen
			}
		}

		prevTrackedPtr = nil
		if tracked, ok := omlx.trackedAppliedV2Preset(modelID); ok {
			copied := cloneModelPreset(tracked)
			prevTrackedPtr = &copied
		}
		var v2Err error
		v2Report, v2Err = omlx.ApplyModelPresetV2SettingsForGeneration(ctx, modelID, clamped, nil, OMLXV2ExplicitClears{}, validatedGen, hasValidatedGen)
		if isOMLXRecoverablePreloadError(v2Err, omlx) {
			continue
		}
		if v2Err != nil {
			slog.Warn("local_models.omlx_preset_v2_preload_failed", "model", modelID, "error", redact.Text(v2Err.Error()))
			return nil, fmt.Errorf("apply omlx v2 preset settings for %s: %w", modelID, v2Err)
		}
		converged = true
		break
	}
	if !converged {
		return nil, fmt.Errorf("model preset revision did not converge for %s after %d attempts", modelID, maxPreloadRevisionAttempts)
	}
	if v2Report.Degraded {
		slog.Warn("local_models.omlx_preset_v2_degraded", "model", modelID, "unsupported_fields", v2Report.UnsupportedFields)
		if clamped != nil {
			stripped := StripUnsupportedPresetFields(*clamped, nil, v2Report.UnsupportedFields)
			if stripped.IsEmpty() {
				clamped = nil
			} else {
				clamped = &stripped
			}
		}
		if store != nil {
			persistCaps := ApplyModelVisionCapability(ResolveModelPresetCapabilities(
				EngineOMLX,
				true,
				omlx.Config().TotalMemoryBytes,
				omlx.NativeContextTokens(modelID),
				modelID,
			), l.isModelVLM(modelID))
			persistCaps.HasActiveLoRA = validatedCaps.HasActiveLoRA
			persistCaps.MoEOffloadEnabled = validatedCaps.MoEOffloadEnabled
			persistCaps.HasActiveSpeculative = validatedCaps.HasActiveSpeculative
			if _, _, stripErr := store.StripUnsupportedFieldsForModelIfUnchanged(
				modelID,
				attempted,
				expectedSeq,
				hasExpectedSeq,
				v2Report.UnsupportedFields,
				persistCaps,
			); stripErr != nil {
				if len(v2Report.AppliedGroups) > 0 {
					if _, compErr := omlx.CompensateModelPresetV2Groups(ctx, modelID, prevTrackedPtr, v2Report.AppliedGroups); compErr != nil {
						return nil, fmt.Errorf("persist degraded preset for %s: %w (v2 rollback failed: %w)", modelID, stripErr, compErr)
					}
				}
				return nil, fmt.Errorf("persist degraded preset for %s: %w", modelID, stripErr)
			}
		}
	}
	return clamped, nil
}
