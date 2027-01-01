package edgemodel

import (
	"context"
	"errors"
	"fmt"
	"math"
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

var (
	// ErrUnknownModel indicates a requested model ID is not present in the catalog.
	ErrUnknownModel = errors.New("edgemodel: unknown model")
	// ErrGuardrailBlocked indicates an active resource guardrail prevented the operation.
	ErrGuardrailBlocked = errors.New("edgemodel: guardrail blocked")
	// ErrMemoryBudgetExceeded indicates cumulative resident and reserved memory would exceed the budget cap.
	ErrMemoryBudgetExceeded = errors.New("edgemodel: memory budget exceeded")
	// ErrThermalThrottled indicates device or bridge thermal pressure paused model execution.
	ErrThermalThrottled = errors.New("edgemodel: thermal throttle active")
	// ErrLowBattery indicates device or bridge battery floor paused model execution.
	ErrLowBattery = errors.New("edgemodel: low battery guardrail active")
	// ErrEdgeAIDisabled indicates Edge AI is disabled in preferences.
	ErrEdgeAIDisabled = errors.New("edgemodel: edge AI disabled")
)

// GuardrailError describes a model load or activation blocked by active resource guardrails.
type GuardrailError struct {
	ModelID         ModelID
	ReasonCode      string
	RequestedBytes  int64
	MaxAllowedBytes int64
}

// Error returns a concise description of the blocked load and guardrail reason code.
func (e *GuardrailError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("edgemodel: guardrail blocked loading %s (%s)", e.ModelID, e.ReasonCode)
}

// Unwrap exposes ErrGuardrailBlocked and the specific guardrail sentinel error.
func (e *GuardrailError) Unwrap() []error {
	if e == nil {
		return nil
	}
	errs := []error{ErrGuardrailBlocked}
	switch e.ReasonCode {
	case "memory_budget_exceeded":
		errs = append(errs, ErrMemoryBudgetExceeded)
	case "thermal_throttle":
		errs = append(errs, ErrThermalThrottled)
	case "low_battery":
		errs = append(errs, ErrLowBattery)
	case "disabled":
		errs = append(errs, ErrEdgeAIDisabled)
	}
	return errs
}

// ModelLifecycleEngine is an optional interface implemented by Engine backends
// that perform explicit asynchronous model load/unload work (such as warming or
// evicting weights on a local inference runner).
type ModelLifecycleEngine interface {
	LoadModel(ctx context.Context, id ModelID) error
	UnloadModel(ctx context.Context, id ModelID) error
}

type leaseKey struct {
	gen     uint64
	modelID string
}

type inFlightLease struct {
	gen     uint64
	modelID string
	bytes   int64
	isLoad  bool
}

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
	bridgeKey          bridgeEngineKey
	nextBridgeAttachID uint64
	bridgeGen          uint64
	bridgeURL          string
	bridgeToken        string
	bridgeReachable    bool
	bridgeBackend      BackendKind
	bridgeModels       []string
	bridgeModelDetails []BridgeModelInfo
	bridgeModelBytes   map[string]int64
	bridgeResident     map[string]int64
	nextLeaseID        uint64
	inFlightLeases     map[uint64]inFlightLease
	inFlightUnloads    map[unloadBarrierKey]*unloadBarrier
	retainedEvictions  map[retainedEvictionKey]retainedEvictionEntry
	bridgeHealth       *BridgeHealth
	bridgeHealthSynced time.Time
	lastProbeAt        time.Time
	lastProbeErr       string
	telemetry          TelemetryProvider
	models             []ModelProfile
	catalogDefaults    map[ModelID]ModelProfile
	loadPaused         map[ModelID]bool
	unloadGen          map[ModelID]uint64
	modelLifecycleSeq  map[string]uint64
}

// New creates an EdgeModel manager initialized with prefs and the pure-Go built-in engine.
func New(prefs config.EdgeAIPreferences) *EdgeModel {
	catalog := DefaultCatalog()
	defaults := make(map[ModelID]ModelProfile, len(catalog))
	for _, prof := range catalog {
		defaults[prof.ID] = prof
	}
	m := &EdgeModel{
		builtin:           NewBuiltinEngine(DefaultEmbeddingDim),
		telemetry:         defaultTelemetryProvider{},
		models:            catalog,
		catalogDefaults:   defaults,
		inFlightLeases:    make(map[uint64]inFlightLease),
		inFlightUnloads:   make(map[unloadBarrierKey]*unloadBarrier),
		retainedEvictions: make(map[retainedEvictionKey]retainedEvictionEntry),
		loadPaused:        make(map[ModelID]bool),
		unloadGen:         make(map[ModelID]uint64),
		modelLifecycleSeq: make(map[string]uint64),
	}
	m.Configure(prefs)
	return m
}

func (m *EdgeModel) readTelemetry() DeviceTelemetry {
	m.mu.RLock()
	p := m.telemetry
	m.mu.RUnlock()
	if p == nil {
		p = defaultTelemetryProvider{}
	}
	return p.ReadTelemetry()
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

// SetBridgeBearerToken configures or clears the optional per-process Bearer token
// forwarded to local loopback bridges created by Configure, ProbeBridge, or
// DiscoverBridge (when a candidate does not specify its own token).
func (m *EdgeModel) SetBridgeBearerToken(token string) error {
	validToken, err := validateBearerToken(token)
	if err != nil {
		return err
	}
	m.mu.Lock()
	m.bridgeToken = validToken
	bridge := m.bridge
	m.mu.Unlock()
	if lb, ok := bridge.(*LocalBridgeEngine); ok && lb != nil {
		lb.SetBearerToken(validToken)
	}
	return nil
}

// SetModelFamily overrides the native model family hint (e.g. "qwen3", "gemma3",
// "llama-3.2", "phi-4") associated with a catalog ModelID for chat template and
// stop-sequence selection.
func (m *EdgeModel) SetModelFamily(id ModelID, family string) error {
	trimmed := strings.TrimSpace(family)
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.models {
		if m.models[i].ID == id {
			if trimmed == "" {
				if def, ok := m.catalogDefaults[id]; ok {
					trimmed = def.Family
				}
			}
			m.models[i].Family = trimmed
			return nil
		}
	}
	return fmt.Errorf("%w %q", ErrUnknownModel, id)
}

func (m *EdgeModel) resolveModelFamilyHint(id ModelID, explicit string) string {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		return trimmed
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, prof := range m.models {
		if prof.ID == id {
			return prof.Family
		}
	}
	return ""
}

// FormatRequestPrompt renders a deterministic model-family native prompt and
// stop-sequence set for req using EdgeModel's active catalog family metadata.
func (m *EdgeModel) FormatRequestPrompt(req TextRequest) FormattedChatPrompt {
	hint := m.resolveModelFamilyHint(req.Model, req.ModelFamily)
	return FormatTextRequestPrompt(req, hint)
}

func (m *EdgeModel) prepareRequestWithTemplate(req TextRequest) TextRequest {
	hint := m.resolveModelFamilyHint(req.Model, req.ModelFamily)
	if req.ModelFamily == "" && hint != "" {
		req.ModelFamily = hint
	}
	if req.Prompt != "" {
		req.Prompt = SanitizeChatContent(req.Prompt)
	}
	if len(req.Messages) > 0 {
		cleaned := make([]ChatMessage, len(req.Messages))
		for i, msg := range req.Messages {
			cleaned[i] = ChatMessage{
				Role:    normalizeChatRole(msg.Role),
				Content: SanitizeChatContent(msg.Content),
			}
		}
		req.Messages = cleaned
	}
	formatted := FormatTextRequestPrompt(req, hint)
	req.Stop = formatted.Stop
	return req
}

// SetBridgeEngine injects a custom Engine implementation as the local bridge
// (used by tests or native platform IPC plugins). Re-passing the currently
// attached comparable non-nil Engine preserves bridge generation and active
// in-flight memory reservations.
func (m *EdgeModel) SetBridgeEngine(eng Engine) {
	m.mu.Lock()
	prev := m.bridge
	if k, ok := comparableBridgeKey(eng); ok && m.bridgeKey.matches(k) {
		m.bridgeBackend = eng.Name()
		m.mu.Unlock()
		return
	}
	m.bridgeGen++
	m.attachBridgeLocked(eng)
	m.bridgeReachable = false
	m.bridgeModels = nil
	m.bridgeModelDetails = nil
	m.bridgeModelBytes = nil
	m.bridgeResident = nil
	m.bridgeHealth = nil
	m.bridgeHealthSynced = time.Time{}
	m.resetBridgeCatalogMetadataLocked()
	if eng == nil {
		m.bridgeBackend = ""
	} else {
		m.bridgeBackend = eng.Name()
	}
	m.mu.Unlock()
	closeBridgeIfLocal(prev)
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
		m.resetBridgeCatalogMetadataLocked()
		if norm.BridgeURL == "" {
			m.attachBridgeLocked(nil)
			m.bridgeBackend = ""
		} else {
			eng, err := NewLocalBridgeEngineWithToken(BackendKind(norm.Backend), norm.BridgeURL, m.bridgeToken)
			if err != nil {
				m.attachBridgeLocked(nil)
				m.bridgeBackend = ""
				m.lastProbeErr = redactTokenString(err.Error(), m.bridgeToken)
			} else {
				m.attachBridgeLocked(eng)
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

// residentBridgeBytesLocked returns the deduplicated cumulative footprint in bytes
// of all models currently resident on the reachable bridge plus all active
// in-flight load, inference, and unload reservations and retained failed-eviction
// footprints (including detached entries from prior bridge generations and
// entries while the bridge is unreachable).
func (m *EdgeModel) residentBridgeBytesLocked(excludeID ModelID) int64 {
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
			detachedByKey = make(map[leaseKey]int64, len(m.inFlightLeases)+len(m.inFlightUnloads)+len(m.retainedEvictions))
		}
		key := leaseKey{gen: gen, modelID: modelID}
		if prev, exists := detachedByKey[key]; exists {
			detachedByKey[key] = maxFootprintBytes(prev, bytes)
		} else {
			detachedByKey[key] = bytes
		}
	}

	for _, lease := range m.inFlightLeases {
		if m.bridgeReachable && lease.gen == m.bridgeGen {
			if excludeID != "" && lease.modelID == string(excludeID) {
				continue
			}
			if prev, exists := currentByID[lease.modelID]; exists {
				currentByID[lease.modelID] = maxFootprintBytes(prev, lease.bytes)
			} else {
				currentByID[lease.modelID] = lease.bytes
			}
			continue
		}
		addDetached(lease.gen, lease.modelID, lease.bytes)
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

// ResidentMemoryBytes returns the deduplicated cumulative footprint in bytes
// of models currently resident on the reachable bridge.
func (m *EdgeModel) ResidentMemoryBytes() int64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.residentBridgeOnlyBytesLocked("")
}

// ReservedMemoryBytes returns the cumulative bytes currently reserved by
// in-flight bridge model loads and bridge inference requests, including detached
// operations from prior bridge generations that have not yet exited.
func (m *EdgeModel) ReservedMemoryBytes() int64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.reservedBridgeBytesLocked()
}

// Close detaches and closes any local bridge engine, invalidates in-flight load
// and probe commits, clears residency tracking, and resets catalog models back
// to clean local defaults. Any detached in-flight memory leases remain charged
// until their owning operations finish and release them. Close is idempotent.
func (m *EdgeModel) Close() error {
	m.mu.Lock()
	prev := m.bridge
	m.bridgeGen++
	m.attachBridgeLocked(nil)
	m.bridgeReachable = false
	m.bridgeBackend = ""
	m.bridgeModels = nil
	m.bridgeModelDetails = nil
	m.bridgeModelBytes = nil
	m.bridgeResident = nil
	m.bridgeHealth = nil
	m.bridgeHealthSynced = time.Time{}
	m.loadPaused = make(map[ModelID]bool)
	if m.unloadGen == nil {
		m.unloadGen = make(map[ModelID]uint64)
	}
	for i := range m.models {
		m.unloadGen[m.models[i].ID]++
		m.restoreModelDefaultsLocked(i)
		if m.models[i].State == ModelStateLoaded || m.models[i].State == ModelStatePaused {
			m.models[i].State = ModelStateReady
		}
	}
	m.mu.Unlock()
	closeBridgeIfLocal(prev)
	return nil
}

// Status returns a consistent, thread-safe EngineStatus snapshot.
func (m *EdgeModel) Status() EngineStatus {
	tel := m.readTelemetry()
	m.mu.RLock()
	defer m.mu.RUnlock()

	effectiveTel, policy, batterySafe, source, syncedAt := m.resolveGuardrailInputsLocked(tel)
	globalBudget := evaluateBudgetPolicyWithBattery(m.prefs.Enabled, policy, effectiveTel, batterySafe, 0)
	budget := evaluateBudgetPolicyWithBattery(m.prefs.Enabled, policy, effectiveTel, batterySafe, m.residentBridgeBytesLocked(""))
	guardrailMemoryLimitMB := policy.MaxMemoryMB
	if guardrailMemoryLimitMB < 0 {
		guardrailMemoryLimitMB = 0
	}
	guardrails := GuardrailStatus{
		ThermalState:     effectiveTel.Thermal,
		ThermalThrottled: isThermalThrottled(policy.ThermalGuard, effectiveTel.Thermal),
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
		switch {
		case prof.State == ModelStateLoaded:
			if m.prefs.Enabled && budget.Degraded {
				if budget.ReasonCode != "memory_budget_exceeded" || m.isBridgeBackedModelLocked(prof) || policy.MaxMemoryMB < 0 {
					prof.State = ModelStatePaused
				}
			}
		case m.loadPaused[prof.ID]:
			reqBytes := m.effectiveRequestedBytesLocked(prof.ID)
			modelDec := evaluateBudgetPolicyWithBattery(true, policy, effectiveTel, batterySafe, reqBytes)
			if !modelDec.Allowed {
				prof.State = ModelStatePaused
			}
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
		Telemetry:          effectiveTel,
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
	tel := m.readTelemetry()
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
	_, dec, _ := m.evaluateGuardrailsLocked(true, tel, reqBytes)
	m.mu.RUnlock()

	if !dec.Allowed {
		return nil, BackendBuiltin
	}
	if backend == "" {
		backend = bridge.Name()
	}
	return bridge, backend
}

// acquireBridgeForModel waits for any active unload barrier on (bridge, modelID)
// outside the mutex, then atomically checks guardrails and reserves modelID's
// bridge memory footprint for the duration of an inference call so concurrent
// calls for distinct models cannot overcommit MaxMemoryMB or race an in-flight unload.
func (m *EdgeModel) acquireBridgeForModel(ctx context.Context, modelID ModelID) (Engine, BackendKind, func()) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if ctx.Err() != nil {
			return nil, BackendBuiltin, nil
		}
		tel := m.readTelemetry()
		m.mu.Lock()
		bridge := m.bridge
		backend := m.bridgeBackend
		if bridge == nil || !m.willServeOnBridgeLocked(modelID) {
			m.mu.Unlock()
			return nil, BackendBuiltin, nil
		}
		if waitCh := m.activeUnloadDoneLocked(m.bridgeKey, modelID); waitCh != nil {
			m.mu.Unlock()
			select {
			case <-waitCh:
				continue
			case <-ctx.Done():
				return nil, BackendBuiltin, nil
			}
		}
		reqBytes := m.cumulativeBridgeRequestBytesLocked(modelID)
		_, dec, _ := m.evaluateGuardrailsLocked(true, tel, reqBytes)
		if !dec.Allowed {
			m.mu.Unlock()
			return nil, BackendBuiltin, nil
		}
		reserveBytes := m.modelMemoryBytesLocked(modelID)
		leaseID := m.reserveInFlightLocked(string(modelID), reserveBytes, false)
		m.mu.Unlock()

		if backend == "" {
			backend = bridge.Name()
		}
		var once sync.Once
		release := func() {
			once.Do(func() {
				m.mu.Lock()
				m.releaseInFlightLocked(leaseID)
				m.mu.Unlock()
			})
		}
		return bridge, backend, release
	}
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
	bCtx, cancel := context.WithTimeout(ctx, 600*time.Millisecond)
	defer cancel()
	if bridge, _, release := m.acquireBridgeForModel(bCtx, ModelEmbedMultilingual); bridge != nil {
		defer release()
		vecs, err := bridge.Embed(bCtx, texts)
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
