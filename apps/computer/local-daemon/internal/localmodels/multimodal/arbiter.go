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
)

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
	ONNXResidentBytes          uint64   `json:"onnx_resident_bytes,omitempty"`
	ONNXRetrievalResidentBytes uint64   `json:"onnx_retrieval_resident_bytes,omitempty"`
	AudioResidentBytes         uint64   `json:"audio_resident_bytes,omitempty"`
	ONNXActiveModels           []string `json:"onnx_active_models,omitempty"`
	AudioActiveModels          []string `json:"audio_active_models,omitempty"`
	ResidentMemoryEstimated    bool     `json:"resident_memory_estimated,omitempty"`
	YieldedToModality          string   `json:"yielded_to_modality,omitempty"`
	YieldedModels              []string `json:"yielded_models,omitempty"`
	ActiveLeases               int      `json:"active_leases"`
	ExclusiveActive            bool     `json:"exclusive_active"`
	QueuedWaiters              int      `json:"queued_waiters"`
}

type arbiterWaiter struct {
	ch chan struct{}
}

// ResidentProvider exposes non-LLM resident multimodal memory (for example MLX
// Audio weights kept warm between requests) so MemoryArbiter accounts for it in
// budget checks and evicts it before granting an ExclusiveLease or SoftYield.
type ResidentProvider struct {
	Modality    Modality
	MemoryBytes func() (modelID string, bytes uint64)
	Evict       func(ctx context.Context) error
}

type registeredResidentProvider struct {
	name     string
	provider ResidentProvider
}

// MemoryArbiter serializes on-demand multimodal bursts on unified memory hosts
// and enforces Coexist, SoftYield, and ExclusiveLease policies against the host's
// safe memory ceiling.
type MemoryArbiter struct {
	safeBudgetBytes      uint64
	hostTotalMemoryBytes uint64
	pinnedBaselineBytes  uint64
	llm                  LLMController
	unloadTimeout        time.Duration
	now                  func() time.Time

	leaseSeq atomic.Uint64

	mu                    sync.Mutex
	closed                bool
	slotBusy              bool
	waiters               []*arbiterWaiter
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
	residents             []registeredResidentProvider
}

// RegisterResidentProvider registers a resident multimodal provider whose
// memory is accounted for and evicted before conflicting ExclusiveLease or
// SoftYield grants. Returns an idempotent unregister function.
func (a *MemoryArbiter) RegisterResidentProvider(name string, provider ResidentProvider) func() {
	if a == nil || strings.TrimSpace(name) == "" {
		return func() {}
	}
	trimmed := strings.TrimSpace(name)
	a.mu.Lock()
	replaced := false
	for i := range a.residents {
		if a.residents[i].name == trimmed {
			a.residents[i].provider = provider
			replaced = true
			break
		}
	}
	if !replaced {
		a.residents = append(a.residents, registeredResidentProvider{
			name:     trimmed,
			provider: provider,
		})
	}
	a.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			for i := range a.residents {
				if a.residents[i].name == trimmed {
					a.residents = append(a.residents[:i], a.residents[i+1:]...)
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
	return &MemoryArbiter{
		safeBudgetBytes:      safeBudget,
		hostTotalMemoryBytes: totalBytes,
		pinnedBaselineBytes:  cfg.PinnedBytes,
		llm:                  cfg.LLM,
		unloadTimeout:        unloadTimeout,
		now:                  nowFn,
		lastPinnedBytes:      cfg.PinnedBytes,
		onEvent:              cfg.OnEvent,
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

// Status returns a snapshot of the arbiter's current budget and active leases.
func (a *MemoryArbiter) Status() ArbiterStatus {
	if a == nil {
		return ArbiterStatus{}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	activeCount := 0
	activeModality := ""
	if a.activeLeaseID != "" {
		activeCount = 1
		activeModality = string(a.activeModality)
	}
	return ArbiterStatus{
		SafeBudgetBytes:       a.safeBudgetBytes,
		HostTotalMemoryBytes:  a.hostTotalMemoryBytes,
		PinnedBytes:           a.lastPinnedBytes,
		LoadedLLMBytes:        a.lastLoadedLLMBytes,
		ActiveMultimodalBytes: a.activeMultimodalBytes,
		ActiveModality:        activeModality,
		YieldedToModality:     a.yieldedToModality,
		YieldedModels:         slices.Clone(a.yieldedModels),
		ActiveLeases:          activeCount,
		ExclusiveActive:       a.exclusiveActive,
		QueuedWaiters:         len(a.waiters),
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

func (a *MemoryArbiter) admitWithSlot(ctx context.Context, req LeaseRequest) (*Lease, error) {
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

	exclusive := req.RequireExclusive || req.Modality == ModalityVideo
	yieldReason := YieldedReasonPrefix + string(req.Modality)

	type residentSnapshot struct {
		name        string
		modelID     string
		memoryBytes uint64
		provider    ResidentProvider
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, ErrArbiterClosed
	}
	registeredResidents := slices.Clone(a.residents)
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

	evictResidents := func(targets []residentSnapshot) ([]string, error) {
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

	var (
		strategy       Strategy
		yieldedModels  []string
		appliedYield   string
		remainingLLMBs = loadedLLMBytes
	)

	fixedFloorBytes := saturatingAddUint64(pinnedBytes, nonEvictableResidentBytes)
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
			evictedRes, evErr := evictResidents(evictableResidents)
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
		// First evict conflicting evictable non-LLM resident weights (e.g. MLX audio) if needed.
		if len(evictableResidents) > 0 && projected > a.safeBudgetBytes {
			evictedRes, evErr := evictResidents(evictableResidents)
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
		ModelID:            strings.TrimSpace(req.ModelID),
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
	next := a.popNextWaiterLocked()
	a.mu.Unlock()
	if next != nil {
		close(next.ch)
	}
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
