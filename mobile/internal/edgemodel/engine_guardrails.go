package edgemodel

import (
	"math"
	"slices"
	"time"
)

func thermalSeverity(t ThermalState) int {
	switch t {
	case ThermalFair:
		return 1
	case ThermalSerious:
		return 2
	case ThermalCritical:
		return 3
	default:
		return 0
	}
}

func isThermalThrottled(guard string, thermal ThermalState) bool {
	switch guard {
	case "strict":
		return thermal == ThermalFair || thermal == ThermalSerious || thermal == ThermalCritical
	case "balanced":
		return thermal == ThermalSerious || thermal == ThermalCritical
	default:
		return false
	}
}

func (m *EdgeModel) resolveGuardrailInputsLocked(tel DeviceTelemetry) (DeviceTelemetry, BudgetPolicy, bool, string, time.Time) {
	policy := BudgetPolicy{
		MaxMemoryMB:       m.prefs.EffectiveMaxMemoryMB(),
		MinBatteryPercent: m.prefs.EffectiveMinBatteryPercent(),
		ThermalGuard:      m.prefs.EffectiveThermalGuard(),
	}

	effectiveTel := tel
	effectivePolicy := policy
	batterySafe := tel.Charging || tel.BatteryPercent <= 0 || tel.BatteryPercent >= policy.MinBatteryPercent
	source := "device"
	var syncedAt time.Time

	if m.bridgeReachable && m.bridgeHealth != nil {
		source = "bridge"
		syncedAt = m.bridgeHealthSynced

		bridgeThermal := m.bridgeHealth.ThermalState
		if bridgeThermal == "" && m.bridgeHealth.Status == "throttled" {
			bridgeThermal = ThermalSerious
		}
		if thermalSeverity(bridgeThermal) > thermalSeverity(effectiveTel.Thermal) {
			effectiveTel.Thermal = bridgeThermal
		}
		if m.bridgeHealth.BatterySafe != nil && !*m.bridgeHealth.BatterySafe {
			batterySafe = false
		}
		if m.bridgeHealth.MemoryLimitMB < 0 {
			// Fail closed on negative bridge-reported memory limits so malformed
			// telemetry cannot fall back to an unrestricted budget.
			effectivePolicy.MaxMemoryMB = m.bridgeHealth.MemoryLimitMB
		} else if m.bridgeHealth.MemoryLimitMB > 0 {
			if effectivePolicy.MaxMemoryMB <= 0 || m.bridgeHealth.MemoryLimitMB < effectivePolicy.MaxMemoryMB {
				effectivePolicy.MaxMemoryMB = m.bridgeHealth.MemoryLimitMB
			}
		}
	}
	return effectiveTel, effectivePolicy, batterySafe, source, syncedAt
}

func (m *EdgeModel) evaluateGuardrailsLocked(enabled bool, tel DeviceTelemetry, requestedModelBytes int64) (DeviceTelemetry, BudgetDecision, GuardrailStatus) {
	effectiveTel, effectivePolicy, batterySafe, source, syncedAt := m.resolveGuardrailInputsLocked(tel)
	budget := evaluateBudgetPolicyWithBattery(enabled, effectivePolicy, effectiveTel, batterySafe, requestedModelBytes)
	guardrailMemoryLimitMB := effectivePolicy.MaxMemoryMB
	if guardrailMemoryLimitMB < 0 {
		guardrailMemoryLimitMB = 0
	}
	guardrails := GuardrailStatus{
		ThermalState:     effectiveTel.Thermal,
		ThermalThrottled: isThermalThrottled(effectivePolicy.ThermalGuard, effectiveTel.Thermal),
		BatterySafe:      batterySafe,
		MemoryLimitMB:    guardrailMemoryLimitMB,
		Degraded:         budget.Degraded,
		ReasonCode:       budget.ReasonCode,
		Source:           source,
		SyncedAt:         syncedAt,
	}
	return effectiveTel, budget, guardrails
}

// GuardrailStatus returns the current effective thermal, battery, and memory
// guardrail state including synced native bridge /v1/health telemetry and
// cumulative resident + reserved bridge memory.
func (m *EdgeModel) GuardrailStatus() GuardrailStatus {
	tel := m.readTelemetry()
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, _, guardrails := m.evaluateGuardrailsLocked(m.prefs.Enabled, tel, m.residentBridgeBytesLocked(""))
	return guardrails
}

// EvaluateBudget evaluates memory, battery, and thermal guardrails for modelID.
// When modelID will be served on the reachable bridge, it evaluates modelID plus
// all other resident and in-flight reserved bridge models. When modelID will run
// on the built-in backend, it checks both the model's standalone catalog footprint
// and the resident+reserved bridge footprint plus built-in fallback overhead so
// unadvertised models are not double-charged as bridge-resident loads alongside
// already-loaded bridge models.
func (m *EdgeModel) EvaluateBudget(modelID ModelID) BudgetDecision {
	tel := m.readTelemetry()
	m.mu.RLock()
	defer m.mu.RUnlock()
	reqBytes := m.effectiveBudgetBytesLocked(modelID)
	_, dec, _ := m.evaluateGuardrailsLocked(m.prefs.Enabled, tel, reqBytes)
	return dec
}

func evaluateBudgetPolicyWithBattery(enabled bool, policy BudgetPolicy, tel DeviceTelemetry, batterySafe bool, requestedModelBytes int64) BudgetDecision {
	maxBudgetBytes := mbToBytesSaturating(policy.MaxMemoryMB)
	if policy.MaxMemoryMB >= 0 && tel.AvailableMemoryMB > 0 {
		availBytes := mbToBytesSaturating(tel.AvailableMemoryMB)
		// Reserve 25% OS headroom without overflowing int64 on large telemetry values.
		safeAvail := (availBytes / 4) * 3
		if maxBudgetBytes == 0 || safeAvail < maxBudgetBytes {
			maxBudgetBytes = safeAvail
		}
	}
	if !enabled {
		return BudgetDecision{
			Allowed:                  false,
			Degraded:                 false,
			ReasonCode:               "disabled",
			MaxRecommendedModelBytes: maxBudgetBytes,
		}
	}
	// Thermal guardrail.
	if isThermalThrottled(policy.ThermalGuard, tel.Thermal) {
		return BudgetDecision{
			Allowed:                  false,
			Degraded:                 true,
			ReasonCode:               "thermal_throttle",
			MaxRecommendedModelBytes: maxBudgetBytes,
		}
	}
	// Battery floor guardrail (bypassed when charging, or overridden by bridge battery_safe=false).
	if !batterySafe {
		return BudgetDecision{
			Allowed:                  false,
			Degraded:                 true,
			ReasonCode:               "low_battery",
			MaxRecommendedModelBytes: maxBudgetBytes,
		}
	}
	// Fail closed on negative/invalid or saturated memory footprints as well as
	// requests exceeding the effective memory budget.
	if policy.MaxMemoryMB < 0 ||
		requestedModelBytes < 0 ||
		requestedModelBytes == math.MaxInt64 ||
		(requestedModelBytes > 0 && maxBudgetBytes > 0 && requestedModelBytes > maxBudgetBytes) {
		return BudgetDecision{
			Allowed:                  false,
			Degraded:                 true,
			ReasonCode:               "memory_budget_exceeded",
			MaxRecommendedModelBytes: maxBudgetBytes,
		}
	}
	return BudgetDecision{
		Allowed:                  true,
		Degraded:                 false,
		MaxRecommendedModelBytes: maxBudgetBytes,
	}
}

func (m *EdgeModel) isBridgeBackedModelLocked(prof ModelProfile) bool {
	if !m.bridgeReachable {
		return false
	}
	if prof.ActiveBackend != "" && prof.ActiveBackend != BackendBuiltin {
		return true
	}
	if _, resident := m.bridgeResident[string(prof.ID)]; resident {
		return true
	}
	if prof.State == ModelStateLoaded && prof.ActiveBackend == BackendBuiltin {
		return false
	}
	return m.prefs.EffectiveBackend() != string(BackendBuiltin) && slices.Contains(m.bridgeModels, string(prof.ID))
}

func (m *EdgeModel) willServeOnBridgeLocked(id ModelID) bool {
	if !m.bridgeReachable || m.prefs.EffectiveBackend() == string(BackendBuiltin) {
		return false
	}
	if slices.Contains(m.bridgeModels, string(id)) {
		return true
	}
	_, resident := m.bridgeResident[string(id)]
	return resident
}

func (m *EdgeModel) modelMemoryBytesLocked(modelID ModelID) int64 {
	var bytes int64
	found := false
	for _, prof := range m.models {
		if prof.ID == modelID {
			bytes = prof.MemoryBytes
			found = true
			break
		}
	}
	if m.bridgeReachable {
		if bridgeBytes, ok := m.bridgeModelBytes[string(modelID)]; ok {
			bytes = bridgeBytes
			found = true
		}
		if resBytes, ok := m.bridgeResident[string(modelID)]; ok {
			if !found {
				return resBytes
			}
			return maxFootprintBytes(bytes, resBytes)
		}
	}
	return bytes
}

func (m *EdgeModel) residentBridgeOnlyBytesLocked(excludeID ModelID) int64 {
	var currentByID map[string]int64
	if m.bridgeReachable {
		currentByID = make(map[string]int64, len(m.bridgeResident)+len(m.models))
		for id, bytes := range m.bridgeResident {
			if excludeID != "" && id == string(excludeID) {
				continue
			}
			currentByID[id] = bytes
		}
		for _, prof := range m.models {
			if excludeID != "" && prof.ID == excludeID {
				continue
			}
			if prof.State != ModelStateLoaded || !m.isBridgeBackedModelLocked(prof) {
				continue
			}
			id := string(prof.ID)
			memBytes := prof.MemoryBytes
			if bridgeBytes, ok := m.bridgeModelBytes[id]; ok {
				memBytes = bridgeBytes
			}
			if prev, exists := currentByID[id]; exists {
				currentByID[id] = maxFootprintBytes(prev, memBytes)
			} else {
				currentByID[id] = memBytes
			}
		}
	}

	var detachedByKey map[leaseKey]int64
	addDetached := func(gen uint64, modelID string, bytes int64) {
		if detachedByKey == nil {
			detachedByKey = make(map[leaseKey]int64, len(m.inFlightUnloads)+len(m.retainedEvictions))
		}
		lk := leaseKey{gen: gen, modelID: modelID}
		if prev, exists := detachedByKey[lk]; exists {
			detachedByKey[lk] = maxFootprintBytes(prev, bytes)
		} else {
			detachedByKey[lk] = bytes
		}
	}

	currentEngKey := m.bridgeKey
	for key, b := range m.inFlightUnloads {
		if b == nil || b.residentBytes == 0 {
			continue
		}
		modelID := string(key.modelID)
		if m.bridgeReachable && b.gen == m.bridgeGen && key.engine.matches(currentEngKey) {
			if excludeID != "" && modelID == string(excludeID) {
				continue
			}
			if prev, exists := currentByID[modelID]; exists {
				currentByID[modelID] = maxFootprintBytes(prev, b.residentBytes)
			} else {
				currentByID[modelID] = b.residentBytes
			}
			continue
		}
		addDetached(b.gen, modelID, b.residentBytes)
	}

	for key, entry := range m.retainedEvictions {
		if entry.bytes == 0 {
			continue
		}
		modelID := string(key.modelID)
		if m.bridgeReachable && entry.gen == m.bridgeGen && key.engKey.matches(currentEngKey) {
			if excludeID != "" && modelID == string(excludeID) {
				continue
			}
			if prev, exists := currentByID[modelID]; exists {
				currentByID[modelID] = maxFootprintBytes(prev, entry.bytes)
			} else {
				currentByID[modelID] = entry.bytes
			}
			continue
		}
		addDetached(entry.gen, modelID, entry.bytes)
	}

	var total int64
	for _, bytes := range currentByID {
		total = addInt64BytesSaturating(total, bytes)
	}
	for _, bytes := range detachedByKey {
		total = addInt64BytesSaturating(total, bytes)
	}
	return total
}

func (m *EdgeModel) reservedBridgeBytesLocked() int64 {
	if len(m.inFlightLeases) == 0 {
		return 0
	}
	byKey := make(map[leaseKey]int64, len(m.inFlightLeases))
	for _, lease := range m.inFlightLeases {
		key := leaseKey{gen: lease.gen, modelID: lease.modelID}
		if prev, exists := byKey[key]; exists {
			byKey[key] = maxFootprintBytes(prev, lease.bytes)
		} else {
			byKey[key] = lease.bytes
		}
	}
	var total int64
	for _, bytes := range byKey {
		total = addInt64BytesSaturating(total, bytes)
	}
	return total
}

func (m *EdgeModel) reserveInFlightLocked(id string, bytes int64, isLoad bool) uint64 {
	if m.inFlightLeases == nil {
		m.inFlightLeases = make(map[uint64]inFlightLease)
	}
	m.nextLeaseID++
	leaseID := m.nextLeaseID
	m.inFlightLeases[leaseID] = inFlightLease{
		gen:     m.bridgeGen,
		modelID: id,
		bytes:   bytes,
		isLoad:  isLoad,
	}
	return leaseID
}

func (m *EdgeModel) hasActiveLoadLeaseLocked(gen uint64, id string) bool {
	for _, lease := range m.inFlightLeases {
		if lease.isLoad && lease.gen == gen && lease.modelID == id {
			return true
		}
	}
	return false
}

func (m *EdgeModel) releaseInFlightLocked(leaseID uint64) {
	delete(m.inFlightLeases, leaseID)
}

func (m *EdgeModel) confirmedBridgeResidentBytesLocked(id ModelID) int64 {
	var bytes int64
	if resBytes, ok := m.bridgeResident[string(id)]; ok {
		bytes = resBytes
	}
	for _, prof := range m.models {
		if prof.ID == id {
			if prof.State == ModelStateLoaded && m.isBridgeBackedModelLocked(prof) {
				memBytes := prof.MemoryBytes
				if bridgeBytes, ok := m.bridgeModelBytes[string(id)]; ok {
					memBytes = bridgeBytes
				}
				if bytes == 0 {
					bytes = memBytes
				} else {
					bytes = maxFootprintBytes(bytes, memBytes)
				}
			}
			break
		}
	}
	return bytes
}

// cumulativeBridgeRequestBytesLocked returns the total bridge memory footprint
// required to run modelID alongside all other currently resident and in-flight
// reserved bridge models.
func (m *EdgeModel) cumulativeBridgeRequestBytesLocked(modelID ModelID) int64 {
	targetBytes := m.modelMemoryBytesLocked(modelID)
	if targetBytes < 0 {
		return math.MaxInt64
	}
	return addInt64BytesSaturating(m.residentBridgeBytesLocked(modelID), targetBytes)
}

// effectiveRequestedBytesLocked computes the runtime memory footprint required
// to load or serve modelID on its effective backend (bridge if advertised or
// resident on the reachable bridge, otherwise pure-Go built-in fallback) plus
// any models currently resident or reserved in-flight on the bridge.
func (m *EdgeModel) effectiveRequestedBytesLocked(modelID ModelID) int64 {
	if m.willServeOnBridgeLocked(modelID) {
		return m.cumulativeBridgeRequestBytesLocked(modelID)
	}
	// Pure-Go built-in fallback runs in <16 MB regardless of GGUF footprint,
	// while still respecting any models already resident or reserved on the bridge.
	return addInt64BytesSaturating(m.residentBridgeBytesLocked(""), builtinModelBytes)
}

// effectiveBudgetBytesLocked computes the memory footprint checked by EvaluateBudget:
// cumulative bridge memory when modelID will run on the bridge, or the stricter of
// modelID's standalone catalog footprint and the built-in fallback footprint when
// modelID is not served by the bridge.
func (m *EdgeModel) effectiveBudgetBytesLocked(modelID ModelID) int64 {
	if m.willServeOnBridgeLocked(modelID) {
		return m.cumulativeBridgeRequestBytesLocked(modelID)
	}
	fallbackBytes := addInt64BytesSaturating(m.residentBridgeBytesLocked(""), builtinModelBytes)
	return maxFootprintBytes(m.modelMemoryBytesLocked(modelID), fallbackBytes)
}
