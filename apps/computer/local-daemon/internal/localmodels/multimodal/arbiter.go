// Package multimodal coordinates 24 GiB Apple Silicon unified memory across
// resident local LLMs and on-demand multimodal inference sidecars (such as
// mflux image generation and Phase 2 exclusive video generation).
package multimodal

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// Default24GBSafeBudgetBytes is the default multimodal unified-memory safety
	// ceiling on a 24 GiB Apple Silicon Mac (15.5 GiB), leaving headroom for
	// macOS, LingerX Desktop, and PostgreSQL/pgvector without Swap thrashing.
	Default24GBSafeBudgetBytes uint64 = (15 << 30) + (512 << 20)
	// DefaultPinnedReserveBytes is the baseline unified-memory budget reserved
	// for pinned local retrieval models (for example Qwen3-Embedding-0.6B and
	// Qwen3-Reranker-0.6B at 8-bit, ~1.3 GiB combined).
	DefaultPinnedReserveBytes uint64 = 1395864371
	// DefaultUnloadTimeout bounds how long SoftYield or ExclusiveLease waits for
	// an LLM backend to unload weights from unified RAM.
	DefaultUnloadTimeout = 15 * time.Second
	// YieldedReasonPrefix namespaces the modality yield reason recorded while a
	// loaded LLM has yielded unified memory to another modality.
	YieldedReasonPrefix = "yielded_to_modality:"

	// PinnedResidentBasisMeasured indicates live engine telemetry confirmed
	// resident retrieval memory (including confirmed zero when stopped/unloaded).
	PinnedResidentBasisMeasured = "measured"
	// PinnedResidentBasisEstimated indicates active retrieval runtime weights
	// whose byte footprint is estimated rather than directly measured.
	PinnedResidentBasisEstimated = "estimated"
	// PinnedResidentBasisUnavailable indicates residency telemetry could not
	// be verified for retrieval models.
	PinnedResidentBasisUnavailable = "unavailable"
)

// Modality identifies an on-demand local multimodal workload class.
type Modality string

const (
	// ModalityImage represents local text-to-image or image-editing workloads.
	ModalityImage Modality = "image"
	// ModalityVideo represents Phase 2 local video generation workloads.
	ModalityVideo Modality = "video"
	// ModalityAudio represents local audio generation or transcription workloads.
	ModalityAudio Modality = "audio"
	// ModalityONNX represents resident cross-platform ONNX Runtime workloads
	// (embeddings, reranking, and local PP-OCRv6).
	ModalityONNX Modality = "onnx"
)

// Strategy describes how MemoryArbiter admitted a multimodal workload.
type Strategy string

const (
	// StrategyCoexist admits the multimodal workload without unloading any LLM
	// because pinned + loaded_llm + requested_peak stays within the safe budget.
	StrategyCoexist Strategy = "coexist"
	// StrategySoftYield unloads unpinned LLMs (preserving oMLX paged SSD KV
	// caches on disk) so the requested multimodal task fits safely in unified RAM.
	StrategySoftYield Strategy = "soft_yield"
	// StrategyExclusiveLease grants a serialized exclusive unified-memory lease
	// for heavyweight modalities (such as Phase 2 local video generation).
	StrategyExclusiveLease Strategy = "exclusive_lease"
)

var (
	// ErrInvalidLeaseRequest reports missing or malformed lease request fields.
	ErrInvalidLeaseRequest = errors.New("invalid multimodal lease request")
	// ErrExceedsMemoryBudget reports that even after unloading unpinned LLMs,
	// the requested multimodal peak exceeds the host's safe unified memory budget.
	ErrExceedsMemoryBudget = errors.New("requested multimodal workload exceeds safe unified memory budget")
	// ErrSoftYieldDisallowed reports that SoftYield would be required to fit the
	// request, but the caller disallowed unloading active LLMs.
	ErrSoftYieldDisallowed = errors.New("soft yield is required to fit memory budget but disallowed")
	// ErrSoftYieldFailed reports that unloading an LLM to free unified memory failed.
	ErrSoftYieldFailed = errors.New("failed to soft-yield loaded LLM for multimodal workload")
	// ErrArbiterClosed reports that MemoryArbiter was closed while waiting or acquiring.
	ErrArbiterClosed = errors.New("multimodal memory arbiter is closed")
	// ErrMemoryArbiterExclusiveLeaseActive reports that an active or pending
	// ExclusiveLease (such as Wan2.1 video generation) blocks competing LLM or
	// non-exclusive resident allocations until the lease is released.
	ErrMemoryArbiterExclusiveLeaseActive = errors.New("memory arbiter exclusive lease is active")
	// ErrMemoryArbiterInsufficientHeadroom reports that admitting a competing LLM
	// load alongside active multimodal leases or resident providers would breach
	// the host's safe unified memory budget.
	ErrMemoryArbiterInsufficientHeadroom = errors.New("memory arbiter insufficient headroom for LLM load")
)

const (
	// CodeArbiterExclusiveLeaseActive is the structured refusal code returned when
	// an active ExclusiveLease blocks competing LLM or resident allocations.
	CodeArbiterExclusiveLeaseActive = "MEMORY_ARBITER_EXCLUSIVE_LEASE_ACTIVE"
	// CodeArbiterInsufficientHeadroom is the structured refusal code returned when
	// remaining unified memory headroom cannot fit an incoming LLM load.
	CodeArbiterInsufficientHeadroom = "MEMORY_ARBITER_INSUFFICIENT_HEADROOM"
)

// LLMAdmissionError is a structured error returned when MemoryArbiter blocks a
// competing LLM load or resident allocation to protect unified memory headroom.
type LLMAdmissionError struct {
	Err                   error
	Code                  string
	ActiveModality        Modality
	ActiveStrategy        Strategy
	ActiveModelID         string
	SafeBudgetBytes       uint64
	CurrentResidentBytes  uint64
	ActiveMultimodalBytes uint64
	RequestedBytes        uint64
	AvailableHeadroom     uint64
	Retryable             bool
}

// Error returns a diagnostic summary of the blocked LLM admission.
func (e *LLMAdmissionError) Error() string {
	if e == nil {
		return ""
	}
	if errors.Is(e.Err, ErrMemoryArbiterExclusiveLeaseActive) {
		return fmt.Sprintf("%s: active_modality=%s active_model=%q reserved=%d",
			e.Err, e.ActiveModality, e.ActiveModelID, e.ActiveMultimodalBytes)
	}
	return fmt.Sprintf("%s: requested=%d available_headroom=%d current_resident=%d active_multimodal=%d safe_budget=%d",
		e.Err, e.RequestedBytes, e.AvailableHeadroom, e.CurrentResidentBytes, e.ActiveMultimodalBytes, e.SafeBudgetBytes)
}

// Unwrap returns the underlying sentinel error so errors.Is matches
// ErrMemoryArbiterExclusiveLeaseActive or ErrMemoryArbiterInsufficientHeadroom.
func (e *LLMAdmissionError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// LLMAdmissionRequest describes an incoming local LLM load or active-use check
// against MemoryArbiter.
type LLMAdmissionRequest struct {
	ModelID               string
	EstimatedBytes        uint64
	AlreadyLoaded         bool
	Pinned                bool
	WaitForRelease        bool
	DisallowResidentEvict bool
}

// LLMAdmission represents an active in-flight LLM load reservation held on
// MemoryArbiter. Callers must invoke Release (typically via defer) once the
// load finishes, fails, or is canceled. Release is idempotent.
type LLMAdmission struct {
	ID               string
	ModelID          string
	EstimatedBytes   uint64
	EvictedResidents []string
	AcquiredAt       time.Time

	arbiter     *MemoryArbiter
	releaseOnce sync.Once
}

// Release frees the in-flight LLM load reservation and wakes any waiting
// multimodal arbiter calls. Release is idempotent.
func (l *LLMAdmission) Release() {
	if l == nil || l.arbiter == nil {
		return
	}
	l.releaseOnce.Do(func() {
		l.arbiter.releaseLLMAdmission(l.ID)
	})
}

// LoadedModelInfo describes one currently resident local LLM managed by an
// inference engine backend.
type LoadedModelInfo struct {
	ID          string
	Engine      string
	MemoryBytes uint64
	Pinned      bool
	State       string
}

// LLMController inspects resident LLMs and unloads unpinned LLM weights on
// demand while leaving engine-managed SSD KV prefix caches intact.
type LLMController interface {
	LoadedModels(ctx context.Context) ([]LoadedModelInfo, error)
	UnloadModel(ctx context.Context, modelID string) error
}

// OMLXLLMController adapts an IdleUnloadableBackend (such as *localmodels.OMLXBackend)
// plus an optional snapshot reader to LLMController.
type OMLXLLMController struct {
	backend     localmodels.IdleUnloadableBackend
	snapshotter func(ctx context.Context) (wire.LocalModelsSnapshot, error)
	pinnedIDs   map[string]struct{}
}

// NewOMLXLLMController constructs an LLMController backed by a pluggable
// localmodels.IdleUnloadableBackend (such as *localmodels.OMLXBackend).
// If backend also implements localmodels.LocalModelBackend and snapshotter is
// nil, Snapshot is queried directly on backend.
func NewOMLXLLMController(
	backend localmodels.IdleUnloadableBackend,
	snapshotter func(ctx context.Context) (wire.LocalModelsSnapshot, error),
	pinnedModelIDs ...string,
) *OMLXLLMController {
	if snapshotter == nil {
		if lb, ok := backend.(localmodels.LocalModelBackend); ok {
			snapshotter = func(ctx context.Context) (wire.LocalModelsSnapshot, error) {
				snap, _, err := lb.Snapshot(ctx, time.Now().UTC())
				return snap, err
			}
		}
	}
	pinned := make(map[string]struct{}, len(pinnedModelIDs))
	for _, id := range pinnedModelIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			pinned[trimmed] = struct{}{}
		}
	}
	return &OMLXLLMController{
		backend:     backend,
		snapshotter: snapshotter,
		pinnedIDs:   pinned,
	}
}

// LoadedModels returns currently loaded models handled by the underlying backend.
func (c *OMLXLLMController) LoadedModels(ctx context.Context) ([]LoadedModelInfo, error) {
	if c == nil || c.backend == nil || c.snapshotter == nil {
		return nil, nil
	}
	snap, err := c.snapshotter(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]LoadedModelInfo, 0, len(snap.Models))
	for _, row := range snap.Models {
		if row.State != "loaded" {
			continue
		}
		if !c.backend.HandlesModel(row) {
			continue
		}
		_, isPinned := c.pinnedIDs[row.ID]
		out = append(out, LoadedModelInfo{
			ID:          row.ID,
			Engine:      row.Engine,
			MemoryBytes: row.MemoryBytes,
			Pinned:      isPinned,
			State:       row.State,
		})
	}
	return out, nil
}

// UnloadModel delegates model weight unloading to IdleUnloadableBackend.
func (c *OMLXLLMController) UnloadModel(ctx context.Context, modelID string) error {
	if c == nil || c.backend == nil {
		return errors.New("omlx llm controller has no backend")
	}
	return c.backend.UnloadModel(ctx, modelID)
}

// SnapshotLLMController bridges a snapshot provider and unload callback (such
// as localmodels.Library or daemon.LocalModelLibrary) to LLMController.
type SnapshotLLMController struct {
	snapshotFn func() *wire.LocalModelsSnapshot
	unloadFn   func(ctx context.Context, modelID string) error
	pinnedIDs  map[string]struct{}
}

// NewSnapshotLLMController constructs an LLMController from snapshot and unload hooks.
func NewSnapshotLLMController(
	snapshotFn func() *wire.LocalModelsSnapshot,
	unloadFn func(ctx context.Context, modelID string) error,
	pinnedModelIDs ...string,
) *SnapshotLLMController {
	pinned := make(map[string]struct{}, len(pinnedModelIDs))
	for _, id := range pinnedModelIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			pinned[trimmed] = struct{}{}
		}
	}
	return &SnapshotLLMController{
		snapshotFn: snapshotFn,
		unloadFn:   unloadFn,
		pinnedIDs:  pinned,
	}
}

// LoadedModels returns all currently loaded models visible in the latest snapshot.
func (c *SnapshotLLMController) LoadedModels(_ context.Context) ([]LoadedModelInfo, error) {
	if c == nil || c.snapshotFn == nil {
		return nil, nil
	}
	snap := c.snapshotFn()
	if snap == nil || !snap.Available {
		return nil, nil
	}
	out := make([]LoadedModelInfo, 0, len(snap.Models))
	for _, row := range snap.Models {
		if row.State != "loaded" {
			continue
		}
		_, isPinned := c.pinnedIDs[row.ID]
		out = append(out, LoadedModelInfo{
			ID:          row.ID,
			Engine:      row.Engine,
			MemoryBytes: row.MemoryBytes,
			Pinned:      isPinned,
			State:       row.State,
		})
	}
	return out, nil
}

// UnloadModel invokes the configured unload callback for modelID.
func (c *SnapshotLLMController) UnloadModel(ctx context.Context, modelID string) error {
	if c == nil || c.unloadFn == nil {
		return errors.New("snapshot llm controller has no unload handler")
	}
	return c.unloadFn(ctx, modelID)
}

// ArbiterEvent captures a structured MemoryArbiter lifecycle transition
// (SoftYield or ExclusiveLease) for live incident timelines and eviction metrics.
type ArbiterEvent struct {
	Kind               string
	Modality           Modality
	ModelID            string
	YieldedModels      []string
	EstimatedPeakBytes uint64
	Timestamp          time.Time
}

// ArbiterConfig configures a MemoryArbiter instance.
type ArbiterConfig struct {
	HostTotalMemoryBytes     uint64
	HostMetalWorkingSetBytes uint64
	SafeBudgetBytes          uint64
	PinnedBytes              uint64
	LLM                      LLMController
	UnloadTimeout            time.Duration
	Now                      func() time.Time
	OnEvent                  func(ArbiterEvent)
}

// LeaseRequest specifies the unified memory requirements for one multimodal job.
type LeaseRequest struct {
	Modality           Modality
	ModelID            string
	EstimatedPeakBytes uint64
	RequireExclusive   bool
	DisallowSoftYield  bool
}

// Lease represents an active unified-memory grant held by a multimodal workload.
// Callers must always call Release when work completes (typically via defer).
type Lease struct {
	ID                 string
	Modality           Modality
	ModelID            string
	Strategy           Strategy
	EstimatedPeakBytes uint64
	YieldedModels      []string
	YieldReason        string
	AcquiredAt         time.Time

	arbiter     *MemoryArbiter
	releaseOnce sync.Once
}

// Release frees the multimodal lease, restores yielded_to_modality tracking,
// and wakes the next queued waiter in FIFO order. Release is idempotent.
func (l *Lease) Release() {
	if l == nil || l.arbiter == nil {
		return
	}
	l.releaseOnce.Do(func() {
		l.arbiter.releaseLease(l.ID)
	})
}

// ArbiterStatus is a concurrency-safe diagnostic snapshot of MemoryArbiter state.
type ArbiterStatus struct {
	SafeBudgetBytes            uint64   `json:"safe_budget_bytes"`
	HostTotalMemoryBytes       uint64   `json:"host_total_memory_bytes"`
	PinnedBytes                uint64   `json:"pinned_bytes"`
	PinnedResidentBytes        *uint64  `json:"pinned_resident_bytes,omitempty"`
	PinnedResidentBasis        string   `json:"pinned_resident_basis,omitempty"`
	PinnedActiveModels         []string `json:"pinned_active_models,omitempty"`
	LoadedLLMBytes             uint64   `json:"loaded_llm_bytes"`
	ActiveMultimodalBytes      uint64   `json:"active_multimodal_bytes"`
	ActiveModality             string   `json:"active_modality,omitempty"`
	ActiveStrategy             Strategy `json:"active_strategy,omitempty"`
	ONNXResidentBytes          uint64   `json:"onnx_resident_bytes,omitempty"`
	ONNXRetrievalResidentBytes uint64   `json:"onnx_retrieval_resident_bytes,omitempty"`
	AudioResidentBytes         uint64   `json:"audio_resident_bytes,omitempty"`
	TotalResidentBytes         uint64   `json:"total_resident_bytes,omitempty"`
	ONNXActiveModels           []string `json:"onnx_active_models,omitempty"`
	AudioActiveModels          []string `json:"audio_active_models,omitempty"`
	ResidentMemoryEstimated    bool     `json:"resident_memory_estimated,omitempty"`
	YieldedToModality          string   `json:"yielded_to_modality,omitempty"`
	YieldedModels              []string `json:"yielded_models,omitempty"`
	ActiveLeases               int      `json:"active_leases"`
	ExclusiveActive            bool     `json:"exclusive_active"`
	ActiveLLMLoads             int      `json:"active_llm_loads,omitempty"`
	ReservedLLMLoadBytes       uint64   `json:"reserved_llm_load_bytes,omitempty"`
	QueuedWaiters              int      `json:"queued_waiters"`
}

type arbiterWaiter struct {
	ch chan struct{}
}

// ResidentProvider exposes non-LLM resident multimodal memory (for example MLX
// Audio or ONNX Runtime weights kept warm between requests) so MemoryArbiter
// accounts for it in budget checks and evicts it before granting an
// ExclusiveLease, SoftYield, or large LLM admission.
type ResidentProvider struct {
	Modality     Modality
	MemoryBytes  func() (modelID string, bytes uint64)
	ActiveModels func() []string
	Evict        func(ctx context.Context) error
}

type registeredResidentProvider struct {
	name     string
	gen      uint64
	provider ResidentProvider
}

type activeLLMAdmission struct {
	id             string
	modelID        string
	estimatedBytes uint64
	acquiredAt     time.Time
}

// MemoryArbiter serializes on-demand multimodal bursts on unified memory hosts
// and enforces bidirectional Coexist, SoftYield, and ExclusiveLease policies
// across multimodal workloads, resident non-LLM providers, and local LLM loads.
type MemoryArbiter struct {
	safeBudgetBytes      uint64
	hostTotalMemoryBytes uint64
	hasCalibratedBudget  bool
	pinnedBaselineBytes  uint64
	llm                  LLMController
	unloadTimeout        time.Duration
	now                  func() time.Time

	leaseSeq atomic.Uint64

	mu                    sync.Mutex
	closed                bool
	slotBusy              bool
	waiters               []*arbiterWaiter
	stateVersion          uint64
	leaseChangedCh        chan struct{}
	admittingExclusive    bool
	admittingModality     Modality
	admittingModelID      string
	admittingPeakBytes    uint64
	activeLeaseID         string
	activeModality        Modality
	activeModelID         string
	activeStrategy        Strategy
	activeMultimodalBytes uint64
	exclusiveActive       bool
	yieldedToModality     string
	yieldedModels         []string
	lastLoadedLLMBytes    uint64
	lastPinnedBytes       uint64
	onEvent               func(ArbiterEvent)
	residentGenSeq        uint64
	residents             []registeredResidentProvider
	llmAdmissions         map[string]*activeLLMAdmission
}

// RegisterResidentProvider registers a resident multimodal provider whose
// memory is accounted for and evicted before conflicting ExclusiveLease,
// SoftYield, or LLM headroom grants. Returns an idempotent, generation-safe
// unregister function.
func (a *MemoryArbiter) RegisterResidentProvider(name string, provider ResidentProvider) func() {
	if a == nil || strings.TrimSpace(name) == "" {
		return func() {}
	}
	trimmed := strings.TrimSpace(name)
	a.mu.Lock()
	a.residentGenSeq++
	gen := a.residentGenSeq
	a.stateVersion++
	replaced := false
	for i := range a.residents {
		if a.residents[i].name == trimmed {
			a.residents[i].gen = gen
			a.residents[i].provider = provider
			replaced = true
			break
		}
	}
	if !replaced {
		a.residents = append(a.residents, registeredResidentProvider{
			name:     trimmed,
			gen:      gen,
			provider: provider,
		})
	}
	a.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			for i := range a.residents {
				if a.residents[i].name == trimmed && a.residents[i].gen == gen {
					a.residents = append(a.residents[:i], a.residents[i+1:]...)
					a.stateVersion++
					break
				}
			}
			a.mu.Unlock()
		})
	}
}

// SetOnEvent attaches an optional callback invoked off-lock when MemoryArbiter
// executes a SoftYield or ExclusiveLease transition.
func (a *MemoryArbiter) SetOnEvent(fn func(ArbiterEvent)) {
	if a == nil {
		return
	}
	a.mu.Lock()
	a.onEvent = fn
	a.mu.Unlock()
}

// ComputeSafeMultimodalBudget derives the multimodal safe memory ceiling from
// host unified memory and optional Metal recommendedMaxWorkingSetSize.
func ComputeSafeMultimodalBudget(totalBytes, metalWorkingSetBytes uint64) uint64 {
	if totalBytes == 0 {
		return Default24GBSafeBudgetBytes
	}
	var safe uint64
	switch {
	case totalBytes <= localmodels.UnifiedMemory16GiBThresholdBytes:
		safe = localmodels.ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	case totalBytes <= localmodels.UnifiedMemory24GiBThresholdBytes:
		safe = Default24GBSafeBudgetBytes
		if metalWorkingSetBytes > 0 {
			// Respect Metal's working set ceiling with headroom for system compositor.
			metalBound := (metalWorkingSetBytes * 90) / 100
			if metalBound > 0 && metalBound < safe {
				safe = metalBound
			}
		}
	default:
		safe = localmodels.ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	}
	if safe == 0 {
		return Default24GBSafeBudgetBytes
	}
	return safe
}

// NewMemoryArbiter initializes a MemoryArbiter calibrated to cfg.
func NewMemoryArbiter(cfg ArbiterConfig) *MemoryArbiter {
	totalBytes := cfg.HostTotalMemoryBytes
	metalBytes := cfg.HostMetalWorkingSetBytes
	if totalBytes == 0 && cfg.SafeBudgetBytes == 0 {
		totalBytes, metalBytes = localmodels.DetectHostUnifiedMemory()
	}
	safeBudget := cfg.SafeBudgetBytes
	if safeBudget == 0 {
		safeBudget = ComputeSafeMultimodalBudget(totalBytes, metalBytes)
	}
	unloadTimeout := cfg.UnloadTimeout
	if unloadTimeout <= 0 {
		unloadTimeout = DefaultUnloadTimeout
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	hasCalibrated := cfg.HostTotalMemoryBytes > 0 || cfg.SafeBudgetBytes > 0 || totalBytes > 0
	return &MemoryArbiter{
		safeBudgetBytes:      safeBudget,
		hostTotalMemoryBytes: totalBytes,
		hasCalibratedBudget:  hasCalibrated,
		pinnedBaselineBytes:  cfg.PinnedBytes,
		llm:                  cfg.LLM,
		unloadTimeout:        unloadTimeout,
		now:                  nowFn,
		lastPinnedBytes:      cfg.PinnedBytes,
		onEvent:              cfg.OnEvent,
		llmAdmissions:        make(map[string]*activeLLMAdmission),
	}
}

// SafeBudgetBytes returns the configured unified-memory safety ceiling in bytes.
func (a *MemoryArbiter) SafeBudgetBytes() uint64 {
	if a == nil {
		return 0
	}
	return a.safeBudgetBytes
}

// Acquire evaluates Coexist, SoftYield, or ExclusiveLease for req and blocks in
// FIFO order when another multimodal workload currently holds the burst slot.
// Callers must invoke lease.Release() when finished.
func (a *MemoryArbiter) Acquire(ctx context.Context, req LeaseRequest) (*Lease, error) {
	if a == nil {
		return nil, ErrArbiterClosed
	}
	if err := validateLeaseRequest(req); err != nil {
		return nil, err
	}
	if err := a.acquireSlot(ctx); err != nil {
		return nil, err
	}

	lease, err := a.admitWithSlot(ctx, req)
	if err != nil {
		a.releaseSlotLockedCleanup()
		return nil, err
	}
	return lease, nil
}

// AcquireExclusive acquires a serialized ExclusiveLease (intended for Phase 2
// local video generation and other heavyweight modalities).
func (a *MemoryArbiter) AcquireExclusive(ctx context.Context, req LeaseRequest) (*Lease, error) {
	req.RequireExclusive = true
	return a.Acquire(ctx, req)
}

// WithLease acquires a lease for req, runs fn, and guarantees lease.Release()
// even if fn returns an error or panics.
func (a *MemoryArbiter) WithLease(ctx context.Context, req LeaseRequest, fn func(context.Context, *Lease) error) error {
	lease, err := a.Acquire(ctx, req)
	if err != nil {
		return err
	}
	defer lease.Release()
	return fn(ctx, lease)
}

// WithExclusiveLease acquires a serialized ExclusiveLease for req, runs fn,
// and guarantees lease.Release() even if fn returns an error or panics.
func (a *MemoryArbiter) WithExclusiveLease(ctx context.Context, req LeaseRequest, fn func(context.Context, *Lease) error) error {
	lease, err := a.AcquireExclusive(ctx, req)
	if err != nil {
		return err
	}
	defer lease.Release()
	return fn(ctx, lease)
}

// Status returns a concurrency-safe snapshot of the arbiter's current budget,
// active leases, in-flight LLM reservations, and live registered resident
// providers (such as ONNX Runtime and MLX Audio).
func (a *MemoryArbiter) Status() ArbiterStatus {
	if a == nil {
		return ArbiterStatus{}
	}
	a.mu.Lock()
	activeCount := 0
	activeModality := ""
	activeStrategy := Strategy("")
	if a.activeLeaseID != "" {
		activeCount = 1
		activeModality = string(a.activeModality)
		activeStrategy = a.activeStrategy
	}
	status := ArbiterStatus{
		SafeBudgetBytes:       a.safeBudgetBytes,
		HostTotalMemoryBytes:  a.hostTotalMemoryBytes,
		PinnedBytes:           a.lastPinnedBytes,
		LoadedLLMBytes:        a.lastLoadedLLMBytes,
		ActiveMultimodalBytes: a.activeMultimodalBytes,
		ActiveModality:        activeModality,
		ActiveStrategy:        activeStrategy,
		YieldedToModality:     a.yieldedToModality,
		YieldedModels:         slices.Clone(a.yieldedModels),
		ActiveLeases:          activeCount,
		ExclusiveActive:       a.exclusiveActive,
		ActiveLLMLoads:        len(a.llmAdmissions),
		ReservedLLMLoadBytes:  a.sumInFlightLLMAdmissionsLocked(""),
		QueuedWaiters:         len(a.waiters),
	}
	registeredResidents := slices.Clone(a.residents)
	a.mu.Unlock()

	resSummary := inspectRegisteredResidents(registeredResidents, "")
	status.ONNXResidentBytes = resSummary.onnxBytes
	status.ONNXActiveModels = resSummary.onnxModels
	status.AudioResidentBytes = resSummary.audioBytes
	status.AudioActiveModels = resSummary.audioModels
	if resSummary.totalBytes > 0 {
		status.ResidentMemoryEstimated = true
	}
	effectiveAudioAndMedia := saturatingAddUint64(status.ActiveMultimodalBytes, status.AudioResidentBytes)
	if status.ActiveModality == string(ModalityAudio) && status.ActiveMultimodalBytes > 0 {
		effectiveAudioAndMedia = max(status.ActiveMultimodalBytes, status.AudioResidentBytes)
	}
	status.TotalResidentBytes = saturatingAddUint64(
		status.PinnedBytes,
		status.LoadedLLMBytes,
		status.ReservedLLMLoadBytes,
		status.ONNXResidentBytes,
		resSummary.otherBytes,
		effectiveAudioAndMedia,
	)
	return status
}

// Snapshot returns a live concurrency-safe snapshot of MemoryArbiter state
// including registered ONNX and audio resident providers.
func (a *MemoryArbiter) Snapshot() ArbiterStatus {
	return a.Status()
}

// CheckResidentAdmission reports whether a resident provider (such as
// ONNXAdapter) may start a new worker right now. While an ExclusiveLease is
// active or being admitted for another modality, competing spawns are blocked.
func (a *MemoryArbiter) CheckResidentAdmission(modality Modality) error {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return ErrArbiterClosed
	}
	if a.exclusiveActive || a.admittingExclusive {
		activeModality := a.activeModality
		activeModelID := a.activeModelID
		if activeModality == "" {
			activeModality = a.admittingModality
			activeModelID = a.admittingModelID
		}
		if modality != activeModality {
			return &LLMAdmissionError{
				Err:                   ErrMemoryArbiterExclusiveLeaseActive,
				Code:                  CodeArbiterExclusiveLeaseActive,
				ActiveModality:        activeModality,
				ActiveStrategy:        StrategyExclusiveLease,
				ActiveModelID:         activeModelID,
				SafeBudgetBytes:       a.safeBudgetBytes,
				ActiveMultimodalBytes: max(a.activeMultimodalBytes, a.admittingPeakBytes),
				Retryable:             true,
			}
		}
	}
	return nil
}

// AvailableLLMHeadroom returns the estimated unified-memory headroom currently
// available for loading an additional unpinned local LLM, accounting for pinned
// baselines, loaded LLMs, in-flight LLM reservations, registered resident
// providers (such as ONNX and MLX Audio), and active multimodal leases.
func (a *MemoryArbiter) AvailableLLMHeadroom(ctx context.Context) (availableBytes uint64, exclusiveActive bool, err error) {
	if a == nil {
		return 0, false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, false, err
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return 0, false, ErrArbiterClosed
	}
	exclusive := a.exclusiveActive || a.admittingExclusive
	activeModality := a.activeModality
	if activeModality == "" {
		activeModality = a.admittingModality
	}
	reservedMedia := max(a.activeMultimodalBytes, a.admittingPeakBytes)
	inFlightLLM := a.sumInFlightLLMAdmissionsLocked("")
	registeredResidents := slices.Clone(a.residents)
	a.mu.Unlock()

	if exclusive {
		return 0, true, nil
	}
	models, err := a.inspectLoadedModels(ctx)
	if err != nil {
		return 0, false, err
	}
	pinnedBytes := a.pinnedBaselineBytes
	var loadedLLMBytes uint64
	for _, m := range models {
		if m.State != "" && m.State != "loaded" {
			continue
		}
		if m.Pinned {
			pinnedBytes = saturatingAddUint64(pinnedBytes, m.MemoryBytes)
			continue
		}
		loadedLLMBytes = saturatingAddUint64(loadedLLMBytes, m.MemoryBytes)
	}
	resSummary := inspectRegisteredResidents(registeredResidents, "")
	effectiveAudioAndMedia := saturatingAddUint64(reservedMedia, resSummary.audioBytes)
	if activeModality == ModalityAudio && reservedMedia > 0 {
		effectiveAudioAndMedia = max(reservedMedia, resSummary.audioBytes)
	}
	currentResident := saturatingAddUint64(
		pinnedBytes,
		loadedLLMBytes,
		inFlightLLM,
		resSummary.onnxBytes,
		resSummary.otherBytes,
		effectiveAudioAndMedia,
	)
	if a.safeBudgetBytes <= currentResident {
		return 0, false, nil
	}
	return a.safeBudgetBytes - currentResident, false, nil
}

// AdmitLLM enforces bidirectional unified-memory arbitration for an incoming
// local LLM load or active-use check. It rejects (or waits boundedly when
// req.WaitForRelease is set) while an ExclusiveLease is active, enforces
// remaining unified-memory headroom against active SoftYield/multimodal leases
// and registered resident providers (such as ONNXAdapter), and optionally
// requests eviction of idle non-LLM resident providers when needed to fit a
// large LLM within SafeBudgetBytes. Callers must invoke Release() on the
// returned LLMAdmission once the load completes or fails.
func (a *MemoryArbiter) AdmitLLM(ctx context.Context, req LLMAdmissionRequest) (*LLMAdmission, error) {
	if a == nil {
		return &LLMAdmission{}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}

	trimmedModel := strings.TrimSpace(req.ModelID)
	var evictedResidents []string
	evictedOnce := false

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return nil, ErrArbiterClosed
		}
		stateVersion := a.stateVersion
		exclusive := a.exclusiveActive || a.admittingExclusive
		activeModality := a.activeModality
		activeModelID := a.activeModelID
		activeStrategy := a.activeStrategy
		if activeModality == "" && a.admittingModality != "" {
			activeModality = a.admittingModality
			activeModelID = a.admittingModelID
		}
		reservedMedia := max(a.activeMultimodalBytes, a.admittingPeakBytes)
		inFlightLLM, sameModelReserved := a.inFlightLLMAdmissionFootprintLocked(trimmedModel)
		registeredResidents := slices.Clone(a.residents)
		changedCh := a.ensureLeaseChangedChLocked()
		a.mu.Unlock()

		if exclusive && !req.Pinned {
			if req.WaitForRelease {
				select {
				case <-changedCh:
					continue
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return nil, &LLMAdmissionError{
				Err:                   ErrMemoryArbiterExclusiveLeaseActive,
				Code:                  CodeArbiterExclusiveLeaseActive,
				ActiveModality:        activeModality,
				ActiveStrategy:        StrategyExclusiveLease,
				ActiveModelID:         activeModelID,
				SafeBudgetBytes:       a.safeBudgetBytes,
				ActiveMultimodalBytes: reservedMedia,
				RequestedBytes:        req.EstimatedBytes,
				Retryable:             true,
			}
		}

		models, err := a.inspectLoadedModels(ctx)
		if err != nil {
			return nil, err
		}

		pinnedBytes := a.pinnedBaselineBytes
		var loadedLLMBytes uint64
		targetAlreadyLoaded := req.AlreadyLoaded
		for _, m := range models {
			if m.State != "" && m.State != "loaded" {
				continue
			}
			if trimmedModel != "" && strings.EqualFold(strings.TrimSpace(m.ID), trimmedModel) {
				targetAlreadyLoaded = true
			}
			if m.Pinned {
				pinnedBytes = saturatingAddUint64(pinnedBytes, m.MemoryBytes)
				continue
			}
			loadedLLMBytes = saturatingAddUint64(loadedLLMBytes, m.MemoryBytes)
		}

		additionalNeeded := req.EstimatedBytes
		if targetAlreadyLoaded || req.Pinned {
			additionalNeeded = 0
		} else if trimmedModel != "" && sameModelReserved > 0 {
			if additionalNeeded <= sameModelReserved {
				additionalNeeded = 0
			} else {
				additionalNeeded -= sameModelReserved
			}
		}

		resSummary := inspectRegisteredResidents(registeredResidents, activeModality)
		effectiveAudioAndMedia := saturatingAddUint64(reservedMedia, resSummary.audioBytes)
		if activeModality == ModalityAudio && reservedMedia > 0 {
			effectiveAudioAndMedia = max(reservedMedia, resSummary.audioBytes)
		}
		currentNonMedia := saturatingAddUint64(
			pinnedBytes,
			loadedLLMBytes,
			inFlightLLM,
			resSummary.onnxBytes,
			resSummary.otherBytes,
		)
		if activeModality != ModalityAudio {
			currentNonMedia = saturatingAddUint64(currentNonMedia, resSummary.audioBytes)
		}
		currentResident := saturatingAddUint64(
			pinnedBytes,
			loadedLLMBytes,
			inFlightLLM,
			resSummary.onnxBytes,
			resSummary.otherBytes,
			effectiveAudioAndMedia,
		)
		projected := saturatingAddUint64(currentResident, additionalNeeded)

		mediaActive := reservedMedia > 0 || activeStrategy != ""
		if !targetAlreadyLoaded && !req.Pinned && req.EstimatedBytes == 0 && activeStrategy == StrategySoftYield {
			if req.WaitForRelease {
				select {
				case <-changedCh:
					continue
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			avail := uint64(0)
			if a.safeBudgetBytes > currentResident {
				avail = a.safeBudgetBytes - currentResident
			}
			return nil, &LLMAdmissionError{
				Err:                   ErrMemoryArbiterInsufficientHeadroom,
				Code:                  CodeArbiterInsufficientHeadroom,
				ActiveModality:        activeModality,
				ActiveStrategy:        activeStrategy,
				ActiveModelID:         activeModelID,
				SafeBudgetBytes:       a.safeBudgetBytes,
				CurrentResidentBytes:  currentResident,
				ActiveMultimodalBytes: reservedMedia,
				RequestedBytes:        req.EstimatedBytes,
				AvailableHeadroom:     avail,
				Retryable:             true,
			}
		}

		hasResidentProviders := resSummary.totalBytes > 0
		enforceCeiling := mediaActive || a.hasCalibratedBudget
		if projected > a.safeBudgetBytes && (enforceCeiling || hasResidentProviders) {
			if !req.DisallowResidentEvict && !evictedOnce && len(resSummary.evictable) > 0 {
				var projectedAfterEvict uint64
				if projected > resSummary.evictableBytes {
					projectedAfterEvict = projected - resSummary.evictableBytes
				}
				if projectedAfterEvict <= a.safeBudgetBytes || !enforceCeiling {
					evictedOnce = true
					evicted, evErr := a.evictResidentSnapshots(ctx, resSummary.evictable)
					evictedResidents = append(evictedResidents, evicted...)
					if evErr == nil {
						continue
					}
					// Eviction failed or timed out (for example, an in-flight ONNX call
					// did not finish draining within ctx). Re-evaluate against the real
					// remaining resident bytes instead of assuming memory was freed.
					resSummary = inspectRegisteredResidents(registeredResidents, activeModality)
					effectiveAudioAndMedia = saturatingAddUint64(reservedMedia, resSummary.audioBytes)
					if activeModality == ModalityAudio && reservedMedia > 0 {
						effectiveAudioAndMedia = max(reservedMedia, resSummary.audioBytes)
					}
					currentResident = saturatingAddUint64(
						pinnedBytes,
						loadedLLMBytes,
						inFlightLLM,
						resSummary.onnxBytes,
						resSummary.otherBytes,
						effectiveAudioAndMedia,
					)
					projected = saturatingAddUint64(currentResident, additionalNeeded)
				}
			}

			if projected > a.safeBudgetBytes && enforceCeiling {
				if req.WaitForRelease && mediaActive && saturatingAddUint64(currentNonMedia, additionalNeeded) <= a.safeBudgetBytes {
					select {
					case <-changedCh:
						continue
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				avail := uint64(0)
				if a.safeBudgetBytes > currentResident {
					avail = a.safeBudgetBytes - currentResident
				}
				return nil, &LLMAdmissionError{
					Err:                   ErrMemoryArbiterInsufficientHeadroom,
					Code:                  CodeArbiterInsufficientHeadroom,
					ActiveModality:        activeModality,
					ActiveStrategy:        activeStrategy,
					ActiveModelID:         activeModelID,
					SafeBudgetBytes:       a.safeBudgetBytes,
					CurrentResidentBytes:  currentResident,
					ActiveMultimodalBytes: reservedMedia,
					RequestedBytes:        additionalNeeded,
					AvailableHeadroom:     avail,
					Retryable:             mediaActive,
				}
			}
		}

		// Optimistic atomic commit: confirm no lease, admission, or resident
		// registration changed while we inspected providers off-lock.
		now := a.now().UTC()
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return nil, ErrArbiterClosed
		}
		if a.stateVersion != stateVersion {
			a.mu.Unlock()
			continue
		}
		a.lastLoadedLLMBytes = loadedLLMBytes
		a.lastPinnedBytes = pinnedBytes
		if targetAlreadyLoaded || req.Pinned {
			a.mu.Unlock()
			return &LLMAdmission{
				ModelID:          trimmedModel,
				EvictedResidents: slices.Clone(evictedResidents),
				AcquiredAt:       now,
			}, nil
		}
		admID := "llm_adm_" + strconv.FormatUint(a.leaseSeq.Add(1), 10)
		if a.llmAdmissions == nil {
			a.llmAdmissions = make(map[string]*activeLLMAdmission)
		}
		a.llmAdmissions[admID] = &activeLLMAdmission{
			id:             admID,
			modelID:        trimmedModel,
			estimatedBytes: req.EstimatedBytes,
			acquiredAt:     now,
		}
		a.stateVersion++
		a.mu.Unlock()

		return &LLMAdmission{
			ID:               admID,
			ModelID:          trimmedModel,
			EstimatedBytes:   req.EstimatedBytes,
			EvictedResidents: slices.Clone(evictedResidents),
			AcquiredAt:       now,
			arbiter:          a,
		}, nil
	}
}

// Close marks the arbiter closed and wakes any queued waiters with ErrArbiterClosed.
func (a *MemoryArbiter) Close() {
	if a == nil {
		return
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return
	}
	a.closed = true
	a.stateVersion++
	a.broadcastLeaseChangedLocked()
	waiters := a.waiters
	a.waiters = nil
	a.mu.Unlock()
	for _, w := range waiters {
		close(w.ch)
	}
}

func validateLeaseRequest(req LeaseRequest) error {
	switch req.Modality {
	case ModalityImage, ModalityVideo, ModalityAudio:
	default:
		return fmt.Errorf("%w: unsupported modality %q", ErrInvalidLeaseRequest, req.Modality)
	}
	if req.EstimatedPeakBytes == 0 {
		return fmt.Errorf("%w: estimated peak bytes must be positive", ErrInvalidLeaseRequest)
	}
	return nil
}

func (a *MemoryArbiter) acquireSlot(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return ErrArbiterClosed
	}
	if !a.slotBusy {
		a.slotBusy = true
		a.mu.Unlock()
		return nil
	}
	waiter := &arbiterWaiter{ch: make(chan struct{})}
	a.waiters = append(a.waiters, waiter)
	a.mu.Unlock()

	select {
	case <-waiter.ch:
		a.mu.Lock()
		closed := a.closed
		a.mu.Unlock()
		if closed {
			return ErrArbiterClosed
		}
		if err := ctx.Err(); err != nil {
			// Context cancelled right as the slot baton arrived; hand off cleanly.
			a.releaseSlotLockedCleanup()
			return err
		}
		return nil
	case <-ctx.Done():
		a.mu.Lock()
		removed := false
		for i, w := range a.waiters {
			if w == waiter {
				a.waiters = append(a.waiters[:i], a.waiters[i+1:]...)
				removed = true
				break
			}
		}
		a.mu.Unlock()
		if !removed {
			// Another goroutine already popped us and closed waiter.ch to pass the baton.
			<-waiter.ch
			a.mu.Lock()
			closed := a.closed
			a.mu.Unlock()
			if !closed {
				a.releaseSlotLockedCleanup()
			}
		}
		return ctx.Err()
	}
}

func saturatingAddUint64(vals ...uint64) uint64 {
	var total uint64
	for _, v := range vals {
		if total > math.MaxUint64-v {
			return math.MaxUint64
		}
		total += v
	}
	return total
}

func (a *MemoryArbiter) isClosed() bool {
	a.mu.Lock()
	closed := a.closed
	a.mu.Unlock()
	return closed
}

type residentSnapshot struct {
	name        string
	modelID     string
	memoryBytes uint64
	provider    ResidentProvider
}

type residentInspectionSummary struct {
	evictable         []residentSnapshot
	evictableBytes    uint64
	nonEvictableBytes uint64
	totalBytes        uint64
	onnxBytes         uint64
	audioBytes        uint64
	otherBytes        uint64
	onnxModels        []string
	audioModels       []string
}

func inspectRegisteredResidents(registered []registeredResidentProvider, skipEvictModality Modality) residentInspectionSummary {
	var out residentInspectionSummary
	var onnxModelLists [][]string
	var audioModelLists [][]string
	for _, rp := range registered {
		if rp.provider.MemoryBytes == nil {
			continue
		}
		resModel, resBytes := rp.provider.MemoryBytes()
		if resBytes == 0 {
			continue
		}
		out.totalBytes = saturatingAddUint64(out.totalBytes, resBytes)
		var models []string
		if rp.provider.ActiveModels != nil {
			models = rp.provider.ActiveModels()
		}
		if len(models) == 0 && strings.TrimSpace(resModel) != "" {
			models = []string{strings.TrimSpace(resModel)}
		}
		switch rp.provider.Modality {
		case ModalityONNX:
			out.onnxBytes = saturatingAddUint64(out.onnxBytes, resBytes)
			if len(models) > 0 {
				onnxModelLists = append(onnxModelLists, models)
			}
		case ModalityAudio:
			out.audioBytes = saturatingAddUint64(out.audioBytes, resBytes)
			if len(models) > 0 {
				audioModelLists = append(audioModelLists, models)
			}
		default:
			out.otherBytes = saturatingAddUint64(out.otherBytes, resBytes)
		}
		if rp.provider.Evict == nil || (skipEvictModality != "" && rp.provider.Modality == skipEvictModality) {
			out.nonEvictableBytes = saturatingAddUint64(out.nonEvictableBytes, resBytes)
			continue
		}
		out.evictable = append(out.evictable, residentSnapshot{
			name:        rp.name,
			modelID:     strings.TrimSpace(resModel),
			memoryBytes: resBytes,
			provider:    rp.provider,
		})
		out.evictableBytes = saturatingAddUint64(out.evictableBytes, resBytes)
	}
	if len(onnxModelLists) > 0 {
		out.onnxModels = mergeSortedUniqueStrings(onnxModelLists...)
	}
	if len(audioModelLists) > 0 {
		out.audioModels = mergeSortedUniqueStrings(audioModelLists...)
	}
	return out
}

func (a *MemoryArbiter) evictResidentSnapshots(ctx context.Context, targets []residentSnapshot) ([]string, error) {
	var evicted []string
	for _, r := range targets {
		if r.provider.Evict == nil {
			continue
		}
		evictCtx, cancel := context.WithTimeout(ctx, a.unloadTimeout)
		evErr := r.provider.Evict(evictCtx)
		cancel()
		if evErr != nil {
			return evicted, fmt.Errorf("evict resident %s: %w", r.name, evErr)
		}
		if r.modelID != "" {
			evicted = append(evicted, r.modelID)
		}
	}
	return evicted, nil
}

func (a *MemoryArbiter) ensureLeaseChangedChLocked() chan struct{} {
	if a.leaseChangedCh == nil {
		a.leaseChangedCh = make(chan struct{})
	}
	return a.leaseChangedCh
}

func (a *MemoryArbiter) broadcastLeaseChangedLocked() {
	if a.leaseChangedCh != nil {
		close(a.leaseChangedCh)
		a.leaseChangedCh = nil
	}
}

func (a *MemoryArbiter) inFlightLLMAdmissionFootprintLocked(modelID string) (totalBytes uint64, sameModelMax uint64) {
	if len(a.llmAdmissions) == 0 {
		return 0, 0
	}
	perModelMax := make(map[string]uint64, len(a.llmAdmissions))
	var unnamedTotal uint64
	for _, adm := range a.llmAdmissions {
		if adm == nil {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(adm.modelID))
		if key == "" {
			unnamedTotal = saturatingAddUint64(unnamedTotal, adm.estimatedBytes)
			continue
		}
		if adm.estimatedBytes > perModelMax[key] {
			perModelMax[key] = adm.estimatedBytes
		}
	}
	total := unnamedTotal
	for _, v := range perModelMax {
		total = saturatingAddUint64(total, v)
	}
	if trimmed := strings.ToLower(strings.TrimSpace(modelID)); trimmed != "" {
		sameModelMax = perModelMax[trimmed]
	}
	return total, sameModelMax
}

func (a *MemoryArbiter) sumInFlightLLMAdmissionsLocked(modelID string) uint64 {
	total, _ := a.inFlightLLMAdmissionFootprintLocked(modelID)
	return total
}

func (a *MemoryArbiter) waitForInFlightLLMAdmissions(ctx context.Context) error {
	waitCtx, cancel := context.WithTimeout(ctx, a.unloadTimeout)
	defer cancel()
	for {
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return ErrArbiterClosed
		}
		if len(a.llmAdmissions) == 0 {
			a.mu.Unlock()
			return nil
		}
		ch := a.ensureLeaseChangedChLocked()
		a.mu.Unlock()

		select {
		case <-ch:
		case <-waitCtx.Done():
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("%w: timed out waiting for in-flight LLM load to settle", ErrSoftYieldFailed)
		}
	}
}

func (a *MemoryArbiter) admitWithSlot(ctx context.Context, req LeaseRequest) (*Lease, error) {
	if saturatingAddUint64(a.pinnedBaselineBytes, req.EstimatedPeakBytes) > a.safeBudgetBytes {
		return nil, fmt.Errorf("%w: pinned=%d + requested=%d exceeds safe_budget=%d",
			ErrExceedsMemoryBudget, a.pinnedBaselineBytes, req.EstimatedPeakBytes, a.safeBudgetBytes)
	}
	exclusive := req.RequireExclusive || req.Modality == ModalityVideo
	trimmedModelID := strings.TrimSpace(req.ModelID)

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, ErrArbiterClosed
	}
	a.admittingExclusive = exclusive
	a.admittingModality = req.Modality
	a.admittingModelID = trimmedModelID
	a.admittingPeakBytes = req.EstimatedPeakBytes
	a.stateVersion++
	a.broadcastLeaseChangedLocked()
	hasInFlightLLM := len(a.llmAdmissions) > 0
	inFlightLLMBytes := a.sumInFlightLLMAdmissionsLocked("")
	lastLoadedLLM := a.lastLoadedLLMBytes
	a.mu.Unlock()

	committed := false
	defer func() {
		if committed {
			return
		}
		a.mu.Lock()
		a.admittingExclusive = false
		a.admittingModality = ""
		a.admittingModelID = ""
		a.admittingPeakBytes = 0
		a.stateVersion++
		a.broadcastLeaseChangedLocked()
		a.mu.Unlock()
	}()

	// If an LLM load is currently in flight and this multimodal request is
	// exclusive or could collide with the in-flight load's unified memory, wait
	// for the in-flight LLM load to settle while admitting* already prevents new
	// conflicting LLM loads from entering.
	if hasInFlightLLM && (exclusive || saturatingAddUint64(a.pinnedBaselineBytes, lastLoadedLLM, inFlightLLMBytes, req.EstimatedPeakBytes) > a.safeBudgetBytes) {
		if err := a.waitForInFlightLLMAdmissions(ctx); err != nil {
			return nil, err
		}
	}

	if a.isClosed() {
		return nil, ErrArbiterClosed
	}
	models, err := a.inspectLoadedModels(ctx)
	if err != nil {
		return nil, err
	}
	if a.isClosed() {
		return nil, ErrArbiterClosed
	}

	pinnedBytes := a.pinnedBaselineBytes
	var unpinned []LoadedModelInfo
	var loadedLLMBytes uint64
	for _, m := range models {
		if m.State != "" && m.State != "loaded" {
			continue
		}
		if m.Pinned {
			pinnedBytes = saturatingAddUint64(pinnedBytes, m.MemoryBytes)
			continue
		}
		unpinned = append(unpinned, m)
		loadedLLMBytes = saturatingAddUint64(loadedLLMBytes, m.MemoryBytes)
	}

	yieldReason := YieldedReasonPrefix + string(req.Modality)

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, ErrArbiterClosed
	}
	registeredResidents := slices.Clone(a.residents)
	inFlightLLMBytes = a.sumInFlightLLMAdmissionsLocked("")
	a.mu.Unlock()
	var evictableResidents []residentSnapshot
	var evictableResidentBytes uint64
	var nonEvictableResidentBytes uint64
	for _, rp := range registeredResidents {
		if !exclusive && rp.provider.Modality == req.Modality {
			continue
		}
		if rp.provider.MemoryBytes == nil {
			continue
		}
		resModel, resBytes := rp.provider.MemoryBytes()
		if resBytes == 0 {
			continue
		}
		if rp.provider.Evict == nil {
			nonEvictableResidentBytes = saturatingAddUint64(nonEvictableResidentBytes, resBytes)
			continue
		}
		evictableResidents = append(evictableResidents, residentSnapshot{
			name:        rp.name,
			modelID:     strings.TrimSpace(resModel),
			memoryBytes: resBytes,
			provider:    rp.provider,
		})
		evictableResidentBytes = saturatingAddUint64(evictableResidentBytes, resBytes)
	}

	var (
		strategy       Strategy
		yieldedModels  []string
		appliedYield   string
		remainingLLMBs = loadedLLMBytes
	)

	fixedFloorBytes := saturatingAddUint64(pinnedBytes, nonEvictableResidentBytes, inFlightLLMBytes)
	minRequired := saturatingAddUint64(fixedFloorBytes, req.EstimatedPeakBytes)
	totalBeforeYield := saturatingAddUint64(fixedFloorBytes, loadedLLMBytes, evictableResidentBytes, req.EstimatedPeakBytes)

	switch {
	case exclusive:
		if minRequired > a.safeBudgetBytes {
			return nil, fmt.Errorf("%w: pinned=%d + non_evictable=%d + requested=%d exceeds safe_budget=%d",
				ErrExceedsMemoryBudget, pinnedBytes, nonEvictableResidentBytes, req.EstimatedPeakBytes, a.safeBudgetBytes)
		}
		if req.DisallowSoftYield && (len(evictableResidents) > 0 || len(unpinned) > 0) {
			return nil, ErrSoftYieldDisallowed
		}
		if len(evictableResidents) > 0 {
			if a.isClosed() {
				return nil, ErrArbiterClosed
			}
			evictedRes, evErr := a.evictResidentSnapshots(ctx, evictableResidents)
			if evErr != nil {
				return nil, fmt.Errorf("%w: %w", ErrSoftYieldFailed, evErr)
			}
			yieldedModels = append(yieldedModels, evictedRes...)
		}
		if len(unpinned) > 0 {
			if a.isClosed() {
				return nil, ErrArbiterClosed
			}
			yielded, unloadErr := a.unloadModels(ctx, unpinned)
			if unloadErr != nil {
				return nil, fmt.Errorf("%w: %w", ErrSoftYieldFailed, unloadErr)
			}
			yieldedModels = append(yieldedModels, yielded...)
			remainingLLMBs = 0
		}
		strategy = StrategyExclusiveLease
		appliedYield = yieldReason

	case totalBeforeYield <= a.safeBudgetBytes:
		strategy = StrategyCoexist

	case minRequired <= a.safeBudgetBytes:
		if req.DisallowSoftYield {
			return nil, ErrSoftYieldDisallowed
		}
		if a.isClosed() {
			return nil, ErrArbiterClosed
		}
		remainingEvictableBytes := evictableResidentBytes
		projected := totalBeforeYield
		// First evict conflicting evictable non-LLM resident weights (e.g. ONNX or MLX audio) if needed.
		if len(evictableResidents) > 0 && projected > a.safeBudgetBytes {
			evictedRes, evErr := a.evictResidentSnapshots(ctx, evictableResidents)
			if evErr != nil {
				return nil, fmt.Errorf("%w: %w", ErrSoftYieldFailed, evErr)
			}
			yieldedModels = append(yieldedModels, evictedRes...)
			remainingEvictableBytes = 0
			projected = saturatingAddUint64(fixedFloorBytes, remainingLLMBs, remainingEvictableBytes, req.EstimatedPeakBytes)
		}
		// Unload largest unpinned LLMs first until the remaining footprint plus
		// requested multimodal peak fits safely within safeBudgetBytes.
		sort.Slice(unpinned, func(i, j int) bool {
			if unpinned[i].MemoryBytes != unpinned[j].MemoryBytes {
				return unpinned[i].MemoryBytes > unpinned[j].MemoryBytes
			}
			return unpinned[i].ID < unpinned[j].ID
		})
		var toUnload []LoadedModelInfo
		for _, m := range unpinned {
			if projected <= a.safeBudgetBytes {
				break
			}
			toUnload = append(toUnload, m)
			if m.MemoryBytes >= remainingLLMBs {
				remainingLLMBs = 0
			} else {
				remainingLLMBs -= m.MemoryBytes
			}
			projected = saturatingAddUint64(fixedFloorBytes, remainingLLMBs, remainingEvictableBytes, req.EstimatedPeakBytes)
		}
		if projected > a.safeBudgetBytes {
			return nil, fmt.Errorf("%w: pinned=%d + non_evictable=%d + requested=%d exceeds safe_budget=%d",
				ErrExceedsMemoryBudget, pinnedBytes, nonEvictableResidentBytes, req.EstimatedPeakBytes, a.safeBudgetBytes)
		}
		if len(toUnload) > 0 && a.isClosed() {
			return nil, ErrArbiterClosed
		}
		yielded, unloadErr := a.unloadModels(ctx, toUnload)
		if unloadErr != nil {
			return nil, fmt.Errorf("%w: %w", ErrSoftYieldFailed, unloadErr)
		}
		strategy = StrategySoftYield
		yieldedModels = append(yieldedModels, yielded...)
		appliedYield = yieldReason

	default:
		return nil, fmt.Errorf("%w: pinned=%d + non_evictable=%d + requested=%d exceeds safe_budget=%d",
			ErrExceedsMemoryBudget, pinnedBytes, nonEvictableResidentBytes, req.EstimatedPeakBytes, a.safeBudgetBytes)
	}

	leaseID := "mm_lease_" + strconv.FormatUint(a.leaseSeq.Add(1), 10)
	now := a.now().UTC()
	lease := &Lease{
		ID:                 leaseID,
		Modality:           req.Modality,
		ModelID:            trimmedModelID,
		Strategy:           strategy,
		EstimatedPeakBytes: req.EstimatedPeakBytes,
		YieldedModels:      slices.Clone(yieldedModels),
		YieldReason:        appliedYield,
		AcquiredAt:         now,
		arbiter:            a,
	}

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, ErrArbiterClosed
	}
	a.admittingExclusive = false
	a.admittingModality = ""
	a.admittingModelID = ""
	a.admittingPeakBytes = 0
	a.activeLeaseID = leaseID
	a.activeModality = req.Modality
	a.activeModelID = lease.ModelID
	a.activeStrategy = strategy
	a.activeMultimodalBytes = req.EstimatedPeakBytes
	a.exclusiveActive = strategy == StrategyExclusiveLease
	a.yieldedToModality = appliedYield
	a.yieldedModels = slices.Clone(yieldedModels)
	a.lastLoadedLLMBytes = remainingLLMBs
	a.lastPinnedBytes = pinnedBytes
	a.stateVersion++
	a.broadcastLeaseChangedLocked()
	committed = true
	onEvent := a.onEvent
	a.mu.Unlock()

	if onEvent != nil && (strategy == StrategySoftYield || strategy == StrategyExclusiveLease) {
		onEvent(ArbiterEvent{
			Kind:               string(strategy),
			Modality:           req.Modality,
			ModelID:            lease.ModelID,
			YieldedModels:      slices.Clone(yieldedModels),
			EstimatedPeakBytes: req.EstimatedPeakBytes,
			Timestamp:          now,
		})
	}

	return lease, nil
}

func (a *MemoryArbiter) inspectLoadedModels(ctx context.Context) ([]LoadedModelInfo, error) {
	if a.llm == nil {
		return nil, nil
	}
	return a.llm.LoadedModels(ctx)
}

func (a *MemoryArbiter) unloadModels(ctx context.Context, models []LoadedModelInfo) ([]string, error) {
	if len(models) == 0 {
		return nil, nil
	}
	if a.llm == nil {
		return nil, errors.New("no LLM controller configured for soft yield")
	}
	yielded := make([]string, 0, len(models))
	for _, m := range models {
		unloadCtx, cancel := context.WithTimeout(ctx, a.unloadTimeout)
		err := a.llm.UnloadModel(unloadCtx, m.ID)
		cancel()
		if err != nil {
			return yielded, fmt.Errorf("unload %s: %w", m.ID, err)
		}
		yielded = append(yielded, m.ID)
	}
	return yielded, nil
}

func (a *MemoryArbiter) releaseLease(leaseID string) {
	a.mu.Lock()
	if a.activeLeaseID != leaseID {
		a.mu.Unlock()
		return
	}
	a.activeLeaseID = ""
	a.activeModality = ""
	a.activeModelID = ""
	a.activeStrategy = ""
	a.activeMultimodalBytes = 0
	a.exclusiveActive = false
	a.yieldedToModality = ""
	a.yieldedModels = nil
	a.stateVersion++
	a.broadcastLeaseChangedLocked()
	next := a.popNextWaiterLocked()
	a.mu.Unlock()
	if next != nil {
		close(next.ch)
	}
}

func (a *MemoryArbiter) releaseLLMAdmission(admID string) {
	a.mu.Lock()
	if _, ok := a.llmAdmissions[admID]; !ok {
		a.mu.Unlock()
		return
	}
	delete(a.llmAdmissions, admID)
	a.stateVersion++
	a.broadcastLeaseChangedLocked()
	a.mu.Unlock()
}

func (a *MemoryArbiter) releaseSlotLockedCleanup() {
	a.mu.Lock()
	next := a.popNextWaiterLocked()
	a.mu.Unlock()
	if next != nil {
		close(next.ch)
	}
}

func (a *MemoryArbiter) popNextWaiterLocked() *arbiterWaiter {
	if len(a.waiters) == 0 {
		a.slotBusy = false
		return nil
	}
	next := a.waiters[0]
	a.waiters[0] = nil
	a.waiters = a.waiters[1:]
	return next
}
