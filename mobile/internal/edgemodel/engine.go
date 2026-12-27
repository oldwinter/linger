package edgemodel

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
)

const (
	bytesPerMB        int64 = 1024 * 1024
	maxSafeMBInt64    int64 = math.MaxInt64 / bytesPerMB
	builtinModelBytes int64 = 16 * bytesPerMB
)

// mbToBytesSaturating converts megabytes to bytes without signed int64 overflow.
// Non-positive values return 0; values above math.MaxInt64/(1024*1024) saturate to math.MaxInt64.
func mbToBytesSaturating(mb int) int64 {
	if mb <= 0 {
		return 0
	}
	mb64 := int64(mb)
	if mb64 > maxSafeMBInt64 {
		return math.MaxInt64
	}
	return mb64 * bytesPerMB
}

// addInt64BytesSaturating adds two byte counts with overflow protection.
// Any negative operand fails closed by returning math.MaxInt64 so corrupted
// footprints can never reduce a cumulative total below the budget cap.
func addInt64BytesSaturating(a, b int64) int64 {
	if a < 0 || b < 0 {
		return math.MaxInt64
	}
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

// maxFootprintBytes returns the larger of two byte footprints, failing closed
// to math.MaxInt64 if either operand is negative.
func maxFootprintBytes(a, b int64) int64 {
	if a < 0 || b < 0 {
		return math.MaxInt64
	}
	if a >= b {
		return a
	}
	return b
}

// Engine is the pluggable on-device inference backend contract implemented by
// both BuiltinEngine (zero-CGO deterministic pure-Go) and LocalBridgeEngine
// (optional loopback llama.cpp / Apple Foundation Models / MLX-Swift / LiteRT bridge).
type Engine interface {
	Name() BackendKind
	Probe(ctx context.Context) (ProbeResult, error)
	GenerateText(ctx context.Context, req TextRequest) (TextResponse, error)
	Embed(ctx context.Context, texts []string) ([][]float32, error)
}

type defaultTelemetryProvider struct{}

func (defaultTelemetryProvider) ReadTelemetry() DeviceTelemetry {
	return DeviceTelemetry{
		BatteryPercent:    85,
		Charging:          false,
		AvailableMemoryMB: 2048,
		Thermal:           ThermalNominal,
	}
}

// EdgeModel manages the on-device mini-model catalog, battery/memory/thermal
// guardrails, pluggable local bridge engine, and all 5 mobile edge AI workflows.
type EdgeModel struct {
	mu                 sync.RWMutex
	prefs              config.EdgeAIPreferences
	builtin            *BuiltinEngine
	bridge             Engine
	bridgeGen          uint64
	bridgeURL          string
	bridgeReachable    bool
	bridgeBackend      BackendKind
	bridgeModels       []string
	bridgeModelDetails []BridgeModelInfo
	bridgeModelBytes   map[string]int64
	bridgeResident     map[string]int64
	bridgeHealth       *BridgeHealth
	bridgeHealthSynced time.Time
	lastProbeAt        time.Time
	lastProbeErr       string
	telemetry          TelemetryProvider
	models             []ModelProfile
}

// New creates an EdgeModel manager initialized with prefs and the pure-Go built-in engine.
func New(prefs config.EdgeAIPreferences) *EdgeModel {
	m := &EdgeModel{
		builtin:   NewBuiltinEngine(DefaultEmbeddingDim),
		telemetry: defaultTelemetryProvider{},
		models:    DefaultCatalog(),
	}
	m.Configure(prefs)
	return m
}

// SetTelemetryProvider installs a custom battery/memory/thermal telemetry reader
// (used by platform hooks and deterministic unit tests).
func (m *EdgeModel) SetTelemetryProvider(p TelemetryProvider) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if p == nil {
		m.telemetry = defaultTelemetryProvider{}
		return
	}
	m.telemetry = p
}

func closeBridgeIfLocal(eng Engine) {
	if lb, ok := eng.(*LocalBridgeEngine); ok && lb != nil {
		lb.Close()
	}
}

// SetBridgeEngine injects a custom Engine implementation as the local bridge
// (used by tests or native platform IPC plugins).
func (m *EdgeModel) SetBridgeEngine(eng Engine) {
	m.mu.Lock()
	prev := m.bridge
	m.bridgeGen++
	m.bridge = eng
	if eng == nil || prev != eng {
		m.bridgeReachable = false
		m.bridgeModels = nil
		m.bridgeModelDetails = nil
		m.bridgeModelBytes = nil
		m.bridgeResident = nil
		m.bridgeHealth = nil
		m.bridgeHealthSynced = time.Time{}
	}
	if eng == nil {
		m.bridgeBackend = ""
	} else {
		m.bridgeBackend = eng.Name()
	}
	m.mu.Unlock()
	if prev != eng {
		closeBridgeIfLocal(prev)
	}
}

// Configure applies updated EdgeAIPreferences and reconfigures the loopback bridge
// cleanly without losing loaded model states.
func (m *EdgeModel) Configure(prefs config.EdgeAIPreferences) {
	norm := config.NormalizeEdgeAIPreferences(prefs)
	m.mu.Lock()
	var prevBridge Engine
	prevURL := m.bridgeURL
	prevBackend := m.prefs.Backend
	m.prefs = norm
	m.bridgeURL = norm.BridgeURL
	if norm.BridgeURL != prevURL || norm.Backend != prevBackend {
		prevBridge = m.bridge
		m.bridgeGen++
		m.bridgeReachable = false
		m.bridgeModels = nil
		m.bridgeModelDetails = nil
		m.bridgeModelBytes = nil
		m.bridgeResident = nil
		m.bridgeHealth = nil
		m.bridgeHealthSynced = time.Time{}
		m.lastProbeErr = ""
		if norm.BridgeURL == "" {
			m.bridge = nil
			m.bridgeBackend = ""
		} else {
			eng, err := NewLocalBridgeEngine(BackendKind(norm.Backend), norm.BridgeURL)
			if err != nil {
				m.bridge = nil
				m.bridgeBackend = ""
				m.lastProbeErr = err.Error()
			} else {
				m.bridge = eng
				m.bridgeBackend = eng.Name()
			}
		}
	}
	m.mu.Unlock()
	closeBridgeIfLocal(prevBridge)
}

// Preferences returns the current normalized EdgeAIPreferences snapshot.
func (m *EdgeModel) Preferences() config.EdgeAIPreferences {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.prefs
}

// ProbeBridge checks whether the configured local loopback bridge is reachable
// and updates model catalog readiness accordingly.
func (m *EdgeModel) ProbeBridge(ctx context.Context) EngineStatus {
	m.mu.RLock()
	bridge := m.bridge
	bridgeURL := m.bridgeURL
	prefBackend := BackendKind(m.prefs.Backend)
	gen := m.bridgeGen
	m.mu.RUnlock()

	if bridge == nil && bridgeURL != "" {
		if eng, err := NewLocalBridgeEngine(prefBackend, bridgeURL); err == nil {
			m.mu.Lock()
			if m.bridgeGen == gen && m.bridge == nil {
				m.bridge = eng
				bridge = eng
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
				m.lastProbeAt = time.Now().UTC()
				m.lastProbeErr = err.Error()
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
			m.lastProbeAt = time.Now().UTC()
			m.lastProbeErr = ""
		}
		m.mu.Unlock()
		return m.Status()
	}

	res, err := bridge.Probe(ctx)
	m.mu.Lock()
	if m.bridgeGen == gen {
		m.applyProbeResultLocked(res, err)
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
	m.mu.RUnlock()

	disc, err := AutoDiscoverLocalBridge(ctx, candidates...)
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
		m.bridgeResident = nil
		m.bridgeHealth = nil
		m.bridgeHealthSynced = time.Time{}
		m.lastProbeAt = time.Now().UTC()
		if err != nil {
			m.lastProbeErr = err.Error()
		} else {
			m.lastProbeErr = ErrNoLocalBridgeFound.Error()
		}
		m.mu.Unlock()
		return m.Status(), err
	}
	prev := m.bridge
	m.bridgeGen++
	m.bridge = disc.Engine
	m.bridgeURL = disc.Candidate.URL
	m.applyProbeResultLocked(disc.Probe, nil)
	m.mu.Unlock()
	if prev != disc.Engine {
		closeBridgeIfLocal(prev)
	}
	return m.Status(), nil
}

func (m *EdgeModel) applyProbeResultLocked(res ProbeResult, err error) {
	now := time.Now().UTC()
	m.lastProbeAt = now
	if err != nil || !res.Reachable {
		m.bridgeReachable = false
		m.bridgeModels = nil
		m.bridgeModelDetails = nil
		m.bridgeModelBytes = nil
		m.bridgeResident = nil
		m.bridgeHealth = cloneBridgeHealth(res.Health)
		if res.Health != nil {
			m.bridgeHealthSynced = now
		} else {
			m.bridgeHealthSynced = time.Time{}
		}
		if err != nil {
			m.lastProbeErr = err.Error()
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
	for i := range m.models {
		idStr := string(m.models[i].ID)
		if _, advertised := modelSet[idStr]; advertised {
			m.models[i].ActiveBackend = res.Backend
			if detail, ok := detailByID[idStr]; ok && detail.Quantization != "" {
				m.models[i].Quant = detail.Quantization
			}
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

	resident := make(map[string]int64)
	for id, d := range detailByID {
		if d.Status != ModelStateLoaded {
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
			if id == "" {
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

	for i := range m.models {
		idStr := string(m.models[i].ID)
		if _, isResident := resident[idStr]; isResident {
			m.models[i].State = ModelStateLoaded
			if m.models[i].ActiveBackend == "" || m.models[i].ActiveBackend == BackendBuiltin {
				m.models[i].ActiveBackend = res.Backend
			}
			continue
		}
		if _, advertised := modelSet[idStr]; !advertised {
			if m.models[i].ActiveBackend != "" && m.models[i].ActiveBackend != BackendBuiltin {
				m.models[i].ActiveBackend = BackendBuiltin
			}
			continue
		}
		if detail, ok := detailByID[idStr]; ok {
			switch detail.Status {
			case ModelStateReady, ModelStateAvailable:
				m.models[i].State = ModelStateReady
			case ModelStatePaused:
				m.models[i].State = ModelStatePaused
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

func (m *EdgeModel) resolveGuardrailInputsLocked() (DeviceTelemetry, BudgetPolicy, bool, string, time.Time) {
	tel := m.telemetry.ReadTelemetry()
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

func (m *EdgeModel) evaluateGuardrailsLocked(enabled bool, requestedModelBytes int64) (DeviceTelemetry, BudgetDecision, GuardrailStatus) {
	effectiveTel, effectivePolicy, batterySafe, source, syncedAt := m.resolveGuardrailInputsLocked()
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
// cumulative resident bridge memory.
func (m *EdgeModel) GuardrailStatus() GuardrailStatus {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, _, guardrails := m.evaluateGuardrailsLocked(m.prefs.Enabled, m.residentBridgeBytesLocked(""))
	return guardrails
}

// EvaluateBudget evaluates memory, battery, and thermal guardrails for modelID.
// When modelID will be served on the reachable bridge, it evaluates modelID plus
// all other resident bridge models. When modelID will run on the built-in backend,
// it checks both the model's standalone catalog footprint and the resident bridge
// footprint plus built-in fallback overhead so unadvertised models are not double-
// charged as bridge-resident loads alongside already-loaded bridge models.
func (m *EdgeModel) EvaluateBudget(modelID ModelID) BudgetDecision {
	m.mu.RLock()
	defer m.mu.RUnlock()
	reqBytes := m.effectiveBudgetBytesLocked(modelID)
	_, dec, _ := m.evaluateGuardrailsLocked(m.prefs.Enabled, reqBytes)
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
	return slices.Contains(m.bridgeModels, string(prof.ID))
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

// residentBridgeBytesLocked returns the deduplicated cumulative footprint in bytes
// of all models resident on the reachable bridge (both bridge-reported loaded
// models and locally loaded bridge-backed catalog entries), optionally excluding
// excludeID so callers do not double-count a target model that is already resident.
func (m *EdgeModel) residentBridgeBytesLocked(excludeID ModelID) int64 {
	if !m.bridgeReachable {
		return 0
	}
	byID := make(map[string]int64, len(m.bridgeResident)+len(m.models))
	for id, bytes := range m.bridgeResident {
		if excludeID != "" && id == string(excludeID) {
			continue
		}
		byID[id] = bytes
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
		if prev, exists := byID[id]; exists {
			byID[id] = maxFootprintBytes(prev, memBytes)
		} else {
			byID[id] = memBytes
		}
	}
	var total int64
	for _, bytes := range byID {
		total = addInt64BytesSaturating(total, bytes)
	}
	return total
}

// cumulativeBridgeRequestBytesLocked returns the total bridge memory footprint
// required to run modelID alongside all other currently resident bridge models.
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
// any models currently resident on the bridge.
func (m *EdgeModel) effectiveRequestedBytesLocked(modelID ModelID) int64 {
	if m.willServeOnBridgeLocked(modelID) {
		return m.cumulativeBridgeRequestBytesLocked(modelID)
	}
	// Pure-Go built-in fallback runs in <16 MB regardless of GGUF footprint,
	// while still respecting any models already resident on the bridge.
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

// LoadModel marks a catalog model as loaded if it fits within active resource guardrails.
func (m *EdgeModel) LoadModel(id ModelID) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	idx := -1
	for i := range m.models {
		if m.models[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return fmt.Errorf("edgemodel: unknown model %q", id)
	}
	// Charge the footprint of the backend that will actually serve this model
	// plus any models already resident on the bridge.
	willBridge := m.willServeOnBridgeLocked(id)
	reqBytes := m.effectiveRequestedBytesLocked(id)
	_, dec, _ := m.evaluateGuardrailsLocked(true, reqBytes)
	if !dec.Allowed {
		m.models[idx].State = ModelStatePaused
		return fmt.Errorf("edgemodel: guardrail blocked loading %s (%s)", id, dec.ReasonCode)
	}
	m.models[idx].State = ModelStateLoaded
	if willBridge {
		m.models[idx].ActiveBackend = m.bridgeBackend
	} else {
		m.models[idx].ActiveBackend = BackendBuiltin
	}
	return nil
}

// UnloadModel releases a loaded model profile back to Ready state.
func (m *EdgeModel) UnloadModel(id ModelID) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.models {
		if m.models[i].ID == id {
			m.models[i].State = ModelStateReady
			return nil
		}
	}
	return fmt.Errorf("edgemodel: unknown model %q", id)
}

// Status returns a consistent, thread-safe EngineStatus snapshot.
func (m *EdgeModel) Status() EngineStatus {
	m.mu.RLock()
	defer m.mu.RUnlock()

	tel, policy, batterySafe, source, syncedAt := m.resolveGuardrailInputsLocked()
	globalBudget := evaluateBudgetPolicyWithBattery(m.prefs.Enabled, policy, tel, batterySafe, 0)
	budget := evaluateBudgetPolicyWithBattery(m.prefs.Enabled, policy, tel, batterySafe, m.residentBridgeBytesLocked(""))
	guardrailMemoryLimitMB := policy.MaxMemoryMB
	if guardrailMemoryLimitMB < 0 {
		guardrailMemoryLimitMB = 0
	}
	guardrails := GuardrailStatus{
		ThermalState:     tel.Thermal,
		ThermalThrottled: isThermalThrottled(policy.ThermalGuard, tel.Thermal),
		BatterySafe:      batterySafe,
		MemoryLimitMB:    guardrailMemoryLimitMB,
		Degraded:         budget.Degraded,
		ReasonCode:       budget.ReasonCode,
		Source:           source,
		SyncedAt:         syncedAt,
	}

	activeBackend := BackendBuiltin
	if m.prefs.EffectiveBackend() != string(BackendBuiltin) && m.bridgeReachable && globalBudget.Allowed {
		if m.bridgeBackend != "" {
			activeBackend = m.bridgeBackend
		} else {
			activeBackend = BackendLlamaCpp
		}
	}

	modelsCopy := make([]ModelProfile, len(m.models))
	for i, prof := range m.models {
		if m.bridgeReachable {
			if bridgeBytes, ok := m.bridgeModelBytes[string(prof.ID)]; ok {
				prof.MemoryBytes = bridgeBytes
			}
		}
		if m.prefs.Enabled && budget.Degraded && prof.State == ModelStateLoaded && m.isBridgeBackedModelLocked(prof) {
			prof.State = ModelStatePaused
		}
		modelsCopy[i] = prof
	}

	return EngineStatus{
		Enabled:            m.prefs.Enabled,
		Preferred:          BackendKind(m.prefs.EffectiveBackend()),
		ActiveBackend:      activeBackend,
		BridgeURL:          m.bridgeURL,
		BridgeReachable:    m.bridgeReachable,
		BridgeModels:       append([]string(nil), m.bridgeModels...),
		BridgeModelDetails: append([]BridgeModelInfo(nil), m.bridgeModelDetails...),
		BridgeHealth:       cloneBridgeHealth(m.bridgeHealth),
		Telemetry:          tel,
		Budget:             budget,
		Guardrails:         guardrails,
		Models:             modelsCopy,
		LastProbeAt:        m.lastProbeAt,
		LastProbeErr:       m.lastProbeErr,
	}
}

// activeBridgeIfAllowed returns the configured local bridge Engine only when
// bridge mode is enabled, reachable, advertises or hosts modelID, and is allowed
// by cumulative memory/battery/thermal guardrails.
func (m *EdgeModel) activeBridgeIfAllowed(modelID ModelID) (Engine, BackendKind) {
	m.mu.RLock()
	bridge := m.bridge
	backend := m.bridgeBackend
	if bridge == nil || !m.willServeOnBridgeLocked(modelID) {
		m.mu.RUnlock()
		return nil, BackendBuiltin
	}
	reqBytes := m.cumulativeBridgeRequestBytesLocked(modelID)
	// If EdgeModel is invoked explicitly, check hardware guardrails even when
	// preferences haven't toggled Enabled (allows direct unit/tool calls).
	_, dec, _ := m.evaluateGuardrailsLocked(true, reqBytes)
	m.mu.RUnlock()

	if !dec.Allowed {
		return nil, BackendBuiltin
	}
	if backend == "" {
		backend = bridge.Name()
	}
	return bridge, backend
}

// EmbedText returns a compact unit-normalized embedding vector for text using the
// local bridge if active & dimension-compatible, or the zero-CGO BuiltinEngine.
func (m *EdgeModel) EmbedText(ctx context.Context, text string) ([]float32, error) {
	vecs, err := m.EmbedTexts(ctx, []string{text})
	if err != nil {
		return nil, err
	}
	if len(vecs) == 0 {
		return nil, errors.New("edgemodel: empty embedding result")
	}
	return vecs[0], nil
}

// EmbedTexts computes compact embedding vectors for a batch of texts.
func (m *EdgeModel) EmbedTexts(ctx context.Context, texts []string) ([][]float32, error) {
	if len(texts) == 0 {
		return nil, nil
	}
	if bridge, _ := m.activeBridgeIfAllowed(ModelEmbedMultilingual); bridge != nil {
		bCtx, cancel := context.WithTimeout(ctx, 600*time.Millisecond)
		vecs, err := bridge.Embed(bCtx, texts)
		cancel()
		if err == nil && len(vecs) == len(texts) {
			valid := true
			for _, v := range vecs {
				if len(v) == 0 {
					valid = false
					break
				}
			}
			if valid {
				return vecs, nil
			}
		}
	}
	return m.builtin.Embed(ctx, texts)
}

// EmbeddingModelID returns the active embedding model identifier stored alongside
// quantized vectors in SQLite.
func (m *EdgeModel) EmbeddingModelID() string {
	if bridge, kind := m.activeBridgeIfAllowed(ModelEmbedMultilingual); bridge != nil {
		return string(ModelEmbedMultilingual) + ":" + string(kind)
	}
	return string(ModelEmbedMultilingual) + ":" + string(BackendBuiltin)
}

// BackendDisplayName returns a human-friendly short name for a BackendKind.
func BackendDisplayName(kind BackendKind) string {
	switch BackendKind(strings.ToLower(strings.TrimSpace(string(kind)))) {
	case BackendLlamaCpp:
		return "llama.cpp"
	case BackendAppleFM:
		return "Apple FM"
	case BackendMLXSwift:
		return "MLX-Swift"
	case BackendLiteRT:
		return "LiteRT"
	case BackendBuiltin:
		return "Built-in Pure-Go"
	default:
		return "Auto"
	}
}
