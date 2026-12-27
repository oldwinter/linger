package edgemodel

import (
	"context"
	"errors"
	"fmt"
	"math"
	"reflect"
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

	// Reconcile retained failed-eviction entries for the current bridge engine:
	// when a model is not deferred (no active unload barrier, no active load
	// lease, and modelLifecycleSeq did not advance during the probe), this
	// reachable probe is authoritative for m.bridge. Loaded models are already
	// adopted into m.bridgeResident above (preventing ABA double-counting), and
	// absent models are cleared so failed evictions never permanently wedge.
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

// residentBridgeBytesLocked returns the deduplicated cumulative footprint in bytes
// of all models currently resident on the reachable bridge plus all active
// in-flight load, inference, and unload reservations and retained failed-eviction
// footprints (including detached entries from prior bridge generations and
// entries while the bridge is unreachable).
//
// When excludeID is non-empty and the current bridge is reachable, current-
// generation resident entries and current-generation leases/unloads/retained
// evictions for excludeID are excluded so callers evaluating excludeID on the
// active bridge do not double-count it. Detached entries (gen != m.bridgeGen or
// different engine) and entries while the bridge is unreachable are never
// excluded and never deduplicated across different bridge generations.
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
					// Rollback keeps leaseID active in m.inFlightLeases through
					// unload completion, so barrier residentBytes stays 0 while
					// in-flight to avoid double-counting ReservedMemoryBytes +
					// ResidentMemoryBytes, while retainOnFailureBytes transfers
					// retainBytes into m.retainedEvictions if rollback fails.
					unloadH = m.beginUnloadLocked(engKey, id, gen, 0, retainBytes)
				} else {
					// When handing off eviction to an already-active same-gen
					// unload barrier, transfer retainBytes onto the barrier
					// (and current-gen bridgeResident) atomically as leaseID is
					// released so the model's footprint stays charged until the
					// active UnloadModel actually completes.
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
						// Release lease, record completed eviction (clearing any
						// same-engine bridgeResident entry and bumping modelLifecycleSeq),
						// and close the unload barrier under one lock so waiters
						// waking on the barrier immediately observe freed budget
						// and stale concurrent probes cannot resurrect residency.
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

// recordEvictionCompletedLocked must be called under m.mu.Lock() by the exclusive
// unload owner after loader.UnloadModel(id) succeeds and before closing the
// unload barrier. It clears any retained failed-eviction entry for (engKey, id),
// clears any stale bridgeResident/catalog state on engKey, and advances
// modelLifecycleSeq[id] so concurrent probes that began before eviction
// finished cannot resurrect bridgeResident[id].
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

// evictModelForGen ensures at most one loader.UnloadModel call executes at a
// time for (engKey, id), waits outside m.mu if another unload already owns the
// barrier, skips invoking loader.UnloadModel if the generation or engine changed
// (ABA), and reports stale=true when generation/engine changed.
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
