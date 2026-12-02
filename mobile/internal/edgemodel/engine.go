package edgemodel

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
)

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
	mu              sync.RWMutex
	prefs           config.EdgeAIPreferences
	builtin         *BuiltinEngine
	bridge          Engine
	bridgeURL       string
	bridgeReachable bool
	bridgeBackend   BackendKind
	bridgeModels    []string
	lastProbeAt     time.Time
	lastProbeErr    string
	telemetry       TelemetryProvider
	models          []ModelProfile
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

// SetBridgeEngine injects a custom Engine implementation as the local bridge
// (used by tests or native platform IPC plugins).
func (m *EdgeModel) SetBridgeEngine(eng Engine) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bridge = eng
	if eng == nil {
		m.bridgeReachable = false
		m.bridgeBackend = ""
		m.bridgeModels = nil
	} else {
		m.bridgeBackend = eng.Name()
	}
}

// Configure applies updated EdgeAIPreferences and reconfigures the loopback bridge
// cleanly without losing loaded model states.
func (m *EdgeModel) Configure(prefs config.EdgeAIPreferences) {
	norm := config.NormalizeEdgeAIPreferences(prefs)
	m.mu.Lock()
	defer m.mu.Unlock()
	prevURL := m.bridgeURL
	prevBackend := m.prefs.Backend
	m.prefs = norm
	m.bridgeURL = norm.BridgeURL
	if norm.BridgeURL != prevURL || norm.Backend != prevBackend {
		m.bridgeReachable = false
		m.bridgeModels = nil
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
	m.mu.RUnlock()

	if bridge == nil && bridgeURL != "" {
		if eng, err := NewLocalBridgeEngine(prefBackend, bridgeURL); err == nil {
			bridge = eng
			m.mu.Lock()
			m.bridge = eng
			m.mu.Unlock()
		} else {
			m.mu.Lock()
			m.bridgeReachable = false
			m.bridgeModels = nil
			m.lastProbeAt = time.Now().UTC()
			m.lastProbeErr = err.Error()
			m.mu.Unlock()
			return m.Status()
		}
	}

	if bridge == nil {
		m.mu.Lock()
		m.bridgeReachable = false
		m.bridgeModels = nil
		m.lastProbeAt = time.Now().UTC()
		m.lastProbeErr = ""
		m.mu.Unlock()
		return m.Status()
	}

	res, err := bridge.Probe(ctx)
	m.mu.Lock()
	m.lastProbeAt = time.Now().UTC()
	if err != nil || !res.Reachable {
		m.bridgeReachable = false
		m.bridgeModels = nil
		if err != nil {
			m.lastProbeErr = err.Error()
		} else {
			m.lastProbeErr = "bridge unreachable"
		}
	} else {
		m.bridgeReachable = true
		m.bridgeBackend = res.Backend
		m.bridgeModels = append([]string(nil), res.Models...)
		m.lastProbeErr = ""
		for i := range m.models {
			if slices.Contains(res.Models, string(m.models[i].ID)) {
				m.models[i].ActiveBackend = res.Backend
				if m.models[i].State == ModelStateAvailable {
					m.models[i].State = ModelStateReady
				}
			}
		}
	}
	m.mu.Unlock()
	return m.Status()
}

// EvaluateBudget evaluates memory, battery, and thermal guardrails for modelID.
func (m *EdgeModel) EvaluateBudget(modelID ModelID) BudgetDecision {
	m.mu.RLock()
	prefs := m.prefs
	tel := m.telemetry.ReadTelemetry()
	var modelBytes int64
	for _, prof := range m.models {
		if prof.ID == modelID {
			modelBytes = prof.MemoryBytes
			break
		}
	}
	m.mu.RUnlock()

	policy := BudgetPolicy{
		MaxMemoryMB:       prefs.EffectiveMaxMemoryMB(),
		MinBatteryPercent: prefs.EffectiveMinBatteryPercent(),
		ThermalGuard:      prefs.EffectiveThermalGuard(),
	}
	return evaluateBudgetPolicy(prefs.Enabled, policy, tel, modelBytes)
}

func evaluateBudgetPolicy(enabled bool, policy BudgetPolicy, tel DeviceTelemetry, requestedModelBytes int64) BudgetDecision {
	maxBudgetBytes := int64(policy.MaxMemoryMB) * 1024 * 1024
	if tel.AvailableMemoryMB > 0 {
		availBytes := int64(tel.AvailableMemoryMB) * 1024 * 1024
		// Reserve 25% OS headroom when deciding safe model memory.
		safeAvail := (availBytes * 3) / 4
		if safeAvail < maxBudgetBytes {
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
	switch policy.ThermalGuard {
	case "strict":
		if tel.Thermal == ThermalFair || tel.Thermal == ThermalSerious || tel.Thermal == ThermalCritical {
			return BudgetDecision{
				Allowed:                  false,
				Degraded:                 true,
				ReasonCode:               "thermal_throttle",
				MaxRecommendedModelBytes: maxBudgetBytes,
			}
		}
	case "balanced":
		if tel.Thermal == ThermalSerious || tel.Thermal == ThermalCritical {
			return BudgetDecision{
				Allowed:                  false,
				Degraded:                 true,
				ReasonCode:               "thermal_throttle",
				MaxRecommendedModelBytes: maxBudgetBytes,
			}
		}
	}
	// Battery floor guardrail (bypassed when device is charging).
	if !tel.Charging && tel.BatteryPercent > 0 && tel.BatteryPercent < policy.MinBatteryPercent {
		return BudgetDecision{
			Allowed:                  false,
			Degraded:                 true,
			ReasonCode:               "low_battery",
			MaxRecommendedModelBytes: maxBudgetBytes,
		}
	}
	// Memory budget guardrail for specific bridge model loads.
	if requestedModelBytes > 0 && maxBudgetBytes > 0 && requestedModelBytes > maxBudgetBytes {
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
	policy := BudgetPolicy{
		MaxMemoryMB:       m.prefs.EffectiveMaxMemoryMB(),
		MinBatteryPercent: m.prefs.EffectiveMinBatteryPercent(),
		ThermalGuard:      m.prefs.EffectiveThermalGuard(),
	}
	tel := m.telemetry.ReadTelemetry()
	// Check cumulative loaded footprint plus requested model when bridge is active.
	reqBytes := m.models[idx].MemoryBytes
	if !m.bridgeReachable {
		// Pure-Go built-in fallback runs in <16 MB regardless of GGUF footprint.
		reqBytes = 16 * 1024 * 1024
	}
	dec := evaluateBudgetPolicy(true, policy, tel, reqBytes)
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

	tel := m.telemetry.ReadTelemetry()
	policy := BudgetPolicy{
		MaxMemoryMB:       m.prefs.EffectiveMaxMemoryMB(),
		MinBatteryPercent: m.prefs.EffectiveMinBatteryPercent(),
		ThermalGuard:      m.prefs.EffectiveThermalGuard(),
	}
	budget := evaluateBudgetPolicy(m.prefs.Enabled, policy, tel, 0)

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
		Enabled:         m.prefs.Enabled,
		Preferred:       BackendKind(m.prefs.EffectiveBackend()),
		ActiveBackend:   activeBackend,
		BridgeURL:       m.bridgeURL,
		BridgeReachable: m.bridgeReachable,
		BridgeModels:    append([]string(nil), m.bridgeModels...),
		Telemetry:       tel,
		Budget:          budget,
		Models:          modelsCopy,
		LastProbeAt:     m.lastProbeAt,
		LastProbeErr:    m.lastProbeErr,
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
	tel := m.telemetry.ReadTelemetry()
	var modelBytes int64
	for _, prof := range m.models {
		if prof.ID == modelID {
			modelBytes = prof.MemoryBytes
			break
		}
	}
	m.mu.RUnlock()

	if bridge == nil || !reachable || prefs.EffectiveBackend() == string(BackendBuiltin) {
		return nil, BackendBuiltin
	}
	policy := BudgetPolicy{
		MaxMemoryMB:       prefs.EffectiveMaxMemoryMB(),
		MinBatteryPercent: prefs.EffectiveMinBatteryPercent(),
		ThermalGuard:      prefs.EffectiveThermalGuard(),
	}
	// If EdgeModel is invoked explicitly, check hardware guardrails even when
	// preferences haven't toggled Enabled (allows direct unit/tool calls).
	dec := evaluateBudgetPolicy(true, policy, tel, modelBytes)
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
		if err == nil && len(vecs) == len(texts) && len(vecs[0]) > 0 {
			return vecs, nil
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
