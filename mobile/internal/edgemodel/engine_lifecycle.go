package edgemodel

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"time"
)

// bridgeEngineKey is a comparable, panic-safe identity key for an attached
// bridge Engine. Comparable Engine implementations (including all pointer-based
// engines) key by exact Go interface equality (preserving SetBridgeEngine(same)
// no-op and ABA reattachment detection). Non-comparable value implementations
// receive a unique per-attachment ID so each attachment matches itself while
// attached and never aliases another instance of the same concrete type.
type bridgeEngineKey struct {
	comparable bool
	value      any
	attachID   uint64
}

func (k bridgeEngineKey) isZero() bool {
	return !k.comparable && k.attachID == 0
}

func (k bridgeEngineKey) matches(other bridgeEngineKey) bool {
	return !k.isZero() && k == other
}

func isComparableBridgeEngine(eng Engine) bool {
	if eng == nil {
		return false
	}
	v := reflect.ValueOf(eng)
	if !v.IsValid() || !v.Comparable() {
		return false
	}
	// Guard reflexive self-equality as well (e.g. a value struct holding NaN)
	// so m.bridgeKey.matches(capturedKey) always holds for the same attachment.
	lhs, rhs := any(eng), any(eng)
	return lhs == rhs
}

func comparableBridgeKey(eng Engine) (bridgeEngineKey, bool) {
	if !isComparableBridgeEngine(eng) {
		return bridgeEngineKey{}, false
	}
	return bridgeEngineKey{
		comparable: true,
		value:      eng,
	}, true
}

type unloadBarrierKey struct {
	engine  bridgeEngineKey
	modelID ModelID
}

type unloadBarrier struct {
	done                 chan struct{}
	succeeded            bool
	gen                  uint64
	residentBytes        int64
	retainOnFailureBytes int64
}

type retainedEvictionKey struct {
	engKey  bridgeEngineKey
	modelID ModelID
}

type retainedEvictionEntry struct {
	gen   uint64
	bytes int64
}

type unloadHandle struct {
	m    *EdgeModel
	key  unloadBarrierKey
	b    *unloadBarrier
	once sync.Once
}

func (h *unloadHandle) finishLocked(succeeded bool) {
	if h == nil || h.b == nil {
		return
	}
	h.once.Do(func() {
		h.b.succeeded = succeeded
		if !succeeded && h.b.retainOnFailureBytes != 0 {
			h.m.recordRetainedEvictionLocked(h.b.gen, h.key.engine, h.key.modelID, h.b.retainOnFailureBytes)
		}
		if cur, ok := h.m.inFlightUnloads[h.key]; ok && cur == h.b {
			delete(h.m.inFlightUnloads, h.key)
		}
		close(h.b.done)
	})
}

func (h *unloadHandle) finish(succeeded bool) {
	if h == nil || h.b == nil {
		return
	}
	h.m.mu.Lock()
	h.finishLocked(succeeded)
	h.m.mu.Unlock()
}

// cancelSuperseded closes an unload barrier without recording a failed
// eviction when the bridge generation changed before loader.UnloadModel was
// invoked.
func (h *unloadHandle) cancelSuperseded() {
	if h == nil || h.b == nil {
		return
	}
	h.m.mu.Lock()
	h.once.Do(func() {
		h.b.succeeded = false
		if cur, ok := h.m.inFlightUnloads[h.key]; ok && cur == h.b {
			delete(h.m.inFlightUnloads, h.key)
		}
		close(h.b.done)
	})
	h.m.mu.Unlock()
}

func (m *EdgeModel) recordRetainedEvictionLocked(gen uint64, engKey bridgeEngineKey, id ModelID, bytes int64) {
	if engKey.isZero() || bytes == 0 {
		return
	}
	if m.retainedEvictions == nil {
		m.retainedEvictions = make(map[retainedEvictionKey]retainedEvictionEntry)
	}
	k := retainedEvictionKey{engKey: engKey, modelID: id}
	if prev, exists := m.retainedEvictions[k]; exists {
		bytes = maxFootprintBytes(prev.bytes, bytes)
	}
	m.retainedEvictions[k] = retainedEvictionEntry{
		gen:   gen,
		bytes: bytes,
	}
	if m.bridgeKey.matches(engKey) {
		if m.modelLifecycleSeq == nil {
			m.modelLifecycleSeq = make(map[string]uint64)
		}
		m.modelLifecycleSeq[string(id)]++
		if m.bridgeGen == gen {
			if m.bridgeResident == nil {
				m.bridgeResident = make(map[string]int64)
			}
			if prev, exists := m.bridgeResident[string(id)]; exists {
				m.bridgeResident[string(id)] = maxFootprintBytes(prev, bytes)
			} else {
				m.bridgeResident[string(id)] = bytes
			}
		}
	}
}

func (m *EdgeModel) clearRetainedEvictionsForEngineModelLocked(engKey bridgeEngineKey, id ModelID) {
	if engKey.isZero() || len(m.retainedEvictions) == 0 {
		return
	}
	delete(m.retainedEvictions, retainedEvictionKey{engKey: engKey, modelID: id})
}

func (m *EdgeModel) retainedEvictionBytesForEngineModelLocked(engKey bridgeEngineKey, id ModelID) int64 {
	if engKey.isZero() || len(m.retainedEvictions) == 0 {
		return 0
	}
	if entry, ok := m.retainedEvictions[retainedEvictionKey{engKey: engKey, modelID: id}]; ok {
		return entry.bytes
	}
	return 0
}

func (m *EdgeModel) beginUnloadLocked(engKey bridgeEngineKey, id ModelID, gen uint64, residentBytes, retainOnFailureBytes int64) *unloadHandle {
	if engKey.isZero() {
		return nil
	}
	key := unloadBarrierKey{
		engine:  engKey,
		modelID: id,
	}
	if m.inFlightUnloads == nil {
		m.inFlightUnloads = make(map[unloadBarrierKey]*unloadBarrier)
	}
	// Align any existing retained eviction entry for this physical (engine, id)
	// with gen so retrying unload on a reattached ABA generation merges cleanly
	// without double-counting across generations.
	if len(m.retainedEvictions) > 0 {
		rk := retainedEvictionKey{engKey: engKey, modelID: id}
		if entry, ok := m.retainedEvictions[rk]; ok {
			entry.gen = gen
			m.retainedEvictions[rk] = entry
		}
	}
	b := &unloadBarrier{
		done:                 make(chan struct{}),
		gen:                  gen,
		residentBytes:        residentBytes,
		retainOnFailureBytes: retainOnFailureBytes,
	}
	m.inFlightUnloads[key] = b
	return &unloadHandle{
		m:   m,
		key: key,
		b:   b,
	}
}

func (m *EdgeModel) activeUnloadBarrierLocked(engKey bridgeEngineKey, id ModelID) *unloadBarrier {
	if engKey.isZero() || len(m.inFlightUnloads) == 0 {
		return nil
	}
	return m.inFlightUnloads[unloadBarrierKey{engine: engKey, modelID: id}]
}

func (m *EdgeModel) activeUnloadDoneLocked(engKey bridgeEngineKey, id ModelID) <-chan struct{} {
	if b := m.activeUnloadBarrierLocked(engKey, id); b != nil {
		return b.done
	}
	return nil
}

func (m *EdgeModel) canRollbackUnloadLocked(engKey bridgeEngineKey, gen uint64, id ModelID, ownLeaseID uint64) bool {
	if engKey.isZero() {
		return false
	}
	// Never start a duplicate concurrent UnloadModel when an unload barrier
	// owner is already active for (engKey, id).
	if m.activeUnloadDoneLocked(engKey, id) != nil {
		return false
	}
	if m.bridgeGen != gen {
		// Detached generation: never invoke UnloadModel if the same comparable
		// engine has been reattached under a newer generation (ABA A -> B -> A).
		return !m.bridgeKey.matches(engKey)
	}
	// Same generation: skip rollback eviction if another current-generation
	// load, active inference lease, or resident entry owns id.
	if m.bridgeReachable {
		if _, resident := m.bridgeResident[string(id)]; resident {
			return false
		}
		for _, prof := range m.models {
			if prof.ID == id && prof.State == ModelStateLoaded && m.isBridgeBackedModelLocked(prof) {
				return false
			}
		}
	}
	for lid, lease := range m.inFlightLeases {
		if lid != ownLeaseID && lease.gen == gen && lease.modelID == string(id) {
			return false
		}
	}
	return true
}

// LoadModel marks a catalog model as loaded if it fits within active resource guardrails.
func (m *EdgeModel) LoadModel(id ModelID) error {
	return m.LoadModelContext(context.Background(), id)
}

// LoadModelContext loads a catalog model if it fits within active cumulative
// memory, battery, and thermal guardrails. When the attached bridge implements
// ModelLifecycleEngine, any active unload on the same (engine, modelID) is
// awaited outside the mutex first, check-and-reserve is atomic under the mutex
// before the asynchronous bridge load runs, and reservations are always released
// on failure, cancellation, unload, or panic.
func (m *EdgeModel) LoadModelContext(ctx context.Context, id ModelID) error {
	if ctx == nil {
		ctx = context.Background()
	}

	var (
		idx           int
		willBridge    bool
		targetBackend BackendKind
	)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}

		tel := m.readTelemetry()
		m.mu.Lock()
		idx = -1
		for i := range m.models {
			if m.models[i].ID == id {
				idx = i
				break
			}
		}
		if idx < 0 {
			m.mu.Unlock()
			return fmt.Errorf("%w %q", ErrUnknownModel, id)
		}

		willBridge = m.willServeOnBridgeLocked(id)
		if willBridge {
			if waitCh := m.activeUnloadDoneLocked(m.bridgeKey, id); waitCh != nil {
				m.mu.Unlock()
				select {
				case <-waitCh:
					continue
				case <-ctx.Done():
					return ctx.Err()
				}
			}
		}

		reqBytes := m.effectiveRequestedBytesLocked(id)
		_, dec, _ := m.evaluateGuardrailsLocked(true, tel, reqBytes)
		if !dec.Allowed {
			if m.loadPaused == nil {
				m.loadPaused = make(map[ModelID]bool)
			}
			m.loadPaused[id] = true
			m.mu.Unlock()
			return &GuardrailError{
				ModelID:         id,
				ReasonCode:      dec.ReasonCode,
				RequestedBytes:  reqBytes,
				MaxAllowedBytes: dec.MaxRecommendedModelBytes,
			}
		}

		targetBackend = BackendBuiltin
		if willBridge {
			if m.bridgeBackend != "" {
				targetBackend = m.bridgeBackend
			} else if m.bridge != nil {
				targetBackend = m.bridge.Name()
			} else {
				targetBackend = BackendLlamaCpp
			}
		}

		// Idempotent reload of an already-loaded model on the active backend.
		if m.models[idx].State == ModelStateLoaded && m.models[idx].ActiveBackend == targetBackend {
			delete(m.loadPaused, id)
			m.mu.Unlock()
			return nil
		}

		// Asynchronous lifecycle bridge path: atomically reserve budget before releasing lock.
		if willBridge {
			if loader, ok := m.bridge.(ModelLifecycleEngine); ok {
				engKey := m.bridgeKey
				reserveBytes := m.modelMemoryBytesLocked(id)
				gen := m.bridgeGen
				leaseID := m.reserveInFlightLocked(string(id), reserveBytes, true)
				uGen := m.unloadGen[id]
				m.mu.Unlock()

				var releaseOnce sync.Once
				release := func() {
					releaseOnce.Do(func() {
						m.mu.Lock()
						m.releaseInFlightLocked(leaseID)
						m.mu.Unlock()
					})
				}
				defer release()

				if err := loader.LoadModel(ctx, id); err != nil {
					return err
				}

				telAfter := m.readTelemetry()
				m.mu.Lock()
				var rollbackErr error
				if ctxErr := ctx.Err(); ctxErr != nil {
					rollbackErr = ctxErr
				} else if m.bridgeGen != gen || m.unloadGen[id] != uGen || !m.bridgeReachable || !m.willServeOnBridgeLocked(id) {
					rollbackErr = fmt.Errorf("edgemodel: model %s load superseded by unload or bridge change: %w", id, context.Canceled)
				} else {
					reqAfter := m.effectiveRequestedBytesLocked(id)
					_, decAfter, _ := m.evaluateGuardrailsLocked(true, telAfter, reqAfter)
					if !decAfter.Allowed {
						if m.loadPaused == nil {
							m.loadPaused = make(map[ModelID]bool)
						}
						m.loadPaused[id] = true
						rollbackErr = &GuardrailError{
							ModelID:         id,
							ReasonCode:      decAfter.ReasonCode,
							RequestedBytes:  reqAfter,
							MaxAllowedBytes: decAfter.MaxRecommendedModelBytes,
						}
					}
				}

				if rollbackErr == nil {
					m.models[idx].State = ModelStateLoaded
					m.models[idx].ActiveBackend = targetBackend
					delete(m.loadPaused, id)
					m.clearRetainedEvictionsForEngineModelLocked(engKey, id)
					if m.modelLifecycleSeq == nil {
						m.modelLifecycleSeq = make(map[string]uint64)
					}
					m.modelLifecycleSeq[string(id)]++
					releaseOnce.Do(func() {
						m.releaseInFlightLocked(leaseID)
					})
					m.mu.Unlock()
					return nil
				}

				retainBytes := reserveBytes
				if m.bridgeGen == gen && m.bridgeKey.matches(engKey) && m.bridgeReachable {
					retainBytes = maxFootprintBytes(retainBytes, m.modelMemoryBytesLocked(id))
				}

				var unloadH *unloadHandle
				shouldUnload := m.canRollbackUnloadLocked(engKey, gen, id, leaseID)
				if shouldUnload {
					unloadH = m.beginUnloadLocked(engKey, id, gen, 0, retainBytes)
				} else {
					if b := m.activeUnloadBarrierLocked(engKey, id); b != nil && b.gen == gen && retainBytes != 0 {
						b.residentBytes = maxFootprintBytes(b.residentBytes, retainBytes)
						b.retainOnFailureBytes = maxFootprintBytes(b.retainOnFailureBytes, retainBytes)
						if m.bridgeGen == gen && m.bridgeKey.matches(engKey) {
							if m.bridgeResident == nil {
								m.bridgeResident = make(map[string]int64)
							}
							if prev, exists := m.bridgeResident[string(id)]; exists {
								m.bridgeResident[string(id)] = maxFootprintBytes(prev, retainBytes)
							} else {
								m.bridgeResident[string(id)] = retainBytes
							}
						}
					}
					releaseOnce.Do(func() {
						m.releaseInFlightLocked(leaseID)
					})
				}
				m.mu.Unlock()

				if shouldUnload {
					unloadOK := false
					defer func() {
						m.mu.Lock()
						releaseOnce.Do(func() {
							m.releaseInFlightLocked(leaseID)
						})
						if unloadOK {
							m.recordEvictionCompletedLocked(gen, engKey, id)
						}
						unloadH.finishLocked(unloadOK)
						m.mu.Unlock()
					}()
					unloadCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
					unloadOK = loader.UnloadModel(unloadCtx, id) == nil
					cancel()
				}
				return rollbackErr
			}
		}

		m.models[idx].State = ModelStateLoaded
		m.models[idx].ActiveBackend = targetBackend
		delete(m.loadPaused, id)
		m.mu.Unlock()
		return nil
	}
}

func (m *EdgeModel) recordEvictionCompletedLocked(gen uint64, engKey bridgeEngineKey, id ModelID) bool {
	m.clearRetainedEvictionsForEngineModelLocked(engKey, id)
	if !m.bridgeKey.matches(engKey) {
		return true
	}
	if m.modelLifecycleSeq == nil {
		m.modelLifecycleSeq = make(map[string]uint64)
	}
	m.modelLifecycleSeq[string(id)]++
	delete(m.bridgeResident, string(id))
	for i := range m.models {
		if m.models[i].ID == id && m.models[i].State == ModelStateLoaded && m.isBridgeBackedModelLocked(m.models[i]) {
			m.models[i].State = ModelStateReady
		}
	}
	return m.bridgeGen != gen
}

func (m *EdgeModel) clearBridgeResidentIfUnloadedLocked(gen uint64, engKey bridgeEngineKey, id ModelID) bool {
	if m.bridgeGen != gen || !m.bridgeKey.matches(engKey) {
		return true
	}
	for _, prof := range m.models {
		if prof.ID == id && prof.State == ModelStateLoaded {
			return false
		}
	}
	delete(m.bridgeResident, string(id))
	return false
}

func (m *EdgeModel) evictModelForGen(
	ctx context.Context,
	engKey bridgeEngineKey,
	loader ModelLifecycleEngine,
	gen uint64,
	id ModelID,
	residentBytes int64,
	unloadH *unloadHandle,
	waitB *unloadBarrier,
) (bool, error) {
	if engKey.isZero() || loader == nil {
		unloadH.cancelSuperseded()
		return true, nil
	}
	if err := ctx.Err(); err != nil {
		unloadH.finish(false)
		return false, err
	}
	for unloadH == nil {
		if waitB != nil {
			select {
			case <-waitB.done:
				succeeded := waitB.succeeded
				waitB = nil
				if succeeded {
					m.mu.Lock()
					stale := m.clearBridgeResidentIfUnloadedLocked(gen, engKey, id)
					m.mu.Unlock()
					return stale, nil
				}
			case <-ctx.Done():
				return false, ctx.Err()
			}
		}
		if err := ctx.Err(); err != nil {
			return false, err
		}
		m.mu.Lock()
		if m.bridgeGen != gen || !m.bridgeKey.matches(engKey) {
			m.mu.Unlock()
			return true, nil
		}
		if b := m.activeUnloadBarrierLocked(engKey, id); b != nil {
			waitB = b
			m.mu.Unlock()
			continue
		}
		evictBytes := residentBytes
		if confirmed := m.confirmedBridgeResidentBytesLocked(id); confirmed != 0 {
			if evictBytes == 0 {
				evictBytes = confirmed
			} else {
				evictBytes = maxFootprintBytes(evictBytes, confirmed)
			}
		}
		if retained := m.retainedEvictionBytesForEngineModelLocked(engKey, id); retained != 0 {
			if evictBytes == 0 {
				evictBytes = retained
			} else {
				evictBytes = maxFootprintBytes(evictBytes, retained)
			}
		}
		if evictBytes != 0 && m.bridgeReachable {
			if m.bridgeResident == nil {
				m.bridgeResident = make(map[string]int64)
			}
			if prev, exists := m.bridgeResident[string(id)]; exists {
				m.bridgeResident[string(id)] = maxFootprintBytes(prev, evictBytes)
			} else {
				m.bridgeResident[string(id)] = evictBytes
			}
		}
		unloadH = m.beginUnloadLocked(engKey, id, gen, evictBytes, evictBytes)
		m.mu.Unlock()
	}

	defer unloadH.finish(false)
	m.mu.RLock()
	stillCurrent := m.bridgeGen == gen && m.bridgeKey.matches(engKey)
	m.mu.RUnlock()
	if !stillCurrent {
		unloadH.cancelSuperseded()
		return true, nil
	}
	if err := loader.UnloadModel(ctx, id); err != nil {
		return false, err
	}
	m.mu.Lock()
	stale := m.recordEvictionCompletedLocked(gen, engKey, id)
	unloadH.finishLocked(true)
	m.mu.Unlock()
	return stale, nil
}

// UnloadModel releases a loaded model profile back to Ready state.
func (m *EdgeModel) UnloadModel(id ModelID) error {
	return m.UnloadModelContext(context.Background(), id)
}

// UnloadModelContext releases a loaded or paused model profile back to Ready
// state, cancels any superseded in-flight load commits for that model, and
// delegates eviction to ModelLifecycleEngine when supported.
func (m *EdgeModel) UnloadModelContext(ctx context.Context, id ModelID) error {
	if ctx == nil {
		ctx = context.Background()
	}
	m.mu.Lock()
	idx := -1
	for i := range m.models {
		if m.models[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return fmt.Errorf("%w %q", ErrUnknownModel, id)
	}
	if m.unloadGen == nil {
		m.unloadGen = make(map[ModelID]uint64)
	}
	m.unloadGen[id]++
	delete(m.loadPaused, id)

	var (
		engKey        bridgeEngineKey
		loader        ModelLifecycleEngine
		unloadH       *unloadHandle
		waitB         *unloadBarrier
		residentBytes int64
	)
	gen := m.bridgeGen
	if m.bridge != nil {
		if l, ok := m.bridge.(ModelLifecycleEngine); ok {
			retainedBytes := m.retainedEvictionBytesForEngineModelLocked(m.bridgeKey, id)
			hasActiveUnload := m.activeUnloadBarrierLocked(m.bridgeKey, id) != nil
			if m.bridgeReachable || retainedBytes != 0 || hasActiveUnload {
				engKey = m.bridgeKey
				loader = l
				residentBytes = m.confirmedBridgeResidentBytesLocked(id)
				if retainedBytes != 0 {
					if residentBytes == 0 {
						residentBytes = retainedBytes
					} else {
						residentBytes = maxFootprintBytes(residentBytes, retainedBytes)
					}
				}
				if residentBytes != 0 && m.bridgeReachable {
					if m.bridgeResident == nil {
						m.bridgeResident = make(map[string]int64)
					}
					if prev, exists := m.bridgeResident[string(id)]; exists {
						m.bridgeResident[string(id)] = maxFootprintBytes(prev, residentBytes)
					} else {
						m.bridgeResident[string(id)] = residentBytes
					}
				}
				if ctx.Err() == nil {
					if b := m.activeUnloadBarrierLocked(engKey, id); b != nil {
						waitB = b
					} else {
						unloadH = m.beginUnloadLocked(engKey, id, gen, residentBytes, residentBytes)
					}
				}
			}
		}
	}
	m.models[idx].State = ModelStateReady
	m.mu.Unlock()

	if loader == nil {
		return nil
	}
	_, err := m.evictModelForGen(ctx, engKey, loader, gen, id, residentBytes, unloadH, waitB)
	return err
}

// UnloadAll releases every loaded or paused model in the catalog back to Ready state.
func (m *EdgeModel) UnloadAll() error {
	return m.UnloadAllContext(context.Background())
}

// UnloadAllContext releases every loaded or paused catalog model back to Ready
// state, invalidates in-flight load commits, and evicts bridge models when the
// attached bridge implements ModelLifecycleEngine.
func (m *EdgeModel) UnloadAllContext(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	m.mu.Lock()
	if m.unloadGen == nil {
		m.unloadGen = make(map[ModelID]uint64)
	}
	var (
		engKey bridgeEngineKey
		loader ModelLifecycleEngine
	)
	gen := m.bridgeGen
	if m.bridge != nil {
		if l, ok := m.bridge.(ModelLifecycleEngine); ok {
			engKey = m.bridgeKey
			loader = l
		}
	}
	type evictTarget struct {
		id            ModelID
		residentBytes int64
	}
	var toEvict []evictTarget
	for i := range m.models {
		id := m.models[i].ID
		m.unloadGen[id]++
		wasActive := m.models[i].State == ModelStateLoaded || m.models[i].State == ModelStatePaused
		_, bridgeRes := m.bridgeResident[string(id)]
		activeUnload := !m.bridgeKey.isZero() && m.activeUnloadBarrierLocked(m.bridgeKey, id) != nil
		retainedBytes := m.retainedEvictionBytesForEngineModelLocked(m.bridgeKey, id)
		var shouldEvictOnBridge bool
		if m.bridgeReachable {
			shouldEvictOnBridge = (wasActive && m.isBridgeBackedModelLocked(m.models[i])) || bridgeRes || activeUnload || retainedBytes != 0
		} else {
			shouldEvictOnBridge = activeUnload || retainedBytes != 0
		}
		if shouldEvictOnBridge {
			residentBytes := m.confirmedBridgeResidentBytesLocked(id)
			if retainedBytes != 0 {
				if residentBytes == 0 {
					residentBytes = retainedBytes
				} else {
					residentBytes = maxFootprintBytes(residentBytes, retainedBytes)
				}
			}
			if loader != nil && residentBytes != 0 && m.bridgeReachable {
				if m.bridgeResident == nil {
					m.bridgeResident = make(map[string]int64)
				}
				if prev, exists := m.bridgeResident[string(id)]; exists {
					m.bridgeResident[string(id)] = maxFootprintBytes(prev, residentBytes)
				} else {
					m.bridgeResident[string(id)] = residentBytes
				}
			}
			toEvict = append(toEvict, evictTarget{id: id, residentBytes: residentBytes})
		}
		if wasActive {
			m.models[i].State = ModelStateReady
		}
	}
	m.loadPaused = make(map[ModelID]bool)
	m.mu.Unlock()

	if loader == nil {
		return nil
	}
	var errs []error
	for _, target := range toEvict {
		stale, err := m.evictModelForGen(ctx, engKey, loader, gen, target.id, target.residentBytes, nil, nil)
		if err != nil {
			errs = append(errs, err)
			if ctx.Err() != nil {
				break
			}
		}
		if stale {
			break
		}
	}
	return errors.Join(errs...)
}
