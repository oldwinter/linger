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
	if eng == nil {
		m.bridgeReachable = false
		m.bridgeBackend = ""
		m.bridgeModels = nil
		m.bridgeModelDetails = nil
		m.bridgeHealth = nil
		m.bridgeHealthSynced = time.Time{}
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
	m.bridgeReachable = true
	m.bridgeBackend = res.Backend
	m.bridgeModels = append([]string(nil), res.Models...)
	m.bridgeModelDetails = append([]BridgeModelInfo(nil), res.ModelDetails...)
	m.bridgeHealth = cloneBridgeHealth(res.Health)
	if res.Health != nil {
		m.bridgeHealthSynced = now
	} else {
		m.bridgeHealthSynced = time.Time{}
	}
	m.lastProbeErr = ""

	detailByID := make(map[string]BridgeModelInfo, len(res.ModelDetails))
	for _, d := range res.ModelDetails {
		detailByID[d.ID] = d
	}
	for i := range m.models {
		idStr := string(m.models[i].ID)
		if slices.Contains(res.Models, idStr) {
			m.models[i].ActiveBackend = res.Backend
			if detail, ok := detailByID[idStr]; ok {
				if detail.Quantization != "" {
					m.models[i].Quant = detail.Quantization
				}
				if detail.MemoryMB < 0 {
					// Fail closed on negative bridge-reported footprints so malformed metadata cannot bypass guardrails.
					m.models[i].MemoryBytes = math.MaxInt64
				} else if detail.MemoryMB > 0 {
					m.models[i].MemoryBytes = mbToBytesSaturating(detail.MemoryMB)
				}
				if detail.Status == ModelStateLoaded {
					m.models[i].State = ModelStateLoaded
				} else if detail.Status == ModelStateReady && m.models[i].State == ModelStateAvailable {
					m.models[i].State = ModelStateReady
				}
			}
			if m.models[i].State == ModelStateAvailable {
				m.models[i].State = ModelStateReady
			}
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

func (m *EdgeModel) evaluateGuardrailsLocked(enabled bool, requestedModelBytes int64) (DeviceTelemetry, BudgetDecision, GuardrailStatus) {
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
		if m.bridgeHealth.MemoryLimitMB > 0 {
			if effectivePolicy.MaxMemoryMB <= 0 || m.bridgeHealth.MemoryLimitMB < effectivePolicy.MaxMemoryMB {
				effectivePolicy.MaxMemoryMB = m.bridgeHealth.MemoryLimitMB
			}
		}
	}

	budget := evaluateBudgetPolicyWithBattery(enabled, effectivePolicy, effectiveTel, batterySafe, requestedModelBytes)
	guardrails := GuardrailStatus{
		ThermalState:     effectiveTel.Thermal,
		ThermalThrottled: isThermalThrottled(effectivePolicy.ThermalGuard, effectiveTel.Thermal),
		BatterySafe:      batterySafe,
		MemoryLimitMB:    effectivePolicy.MaxMemoryMB,
		Degraded:         budget.Degraded,
		ReasonCode:       budget.ReasonCode,
		Source:           source,
		SyncedAt:         syncedAt,
	}
	return effectiveTel, budget, guardrails
}

// GuardrailStatus returns the current effective thermal, battery, and memory
// guardrail state including synced native bridge /v1/health telemetry.
func (m *EdgeModel) GuardrailStatus() GuardrailStatus {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, _, guardrails := m.evaluateGuardrailsLocked(m.prefs.Enabled, 0)
	return guardrails
}

// EvaluateBudget evaluates memory, battery, and thermal guardrails for modelID.
func (m *EdgeModel) EvaluateBudget(modelID ModelID) BudgetDecision {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var modelBytes int64
	for _, prof := range m.models {
		if prof.ID == modelID {
			modelBytes = prof.MemoryBytes
			break
		}
	}
	_, dec, _ := m.evaluateGuardrailsLocked(m.prefs.Enabled, modelBytes)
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

func (m *EdgeModel) cumulativeLoadBytesLocked(targetIdx int) int64 {
	if !m.bridgeReachable {
		// Pure-Go built-in fallback runs in <16 MB regardless of GGUF footprint.
		return builtinModelBytes
	}
	total := m.models[targetIdx].MemoryBytes
	if total < 0 {
		return math.MaxInt64
	}
	for i, prof := range m.models {
		if i == targetIdx || prof.State != ModelStateLoaded {
			continue
		}
		if !m.isBridgeBackedModelLocked(prof) {
			continue
		}
		total = addInt64BytesSaturating(total, prof.MemoryBytes)
	}
	return total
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
	// Check cumulative loaded footprint plus requested model when bridge is active.
	reqBytes := m.cumulativeLoadBytesLocked(idx)
	_, dec, _ := m.evaluateGuardrailsLocked(true, reqBytes)
	if !dec.Allowed {
		m.models[idx].State = ModelStatePaused
		return fmt.Errorf("edgemodel: guardrail blocked loading %s (%s)", id, dec.ReasonCode)
	}
	m.models[idx].State = ModelStateLoaded
	if m.bridgeReachable && slices.Contains(m.bridgeModels, string(id)) {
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

	tel, budget, guardrails := m.evaluateGuardrailsLocked(m.prefs.Enabled, 0)

	activeBackend := BackendBuiltin
	if m.prefs.EffectiveBackend() != string(BackendBuiltin) && m.bridgeReachable && budget.Allowed {
		if m.bridgeBackend != "" {
			activeBackend = m.bridgeBackend
		} else {
			activeBackend = BackendLlamaCpp
		}
	}

	modelsCopy := make([]ModelProfile, len(m.models))
	for i, prof := range m.models {
		if m.prefs.Enabled && budget.Degraded && prof.State == ModelStateLoaded && activeBackend != BackendBuiltin {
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
// bridge mode is enabled, reachable, and allowed by memory/battery/thermal guardrails.
func (m *EdgeModel) activeBridgeIfAllowed(modelID ModelID) (Engine, BackendKind) {
	m.mu.RLock()
	prefs := m.prefs
	bridge := m.bridge
	reachable := m.bridgeReachable
	backend := m.bridgeBackend
	var modelBytes int64
	for _, prof := range m.models {
		if prof.ID == modelID {
			modelBytes = prof.MemoryBytes
			break
		}
	}
	// If EdgeModel is invoked explicitly, check hardware guardrails even when
	// preferences haven't toggled Enabled (allows direct unit/tool calls).
	_, dec, _ := m.evaluateGuardrailsLocked(true, modelBytes)
	m.mu.RUnlock()

	if bridge == nil || !reachable || prefs.EffectiveBackend() == string(BackendBuiltin) {
		return nil, BackendBuiltin
	}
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
