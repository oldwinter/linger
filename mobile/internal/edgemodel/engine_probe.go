package edgemodel

import (
	"context"
	"math"
	"strings"
	"time"
)

func (m *EdgeModel) restoreModelDefaultsLocked(idx int) {
	id := m.models[idx].ID
	if def, ok := m.catalogDefaults[id]; ok {
		m.models[idx].MemoryBytes = def.MemoryBytes
		m.models[idx].Quant = def.Quant
		m.models[idx].ActiveBackend = BackendBuiltin
		return
	}
	m.models[idx].ActiveBackend = BackendBuiltin
}

func (m *EdgeModel) resetBridgeCatalogMetadataLocked() {
	for i := range m.models {
		if m.models[i].ActiveBackend != "" && m.models[i].ActiveBackend != BackendBuiltin {
			m.restoreModelDefaultsLocked(i)
		}
	}
}

func closeBridgeIfLocal(eng Engine) {
	if lb, ok := eng.(*LocalBridgeEngine); ok && lb != nil {
		lb.Close()
	}
}

func (m *EdgeModel) attachBridgeLocked(eng Engine) {
	m.bridge = eng
	if eng == nil {
		m.bridgeKey = bridgeEngineKey{}
		return
	}
	if k, ok := comparableBridgeKey(eng); ok {
		m.bridgeKey = k
		return
	}
	m.nextBridgeAttachID++
	m.bridgeKey = bridgeEngineKey{
		comparable: false,
		attachID:   m.nextBridgeAttachID,
	}
}

func (m *EdgeModel) snapshotLifecycleSeqLocked() map[string]uint64 {
	snap := make(map[string]uint64, len(m.modelLifecycleSeq))
	for k, v := range m.modelLifecycleSeq {
		snap[k] = v
	}
	return snap
}

// ProbeBridge checks whether the configured local loopback bridge is reachable
// and updates model catalog readiness accordingly.
func (m *EdgeModel) ProbeBridge(ctx context.Context) EngineStatus {
	m.mu.RLock()
	bridge := m.bridge
	engKey := m.bridgeKey
	bridgeURL := m.bridgeURL
	bridgeToken := m.bridgeToken
	prefBackend := BackendKind(m.prefs.Backend)
	gen := m.bridgeGen
	lifecycleSnap := m.snapshotLifecycleSeqLocked()
	m.mu.RUnlock()

	if bridge == nil && bridgeURL != "" {
		if eng, err := NewLocalBridgeEngineWithToken(prefBackend, bridgeURL, bridgeToken); err == nil {
			m.mu.Lock()
			if m.bridgeGen == gen && m.bridge == nil {
				m.attachBridgeLocked(eng)
				m.bridgeBackend = eng.Name()
				bridge = eng
				engKey = m.bridgeKey
				lifecycleSnap = m.snapshotLifecycleSeqLocked()
				m.mu.Unlock()
			} else {
				m.mu.Unlock()
				eng.Close()
				return m.Status()
			}
		} else {
			m.mu.Lock()
			if m.bridgeGen == gen {
				m.bridgeReachable = false
				m.bridgeModels = nil
				m.bridgeModelDetails = nil
				m.bridgeModelBytes = nil
				m.bridgeResident = nil
				m.bridgeHealth = nil
				m.bridgeHealthSynced = time.Time{}
				m.resetBridgeCatalogMetadataLocked()
				m.lastProbeAt = time.Now().UTC()
				m.lastProbeErr = redactTokenString(err.Error(), bridgeToken)
			}
			m.mu.Unlock()
			return m.Status()
		}
	}

	if bridge == nil {
		m.mu.Lock()
		if m.bridgeGen == gen {
			m.bridgeReachable = false
			m.bridgeModels = nil
			m.bridgeModelDetails = nil
			m.bridgeModelBytes = nil
			m.bridgeResident = nil
			m.bridgeHealth = nil
			m.bridgeHealthSynced = time.Time{}
			m.resetBridgeCatalogMetadataLocked()
			m.lastProbeAt = time.Now().UTC()
			m.lastProbeErr = ""
		}
		m.mu.Unlock()
		return m.Status()
	}

	res, err := bridge.Probe(ctx)
	m.mu.Lock()
	if m.bridgeGen == gen && m.bridgeKey.matches(engKey) {
		m.applyProbeResultLocked(res, err, lifecycleSnap)
	}
	m.mu.Unlock()
	return m.Status()
}

// DiscoverBridge runs AutoDiscoverLocalBridge against the provided loopback
// candidates (or DefaultPlatformBridgeCandidates when omitted), attaches the
// winning local bridge engine to EdgeModel, and syncs its /v1/health telemetry.
func (m *EdgeModel) DiscoverBridge(ctx context.Context, candidates ...BridgeCandidate) (EngineStatus, error) {
	m.mu.RLock()
	gen := m.bridgeGen
	defaultToken := m.bridgeToken
	m.mu.RUnlock()

	probeCandidates := candidates
	if defaultToken != "" {
		if len(probeCandidates) == 0 {
			probeCandidates = DefaultPlatformBridgeCandidates()
		} else {
			probeCandidates = append([]BridgeCandidate(nil), probeCandidates...)
		}
		for i := range probeCandidates {
			if probeCandidates[i].BearerToken == "" {
				probeCandidates[i].BearerToken = defaultToken
			}
		}
	}

	disc, err := AutoDiscoverLocalBridge(ctx, probeCandidates...)
	m.mu.Lock()
	if m.bridgeGen != gen {
		m.mu.Unlock()
		closeBridgeIfLocal(disc.Engine)
		return m.Status(), err
	}
	if err != nil || disc.Engine == nil {
		m.bridgeReachable = false
		m.bridgeModels = nil
		m.bridgeModelDetails = nil
		m.bridgeModelBytes = nil
		m.pruneBridgeResidentForUnreachableLocked()
		m.bridgeHealth = nil
		m.bridgeHealthSynced = time.Time{}
		m.resetBridgeCatalogMetadataLocked()
		m.lastProbeAt = time.Now().UTC()
		if err != nil {
			m.lastProbeErr = redactTokenString(err.Error(), defaultToken)
		} else {
			m.lastProbeErr = ErrNoLocalBridgeFound.Error()
		}
		m.mu.Unlock()
		return m.Status(), err
	}
	prev := m.bridge
	replaced := true
	if k, ok := comparableBridgeKey(disc.Engine); ok && m.bridgeKey.matches(k) {
		replaced = false
	}
	if replaced {
		m.bridgeGen++
		m.attachBridgeLocked(disc.Engine)
		m.bridgeModelBytes = nil
		m.bridgeResident = nil
	}
	m.bridgeURL = disc.Candidate.URL
	m.applyProbeResultLocked(disc.Probe, nil, nil)
	m.mu.Unlock()
	if replaced {
		closeBridgeIfLocal(prev)
	}
	return m.Status(), nil
}

// pruneBridgeResidentForUnreachableLocked clears m.bridgeResident except for
// models that currently hold a current-generation active unload barrier on
// m.bridge, so a subsequent recovery probe retains their resident footprint
// until eviction actually succeeds.
func (m *EdgeModel) pruneBridgeResidentForUnreachableLocked() {
	if m.bridgeKey.isZero() || len(m.inFlightUnloads) == 0 {
		m.bridgeResident = nil
		return
	}
	var kept map[string]int64
	for id, bytes := range m.bridgeResident {
		if b := m.activeUnloadBarrierLocked(m.bridgeKey, ModelID(id)); b != nil && b.gen == m.bridgeGen {
			if kept == nil {
				kept = make(map[string]int64)
			}
			kept[id] = maxFootprintBytes(bytes, b.residentBytes)
		}
	}
	for key, b := range m.inFlightUnloads {
		if b == nil || !key.engine.matches(m.bridgeKey) || b.gen != m.bridgeGen || b.residentBytes == 0 {
			continue
		}
		id := string(key.modelID)
		if kept == nil {
			kept = make(map[string]int64)
		}
		if prev, exists := kept[id]; exists {
			kept[id] = maxFootprintBytes(prev, b.residentBytes)
		} else {
			kept[id] = b.residentBytes
		}
	}
	m.bridgeResident = kept
}

func (m *EdgeModel) applyProbeResultLocked(res ProbeResult, err error, lifecycleSnap map[string]uint64) {
	now := time.Now().UTC()
	m.lastProbeAt = now
	if err != nil || !res.Reachable {
		m.bridgeReachable = false
		m.bridgeModels = nil
		m.bridgeModelDetails = nil
		m.bridgeModelBytes = nil
		m.pruneBridgeResidentForUnreachableLocked()
		m.resetBridgeCatalogMetadataLocked()
		m.bridgeHealth = cloneBridgeHealth(res.Health)
		if res.Health != nil {
			m.bridgeHealthSynced = now
		} else {
			m.bridgeHealthSynced = time.Time{}
		}
		if err != nil {
			m.lastProbeErr = redactTokenString(err.Error(), m.bridgeToken)
		} else {
			m.lastProbeErr = "bridge unreachable"
		}
		return
	}
	normModels := make([]string, 0, len(res.Models))
	modelSet := make(map[string]struct{}, len(res.Models))
	for _, rawID := range res.Models {
		id := strings.TrimSpace(rawID)
		if id == "" {
			continue
		}
		if _, dup := modelSet[id]; dup {
			continue
		}
		modelSet[id] = struct{}{}
		normModels = append(normModels, id)
	}

	normDetails := make([]BridgeModelInfo, 0, len(res.ModelDetails))
	detailByID := make(map[string]BridgeModelInfo, len(res.ModelDetails))
	for _, d := range res.ModelDetails {
		id := strings.TrimSpace(d.ID)
		if id == "" {
			continue
		}
		d.ID = id
		d.Quantization = strings.TrimSpace(d.Quantization)
		rawStatus := strings.TrimSpace(string(d.Status))
		if normStatus, ok := NormalizeModelState(rawStatus); ok {
			d.Status = normStatus
		} else {
			d.Status = ModelState(rawStatus)
		}
		normDetails = append(normDetails, d)
		if prev, exists := detailByID[id]; exists {
			merged := prev
			if d.Quantization != "" {
				merged.Quantization = d.Quantization
			}
			if prev.Status == ModelStateLoaded || d.Status == ModelStateLoaded {
				merged.Status = ModelStateLoaded
			} else if d.Status != "" {
				merged.Status = d.Status
			}
			if prev.MemoryMB < 0 || d.MemoryMB < 0 {
				merged.MemoryMB = -1
			} else if d.MemoryMB > prev.MemoryMB {
				merged.MemoryMB = d.MemoryMB
			}
			detailByID[id] = merged
		} else {
			detailByID[id] = d
		}
	}

	m.bridgeReachable = true
	m.bridgeBackend = res.Backend
	m.bridgeModels = normModels
	m.bridgeModelDetails = normDetails
	m.bridgeHealth = cloneBridgeHealth(res.Health)
	if res.Health != nil {
		m.bridgeHealthSynced = now
	} else {
		m.bridgeHealthSynced = time.Time{}
	}
	m.lastProbeErr = ""

	bridgeModelBytes := make(map[string]int64, len(detailByID))
	for id, detail := range detailByID {
		if detail.MemoryMB < 0 {
			// Fail closed on negative bridge-reported footprints without mutating catalog baselines.
			bridgeModelBytes[id] = math.MaxInt64
		} else if detail.MemoryMB > 0 {
			bridgeModelBytes[id] = mbToBytesSaturating(detail.MemoryMB)
		}
	}
	m.bridgeModelBytes = bridgeModelBytes

	catalogBytesByID := make(map[string]int64, len(m.models))
	prevBackendByID := make(map[string]BackendKind, len(m.models))
	for i := range m.models {
		idStr := string(m.models[i].ID)
		prevBackendByID[idStr] = m.models[i].ActiveBackend
		if _, advertised := modelSet[idStr]; advertised {
			m.models[i].ActiveBackend = res.Backend
			if detail, ok := detailByID[idStr]; ok && detail.Quantization != "" {
				m.models[i].Quant = detail.Quantization
			}
		} else if m.models[i].ActiveBackend != "" && m.models[i].ActiveBackend != BackendBuiltin {
			m.restoreModelDefaultsLocked(i)
		}
		catalogBytesByID[idStr] = m.models[i].MemoryBytes
	}

	resolveResidentBytes := func(id string, detail *BridgeModelInfo) int64 {
		if detail != nil {
			if detail.MemoryMB < 0 {
				return math.MaxInt64
			}
			if detail.MemoryMB > 0 {
				return mbToBytesSaturating(detail.MemoryMB)
			}
		}
		if b, ok := catalogBytesByID[id]; ok {
			if b < 0 {
				return math.MaxInt64
			}
			return b
		}
		return 0
	}

	shouldDeferProbeResidency := func(id string) bool {
		if !m.bridgeKey.isZero() && m.activeUnloadBarrierLocked(m.bridgeKey, ModelID(id)) != nil {
			return true
		}
		if m.hasActiveLoadLeaseLocked(m.bridgeGen, id) {
			return true
		}
		if lifecycleSnap != nil && m.modelLifecycleSeq[id] != lifecycleSnap[id] {
			return true
		}
		return false
	}

	prevResident := m.bridgeResident
	resident := make(map[string]int64)
	for id, bytes := range prevResident {
		if shouldDeferProbeResidency(id) {
			resident[id] = bytes
		}
	}
	if !m.bridgeKey.isZero() && len(m.inFlightUnloads) > 0 {
		for key, b := range m.inFlightUnloads {
			if b == nil || !key.engine.matches(m.bridgeKey) || b.gen != m.bridgeGen || b.residentBytes == 0 {
				continue
			}
			id := string(key.modelID)
			if prev, exists := resident[id]; exists {
				resident[id] = maxFootprintBytes(prev, b.residentBytes)
			} else {
				resident[id] = b.residentBytes
			}
		}
	}
	for id, d := range detailByID {
		if d.Status != ModelStateLoaded || shouldDeferProbeResidency(id) {
			continue
		}
		dc := d
		bytes := resolveResidentBytes(id, &dc)
		if prev, exists := resident[id]; exists {
			resident[id] = maxFootprintBytes(prev, bytes)
		} else {
			resident[id] = bytes
		}
	}
	if res.Health != nil {
		for _, rawID := range res.Health.LoadedModels {
			id := strings.TrimSpace(rawID)
			if id == "" || shouldDeferProbeResidency(id) {
				continue
			}
			var detailPtr *BridgeModelInfo
			if d, ok := detailByID[id]; ok {
				// Explicit non-loaded status in /v1/models takes precedence over
				// /v1/health.loaded_models, which native mobile bridges populate
				// with READY models whenever no model is currently LOADED.
				if d.Status != "" && d.Status != ModelStateLoaded {
					continue
				}
				dc := d
				detailPtr = &dc
			}
			bytes := resolveResidentBytes(id, detailPtr)
			if prev, exists := resident[id]; exists {
				resident[id] = maxFootprintBytes(prev, bytes)
			} else {
				resident[id] = bytes
			}
		}
	}
	m.bridgeResident = resident

	// Reconcile retained failed-eviction entries for the current bridge engine.
	if !m.bridgeKey.isZero() && len(m.retainedEvictions) > 0 {
		for k := range m.retainedEvictions {
			if !k.engKey.matches(m.bridgeKey) {
				continue
			}
			if shouldDeferProbeResidency(string(k.modelID)) {
				continue
			}
			delete(m.retainedEvictions, k)
		}
	}

	for i := range m.models {
		idStr := string(m.models[i].ID)
		if shouldDeferProbeResidency(idStr) {
			continue
		}
		if _, isResident := resident[idStr]; isResident {
			m.models[i].State = ModelStateLoaded
			if res.Backend != "" {
				m.models[i].ActiveBackend = res.Backend
			}
			delete(m.loadPaused, m.models[i].ID)
			continue
		}
		if _, advertised := modelSet[idStr]; !advertised {
			continue
		}
		if detail, ok := detailByID[idStr]; ok {
			switch detail.Status {
			case ModelStateReady, ModelStateAvailable:
				m.models[i].State = ModelStateReady
				delete(m.loadPaused, m.models[i].ID)
			case ModelStatePaused:
				m.models[i].State = ModelStatePaused
			default:
				if prevBackendByID[idStr] == BackendBuiltin && m.models[i].State == ModelStateLoaded {
					m.models[i].State = ModelStateReady
				}
			}
		}
		if m.models[i].State == ModelStateAvailable {
			m.models[i].State = ModelStateReady
		}
	}
}

func cloneBridgeHealth(h *BridgeHealth) *BridgeHealth {
	if h == nil {
		return nil
	}
	cp := *h
	if h.BatterySafe != nil {
		b := *h.BatterySafe
		cp.BatterySafe = &b
	}
	if len(h.LoadedModels) > 0 {
		cp.LoadedModels = append([]string(nil), h.LoadedModels...)
	}
	return &cp
}
