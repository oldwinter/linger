package localmodels

import (
	"context"
	"errors"
	"strings"
	"sync"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type resolvedAuxiliaryModel struct {
	found    bool
	loaded   bool
	canonID  string
	servedID string
	pinned   bool
	entry    OMLXEmbeddingModel
	backend  LocalModelBackend
}

type resolvedModelUnloadTarget struct {
	role        LocalModelRole
	canonicalID string
	reserveKeys []string
	backend     IdleUnloadableBackend
	engine      string
}

type auxiliaryEmbeddingUnloader struct {
	backend     IdleUnloadableBackend
	auxBackend  AuxiliaryUnloadableBackend
	servedModel string
}

func (u auxiliaryEmbeddingUnloader) HandlesModel(wire.LocalModel) bool { return true }

func (u auxiliaryEmbeddingUnloader) UnloadModel(ctx context.Context, _ string) error {
	if u.auxBackend != nil {
		return u.auxBackend.UnloadAuxiliaryModel(ctx, u.servedModel)
	}
	return u.backend.UnloadModel(ctx, u.servedModel)
}

func canonicalEmbeddingModelID(em OMLXEmbeddingModel) string {
	if id := strings.TrimSpace(em.ID); id != "" {
		return id
	}
	served := strings.TrimSpace(em.ServedModel)
	if norm := NormalizeOMLXModelID(served); norm != "" {
		return norm
	}
	return served
}

func isAuxiliaryModelPinnedOnBackend(backend LocalModelBackend, canonID, servedID string) bool {
	if backend == nil {
		return false
	}
	canon := strings.TrimSpace(canonID)
	served := strings.TrimSpace(servedID)
	if servedPinned, ok := backend.(interface{ IsAuxiliaryServedModelPinned(string) bool }); ok && served != "" {
		return servedPinned.IsAuxiliaryServedModelPinned(served)
	}
	if auxPinned, ok := backend.(AuxiliaryPinnedModelBackend); ok {
		if served != "" && auxPinned.IsAuxiliaryModelPinned(served) {
			return true
		}
		if canon != "" && canon != served && auxPinned.IsAuxiliaryModelPinned(canon) {
			return true
		}
		return false
	}
	if pinned, ok := backend.(PinnedModelBackend); ok {
		if canon != "" && pinned.IsModelPinned(canon) {
			return true
		}
		if served != "" && served != canon && pinned.IsModelPinned(served) {
			return true
		}
	}
	return false
}

// ResolveBackendEmbeddingModel resolves rawID against an embedding provider
// (and optional *OMLXBackend runtime descriptor fallback) using single-boundary
// selector parsing:
//  1. Literal published canonical IDs (em.ID) always take precedence over any
//     "omlx-embed:" prefix stripping.
//  2. Literal raw ServedModel matches succeed only when unique, non-ambiguous
//     within the auxiliary catalog, and (unless explicitAuxRole is true) not
//     owned by a primary chat model.
//  3. When allowSelectorPrefix is true and no literal match succeeded, a single
//     leading "omlx-embed:" prefix is stripped at most once and resolved
//     literally in the auxiliary role (never stripping a second prefix).
func ResolveBackendEmbeddingModel(
	backend any,
	entries []OMLXEmbeddingModel,
	rawID string,
	allowSelectorPrefix bool,
	explicitAuxRole bool,
) (OMLXEmbeddingModel, string, string, bool) {
	trimmed := strings.TrimSpace(rawID)
	if trimmed == "" {
		return OMLXEmbeddingModel{}, "", "", false
	}
	var owner AuxiliaryOwnershipBackend
	if backend != nil {
		owner, _ = backend.(AuxiliaryOwnershipBackend)
	}
	resolveLiteral := func(target string, auxScoped bool) (OMLXEmbeddingModel, string, string, bool) {
		t := strings.TrimSpace(target)
		if t == "" {
			return OMLXEmbeddingModel{}, "", "", false
		}
		for _, em := range entries {
			canon := canonicalEmbeddingModelID(em)
			if canon == "" || canon != t {
				continue
			}
			if !auxScoped && owner != nil && owner.IsChatOwnedModelID(t) {
				return OMLXEmbeddingModel{}, "", "", false
			}
			served := strings.TrimSpace(em.ServedModel)
			if served == "" {
				served = canon
			}
			return em, canon, served, true
		}
		if owner != nil {
			if owner.IsAmbiguousAuxiliaryID(t) {
				return OMLXEmbeddingModel{}, "", "", false
			}
			if !auxScoped && owner.IsChatOwnedModelID(t) {
				return OMLXEmbeddingModel{}, "", "", false
			}
		}
		var (
			matched      OMLXEmbeddingModel
			matchedCanon string
			matchedCount int
		)
		for _, em := range entries {
			served := strings.TrimSpace(em.ServedModel)
			if served == "" || served != t {
				continue
			}
			matched = em
			matchedCanon = canonicalEmbeddingModelID(em)
			if matchedCanon == "" {
				matchedCanon = served
			}
			matchedCount++
		}
		if matchedCount == 1 {
			return matched, matchedCanon, t, true
		}
		if len(entries) == 0 {
			if omlx, ok := backend.(*OMLXBackend); ok && omlx != nil {
				if desc, hasDesc := omlx.RuntimeDescriptor(); hasDesc {
					served := strings.TrimSpace(desc.EmbeddingModel)
					canon := NormalizeOMLXModelID(served)
					if canon == "" {
						canon = served
					}
					if served != "" && (t == canon || t == served) {
						if !auxScoped && omlx.IsChatOwnedModelID(t) {
							return OMLXEmbeddingModel{}, "", "", false
						}
						return OMLXEmbeddingModel{
							ID:          canon,
							ServedModel: served,
							BaseURL:     strings.TrimSpace(desc.BaseURL),
							State:       "loaded",
						}, canon, served, true
					}
				}
			}
		}
		return OMLXEmbeddingModel{}, "", "", false
	}

	if em, canon, served, ok := resolveLiteral(trimmed, explicitAuxRole); ok {
		return em, canon, served, true
	}
	if allowSelectorPrefix {
		if afterPrefix, hasPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasPrefix {
			return resolveLiteral(afterPrefix, true)
		}
	}
	return OMLXEmbeddingModel{}, "", "", false
}

// ResolveOMLXEmbedding resolves rawID against an *OMLXBackend's discovered
// embedding catalog (or runtime descriptor fallback when the catalog is empty).
func ResolveOMLXEmbedding(
	b *OMLXBackend,
	rawID string,
	allowSelectorPrefix bool,
	explicitAuxRole bool,
) (OMLXEmbeddingModel, string, string, bool) {
	if b == nil {
		return OMLXEmbeddingModel{}, "", "", false
	}
	return ResolveBackendEmbeddingModel(b, b.EmbeddingModels(), rawID, allowSelectorPrefix, explicitAuxRole)
}

// EstimateAuxiliaryDiskBytes resolves an auxiliary model's on-disk footprint
// strictly from its own relative model directory, never expanding colliding
// "--" served names into a primary chat model's "/" directory.
func EstimateAuxiliaryDiskBytes(backend any, em OMLXEmbeddingModel, searchDirs []string) uint64 {
	if len(searchDirs) == 0 {
		return 0
	}
	served := strings.TrimSpace(em.ServedModel)
	if served != "" {
		if exactBytes := EstimateLocalModelDiskBytes(searchDirs, served); exactBytes > 0 {
			return exactBytes
		}
	}
	var owner AuxiliaryOwnershipBackend
	if backend != nil {
		owner, _ = backend.(AuxiliaryOwnershipBackend)
	}
	canon := canonicalEmbeddingModelID(em)
	rawCandidates := make([]string, 0, 2)
	if served != "" {
		rawCandidates = append(rawCandidates, served)
	}
	if canon != "" && !strings.HasPrefix(canon, "omlx-aux--") {
		rawCandidates = append(rawCandidates, canon)
	}
	expanded := DiskFootprintCandidateNames(rawCandidates...)
	filtered := make([]string, 0, len(expanded))
	for _, cand := range expanded {
		if owner != nil && owner.IsChatOwnedModelID(cand) && cand != served {
			continue
		}
		filtered = append(filtered, cand)
	}
	if len(filtered) == 0 {
		return 0
	}
	return EstimateLocalModelDiskBytes(searchDirs, filtered...)
}

// EstimateAuxiliaryModelFootprint computes an auxiliary model's unified memory
// footprint strictly from its own catalog metadata and scoped disk files
// (never borrowing a colliding primary chat model's footprint).
func EstimateAuxiliaryModelFootprint(
	backend any,
	em OMLXEmbeddingModel,
	searchDirs []string,
	fallbackWhenLoaded bool,
) uint64 {
	est := EstimateEmbeddingMemoryBytes(em)
	if est == 0 {
		est = EstimateAuxiliaryDiskBytes(backend, em, searchDirs)
	}
	if est == 0 && fallbackWhenLoaded {
		state := strings.TrimSpace(em.State)
		if state == "" || strings.EqualFold(state, "loaded") {
			est = DefaultAuxiliaryModelFallbackBytes
		}
	}
	return est
}

// HasPrimaryModel reports whether modelID identifies a primary chat/VLM model
// in the Library snapshot or on a registered primary model backend.
func (l *Library) HasPrimaryModel(modelID string) bool {
	if l == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		found := l.rowByIDLocked(trimmed) != nil || l.rowByPiModelLocked(trimmed) != nil
		l.mu.Unlock()
		return found
	}
	l.mu.Unlock()
	row := wire.LocalModel{ID: trimmed}
	return l.loadBackendFor(row) != nil || l.idleUnloadBackendFor(row) != nil
}

func (l *Library) hasPrimaryChatID(candidate string) bool {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" || l == nil {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.current != nil && l.current.Available && l.rowByIDLocked(trimmed) != nil
}

func (l *Library) resolveAuxiliaryModelWithScope(rawID string, allowSelectorPrefix, explicitAuxRole bool) resolvedAuxiliaryModel {
	if l == nil || len(l.backends) == 0 {
		return resolvedAuxiliaryModel{}
	}
	build := func(backend LocalModelBackend, em OMLXEmbeddingModel, canon, served string) resolvedAuxiliaryModel {
		state := strings.TrimSpace(em.State)
		loaded := state == "" || state == "loaded"
		pinned := isAuxiliaryModelPinnedOnBackend(backend, canon, served)
		return resolvedAuxiliaryModel{
			found:    true,
			loaded:   loaded,
			canonID:  canon,
			servedID: served,
			pinned:   pinned,
			entry:    em,
			backend:  backend,
		}
	}
	// Pass 1 across all backends: prefer literal match before stripping any selector prefix.
	for _, backend := range l.backends {
		embProv, ok := backend.(embeddingModelsProvider)
		if !ok {
			continue
		}
		if em, canon, served, matched := ResolveBackendEmbeddingModel(backend, embProv.EmbeddingModels(), rawID, false, explicitAuxRole); matched {
			if !explicitAuxRole && l.hasPrimaryChatID(strings.TrimSpace(rawID)) {
				continue
			}
			return build(backend, em, canon, served)
		}
	}
	if allowSelectorPrefix {
		if afterPrefix, hasPrefix := strings.CutPrefix(strings.TrimSpace(rawID), "omlx-embed:"); hasPrefix {
			for _, backend := range l.backends {
				embProv, ok := backend.(embeddingModelsProvider)
				if !ok {
					continue
				}
				if em, canon, served, matched := ResolveBackendEmbeddingModel(backend, embProv.EmbeddingModels(), afterPrefix, false, true); matched {
					return build(backend, em, canon, served)
				}
			}
		}
	}
	return resolvedAuxiliaryModel{}
}

// HasAuxiliaryModel reports whether any registered backend owns an auxiliary
// (non-chat embedding) model matching modelID (or "omlx-embed:<id>" selector),
// deferring unqualified colliding IDs to primary chat models.
func (l *Library) HasAuxiliaryModel(modelID string) bool {
	if l.HasPrimaryModel(modelID) {
		return false
	}
	return l.resolveAuxiliaryModelWithScope(modelID, true, false).found
}

// HasAuxiliaryModelLiteral reports whether any registered backend owns an
// auxiliary model matching literalAuxID after a "omlx-embed:" selector prefix
// has already been parsed at the caller boundary (never stripping a second prefix).
func (l *Library) HasAuxiliaryModelLiteral(literalAuxID string) bool {
	return l.resolveAuxiliaryModelWithScope(literalAuxID, false, true).found
}

// AcquireAuxiliaryUseChecked acquires a reference-counted active use lease for
// a loaded auxiliary/embedding model (accepting raw IDs or a single
// "omlx-embed:<id>" selector prefix).
func (l *Library) AcquireAuxiliaryUseChecked(modelID string) (func(), bool) {
	rel, err := l.AcquireAuxiliaryUseCheckedWithError(modelID)
	return rel, err == nil
}

// AcquireAuxiliaryUseCheckedWithError acquires an auxiliary model use lease
// while returning any typed MemoryArbiter execution refusal error verbatim.
func (l *Library) AcquireAuxiliaryUseCheckedWithError(modelID string) (func(), error) {
	return l.acquireAuxiliaryUseWithScope(modelID, true)
}

// AcquireAuxiliaryUseLiteralWithError acquires an auxiliary model use lease
// for a literal auxiliary ID whose outer "omlx-embed:" selector was already
// parsed at the boundary, preventing double prefix stripping.
func (l *Library) AcquireAuxiliaryUseLiteralWithError(literalAuxID string) (func(), error) {
	return l.acquireAuxiliaryUseWithScope(literalAuxID, false)
}

func (l *Library) acquireAuxiliaryUseWithScope(rawID string, allowSelectorPrefix bool) (func(), error) {
	if l == nil {
		return func() {}, errors.New("local model library is unavailable")
	}
	if strings.TrimSpace(rawID) == "" {
		return func() {}, errors.New("auxiliary model id is empty")
	}
	resolved := l.resolveAuxiliaryModelWithScope(rawID, allowSelectorPrefix, true)
	if !resolved.found || !resolved.loaded {
		return func() {}, errors.New("auxiliary model is not loaded")
	}
	ids := BuildAuxiliaryLeaseKeys(resolved.backend, resolved.canonID, resolved.servedID, l.hasPrimaryChatID)
	if len(ids) == 0 {
		return func() {}, errors.New("auxiliary model id is empty")
	}

	arb := l.memoryArbiter()
	if arb != nil {
		if err := arb.AllowModelExecution(resolved.canonID, resolved.pinned); err != nil {
			return func() {}, wrapArbiterLoadError(resolved.canonID, err)
		}
	}

	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 {
		l.mu.Unlock()
		return func() {}, errors.New("local model library is closing")
	}
	for _, id := range ids {
		if l.isUnloadingLocked(id) || l.isArbiterUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
			l.mu.Unlock()
			return func() {}, errors.New("auxiliary model is unloading or restarting")
		}
	}
	var arbRelease func()
	if arb = l.memoryArbiter(); arb != nil {
		if leaseReg, ok := arb.(interface {
			AcquireModelUseLease(keys []string, pinned bool) (func(), error)
		}); ok {
			rel, arbErr := leaseReg.AcquireModelUseLease(ids, resolved.pinned)
			if arbErr != nil {
				l.mu.Unlock()
				return func() {}, wrapArbiterLoadError(resolved.canonID, arbErr)
			}
			arbRelease = rel
		} else if err := arb.AllowModelExecution(resolved.canonID, resolved.pinned); err != nil {
			l.mu.Unlock()
			return func() {}, wrapArbiterLoadError(resolved.canonID, err)
		}
	}
	l.acquirePrefetchPreemptionLocked()
	if l.activity == nil {
		l.activity = make(map[string]*modelActivity)
	}
	for _, id := range ids {
		act := l.activity[id]
		if act == nil {
			act = &modelActivity{}
			l.activity[id] = act
		}
		act.activeLeases++
	}
	benchCancels := l.preemptOMLXBenchReservationsLocked()
	l.mu.Unlock()
	for _, cancel := range benchCancels {
		cancel()
	}

	var once sync.Once
	release := func() {
		once.Do(func() {
			l.mu.Lock()
			handoff := func() leaseIdleHandoff {
				defer l.mu.Unlock()
				if arbRelease != nil {
					arbRelease()
				}
				return l.releaseLeasesLocked(ids, true)
			}()
			l.dispatchIdleHandoff(handoff)
		})
	}
	return release, nil
}

func (l *Library) resolveBackendForModelUnload(modelID string) (resolvedModelUnloadTarget, bool) {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" || l == nil || len(l.backends) == 0 {
		return resolvedModelUnloadTarget{}, false
	}
	l.mu.Lock()
	targetRow := wire.LocalModel{ID: trimmed}
	if l.current != nil {
		if row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == trimmed }); row != nil {
			targetRow = *row
		}
	}
	l.mu.Unlock()
	if backend := l.idleUnloadBackendFor(targetRow); backend != nil {
		engine := normalizeModelTelemetryEngine(targetRow.Engine)
		if engine == "" {
			if named, ok := backend.(LocalModelBackend); ok {
				engine = normalizeModelTelemetryEngine(named.Name())
			}
		}
		return resolvedModelUnloadTarget{
			role:        LocalModelRoleChat,
			canonicalID: targetRow.ID,
			reserveKeys: []string{targetRow.ID},
			backend:     backend,
			engine:      engine,
		}, true
	}
	resolved := l.resolveAuxiliaryModelWithScope(trimmed, true, false)
	if !resolved.found || resolved.backend == nil {
		return resolvedModelUnloadTarget{}, false
	}
	unloadable, ok := resolved.backend.(IdleUnloadableBackend)
	if !ok {
		return resolvedModelUnloadTarget{}, false
	}
	auxUnloadable, _ := resolved.backend.(AuxiliaryUnloadableBackend)
	reserveKeys := BuildAuxiliaryLeaseKeys(resolved.backend, resolved.canonID, resolved.servedID, l.hasPrimaryChatID)
	return resolvedModelUnloadTarget{
		role:        LocalModelRoleAuxiliary,
		canonicalID: resolved.canonID,
		reserveKeys: reserveKeys,
		backend: auxiliaryEmbeddingUnloader{
			backend:     unloadable,
			auxBackend:  auxUnloadable,
			servedModel: resolved.servedID,
		},
		engine: EngineOMLX,
	}, true
}
