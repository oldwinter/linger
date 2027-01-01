// Package multimodal coordinates 24 GiB Apple Silicon unified memory across
// resident local LLMs and on-demand multimodal inference sidecars (such as
// mflux image generation, ONNX Runtime, MLX Audio, and Phase 2 exclusive video
// generation).
package multimodal

import (
	"context"
	"errors"
	"fmt"
	"math"
	"runtime"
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

	// CodeArbiterExclusiveLeaseActive is the structured refusal code returned when
	// an active or pending ExclusiveLease blocks competing LLM or resident work.
	CodeArbiterExclusiveLeaseActive = localmodels.CodeMemoryArbiterExclusiveLeaseActive
	// CodeArbiterInsufficientHeadroom is the structured refusal code returned when
	// remaining unified memory headroom cannot fit an incoming LLM or resident load.
	CodeArbiterInsufficientHeadroom = localmodels.CodeMemoryArbiterInsufficientHeadroom

	// AudioMLXResidentProviderName identifies the MLX Audio worker resident
	// provider inside MemoryArbiter.
	AudioMLXResidentProviderName = "audio_provider_mlx"
	// AudioSherpaResidentProviderName identifies the Sherpa-ONNX worker resident
	// provider inside MemoryArbiter.
	AudioSherpaResidentProviderName = "audio_provider_sherpa"

	maxConsistentStatusRetries = 32
)

// Modality identifies an on-demand or resident local multimodal workload class.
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
	// or resident allocation alongside active workloads would breach the host's
	// safe unified memory budget.
	ErrMemoryArbiterInsufficientHeadroom = errors.New("memory arbiter insufficient headroom")
	// ErrModelUseLeaseBusy reports that a model cannot be unloaded or leased
	// because it has active inference leases or an unload already in progress.
	ErrModelUseLeaseBusy = errors.New("model has active inference requests or an unload in progress")
)

// ArbiterLeaseError wraps a multimodal lease refusal sentinel
// (ErrExceedsMemoryBudget, ErrSoftYieldFailed, or ErrSoftYieldDisallowed) while
// preserving its structured MemoryArbiter refusal code and retryability flag so
// AudioProvider, Unified Gateway, and LocalMediaService normalize refusals
// deterministically without leaking raw byte counts.
type ArbiterLeaseError struct {
	Err       error
	Cause     error
	Code      string
	Detail    string
	Retryable bool
}

// Error returns a diagnostic string describing the multimodal lease refusal.
func (e *ArbiterLeaseError) Error() string {
	if e == nil {
		return ""
	}
	if e.Detail != "" {
		return fmt.Sprintf("%s: %s", e.Err, e.Detail)
	}
	if e.Cause != nil {
		return fmt.Sprintf("%s: %v", e.Err, e.Cause)
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return ""
}

// Unwrap exposes the underlying sentinel and optional cause to errors.Is/As.
func (e *ArbiterLeaseError) Unwrap() []error {
	if e == nil {
		return nil
	}
	if e.Cause != nil {
		return []error{e.Err, e.Cause}
	}
	return []error{e.Err}
}

// MemoryArbiterCode exposes the canonical MemoryArbiter refusal code.
func (e *ArbiterLeaseError) MemoryArbiterCode() string {
	if e == nil {
		return ""
	}
	return e.Code
}

// MemoryArbiterRetryable reports whether callers may retry once contention clears.
func (e *ArbiterLeaseError) MemoryArbiterRetryable() bool {
	if e == nil {
		return false
	}
	return e.Retryable
}

func newArbiterLeaseError(sentinel, cause error, detail string) error {
	return &ArbiterLeaseError{
		Err:       sentinel,
		Cause:     cause,
		Code:      CodeArbiterInsufficientHeadroom,
		Detail:    detail,
		Retryable: true,
	}
}

// ArbiterErrorCode classifies any MemoryArbiter admission, budget, or
// soft-yield refusal error into its canonical structured refusal code and
// retryability flag without inspecting error prose.
func ArbiterErrorCode(err error) (code string, retryable bool, ok bool) {
	if err == nil {
		return "", false, false
	}
	if c, r, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		return c, r, true
	}
	switch {
	case errors.Is(err, ErrMemoryArbiterExclusiveLeaseActive):
		return CodeArbiterExclusiveLeaseActive, true, true
	case errors.Is(err, ErrMemoryArbiterInsufficientHeadroom),
		errors.Is(err, ErrExceedsMemoryBudget),
		errors.Is(err, ErrSoftYieldFailed),
		errors.Is(err, ErrSoftYieldDisallowed):
		return CodeArbiterInsufficientHeadroom, true, true
	default:
		return "", false, false
	}
}

// LLMAdmissionError is a structured error returned when MemoryArbiter blocks a
// competing LLM load, inference execution, or resident allocation to protect
// unified memory headroom.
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

// Error returns a diagnostic summary of the blocked admission.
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

// MemoryArbiterCode exposes the structured refusal code to localmodels and
// gateway error mappers without relying on error prose.
func (e *LLMAdmissionError) MemoryArbiterCode() string {
	if e == nil {
		return ""
	}
	return e.Code
}

// MemoryArbiterRetryable reports whether callers may retry after transient
// unified-memory contention clears.
func (e *LLMAdmissionError) MemoryArbiterRetryable() bool {
	if e == nil {
		return false
	}
	return e.Retryable
}

// LLMAdmissionRequest describes an incoming local LLM load admission against
// MemoryArbiter. Admission never trusts a caller-supplied stale loaded flag;
// live resident state is inspected atomically in a version-retried snapshot.
type LLMAdmissionRequest struct {
	ModelID               string
	EstimatedBytes        uint64
	Pinned                bool
	WaitForRelease        bool
	DisallowResidentEvict bool
	UnloadModelIDs        []string
}

// LLMAdmission represents an active task-bound LLM load reservation held on
// MemoryArbiter until terminal publication or rollback. Release is idempotent.
type LLMAdmission struct {
	ID               string
	ModelID          string
	EstimatedBytes   uint64
	EvictedResidents []string
	AcquiredAt       time.Time

	arbiter     *MemoryArbiter
	releaseOnce sync.Once
}

// Release frees the in-flight LLM load reservation and wakes waiting callers.
// Release is idempotent and safe to call on nil receivers.
func (l *LLMAdmission) Release() {
	if l == nil || l.arbiter == nil {
		return
	}
	l.releaseOnce.Do(func() {
		l.arbiter.releaseLLMAdmission(l.ID)
	})
}

// ResidentAdmissionRequest describes an atomic pre-execution memory reservation
// requested by a resident non-LLM provider (such as ONNXAdapter) before
// spawning a worker or loading an additional model weight set.
type ResidentAdmissionRequest struct {
	ProviderName string
	Modality     Modality
	ModelID      string
	// Generation identifies the compatible reusable worker generation (such as
	// hardware-acceleration mode + eviction epoch). Deduplication against
	// already-resident models applies ONLY when a live reusable worker matches
	// the exact same Generation; draining or superseded workers never dedupe.
	Generation       string
	IncrementalBytes uint64
	WaitForRelease   bool
}

// ResidentAdmission represents an active pre-execution resident reservation
// held until the provider records live pending/resident accounting or aborts.
type ResidentAdmission struct {
	ID               string
	ProviderName     string
	Modality         Modality
	ModelID          string
	IncrementalBytes uint64
	AcquiredAt       time.Time

	arbiter     *MemoryArbiter
	releaseOnce sync.Once
}

// Release frees the pre-execution resident reservation and notifies waiters.
// Release is idempotent and safe to call on nil receivers.
func (r *ResidentAdmission) Release() {
	if r == nil || r.arbiter == nil {
		return
	}
	r.releaseOnce.Do(func() {
		r.arbiter.releaseResidentAdmission(r.ID)
	})
}

// LoadedModelInfo describes one currently resident local LLM or auxiliary model
// managed by an inference engine backend.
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

type omlxEmbeddingModelsProvider interface {
	EmbeddingModels() []localmodels.OMLXEmbeddingModel
}

// LoadedModels returns currently loaded primary and auxiliary models handled
// by the underlying backend using unified conservative footprint estimation.
func (c *OMLXLLMController) LoadedModels(ctx context.Context) ([]LoadedModelInfo, error) {
	if c == nil || c.backend == nil || c.snapshotter == nil {
		return nil, nil
	}
	snap, err := c.snapshotter(ctx)
	if err != nil {
		return nil, err
	}
	var searchDirs []string
	if snap.Host != nil && strings.TrimSpace(snap.Host.ModelsDir) != "" {
		searchDirs = append(searchDirs, strings.TrimSpace(snap.Host.ModelsDir))
	}
	servedResolver, _ := c.backend.(interface{ ResolveServedModelIDForSettings(string) string })
	pinnedBackend, _ := c.backend.(localmodels.PinnedModelBackend)
	out := make([]LoadedModelInfo, 0, len(snap.Models))
	seen := make(map[string]struct{}, len(snap.Models))
	for _, row := range snap.Models {
		if row.State != "loaded" {
			continue
		}
		if !c.backend.HandlesModel(row) {
			continue
		}
		id := strings.TrimSpace(row.ID)
		_, isPinned := c.pinnedIDs[id]
		if !isPinned && pinnedBackend != nil && id != "" {
			isPinned = pinnedBackend.IsModelPinned(id)
		}
		memBytes := localmodels.EstimateModelMemoryBytes(row)
		if memBytes == 0 && len(searchDirs) > 0 {
			candidates := []string{id, strings.TrimSpace(row.Name)}
			if servedResolver != nil && id != "" {
				if served := strings.TrimSpace(servedResolver.ResolveServedModelIDForSettings(id)); served != "" {
					candidates = append(candidates, served)
				}
			}
			memBytes = localmodels.EstimateLocalModelDiskBytes(searchDirs, localmodels.DiskFootprintCandidateNames(candidates...)...)
		}
		out = append(out, LoadedModelInfo{
			ID:          id,
			Engine:      row.Engine,
			MemoryBytes: memBytes,
			Pinned:      isPinned,
			State:       row.State,
		})
		if id != "" {
			seen[id] = struct{}{}
		}
	}
	if embProv, ok := c.backend.(omlxEmbeddingModelsProvider); ok {
		auxServedPinned, _ := c.backend.(interface{ IsAuxiliaryServedModelPinned(string) bool })
		auxPinnedBackend, _ := c.backend.(localmodels.AuxiliaryPinnedModelBackend)
		for _, em := range embProv.EmbeddingModels() {
			state := strings.TrimSpace(em.State)
			if state != "" && state != "loaded" {
				continue
			}
			id := strings.TrimSpace(em.ID)
			if id == "" {
				id = strings.TrimSpace(em.ServedModel)
			}
			if id == "" {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			memBytes := localmodels.EstimateAuxiliaryModelFootprint(c.backend, em, searchDirs, true)
			_, isPinned := c.pinnedIDs[id]
			if !isPinned {
				served := strings.TrimSpace(em.ServedModel)
				switch {
				case auxServedPinned != nil && served != "":
					isPinned = auxServedPinned.IsAuxiliaryServedModelPinned(served)
				case auxPinnedBackend != nil:
					isPinned = (served != "" && auxPinnedBackend.IsAuxiliaryModelPinned(served)) || auxPinnedBackend.IsAuxiliaryModelPinned(id)
				case pinnedBackend != nil:
					isPinned = pinnedBackend.IsModelPinned(id) || (served != "" && pinnedBackend.IsModelPinned(served))
				}
			}
			out = append(out, LoadedModelInfo{
				ID:          id,
				Engine:      localmodels.EngineOMLX,
				MemoryBytes: memBytes,
				Pinned:      isPinned,
				State:       "loaded",
			})
		}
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
	snapshotFn  func() *wire.LocalModelsSnapshot
	unloadFn    func(ctx context.Context, modelID string) error
	pinnedIDs   map[string]struct{}
	pinnedFn    func(modelID string) bool
	auxiliaryFn func() []LoadedModelInfo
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

// WithPinnedCheck attaches a dynamic pinned-model predicate (such as
// Library.IsModelPinned) to SnapshotLLMController.
func (c *SnapshotLLMController) WithPinnedCheck(fn func(modelID string) bool) *SnapshotLLMController {
	if c != nil {
		c.pinnedFn = fn
	}
	return c
}

// WithAuxiliaryModels attaches an auxiliary/embedding loaded-model provider
// (such as Library.LoadedAuxiliaryModels) so auxiliary footprints are always
// accounted alongside primary chat rows.
func (c *SnapshotLLMController) WithAuxiliaryModels(fn func() []LoadedModelInfo) *SnapshotLLMController {
	if c != nil {
		c.auxiliaryFn = fn
	}
	return c
}

// LoadedModels returns all currently loaded primary and auxiliary models using
// unified conservative memory estimation.
func (c *SnapshotLLMController) LoadedModels(_ context.Context) ([]LoadedModelInfo, error) {
	if c == nil || c.snapshotFn == nil {
		return nil, nil
	}
	snap := c.snapshotFn()
	var searchDirs []string
	if snap != nil && snap.Host != nil && strings.TrimSpace(snap.Host.ModelsDir) != "" {
		searchDirs = append(searchDirs, strings.TrimSpace(snap.Host.ModelsDir))
	}
	seen := make(map[string]struct{})
	var out []LoadedModelInfo
	if snap != nil && snap.Available {
		out = make([]LoadedModelInfo, 0, len(snap.Models))
		for _, row := range snap.Models {
			if row.State != "loaded" {
				continue
			}
			id := strings.TrimSpace(row.ID)
			_, isPinned := c.pinnedIDs[id]
			if !isPinned && c.pinnedFn != nil && id != "" {
				isPinned = c.pinnedFn(id)
			}
			memBytes := localmodels.EstimateModelMemoryBytes(row)
			if memBytes == 0 && len(searchDirs) > 0 {
				memBytes = localmodels.EstimateLocalModelDiskBytes(searchDirs, localmodels.DiskFootprintCandidateNames(id, row.Name)...)
			}
			out = append(out, LoadedModelInfo{
				ID:          id,
				Engine:      row.Engine,
				MemoryBytes: memBytes,
				Pinned:      isPinned,
				State:       row.State,
			})
			if id != "" {
				seen[id] = struct{}{}
			}
		}
	}
	if c.auxiliaryFn != nil {
		for _, aux := range c.auxiliaryFn() {
			if aux.State != "" && aux.State != "loaded" {
				continue
			}
			id := strings.TrimSpace(aux.ID)
			if id != "" {
				if _, dup := seen[id]; dup {
					continue
				}
				seen[id] = struct{}{}
			}
			memBytes := aux.MemoryBytes
			if memBytes == 0 && len(searchDirs) > 0 && id != "" {
				memBytes = localmodels.EstimateLocalModelDiskBytes(searchDirs, localmodels.DiskFootprintCandidateNames(id)...)
			}
			if memBytes == 0 {
				memBytes = localmodels.DefaultAuxiliaryModelFallbackBytes
			}
			isPinned := aux.Pinned
			if !isPinned {
				_, isPinned = c.pinnedIDs[id]
			}
			out = append(out, LoadedModelInfo{
				ID:          id,
				Engine:      aux.Engine,
				MemoryBytes: memBytes,
				Pinned:      isPinned,
				State:       "loaded",
			})
		}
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
	Modality Modality
	ModelID  string
	// ResidentProviderName optionally identifies the single registered
	// ResidentProvider whose worker process shares memory with this lease (for
	// example AudioMLXResidentProviderName). Reservation merging applies only
	// to that provider so distinct engines (such as Sherpa-ONNX) are never
	// collapsed into a single max().
	ResidentProviderName string
	EstimatedPeakBytes   uint64
	RequireExclusive     bool
	DisallowSoftYield    bool

	disallowResidentOverlap bool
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

	usedReusableOverlap bool
	arbiter             *MemoryArbiter
	releaseOnce         sync.Once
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

// ArbiterStatus is a concurrency-safe diagnostic snapshot of MemoryArbiter state
// computed from a single consistent snapshot generation.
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
	// ActiveAudioOverlapBytes records the resident bytes of the single audio
	// provider whose worker process overlaps with an active ModalityAudio lease
	// (0 when the lease targets a cold engine while another audio engine such
	// as Sherpa-ONNX is resident). Omitted from JSON wire payloads.
	ActiveAudioOverlapBytes uint64   `json:"-"`
	TotalResidentBytes      uint64   `json:"total_resident_bytes,omitempty"`
	ONNXActiveModels        []string `json:"onnx_active_models,omitempty"`
	AudioActiveModels       []string `json:"audio_active_models,omitempty"`
	ResidentMemoryEstimated bool     `json:"resident_memory_estimated,omitempty"`
	YieldedToModality       string   `json:"yielded_to_modality,omitempty"`
	YieldedModels           []string `json:"yielded_models,omitempty"`
	ActiveLeases            int      `json:"active_leases"`
	ExclusiveActive         bool     `json:"exclusive_active"`
	ActiveLLMLoads          int      `json:"active_llm_loads,omitempty"`
	ReservedLLMLoadBytes    uint64   `json:"reserved_llm_load_bytes,omitempty"`
	QueuedWaiters           int      `json:"queued_waiters"`
}

// ComputeArbiterTotalResidentBytes computes TotalResidentBytes consistently
// from a single snapshot generation's breakdown fields without double-counting
// an active Audio lease against its own matching Audio worker while preserving
// distinct resident Audio engines (for example Sherpa-ONNX alongside MLX Audio).
func ComputeArbiterTotalResidentBytes(status ArbiterStatus, otherResidentBytes uint64) uint64 {
	effectiveAudioAndMedia := saturatingAddUint64(status.ActiveMultimodalBytes, status.AudioResidentBytes)
	if status.ActiveModality == string(ModalityAudio) && status.ActiveMultimodalBytes > 0 {
		overlap := min(status.ActiveAudioOverlapBytes, status.AudioResidentBytes)
		nonOverlappingAudio := status.AudioResidentBytes - overlap
		effectiveAudioAndMedia = saturatingAddUint64(nonOverlappingAudio, max(status.ActiveMultimodalBytes, overlap))
	}
	return saturatingAddUint64(
		status.PinnedBytes,
		status.LoadedLLMBytes,
		status.ReservedLLMLoadBytes,
		status.ONNXResidentBytes,
		otherResidentBytes,
		effectiveAudioAndMedia,
	)
}

type arbiterWaiter struct {
	ch chan struct{}
}

// ResidentProviderSnapshot captures a provider's live memory footprint together
// with the subset of bytes and models hosted on a currently reusable worker
// generation. Draining, stopping, or superseded workers contribute to Bytes and
// ActiveModels, but MUST NOT contribute to ReusableBytes or ReusableModels.
type ResidentProviderSnapshot struct {
	ModelID            string
	Bytes              uint64
	ReusableBytes      uint64
	Active             bool
	ActiveModels       []string
	ReusableGeneration string
	ReusableModels     []string
}

// ResidentProvider exposes non-LLM resident multimodal memory (for example MLX
// Audio, Sherpa-ONNX, or ONNX Runtime weights kept warm between requests) so
// MemoryArbiter accounts for it in budget checks and evicts it before granting
// an ExclusiveLease, SoftYield, or large LLM admission.
type ResidentProvider struct {
	Modality Modality
	// SnapshotDetail atomically captures full residency plus reusable worker
	// generation metadata under a single provider lock when supplied.
	SnapshotDetail func() ResidentProviderSnapshot
	// Snapshot atomically captures (modelID, bytes, activeModels) under a single
	// provider lock when supplied; falls back to MemoryBytes + ActiveModels.
	Snapshot     func() (modelID string, bytes uint64, activeModels []string)
	MemoryBytes  func() (modelID string, bytes uint64)
	ActiveModels func() []string
	// Reconcile optionally refreshes stale conservative residency (for example
	// retrying an inconclusive /health probe when a worker is idle) before
	// MemoryArbiter refuses admission or evicts a warm resident provider.
	// Implementations must never hold provider or arbiter locks during I/O,
	// must bound themselves to a short timeout, and must return true only when
	// resident accounting narrowed or cleared.
	Reconcile func(ctx context.Context) bool
	Evict     func(ctx context.Context) error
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
	pinned         bool
	acquiredAt     time.Time
}

type activeResidentAdmission struct {
	id               string
	providerName     string
	modality         Modality
	modelID          string
	generation       string
	incrementalBytes uint64
	acquiredAt       time.Time
}

// MemoryArbiter serializes on-demand multimodal bursts on unified memory hosts
// and enforces bidirectional Coexist, SoftYield, and ExclusiveLease policies
// across multimodal workloads, resident non-LLM providers, and local LLM loads.
//
// Lock invariant: a.mu is strictly a leaf lock. MemoryArbiter NEVER invokes any
// external callback (LLMController, ResidentProvider, or OnEvent) while holding
// a.mu, preventing deadlocks with Library.mu, ONNXAdapter.mu, or AudioProvider.mu.
type MemoryArbiter struct {
	safeBudgetBytes      uint64
	hostTotalMemoryBytes uint64
	hasCalibratedBudget  bool
	pinnedBaselineBytes  uint64
	llm                  LLMController
	unloadTimeout        time.Duration
	now                  func() time.Time

	leaseSeq atomic.Uint64

	mu                       sync.Mutex
	closed                   bool
	slotBusy                 bool
	activeSlotGen            uint64
	slotGenSeq               uint64
	waiters                  []*arbiterWaiter
	stateVersion             uint64
	admissionVersion         uint64
	leaseChangedCh           chan struct{}
	evictingResidents        bool
	admittingExclusive       bool
	admittingModality        Modality
	admittingModelID         string
	admittingProviderName    string
	admittingPeakBytes       uint64
	admittingDisallowOverlap bool
	activeLeaseID            string
	activeLeaseSlotGen       uint64
	activeModality           Modality
	activeModelID            string
	activeProviderName       string
	activeStrategy           Strategy
	activeMultimodalBytes    uint64
	exclusiveActive          bool
	yieldedToModality        string
	yieldedModels            []string
	lastLoadedLLMBytes       uint64
	lastPinnedBytes          uint64
	onEvent                  func(ArbiterEvent)
	residentGenSeq           uint64
	residents                []registeredResidentProvider
	llmAdmissions            map[string]*activeLLMAdmission
	residentAdmissions       map[string]*activeResidentAdmission
	modelUseLeases           map[string]int
	modelUnloading           map[string]int
	unloadTokenSeq           uint64
	activeUnloadTokens       map[uint64][]string
}

var _ localmodels.MemoryArbiterGuard = (*MemoryArbiter)(nil)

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
	a.admissionVersion++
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
	a.broadcastLeaseChangedLocked()
	a.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			for i := range a.residents {
				if a.residents[i].name == trimmed && a.residents[i].gen == gen {
					a.residents = append(a.residents[:i], a.residents[i+1:]...)
					a.stateVersion++
					a.admissionVersion++
					a.broadcastLeaseChangedLocked()
					break
				}
			}
			a.mu.Unlock()
		})
	}
}

// HasResidentProviderForModality reports whether at least one ResidentProvider
// is currently registered for modality.
func (a *MemoryArbiter) HasResidentProviderForModality(modality Modality) bool {
	if a == nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, rp := range a.residents {
		if rp.provider.Modality == modality {
			return true
		}
	}
	return false
}

// NotifyResidentChanged advances the arbiter snapshot generation and wakes
// waiters after a resident provider transitions state (for example when a
// stopping ONNX worker finishes exiting and releases unified memory).
func (a *MemoryArbiter) NotifyResidentChanged() {
	if a == nil {
		return
	}
	a.mu.Lock()
	a.stateVersion++
	a.admissionVersion++
	a.broadcastLeaseChangedLocked()
	a.mu.Unlock()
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
			metalBound := mulPercentFloor(metalWorkingSetBytes, 90)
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

// mulPercentFloor computes floor(bytes * pct / 100) without uint64 overflow
// for any bytes in [0, math.MaxUint64] and pct in [0, 100].
func mulPercentFloor(bytes, pct uint64) uint64 {
	if pct >= 100 {
		return bytes
	}
	return (bytes/100)*pct + ((bytes%100)*pct)/100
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
		residentAdmissions:   make(map[string]*activeResidentAdmission),
	}
}

// SafeBudgetBytes returns the configured unified-memory safety ceiling in bytes.
func (a *MemoryArbiter) SafeBudgetBytes() uint64 {
	if a == nil {
		return 0
	}
	return a.safeBudgetBytes
}

// HostTotalMemoryBytes returns the calibrated physical unified memory size in
// bytes, or 0 when the arbiter was constructed without host memory detection.
func (a *MemoryArbiter) HostTotalMemoryBytes() uint64 {
	if a == nil {
		return 0
	}
	return a.hostTotalMemoryBytes
}

// PinnedBaselineBytes returns the configured baseline unified memory reserved
// for pinned retrieval models.
func (a *MemoryArbiter) PinnedBaselineBytes() uint64 {
	if a == nil {
		return 0
	}
	return a.pinnedBaselineBytes
}

// Acquire evaluates Coexist, SoftYield, or ExclusiveLease for req and blocks in
// FIFO order when another multimodal workload currently holds the burst slot.
// Callers must invoke lease.Release() when finished. Panic-safe: any panic in
// an external callback cleanly releases the slot baton and admitting state.
func (a *MemoryArbiter) Acquire(ctx context.Context, req LeaseRequest) (*Lease, error) {
	if a == nil {
		return nil, ErrArbiterClosed
	}
	if err := validateLeaseRequest(req); err != nil {
		return nil, err
	}
	slotGen, err := a.acquireSlot(ctx)
	if err != nil {
		return nil, err
	}
	slotTransferred := false
	defer func() {
		if !slotTransferred {
			a.releaseSlotIfCurrent(slotGen)
		}
	}()

	lease, err := a.admitWithSlot(ctx, req, slotGen)
	if err != nil {
		return nil, err
	}
	slotTransferred = true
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

// AdmitModelLoad implements localmodels.MemoryArbiterGuard so Library can gate
// every model load path centrally with task-bound reservation ownership.
func (a *MemoryArbiter) AdmitModelLoad(ctx context.Context, req localmodels.MemoryAdmissionRequest) (localmodels.MemoryAdmissionGrant, error) {
	if a == nil {
		return nil, nil
	}
	adm, err := a.AdmitLLM(ctx, LLMAdmissionRequest{
		ModelID:               req.ModelID,
		EstimatedBytes:        req.EstimatedBytes,
		Pinned:                req.Pinned,
		DisallowResidentEvict: req.DisallowResidentEvict,
		UnloadModelIDs:        req.UnloadModelIDs,
	})
	if err != nil {
		return nil, err
	}
	return adm, nil
}

// AllowModelExecution implements localmodels.MemoryArbiterGuard to enforce
// active execution rights uniformly across AcquireUseChecked, already-loaded
// inference fast paths, and direct auxiliary/embedding inference.
func (a *MemoryArbiter) AllowModelExecution(modelID string, pinned bool) error {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return ErrArbiterClosed
	}
	if !pinned && (a.exclusiveActive || a.admittingExclusive) {
		activeModality := a.activeModality
		activeModelID := a.activeModelID
		if activeModality == "" {
			activeModality = a.admittingModality
			activeModelID = a.admittingModelID
		}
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
	return nil
}

// AllowSpeculativeWarmup implements localmodels.MemoryArbiterGuard so Layer-1
// and Layer-2 background prefix warm-ups skip cleanly whenever an ExclusiveLease,
// SoftYield, or active/pending multimodal lease is contending for unified RAM.
func (a *MemoryArbiter) AllowSpeculativeWarmup() bool {
	if a == nil {
		return true
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return false
	}
	if a.exclusiveActive || a.admittingExclusive || a.activeLeaseID != "" || a.admittingModality != "" {
		return false
	}
	return true
}

// Status returns a concurrency-safe snapshot of MemoryArbiter state, live
// resident LLMs, in-flight LLM reservations, and registered resident providers
// computed from a single consistent version-retried snapshot generation.
func (a *MemoryArbiter) Status() ArbiterStatus {
	if a == nil {
		return ArbiterStatus{}
	}
	snap, err := a.captureConsistentSnapshot(context.Background(), "", "", true, false)
	if err != nil {
		return ArbiterStatus{
			SafeBudgetBytes:      a.safeBudgetBytes,
			HostTotalMemoryBytes: a.hostTotalMemoryBytes,
		}
	}
	activeCount := 0
	activeModality := ""
	activeStrategy := Strategy("")
	if snap.activeLeaseID != "" {
		activeCount = 1
		activeModality = string(snap.activeModality)
		activeStrategy = snap.activeStrategy
	}
	status := ArbiterStatus{
		SafeBudgetBytes:         a.safeBudgetBytes,
		HostTotalMemoryBytes:    a.hostTotalMemoryBytes,
		PinnedBytes:             snap.pinnedMergedBytes,
		LoadedLLMBytes:          snap.loadedLLMBytes,
		ActiveMultimodalBytes:   snap.activeMultimodalBytes,
		ActiveModality:          activeModality,
		ActiveStrategy:          activeStrategy,
		ONNXResidentBytes:       snap.resSummary.onnxBytes,
		ONNXActiveModels:        snap.resSummary.onnxModels,
		AudioResidentBytes:      snap.resSummary.audioBytes,
		ActiveAudioOverlapBytes: snap.activeAudioOverlapBytes,
		AudioActiveModels:       snap.resSummary.audioModels,
		YieldedToModality:       snap.yieldedToModality,
		YieldedModels:           snap.yieldedModels,
		ActiveLeases:            activeCount,
		ExclusiveActive:         snap.exclusiveActive,
		ActiveLLMLoads:          len(snap.llmAdmissions),
		ReservedLLMLoadBytes:    snap.incrementalReservedLLMBytes,
		QueuedWaiters:           snap.queuedWaiters,
	}
	if snap.resSummary.totalBytes > 0 {
		status.ResidentMemoryEstimated = true
	}
	status.TotalResidentBytes = ComputeArbiterTotalResidentBytes(status, snap.resSummary.otherBytes)
	return status
}

// Snapshot returns a live concurrency-safe snapshot of MemoryArbiter state
// from one consistent snapshot generation.
func (a *MemoryArbiter) Snapshot() ArbiterStatus {
	return a.Status()
}

// CheckResidentAdmission reports whether a resident provider (such as
// ONNXAdapter) may start or reuse a worker right now. While an ExclusiveLease
// is active or being admitted for another modality, competing spawns or
// executions are blocked.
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

// AcquireModelUseLease atomically acquires an active-use lease across keys in
// the arbiter's authoritative lease registry while enforcing ExclusiveLease
// execution rights and blocking concurrent unloads of those keys until release.
func (a *MemoryArbiter) AcquireModelUseLease(keys []string, pinned bool) (func(), error) {
	if a == nil {
		return func() {}, nil
	}
	cleanKeys := normalizeLeaseKeys(keys)
	if len(cleanKeys) == 0 {
		return func() {}, ErrModelUseLeaseBusy
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return func() {}, ErrArbiterClosed
	}
	if !pinned && (a.exclusiveActive || a.admittingExclusive) {
		activeModality := a.activeModality
		activeModelID := a.activeModelID
		if activeModality == "" {
			activeModality = a.admittingModality
			activeModelID = a.admittingModelID
		}
		reserved := max(a.activeMultimodalBytes, a.admittingPeakBytes)
		a.mu.Unlock()
		return func() {}, &LLMAdmissionError{
			Err:                   ErrMemoryArbiterExclusiveLeaseActive,
			Code:                  CodeArbiterExclusiveLeaseActive,
			ActiveModality:        activeModality,
			ActiveStrategy:        StrategyExclusiveLease,
			ActiveModelID:         activeModelID,
			SafeBudgetBytes:       a.safeBudgetBytes,
			ActiveMultimodalBytes: reserved,
			Retryable:             true,
		}
	}
	for _, k := range cleanKeys {
		if a.modelUnloading[k] > 0 {
			a.mu.Unlock()
			return func() {}, ErrModelUseLeaseBusy
		}
	}
	if a.modelUseLeases == nil {
		a.modelUseLeases = make(map[string]int, len(cleanKeys))
	}
	for _, k := range cleanKeys {
		a.modelUseLeases[k]++
	}
	a.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			for _, k := range cleanKeys {
				if a.modelUseLeases[k] > 1 {
					a.modelUseLeases[k]--
				} else {
					delete(a.modelUseLeases, k)
				}
			}
			a.stateVersion++
			a.broadcastLeaseChangedLocked()
			a.mu.Unlock()
		})
	}, nil
}

// BeginModelUnload reserves an exclusive unload barrier for keys in the
// arbiter's authoritative lease registry, failing with ErrModelUseLeaseBusy if
// any key currently has an active use lease or an unload already in progress.
func (a *MemoryArbiter) BeginModelUnload(keys []string) (func(), error) {
	return a.BeginModelUnloadForContext(context.Background(), keys, false)
}

// BeginModelUnloadForContext reserves an unload barrier for keys in the
// arbiter's authoritative lease registry. When force is false, any active use
// lease rejects the barrier. Any already in-flight unload rejects the barrier
// unless ctx carries the arbiter-owned unload token that holds that barrier.
func (a *MemoryArbiter) BeginModelUnloadForContext(ctx context.Context, keys []string, force bool) (func(), error) {
	if a == nil {
		return func() {}, nil
	}
	cleanKeys := normalizeLeaseKeys(keys)
	if len(cleanKeys) == 0 {
		return func() {}, nil
	}
	token := localmodels.MemoryArbiterUnloadToken(ctx)
	a.mu.Lock()
	var ownedKeys []string
	if token != 0 && a.activeUnloadTokens != nil {
		ownedKeys = a.activeUnloadTokens[token]
	}
	for _, k := range cleanKeys {
		if !force && a.modelUseLeases[k] > 0 {
			a.mu.Unlock()
			return func() {}, ErrModelUseLeaseBusy
		}
		if a.modelUnloading[k] > 0 && !slices.Contains(ownedKeys, k) {
			a.mu.Unlock()
			return func() {}, ErrModelUseLeaseBusy
		}
	}
	if a.modelUnloading == nil {
		a.modelUnloading = make(map[string]int, len(cleanKeys))
	}
	for _, k := range cleanKeys {
		a.modelUnloading[k]++
	}
	a.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			for _, k := range cleanKeys {
				if a.modelUnloading[k] > 1 {
					a.modelUnloading[k]--
				} else {
					delete(a.modelUnloading, k)
				}
			}
			a.stateVersion++
			a.broadcastLeaseChangedLocked()
			a.mu.Unlock()
		})
	}, nil
}

// BeginCorrectiveModelUnload unconditionally increments the reference-counted
// unload barrier for keys without rejecting concurrent unloads, blocking new
// active use leases until the returned release callback runs.
func (a *MemoryArbiter) BeginCorrectiveModelUnload(keys []string) func() {
	if a == nil {
		return func() {}
	}
	cleanKeys := normalizeLeaseKeys(keys)
	if len(cleanKeys) == 0 {
		return func() {}
	}
	a.mu.Lock()
	if a.modelUnloading == nil {
		a.modelUnloading = make(map[string]int, len(cleanKeys))
	}
	for _, k := range cleanKeys {
		a.modelUnloading[k]++
	}
	a.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			a.mu.Lock()
			for _, k := range cleanKeys {
				if a.modelUnloading[k] > 1 {
					a.modelUnloading[k]--
				} else {
					delete(a.modelUnloading, k)
				}
			}
			a.stateVersion++
			a.broadcastLeaseChangedLocked()
			a.mu.Unlock()
		})
	}
}

func (a *MemoryArbiter) beginArbiterModelUnload(keys []string) (uint64, func(), error) {
	if a == nil {
		return 0, func() {}, nil
	}
	cleanKeys := normalizeLeaseKeys(keys)
	if len(cleanKeys) == 0 {
		return 0, func() {}, nil
	}
	a.mu.Lock()
	for _, k := range cleanKeys {
		if a.modelUseLeases[k] > 0 || a.modelUnloading[k] > 0 {
			a.mu.Unlock()
			return 0, func() {}, ErrModelUseLeaseBusy
		}
	}
	if a.modelUnloading == nil {
		a.modelUnloading = make(map[string]int, len(cleanKeys))
	}
	for _, k := range cleanKeys {
		a.modelUnloading[k]++
	}
	a.unloadTokenSeq++
	token := a.unloadTokenSeq
	if a.activeUnloadTokens == nil {
		a.activeUnloadTokens = make(map[uint64][]string)
	}
	a.activeUnloadTokens[token] = cleanKeys
	a.mu.Unlock()

	var once sync.Once
	return token, func() {
		once.Do(func() {
			a.mu.Lock()
			delete(a.activeUnloadTokens, token)
			for _, k := range cleanKeys {
				if a.modelUnloading[k] > 1 {
					a.modelUnloading[k]--
				} else {
					delete(a.modelUnloading, k)
				}
			}
			a.stateVersion++
			a.broadcastLeaseChangedLocked()
			a.mu.Unlock()
		})
	}, nil
}

// HasActiveModelUnload reports whether any key in keys currently holds an
// active unload barrier in this arbiter's authoritative registry.
func (a *MemoryArbiter) HasActiveModelUnload(keys ...string) bool {
	if a == nil || len(keys) == 0 {
		return false
	}
	cleanKeys := normalizeLeaseKeys(keys)
	if len(cleanKeys) == 0 {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, k := range cleanKeys {
		if a.modelUnloading[k] > 0 {
			return true
		}
	}
	return false
}

// HasActiveModelUseLease reports whether any key in keys currently holds an
// active model use lease in this arbiter's authoritative registry.
func (a *MemoryArbiter) HasActiveModelUseLease(keys ...string) bool {
	if a == nil || len(keys) == 0 {
		return false
	}
	cleanKeys := normalizeLeaseKeys(keys)
	if len(cleanKeys) == 0 {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, k := range cleanKeys {
		if a.modelUseLeases[k] > 0 {
			return true
		}
	}
	return false
}

func normalizeLeaseKeys(keys []string) []string {
	out := make([]string, 0, len(keys)*2)
	addKey := func(k string) {
		k = strings.TrimSpace(k)
		if k == "" || slices.Contains(out, k) {
			return
		}
		out = append(out, k)
	}
	for _, raw := range keys {
		trimmed := strings.TrimSpace(raw)
		addKey(trimmed)
		if localmodels.IsRoleQualifiedLeaseKey(trimmed) {
			continue
		}
		if norm := localmodels.NormalizeOMLXModelID(trimmed); norm != "" {
			addKey(norm)
		}
	}
	return out
}

// AdmitResident atomically reserves incremental resident memory for a non-LLM
// provider (such as ONNXAdapter) BEFORE first-request execution or cold start,
// rejecting when an ExclusiveLease is active/admitting or when adding the
// incremental footprint would exceed SafeBudgetBytes.
func (a *MemoryArbiter) AdmitResident(ctx context.Context, req ResidentAdmissionRequest) (*ResidentAdmission, error) {
	if a == nil {
		return &ResidentAdmission{}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	providerName := strings.TrimSpace(req.ProviderName)
	trimmedModel := strings.TrimSpace(req.ModelID)
	trimmedGen := strings.TrimSpace(req.Generation)
	reconciledOnce := false

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		snap, err := a.captureConsistentSnapshot(ctx, "", "", false, false)
		if err != nil {
			return nil, err
		}
		if snap.exclusive && req.Modality != snap.effectiveModality() {
			if req.WaitForRelease {
				ch := a.waitChForVersion(snap.version)
				if ch == nil {
					continue
				}
				select {
				case <-ch:
					continue
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return nil, &LLMAdmissionError{
				Err:                   ErrMemoryArbiterExclusiveLeaseActive,
				Code:                  CodeArbiterExclusiveLeaseActive,
				ActiveModality:        snap.effectiveModality(),
				ActiveStrategy:        StrategyExclusiveLease,
				ActiveModelID:         snap.effectiveModelID(),
				SafeBudgetBytes:       a.safeBudgetBytes,
				ActiveMultimodalBytes: snap.reservedMedia,
				RequestedBytes:        req.IncrementalBytes,
				Retryable:             true,
			}
		}

		// Deduplicate resident bytes ONLY when a live reusable worker (or
		// matching pending admission) of the exact same generation can serve
		// the incoming request. Draining/superseded workers never dedupe.
		delta := req.IncrementalBytes
		if trimmedModel != "" && snap.resSummary.hasReusableModel(providerName, req.Modality, trimmedGen, trimmedModel) {
			delta = 0
		}
		mediaActive := snap.mediaActive()
		enforceCeiling := mediaActive || a.hasCalibratedBudget
		projected := saturatingAddUint64(snap.currentResident, delta)
		if delta > 0 && projected > a.safeBudgetBytes && enforceCeiling {
			if !reconciledOnce && len(snap.resSummary.reconcilable) > 0 {
				reconciledOnce = true
				reconciled := a.reconcileResidentSnapshots(ctx, snap.resSummary.reconcilable)
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				if reconciled {
					continue
				}
			}
			if req.WaitForRelease && mediaActive && saturatingAddUint64(snap.currentNonMedia, delta) <= a.safeBudgetBytes {
				ch := a.waitChForVersion(snap.version)
				if ch == nil {
					continue
				}
				select {
				case <-ch:
					continue
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			avail := uint64(0)
			if a.safeBudgetBytes > snap.currentResident {
				avail = a.safeBudgetBytes - snap.currentResident
			}
			return nil, &LLMAdmissionError{
				Err:                   ErrMemoryArbiterInsufficientHeadroom,
				Code:                  CodeArbiterInsufficientHeadroom,
				ActiveModality:        snap.effectiveModality(),
				ActiveStrategy:        snap.activeStrategy,
				ActiveModelID:         snap.effectiveModelID(),
				SafeBudgetBytes:       a.safeBudgetBytes,
				CurrentResidentBytes:  snap.currentResident,
				ActiveMultimodalBytes: snap.reservedMedia,
				RequestedBytes:        delta,
				AvailableHeadroom:     avail,
				Retryable:             true,
			}
		}

		now := a.now().UTC()
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return nil, ErrArbiterClosed
		}
		if a.stateVersion != snap.version || a.evictingResidents {
			ch := a.ensureLeaseChangedChLocked()
			evicting := a.evictingResidents
			a.mu.Unlock()
			if evicting {
				select {
				case <-ch:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			continue
		}
		admID := "res_adm_" + strconv.FormatUint(a.leaseSeq.Add(1), 10)
		if a.residentAdmissions == nil {
			a.residentAdmissions = make(map[string]*activeResidentAdmission)
		}
		a.residentAdmissions[admID] = &activeResidentAdmission{
			id:               admID,
			providerName:     providerName,
			modality:         req.Modality,
			modelID:          trimmedModel,
			generation:       trimmedGen,
			incrementalBytes: req.IncrementalBytes,
			acquiredAt:       now,
		}
		a.stateVersion++
		a.admissionVersion++
		a.broadcastLeaseChangedLocked()
		a.mu.Unlock()

		return &ResidentAdmission{
			ID:               admID,
			ProviderName:     providerName,
			Modality:         req.Modality,
			ModelID:          trimmedModel,
			IncrementalBytes: req.IncrementalBytes,
			AcquiredAt:       now,
			arbiter:          a,
		}, nil
	}
}

// AvailableLLMHeadroom returns the estimated unified-memory headroom currently
// available for loading an additional unpinned local LLM, derived from one
// consistent version-retried snapshot generation.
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
	snap, err := a.captureConsistentSnapshot(ctx, "", "", false, false)
	if err != nil {
		return 0, false, err
	}
	if snap.exclusive {
		return 0, true, nil
	}
	if a.safeBudgetBytes <= snap.currentResident {
		return 0, false, nil
	}
	return a.safeBudgetBytes - snap.currentResident, false, nil
}

// AdmitLLM enforces bidirectional unified-memory arbitration for an incoming
// local LLM load. It uses version-retried consistent snapshot reads merging
// resident LLMs and active reservations by exact case-sensitive model ID,
// rejects unknown model sizes fail-closed under constrained budgets, claims
// eviction authority atomically before evicting idle non-LLM resident
// providers, and returns a task-bound LLMAdmission reservation.
func (a *MemoryArbiter) AdmitLLM(ctx context.Context, req LLMAdmissionRequest) (*LLMAdmission, error) {
	if a == nil {
		return &LLMAdmission{}, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}

	trimmedModel := strings.TrimSpace(req.ModelID)
	unloadSet := make(map[string]struct{}, len(req.UnloadModelIDs))
	for _, rawID := range req.UnloadModelIDs {
		if id := strings.TrimSpace(rawID); id != "" && id != trimmedModel {
			unloadSet[id] = struct{}{}
		}
	}

	var evictedResidents []string
	evictedOnce := false
	reconciledOnce := false

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		snap, err := a.captureConsistentSnapshot(ctx, "", "", false, false)
		if err != nil {
			return nil, err
		}

		if snap.exclusive && !req.Pinned {
			if req.WaitForRelease {
				ch := a.waitChForVersion(snap.version)
				if ch == nil {
					continue
				}
				select {
				case <-ch:
					continue
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			return nil, &LLMAdmissionError{
				Err:                   ErrMemoryArbiterExclusiveLeaseActive,
				Code:                  CodeArbiterExclusiveLeaseActive,
				ActiveModality:        snap.effectiveModality(),
				ActiveStrategy:        StrategyExclusiveLease,
				ActiveModelID:         snap.effectiveModelID(),
				SafeBudgetBytes:       a.safeBudgetBytes,
				ActiveMultimodalBytes: snap.reservedMedia,
				RequestedBytes:        req.EstimatedBytes,
				Retryable:             true,
			}
		}

		// Compute the model's existing merged footprint using exact case-sensitive
		// canonical model ID keys so distinct IDs (such as "Beta" vs "beta")
		// never collide, and resident + reservation entries for the same ID
		// merge via max(resident, reserved) without double-counting.
		var existingForModel uint64
		if trimmedModel != "" {
			if req.Pinned {
				existingForModel = snap.pinnedMergedByID[trimmedModel]
			} else {
				existingForModel = snap.unpinnedMergedByID[trimmedModel]
			}
		}
		effectiveBytes := max(req.EstimatedBytes, existingForModel)

		// Account for unpinned resident models explicitly being unloaded first by
		// this load action (for example ActionLoad with UnloadFirst). Credit only
		// currently resident bytes, never speculative in-flight reservations.
		var unloadedCredit uint64
		for uid := range unloadSet {
			if bytes, ok := snap.unpinnedResidentByID[uid]; ok {
				unloadedCredit = saturatingAddUint64(unloadedCredit, bytes)
			}
		}
		effectiveResident := snap.currentResident
		if unloadedCredit >= effectiveResident {
			effectiveResident = 0
		} else {
			effectiveResident -= unloadedCredit
		}
		effectiveNonMedia := snap.currentNonMedia
		if unloadedCredit >= effectiveNonMedia {
			effectiveNonMedia = 0
		} else {
			effectiveNonMedia -= unloadedCredit
		}

		var additionalNeeded uint64
		if effectiveBytes > existingForModel {
			additionalNeeded = effectiveBytes - existingForModel
		}
		projected := saturatingAddUint64(effectiveResident, additionalNeeded)

		mediaActive := snap.mediaActive()
		otherLLMBytes := snap.mergedLLMBytes
		if !req.Pinned && existingForModel <= otherLLMBytes {
			otherLLMBytes -= existingForModel
		}
		if unloadedCredit >= otherLLMBytes {
			otherLLMBytes = 0
		} else {
			otherLLMBytes -= unloadedCredit
		}
		var otherPinnedBytes uint64
		for id, b := range snap.pinnedMergedByID {
			if req.Pinned && id == trimmedModel {
				continue
			}
			otherPinnedBytes = saturatingAddUint64(otherPinnedBytes, b)
		}

		// Detect competing active LLM or resident entries by presence even when
		// their estimated byte count is 0, so uncalibrated hosts never admit a
		// second distinct unknown-size model load.
		hasOtherActiveLLM := snap.unnamedUnpinnedCount > 0 || snap.unnamedPinnedCount > 0
		if !hasOtherActiveLLM {
			for id := range snap.pinnedMergedByID {
				if req.Pinned && trimmedModel != "" && id == trimmedModel {
					continue
				}
				hasOtherActiveLLM = true
				break
			}
		}
		if !hasOtherActiveLLM {
			for id := range snap.unpinnedMergedByID {
				if !req.Pinned && trimmedModel != "" && id == trimmedModel {
					continue
				}
				if _, unloading := unloadSet[id]; unloading && !snap.unpinnedAdmissionIDs[id] {
					continue
				}
				hasOtherActiveLLM = true
				break
			}
		}
		hasOtherActiveResident := snap.resSummary.activeResidentCount > 0 ||
			snap.resSummary.totalBytes > 0 ||
			len(snap.resSummary.onnxModels) > 0 ||
			len(snap.resSummary.audioModels) > 0 ||
			len(snap.residentAdmissions) > 0

		// Fail closed on unknown model size (effectiveBytes == 0) under any
		// constrained budget -- including Coexist, pending/admitting image or
		// video gen, committed SoftYield, active non-LLM residents, competing
		// loaded/loading LLMs, or calibrated host budgets -- even when Pinned.
		// Pinned status may influence eviction priority, never allowing an
		// unknown-size 0-byte model to bypass unified-memory budget checks.
		budgetConstrained := mediaActive ||
			hasOtherActiveResident ||
			otherLLMBytes > 0 ||
			otherPinnedBytes > 0 ||
			hasOtherActiveLLM ||
			effectiveResident >= a.safeBudgetBytes ||
			a.hasCalibratedBudget
		if effectiveBytes == 0 && budgetConstrained {
			canWaitOnMediaOnly := req.WaitForRelease && mediaActive && !a.hasCalibratedBudget &&
				!hasOtherActiveResident && otherLLMBytes == 0 && otherPinnedBytes == 0 && !hasOtherActiveLLM && effectiveNonMedia < a.safeBudgetBytes
			if canWaitOnMediaOnly {
				ch := a.waitChForVersion(snap.version)
				if ch == nil {
					continue
				}
				select {
				case <-ch:
					continue
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			avail := uint64(0)
			if a.safeBudgetBytes > effectiveResident {
				avail = a.safeBudgetBytes - effectiveResident
			}
			return nil, &LLMAdmissionError{
				Err:                   ErrMemoryArbiterInsufficientHeadroom,
				Code:                  CodeArbiterInsufficientHeadroom,
				ActiveModality:        snap.effectiveModality(),
				ActiveStrategy:        snap.activeStrategy,
				ActiveModelID:         snap.effectiveModelID(),
				SafeBudgetBytes:       a.safeBudgetBytes,
				CurrentResidentBytes:  effectiveResident,
				ActiveMultimodalBytes: snap.reservedMedia,
				RequestedBytes:        req.EstimatedBytes,
				AvailableHeadroom:     avail,
				Retryable:             true,
			}
		}

		hasResidentProviders := snap.resSummary.totalBytes > 0
		enforceCeiling := mediaActive || a.hasCalibratedBudget
		if projected > a.safeBudgetBytes && (enforceCeiling || hasResidentProviders) {
			if !reconciledOnce && len(snap.resSummary.reconcilable) > 0 {
				reconciledOnce = true
				reconciled := a.reconcileResidentSnapshots(ctx, snap.resSummary.reconcilable)
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				if reconciled {
					continue
				}
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if !req.DisallowResidentEvict && !evictedOnce && len(snap.resSummary.evictable) > 0 {
				var projectedAfterEvict uint64
				if projected > snap.resSummary.evictableBytes {
					projectedAfterEvict = projected - snap.resSummary.evictableBytes
				}
				if projectedAfterEvict <= a.safeBudgetBytes || !enforceCeiling {
					if err := ctx.Err(); err != nil {
						return nil, err
					}
					claimed, retryNow, waitCh, claimErr := a.claimEvictionAuthority(snap.version, req.Pinned)
					if claimErr != nil {
						return nil, claimErr
					}
					if retryNow {
						if waitCh != nil {
							select {
							case <-waitCh:
							case <-ctx.Done():
								return nil, ctx.Err()
							}
						}
						continue
					}
					if claimed {
						evictedOnce = true
						evicted, evErr := a.runAuthorizedResidentEviction(ctx, snap.resSummary.evictable)
						evictedResidents = append(evictedResidents, evicted...)
						if evErr != nil && ctx.Err() != nil {
							return nil, ctx.Err()
						}
						// Always re-evaluate against a fresh consistent snapshot
						// after eviction so real remaining resident bytes govern admission.
						continue
					}
				}
			}

			if projected > a.safeBudgetBytes && enforceCeiling {
				if req.WaitForRelease && mediaActive && saturatingAddUint64(effectiveNonMedia, additionalNeeded) <= a.safeBudgetBytes {
					ch := a.waitChForVersion(snap.version)
					if ch == nil {
						continue
					}
					select {
					case <-ch:
						continue
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				avail := uint64(0)
				if a.safeBudgetBytes > effectiveResident {
					avail = a.safeBudgetBytes - effectiveResident
				}
				return nil, &LLMAdmissionError{
					Err:                   ErrMemoryArbiterInsufficientHeadroom,
					Code:                  CodeArbiterInsufficientHeadroom,
					ActiveModality:        snap.effectiveModality(),
					ActiveStrategy:        snap.activeStrategy,
					ActiveModelID:         snap.effectiveModelID(),
					SafeBudgetBytes:       a.safeBudgetBytes,
					CurrentResidentBytes:  effectiveResident,
					ActiveMultimodalBytes: snap.reservedMedia,
					RequestedBytes:        additionalNeeded,
					AvailableHeadroom:     avail,
					Retryable:             true,
				}
			}
		}

		// Optimistic atomic commit: confirm no lease, admission, eviction, or
		// resident registration changed since snap.version.
		now := a.now().UTC()
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return nil, ErrArbiterClosed
		}
		if a.stateVersion != snap.version || a.evictingResidents {
			ch := a.ensureLeaseChangedChLocked()
			evicting := a.evictingResidents
			a.mu.Unlock()
			if evicting {
				select {
				case <-ch:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			continue
		}
		a.lastLoadedLLMBytes = snap.loadedLLMBytes
		a.lastPinnedBytes = snap.pinnedResidentBytes

		admID := "llm_adm_" + strconv.FormatUint(a.leaseSeq.Add(1), 10)
		if a.llmAdmissions == nil {
			a.llmAdmissions = make(map[string]*activeLLMAdmission)
		}
		a.llmAdmissions[admID] = &activeLLMAdmission{
			id:             admID,
			modelID:        trimmedModel,
			estimatedBytes: effectiveBytes,
			pinned:         req.Pinned,
			acquiredAt:     now,
		}
		a.stateVersion++
		a.admissionVersion++
		a.broadcastLeaseChangedLocked()
		a.mu.Unlock()

		return &LLMAdmission{
			ID:               admID,
			ModelID:          trimmedModel,
			EstimatedBytes:   effectiveBytes,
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
	a.admissionVersion++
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

func (a *MemoryArbiter) acquireSlot(ctx context.Context) (uint64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return 0, ErrArbiterClosed
	}
	if !a.slotBusy {
		a.slotBusy = true
		a.slotGenSeq++
		a.activeSlotGen = a.slotGenSeq
		gen := a.activeSlotGen
		a.mu.Unlock()
		return gen, nil
	}
	waiter := &arbiterWaiter{ch: make(chan struct{})}
	a.waiters = append(a.waiters, waiter)
	a.mu.Unlock()

	select {
	case <-waiter.ch:
		a.mu.Lock()
		closed := a.closed
		gen := a.activeSlotGen
		a.mu.Unlock()
		if closed {
			return 0, ErrArbiterClosed
		}
		if err := ctx.Err(); err != nil {
			// Context cancelled right as the slot baton arrived; hand off cleanly.
			a.releaseSlotIfCurrent(gen)
			return 0, err
		}
		return gen, nil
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
			gen := a.activeSlotGen
			a.mu.Unlock()
			if !closed {
				a.releaseSlotIfCurrent(gen)
			}
		}
		return 0, ctx.Err()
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
	gen         uint64
	modelID     string
	memoryBytes uint64
	provider    ResidentProvider
}

type reusableModelKey struct {
	providerName string
	modality     Modality
	generation   string
	modelID      string
}

type audioProviderResidency struct {
	name          string
	bytes         uint64
	reusableBytes uint64
	activeModels  []string
	modelID       string
}

type residentInspectionSummary struct {
	evictable           []residentSnapshot
	reconcilable        []residentSnapshot
	evictableBytes      uint64
	nonEvictableBytes   uint64
	totalBytes          uint64
	activeResidentCount int
	onnxBytes           uint64
	audioBytes          uint64
	audioByProvider     []audioProviderResidency
	otherBytes          uint64
	onnxModels          []string
	audioModels         []string
	reusableByKey       map[reusableModelKey]struct{}
}

func (s *residentInspectionSummary) hasReusableModel(providerName string, modality Modality, generation, modelID string) bool {
	if s == nil || providerName == "" || modelID == "" || s.reusableByKey == nil {
		return false
	}
	_, ok := s.reusableByKey[reusableModelKey{
		providerName: providerName,
		modality:     modality,
		generation:   generation,
		modelID:      modelID,
	}]
	return ok
}

func (s *residentInspectionSummary) recordReusableModel(providerName string, modality Modality, generation, modelID string) {
	if providerName == "" || modelID == "" {
		return
	}
	if s.reusableByKey == nil {
		s.reusableByKey = make(map[reusableModelKey]struct{})
	}
	s.reusableByKey[reusableModelKey{
		providerName: providerName,
		modality:     modality,
		generation:   generation,
		modelID:      modelID,
	}] = struct{}{}
}

func (s *residentInspectionSummary) audioOverlapBytes(explicitProvider string) uint64 {
	if s == nil || len(s.audioByProvider) == 0 {
		return 0
	}
	targetProvider := strings.TrimSpace(explicitProvider)
	if targetProvider == "" {
		return 0
	}
	var overlap uint64
	for _, entry := range s.audioByProvider {
		if entry.name != "" && entry.name == targetProvider {
			overlap = saturatingAddUint64(overlap, entry.reusableBytes)
		}
	}
	return overlap
}

func inspectRegisteredResidents(
	registered []registeredResidentProvider,
	skipEvictModality Modality,
	skipEvictProvider string,
	protectedProviders map[string]struct{},
	protectedModalities map[Modality]struct{},
	resAdmissions []*activeResidentAdmission,
) residentInspectionSummary {
	var out residentInspectionSummary
	var onnxModelLists [][]string
	var audioModelLists [][]string
	audioIndexByProvider := make(map[string]int)
	recordAudioProvider := func(name, modelID string, bytes, reusableBytes uint64, models []string) {
		if bytes == 0 {
			return
		}
		reusable := min(reusableBytes, bytes)
		if idx, exists := audioIndexByProvider[name]; exists {
			out.audioByProvider[idx].bytes = saturatingAddUint64(out.audioByProvider[idx].bytes, bytes)
			out.audioByProvider[idx].reusableBytes = saturatingAddUint64(out.audioByProvider[idx].reusableBytes, reusable)
			if len(models) > 0 {
				out.audioByProvider[idx].activeModels = mergeSortedUniqueStrings(out.audioByProvider[idx].activeModels, models)
			}
			return
		}
		audioIndexByProvider[name] = len(out.audioByProvider)
		out.audioByProvider = append(out.audioByProvider, audioProviderResidency{
			name:          name,
			bytes:         bytes,
			reusableBytes: reusable,
			activeModels:  slices.Clone(models),
			modelID:       modelID,
		})
	}

	for _, rp := range registered {
		var (
			resModel         string
			resBytes         uint64
			reusableBytes    uint64
			detailActive     bool
			models           []string
			reusableGen      string
			reusableModels   []string
			hasDetailedReuse bool
		)
		if rp.provider.SnapshotDetail != nil {
			detail := rp.provider.SnapshotDetail()
			resModel = detail.ModelID
			resBytes = detail.Bytes
			reusableBytes = min(detail.ReusableBytes, resBytes)
			detailActive = detail.Active
			models = detail.ActiveModels
			reusableGen = strings.TrimSpace(detail.ReusableGeneration)
			reusableModels = detail.ReusableModels
			hasDetailedReuse = true
		} else if rp.provider.Snapshot != nil {
			resModel, resBytes, models = rp.provider.Snapshot()
			reusableBytes = resBytes
		} else {
			if rp.provider.MemoryBytes == nil && rp.provider.ActiveModels == nil {
				continue
			}
			if rp.provider.MemoryBytes != nil {
				resModel, resBytes = rp.provider.MemoryBytes()
			}
			reusableBytes = resBytes
			if rp.provider.ActiveModels != nil {
				models = rp.provider.ActiveModels()
			}
		}
		trimmedModel := strings.TrimSpace(resModel)
		hasActiveModels := false
		for _, m := range models {
			if strings.TrimSpace(m) != "" {
				hasActiveModels = true
				break
			}
		}
		isActiveResident := resBytes > 0 || trimmedModel != "" || hasActiveModels || detailActive
		if !isActiveResident {
			continue
		}
		out.activeResidentCount++
		if len(models) == 0 && trimmedModel != "" {
			models = []string{trimmedModel}
		}
		if resBytes == 0 {
			switch rp.provider.Modality {
			case ModalityONNX:
				if len(models) > 0 {
					onnxModelLists = append(onnxModelLists, models)
				}
			case ModalityAudio:
				if len(models) > 0 {
					audioModelLists = append(audioModelLists, models)
				}
			}
			continue
		}
		out.totalBytes = saturatingAddUint64(out.totalBytes, resBytes)
		if hasDetailedReuse {
			for _, m := range reusableModels {
				if tm := strings.TrimSpace(m); tm != "" {
					out.recordReusableModel(rp.name, rp.provider.Modality, reusableGen, tm)
				}
			}
		} else {
			for _, m := range models {
				if tm := strings.TrimSpace(m); tm != "" {
					out.recordReusableModel(rp.name, rp.provider.Modality, "", tm)
				}
			}
		}
		switch rp.provider.Modality {
		case ModalityONNX:
			out.onnxBytes = saturatingAddUint64(out.onnxBytes, resBytes)
			if len(models) > 0 {
				onnxModelLists = append(onnxModelLists, models)
			}
		case ModalityAudio:
			out.audioBytes = saturatingAddUint64(out.audioBytes, resBytes)
			recordAudioProvider(rp.name, trimmedModel, resBytes, reusableBytes, models)
			if len(models) > 0 {
				audioModelLists = append(audioModelLists, models)
			}
		default:
			out.otherBytes = saturatingAddUint64(out.otherBytes, resBytes)
		}
		if rp.provider.Reconcile != nil {
			out.reconcilable = append(out.reconcilable, residentSnapshot{
				name:        rp.name,
				gen:         rp.gen,
				modelID:     trimmedModel,
				memoryBytes: resBytes,
				provider:    rp.provider,
			})
		}
		_, providerProtected := protectedProviders[rp.name]
		_, modalityProtected := protectedModalities[rp.provider.Modality]
		skipEvict := rp.provider.Evict == nil ||
			providerProtected ||
			modalityProtected ||
			(skipEvictProvider != "" && rp.name == skipEvictProvider) ||
			(skipEvictProvider == "" && skipEvictModality != "" && rp.provider.Modality == skipEvictModality)
		if skipEvict {
			out.nonEvictableBytes = saturatingAddUint64(out.nonEvictableBytes, resBytes)
			continue
		}
		out.evictable = append(out.evictable, residentSnapshot{
			name:        rp.name,
			gen:         rp.gen,
			modelID:     trimmedModel,
			memoryBytes: resBytes,
			provider:    rp.provider,
		})
		out.evictableBytes = saturatingAddUint64(out.evictableBytes, resBytes)
	}

	// Merge pre-execution resident admissions deduplicated strictly by exact
	// non-empty (providerName, modality, generation, modelID) so a second
	// overlapping worker generation or anonymous admission is never collapsed
	// into a draining or unrelated worker.
	pendingByKey := make(map[reusableModelKey]uint64, len(resAdmissions))
	var anonPending []*activeResidentAdmission
	for _, adm := range resAdmissions {
		if adm == nil {
			continue
		}
		out.activeResidentCount++
		if adm.incrementalBytes == 0 {
			continue
		}
		mid := strings.TrimSpace(adm.modelID)
		pName := strings.TrimSpace(adm.providerName)
		gen := strings.TrimSpace(adm.generation)
		if pName == "" {
			anonPending = append(anonPending, adm)
			continue
		}
		if mid != "" && out.hasReusableModel(pName, adm.modality, gen, mid) {
			// A live reusable worker of this exact generation already reports mid.
			continue
		}
		k := reusableModelKey{
			providerName: pName,
			modality:     adm.modality,
			generation:   gen,
			modelID:      mid,
		}
		if adm.incrementalBytes > pendingByKey[k] {
			pendingByKey[k] = adm.incrementalBytes
		}
	}
	addPendingEntry := func(pName string, modality Modality, gen, mid string, bytes uint64) {
		out.totalBytes = saturatingAddUint64(out.totalBytes, bytes)
		out.nonEvictableBytes = saturatingAddUint64(out.nonEvictableBytes, bytes)
		if pName != "" && mid != "" {
			out.recordReusableModel(pName, modality, gen, mid)
		}
		switch modality {
		case ModalityONNX:
			out.onnxBytes = saturatingAddUint64(out.onnxBytes, bytes)
			if mid != "" {
				onnxModelLists = append(onnxModelLists, []string{mid})
			}
		case ModalityAudio:
			out.audioBytes = saturatingAddUint64(out.audioBytes, bytes)
			var ms []string
			if mid != "" {
				ms = []string{mid}
				audioModelLists = append(audioModelLists, ms)
			}
			// Pending pre-execution admissions are not live reusable workers.
			recordAudioProvider(pName, mid, bytes, 0, ms)
		default:
			out.otherBytes = saturatingAddUint64(out.otherBytes, bytes)
		}
	}
	for k, bytes := range pendingByKey {
		addPendingEntry(k.providerName, k.modality, k.generation, k.modelID, bytes)
	}
	for _, adm := range anonPending {
		addPendingEntry("", adm.modality, strings.TrimSpace(adm.generation), strings.TrimSpace(adm.modelID), adm.incrementalBytes)
	}

	if len(onnxModelLists) > 0 {
		out.onnxModels = mergeSortedUniqueStrings(onnxModelLists...)
	}
	if len(audioModelLists) > 0 {
		out.audioModels = mergeSortedUniqueStrings(audioModelLists...)
	}
	return out
}

type consistentArbiterSnapshot struct {
	version                     uint64
	admissionVersion            uint64
	exclusive                   bool
	exclusiveActive             bool
	activeLeaseID               string
	activeModality              Modality
	activeModelID               string
	activeProviderName          string
	activeStrategy              Strategy
	activeMultimodalBytes       uint64
	admittingModality           Modality
	admittingModelID            string
	admittingProviderName       string
	admittingPeakBytes          uint64
	reservedMedia               uint64
	yieldedToModality           string
	yieldedModels               []string
	queuedWaiters               int
	llmAdmissions               []*activeLLMAdmission
	residentAdmissions          []*activeResidentAdmission
	unpinnedResident            []LoadedModelInfo
	unpinnedResidentByID        map[string]uint64
	unpinnedMergedByID          map[string]uint64
	unpinnedAdmissionIDs        map[string]bool
	pinnedResidentByID          map[string]uint64
	pinnedMergedByID            map[string]uint64
	unnamedUnpinnedCount        int
	unnamedPinnedCount          int
	pinnedResidentBytes         uint64
	pinnedMergedBytes           uint64
	loadedLLMBytes              uint64
	mergedLLMBytes              uint64
	incrementalReservedLLMBytes uint64
	resSummary                  residentInspectionSummary
	activeAudioOverlapBytes     uint64
	effectiveAudioAndMedia      uint64
	currentResident             uint64
	currentNonMedia             uint64
}

func (s consistentArbiterSnapshot) effectiveModality() Modality {
	if s.activeModality != "" {
		return s.activeModality
	}
	return s.admittingModality
}

func (s consistentArbiterSnapshot) effectiveModelID() string {
	if s.activeModality != "" {
		return s.activeModelID
	}
	return s.admittingModelID
}

func (s consistentArbiterSnapshot) mediaActive() bool {
	return s.activeLeaseID != "" || s.admittingModality != "" || s.admittingPeakBytes > 0
}

func (a *MemoryArbiter) cloneLLMAdmissionsLocked() []*activeLLMAdmission {
	if len(a.llmAdmissions) == 0 {
		return nil
	}
	out := make([]*activeLLMAdmission, 0, len(a.llmAdmissions))
	for _, adm := range a.llmAdmissions {
		if adm == nil {
			continue
		}
		copied := *adm
		out = append(out, &copied)
	}
	return out
}

func (a *MemoryArbiter) cloneResidentAdmissionsLocked() []*activeResidentAdmission {
	if len(a.residentAdmissions) == 0 {
		return nil
	}
	out := make([]*activeResidentAdmission, 0, len(a.residentAdmissions))
	for _, adm := range a.residentAdmissions {
		if adm == nil {
			continue
		}
		copied := *adm
		out = append(out, &copied)
	}
	return out
}

// captureConsistentSnapshot performs a version-retried consistent read across
// arbiter state, LLMController, and registered ResidentProviders, merging
// resident models and active reservations by exact case-sensitive model ID
// (max(resident, reserved)) within one consistent snapshot generation.
func (a *MemoryArbiter) captureConsistentSnapshot(
	ctx context.Context,
	skipEvictModality Modality,
	skipEvictProvider string,
	forStatus bool,
	forSlotAdmission bool,
) (consistentArbiterSnapshot, error) {
	for attempt := 0; ; attempt++ {
		if !forStatus && ctx != nil {
			if err := ctx.Err(); err != nil {
				return consistentArbiterSnapshot{}, err
			}
		}

		a.mu.Lock()
		if a.closed {
			if !forStatus {
				a.mu.Unlock()
				return consistentArbiterSnapshot{}, ErrArbiterClosed
			}
			closedSnap := consistentArbiterSnapshot{
				version:           a.stateVersion,
				admissionVersion:  a.admissionVersion,
				pinnedMergedBytes: a.pinnedBaselineBytes,
			}
			a.mu.Unlock()
			return closedSnap, nil
		}
		v1 := a.stateVersion
		admVer := a.admissionVersion
		exclusive := a.exclusiveActive || a.admittingExclusive
		exclusiveActive := a.exclusiveActive
		activeLeaseID := a.activeLeaseID
		activeModality := a.activeModality
		activeModelID := a.activeModelID
		activeProviderName := a.activeProviderName
		activeStrategy := a.activeStrategy
		activeMultimodalBytes := a.activeMultimodalBytes
		admittingModality := a.admittingModality
		admittingModelID := a.admittingModelID
		admittingProviderName := a.admittingProviderName
		admittingPeakBytes := a.admittingPeakBytes
		admittingDisallowOverlap := a.admittingDisallowOverlap
		yieldedToModality := a.yieldedToModality
		yieldedModels := slices.Clone(a.yieldedModels)
		queuedWaiters := len(a.waiters)
		lastLoadedLLMBytes := a.lastLoadedLLMBytes
		lastPinnedBytes := a.lastPinnedBytes
		admissions := a.cloneLLMAdmissionsLocked()
		resAdmissions := a.cloneResidentAdmissionsLocked()
		registeredResidents := slices.Clone(a.residents)
		a.mu.Unlock()

		var (
			models  []LoadedModelInfo
			llmLive = true
			llmErr  error
		)
		if a.llm != nil {
			models, llmErr = a.inspectLoadedModels(ctx)
			if llmErr != nil {
				if !forStatus {
					return consistentArbiterSnapshot{}, llmErr
				}
				llmLive = false
			}
		}

		var protectedProviders map[string]struct{}
		var protectedModalities map[Modality]struct{}
		protectResident := func(providerName string, modality Modality) {
			if name := strings.TrimSpace(providerName); name != "" {
				if protectedProviders == nil {
					protectedProviders = make(map[string]struct{}, 2)
				}
				protectedProviders[name] = struct{}{}
				return
			}
			if modality != "" {
				if protectedModalities == nil {
					protectedModalities = make(map[Modality]struct{}, 2)
				}
				protectedModalities[modality] = struct{}{}
			}
		}
		if activeLeaseID != "" {
			protectResident(activeProviderName, activeModality)
		}
		if !forSlotAdmission && admittingModality != "" {
			protectResident(admittingProviderName, admittingModality)
		}
		for _, adm := range resAdmissions {
			if adm != nil {
				protectResident(adm.providerName, adm.modality)
			}
		}

		resSummary := inspectRegisteredResidents(
			registeredResidents,
			skipEvictModality,
			skipEvictProvider,
			protectedProviders,
			protectedModalities,
			resAdmissions,
		)

		a.mu.Lock()
		v2 := a.stateVersion
		closedNow := a.closed
		a.mu.Unlock()

		if !forStatus && closedNow {
			return consistentArbiterSnapshot{}, ErrArbiterClosed
		}
		if v1 != v2 {
			if forStatus && attempt >= maxConsistentStatusRetries {
				// Bound Status() retries under pathological concurrent churn.
			} else {
				if attempt >= 16 {
					runtime.Gosched()
				}
				continue
			}
		}

		unpinnedResidentByID := make(map[string]uint64, len(models))
		unpinnedModelByID := make(map[string]LoadedModelInfo, len(models))
		pinnedResidentByID := make(map[string]uint64)
		var unnamedResidentUnpinned []LoadedModelInfo
		var unnamedResidentUnpinnedBytes uint64
		var unnamedResidentPinnedBytes uint64
		var unnamedUnpinnedCount int
		var unnamedPinnedCount int

		if llmLive {
			for _, m := range models {
				if m.State != "" && m.State != "loaded" {
					continue
				}
				id := strings.TrimSpace(m.ID)
				m.ID = id
				if m.Pinned {
					if id == "" {
						unnamedPinnedCount++
						unnamedResidentPinnedBytes = saturatingAddUint64(unnamedResidentPinnedBytes, m.MemoryBytes)
					} else if prev, exists := pinnedResidentByID[id]; !exists || m.MemoryBytes >= prev {
						pinnedResidentByID[id] = m.MemoryBytes
					}
					continue
				}
				if id == "" {
					unnamedUnpinnedCount++
					unnamedResidentUnpinned = append(unnamedResidentUnpinned, m)
					unnamedResidentUnpinnedBytes = saturatingAddUint64(unnamedResidentUnpinnedBytes, m.MemoryBytes)
					continue
				}
				if prev, exists := unpinnedModelByID[id]; !exists || m.MemoryBytes >= prev.MemoryBytes {
					unpinnedModelByID[id] = m
					unpinnedResidentByID[id] = m.MemoryBytes
				}
			}
		}

		unpinnedMergedByID := make(map[string]uint64, len(unpinnedResidentByID)+len(admissions))
		for id, b := range unpinnedResidentByID {
			unpinnedMergedByID[id] = b
		}
		unpinnedAdmissionIDs := make(map[string]bool, len(admissions))
		pinnedMergedByID := make(map[string]uint64, len(pinnedResidentByID)+len(admissions))
		for id, b := range pinnedResidentByID {
			pinnedMergedByID[id] = b
		}
		var unnamedUnpinnedReserved uint64
		var unnamedPinnedReserved uint64
		for _, adm := range admissions {
			if adm == nil {
				continue
			}
			id := strings.TrimSpace(adm.modelID)
			if adm.pinned {
				if id == "" {
					unnamedPinnedCount++
					unnamedPinnedReserved = saturatingAddUint64(unnamedPinnedReserved, adm.estimatedBytes)
				} else if prev, exists := pinnedMergedByID[id]; !exists || adm.estimatedBytes > prev {
					pinnedMergedByID[id] = adm.estimatedBytes
				}
				continue
			}
			if id == "" {
				unnamedUnpinnedCount++
				unnamedUnpinnedReserved = saturatingAddUint64(unnamedUnpinnedReserved, adm.estimatedBytes)
			} else {
				unpinnedAdmissionIDs[id] = true
				if prev, exists := unpinnedMergedByID[id]; !exists || adm.estimatedBytes > prev {
					unpinnedMergedByID[id] = adm.estimatedBytes
				}
			}
		}

		var unpinnedResident []LoadedModelInfo
		var loadedLLMBytes uint64
		var pinnedResidentBytes uint64
		if llmLive {
			pinnedResidentBytes = saturatingAddUint64(a.pinnedBaselineBytes, unnamedResidentPinnedBytes)
			for _, b := range pinnedResidentByID {
				pinnedResidentBytes = saturatingAddUint64(pinnedResidentBytes, b)
			}
			loadedLLMBytes = unnamedResidentUnpinnedBytes
			unpinnedResident = make([]LoadedModelInfo, 0, len(unpinnedModelByID)+len(unnamedResidentUnpinned))
			for _, m := range unpinnedModelByID {
				unpinnedResident = append(unpinnedResident, m)
				loadedLLMBytes = saturatingAddUint64(loadedLLMBytes, m.MemoryBytes)
			}
			unpinnedResident = append(unpinnedResident, unnamedResidentUnpinned...)
		} else {
			pinnedResidentBytes = lastPinnedBytes
			loadedLLMBytes = lastLoadedLLMBytes
		}

		pinnedMergedBytes := saturatingAddUint64(a.pinnedBaselineBytes, unnamedResidentPinnedBytes, unnamedPinnedReserved)
		if !llmLive {
			pinnedMergedBytes = saturatingAddUint64(pinnedResidentBytes, unnamedPinnedReserved)
		}
		for _, b := range pinnedMergedByID {
			pinnedMergedBytes = saturatingAddUint64(pinnedMergedBytes, b)
		}

		var mergedLLMBytes uint64
		if llmLive {
			mergedLLMBytes = saturatingAddUint64(unnamedResidentUnpinnedBytes, unnamedUnpinnedReserved)
			for _, b := range unpinnedMergedByID {
				mergedLLMBytes = saturatingAddUint64(mergedLLMBytes, b)
			}
		} else {
			reservedFallback := unnamedUnpinnedReserved
			for _, b := range unpinnedMergedByID {
				reservedFallback = saturatingAddUint64(reservedFallback, b)
			}
			mergedLLMBytes = saturatingAddUint64(loadedLLMBytes, reservedFallback)
		}

		var incrementalReservedLLMBytes uint64
		if mergedLLMBytes > loadedLLMBytes {
			incrementalReservedLLMBytes = mergedLLMBytes - loadedLLMBytes
		}

		reservedMedia := max(activeMultimodalBytes, admittingPeakBytes)
		effModality := activeModality
		effProviderName := activeProviderName
		effDisallowOverlap := false
		if effModality == "" {
			effModality = admittingModality
			effProviderName = admittingProviderName
			effDisallowOverlap = admittingDisallowOverlap
		}
		var activeAudioOverlapBytes uint64
		effectiveAudioAndMedia := saturatingAddUint64(reservedMedia, resSummary.audioBytes)
		nonOverlappingAudioBytes := resSummary.audioBytes
		if effModality == ModalityAudio && reservedMedia > 0 && !effDisallowOverlap {
			activeAudioOverlapBytes = min(resSummary.audioOverlapBytes(effProviderName), resSummary.audioBytes)
			nonOverlappingAudioBytes = resSummary.audioBytes - activeAudioOverlapBytes
			effectiveAudioAndMedia = saturatingAddUint64(nonOverlappingAudioBytes, max(reservedMedia, activeAudioOverlapBytes))
		}

		currentNonMedia := saturatingAddUint64(
			pinnedMergedBytes,
			mergedLLMBytes,
			resSummary.onnxBytes,
			resSummary.otherBytes,
			nonOverlappingAudioBytes,
		)

		currentResident := saturatingAddUint64(
			pinnedMergedBytes,
			mergedLLMBytes,
			resSummary.onnxBytes,
			resSummary.otherBytes,
			effectiveAudioAndMedia,
		)

		return consistentArbiterSnapshot{
			version:                     v1,
			admissionVersion:            admVer,
			exclusive:                   exclusive,
			exclusiveActive:             exclusiveActive,
			activeLeaseID:               activeLeaseID,
			activeModality:              activeModality,
			activeModelID:               activeModelID,
			activeProviderName:          activeProviderName,
			activeStrategy:              activeStrategy,
			activeMultimodalBytes:       activeMultimodalBytes,
			admittingModality:           admittingModality,
			admittingModelID:            admittingModelID,
			admittingProviderName:       admittingProviderName,
			admittingPeakBytes:          admittingPeakBytes,
			reservedMedia:               reservedMedia,
			yieldedToModality:           yieldedToModality,
			yieldedModels:               yieldedModels,
			queuedWaiters:               queuedWaiters,
			llmAdmissions:               admissions,
			residentAdmissions:          resAdmissions,
			unpinnedResident:            unpinnedResident,
			unpinnedResidentByID:        unpinnedResidentByID,
			unpinnedMergedByID:          unpinnedMergedByID,
			unpinnedAdmissionIDs:        unpinnedAdmissionIDs,
			pinnedResidentByID:          pinnedResidentByID,
			pinnedMergedByID:            pinnedMergedByID,
			unnamedUnpinnedCount:        unnamedUnpinnedCount,
			unnamedPinnedCount:          unnamedPinnedCount,
			pinnedResidentBytes:         pinnedResidentBytes,
			pinnedMergedBytes:           pinnedMergedBytes,
			loadedLLMBytes:              loadedLLMBytes,
			mergedLLMBytes:              mergedLLMBytes,
			incrementalReservedLLMBytes: incrementalReservedLLMBytes,
			resSummary:                  resSummary,
			activeAudioOverlapBytes:     activeAudioOverlapBytes,
			effectiveAudioAndMedia:      effectiveAudioAndMedia,
			currentResident:             currentResident,
			currentNonMedia:             currentNonMedia,
		}, nil
	}
}

func (a *MemoryArbiter) waitChForVersion(expectedVersion uint64) chan struct{} {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed || a.stateVersion != expectedVersion {
		return nil
	}
	return a.ensureLeaseChangedChLocked()
}

func (a *MemoryArbiter) claimEvictionAuthority(expectedVersion uint64, pinned bool) (claimed bool, retryNow bool, waitCh chan struct{}, err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return false, false, nil, ErrArbiterClosed
	}
	if a.stateVersion != expectedVersion {
		return false, true, nil, nil
	}
	if !pinned && (a.exclusiveActive || a.admittingExclusive) {
		return false, true, nil, nil
	}
	if a.evictingResidents {
		return false, true, a.ensureLeaseChangedChLocked(), nil
	}
	a.evictingResidents = true
	a.stateVersion++
	a.broadcastLeaseChangedLocked()
	return true, false, nil, nil
}

func (a *MemoryArbiter) runAuthorizedResidentEviction(ctx context.Context, targets []residentSnapshot) ([]string, error) {
	defer func() {
		a.mu.Lock()
		a.evictingResidents = false
		a.stateVersion++
		a.broadcastLeaseChangedLocked()
		a.mu.Unlock()
	}()
	return a.evictResidentSnapshots(ctx, targets)
}

func (a *MemoryArbiter) reconcileResidentSnapshots(ctx context.Context, targets []residentSnapshot) bool {
	if len(targets) == 0 {
		return false
	}
	reconciledAny := false
	for _, r := range targets {
		if r.provider.Reconcile == nil {
			continue
		}
		if ctx != nil && ctx.Err() != nil {
			break
		}
		if r.provider.Reconcile(ctx) {
			reconciledAny = true
		}
	}
	return reconciledAny
}

func (a *MemoryArbiter) evictResidentSnapshots(ctx context.Context, targets []residentSnapshot) ([]string, error) {
	var evicted []string
	for _, r := range targets {
		if r.provider.Evict == nil {
			continue
		}
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return evicted, err
			}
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

func (a *MemoryArbiter) waitForInFlightAdmissions(ctx context.Context, waitForAll bool, reqModality Modality, reqProvider string) error {
	waitCtx, cancel := context.WithTimeout(ctx, a.unloadTimeout)
	defer cancel()
	trimmedProvider := strings.TrimSpace(reqProvider)
	for {
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return ErrArbiterClosed
		}
		hasBlockingLLM := len(a.llmAdmissions) > 0
		hasBlockingResident := false
		for _, adm := range a.residentAdmissions {
			if adm == nil {
				continue
			}
			sameProvider := trimmedProvider != "" && strings.TrimSpace(adm.providerName) == trimmedProvider
			if waitForAll || adm.modality != reqModality || !sameProvider {
				hasBlockingResident = true
				break
			}
		}
		if !hasBlockingLLM && !hasBlockingResident && !a.evictingResidents {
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
			return newArbiterLeaseError(ErrSoftYieldFailed, nil, "timed out waiting for in-flight allocations to settle")
		}
	}
}

func (a *MemoryArbiter) claimSlotEvictionAuthority(ctx context.Context) error {
	for {
		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return ErrArbiterClosed
		}
		if !a.evictingResidents {
			a.evictingResidents = true
			a.stateVersion++
			a.broadcastLeaseChangedLocked()
			a.mu.Unlock()
			return nil
		}
		ch := a.ensureLeaseChangedChLocked()
		a.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (a *MemoryArbiter) admitWithSlot(ctx context.Context, req LeaseRequest, slotGen uint64) (*Lease, error) {
	if saturatingAddUint64(a.pinnedBaselineBytes, req.EstimatedPeakBytes) > a.safeBudgetBytes {
		return nil, newArbiterLeaseError(
			ErrExceedsMemoryBudget,
			nil,
			fmt.Sprintf("pinned=%d + requested=%d exceeds safe_budget=%d",
				a.pinnedBaselineBytes, req.EstimatedPeakBytes, a.safeBudgetBytes),
		)
	}
	exclusive := req.RequireExclusive || req.Modality == ModalityVideo
	trimmedModelID := strings.TrimSpace(req.ModelID)
	resolvedProvider := strings.TrimSpace(req.ResidentProviderName)

	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil, ErrArbiterClosed
	}
	a.admittingExclusive = exclusive
	a.admittingModality = req.Modality
	a.admittingModelID = trimmedModelID
	a.admittingProviderName = resolvedProvider
	a.admittingPeakBytes = req.EstimatedPeakBytes
	a.admittingDisallowOverlap = req.disallowResidentOverlap
	a.stateVersion++
	a.broadcastLeaseChangedLocked()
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
		a.admittingProviderName = ""
		a.admittingPeakBytes = 0
		a.admittingDisallowOverlap = false
		a.stateVersion++
		a.broadcastLeaseChangedLocked()
		a.mu.Unlock()
	}()

	yieldReason := YieldedReasonPrefix + string(req.Modality)
	skipEvictModality := req.Modality
	skipEvictProvider := ""
	if exclusive {
		skipEvictModality = ""
	} else if req.Modality == ModalityAudio && resolvedProvider != "" {
		skipEvictModality = ""
		skipEvictProvider = resolvedProvider
	}
	const (
		maxUnnamedByteShrinkRetries = 7
		maxChurnUnloadPasses        = 32
	)
	evictedResidentGen := make(map[string]uint64)
	unloadedLLMSet := make(map[string]struct{})
	hasInitialUnnamedCount := false
	maxUnnamedCountShrinks := 0
	unnamedCountShrinks := 0
	unnamedByteShrinks := 0
	hasInitialUnpinnedCount := false
	maxTotalCountShrinks := 0
	totalCountShrinks := 0
	churnUnloadPasses := 0
	pendingUnnamedShrinkCheck := false
	pendingUnloadCheck := false
	var lastUnnamedCount int
	var lastUnnamedBytes uint64
	var lastUnpinnedCount int
	var yieldedModels []string
	didYieldAny := false
	reconciledOnce := false

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if exclusive {
			if err := a.waitForInFlightAdmissions(ctx, true, req.Modality, resolvedProvider); err != nil {
				return nil, err
			}
		} else {
			a.mu.Lock()
			if a.closed {
				a.mu.Unlock()
				return nil, ErrArbiterClosed
			}
			hasInFlight := len(a.llmAdmissions) > 0 || len(a.residentAdmissions) > 0 || a.evictingResidents
			a.mu.Unlock()
			if hasInFlight {
				if err := a.waitForInFlightAdmissions(ctx, false, req.Modality, resolvedProvider); err != nil {
					return nil, err
				}
			}
		}

		snap, err := a.captureConsistentSnapshot(ctx, skipEvictModality, skipEvictProvider, false, true)
		if err != nil {
			return nil, err
		}

		// Re-classify any resident provider already evicted in an earlier
		// iteration of this Acquire (whose generation did not change) as
		// non-evictable remaining bytes so post-eviction snapshots never drop
		// still-resident memory or spin in an eviction loop.
		var evictableResidents []residentSnapshot
		var evictableResidentBytes uint64
		nonEvictableBytes := snap.resSummary.nonEvictableBytes
		for _, r := range snap.resSummary.evictable {
			if prevGen, done := evictedResidentGen[r.name]; done && prevGen == r.gen {
				nonEvictableBytes = saturatingAddUint64(nonEvictableBytes, r.memoryBytes)
				continue
			}
			evictableResidents = append(evictableResidents, r)
			evictableResidentBytes = saturatingAddUint64(evictableResidentBytes, r.memoryBytes)
		}

		// Track unnamed unpinned models across unload passes: allow strictly
		// decreasing unnamed counts bounded by the initial unnamed count, keep a
		// separate bounded allowance for byte-only shrink or ID churn, and mark ""
		// non-evictable after a single unchanged or growing snapshot.
		var curUnnamedCount int
		var curUnnamedBytes uint64
		for _, m := range snap.unpinnedResident {
			if m.ID == "" {
				curUnnamedCount++
				curUnnamedBytes = saturatingAddUint64(curUnnamedBytes, m.MemoryBytes)
			}
		}
		if !hasInitialUnnamedCount && curUnnamedCount > 0 {
			hasInitialUnnamedCount = true
			maxUnnamedCountShrinks = curUnnamedCount
		}
		curUnpinnedCount := len(snap.unpinnedResident)
		if !hasInitialUnpinnedCount && curUnpinnedCount > 0 {
			hasInitialUnpinnedCount = true
			maxTotalCountShrinks = curUnpinnedCount
		}
		unnamedCountProgressed := false
		if pendingUnnamedShrinkCheck {
			pendingUnnamedShrinkCheck = false
			switch {
			case curUnnamedCount < lastUnnamedCount && unnamedCountShrinks < maxUnnamedCountShrinks:
				unnamedCountShrinks++
				unnamedCountProgressed = true
			case curUnnamedCount > 0 && curUnnamedCount == lastUnnamedCount &&
				curUnnamedBytes < lastUnnamedBytes && unnamedByteShrinks < maxUnnamedByteShrinkRetries:
				unnamedByteShrinks++
			default:
				if curUnnamedCount > 0 {
					unloadedLLMSet[""] = struct{}{}
				}
			}
		}
		if pendingUnloadCheck {
			pendingUnloadCheck = false
			if curUnpinnedCount < lastUnpinnedCount && totalCountShrinks < maxTotalCountShrinks {
				totalCountShrinks++
			} else if !unnamedCountProgressed {
				churnUnloadPasses++
			}
		}

		// Likewise, any unpinned LLM we already attempted to unload in this
		// Acquire pass that is still reported loaded (or after exhausting the
		// bounded churn unload-pass cap) must be accounted as non-evictable
		// remaining memory rather than assumed freed.
		unpinned := make([]LoadedModelInfo, 0, len(snap.unpinnedResident))
		var evictableLLMBytes uint64
		stillLoadedAfterUnload := false
		for _, m := range snap.unpinnedResident {
			_, alreadyUnloaded := unloadedLLMSet[m.ID]
			if alreadyUnloaded || churnUnloadPasses >= maxChurnUnloadPasses {
				nonEvictableBytes = saturatingAddUint64(nonEvictableBytes, m.MemoryBytes)
				stillLoadedAfterUnload = true
				continue
			}
			unpinned = append(unpinned, m)
			evictableLLMBytes = saturatingAddUint64(evictableLLMBytes, m.MemoryBytes)
		}
		remainingLLMBs := snap.loadedLLMBytes
		pinnedBytes := snap.pinnedMergedBytes

		// For an Audio lease targeting one specific audio provider (such as MLX
		// Audio), merge ONLY that provider's live reusable footprint with
		// req.EstimatedPeakBytes via max() instead of double-counting it, while
		// charging stopping/non-reusable workers and distinct audio engines
		// (such as Sherpa-ONNX) in full.
		requestedPeak := req.EstimatedPeakBytes
		usedReusableOverlap := false
		if !exclusive && req.Modality == ModalityAudio && !req.disallowResidentOverlap && snap.activeAudioOverlapBytes > 0 {
			overlap := min(snap.activeAudioOverlapBytes, nonEvictableBytes)
			nonEvictableBytes -= overlap
			requestedPeak = max(requestedPeak, overlap)
			usedReusableOverlap = overlap > 0
		}

		fixedFloorBytes := saturatingAddUint64(pinnedBytes, nonEvictableBytes, snap.incrementalReservedLLMBytes)
		minRequired := saturatingAddUint64(fixedFloorBytes, requestedPeak)
		totalBeforeYield := saturatingAddUint64(fixedFloorBytes, evictableLLMBytes, evictableResidentBytes, requestedPeak)

		if !reconciledOnce && len(snap.resSummary.reconcilable) > 0 &&
			((exclusive && minRequired > a.safeBudgetBytes) || (!exclusive && totalBeforeYield > a.safeBudgetBytes)) {
			reconciledOnce = true
			reconciled := a.reconcileResidentSnapshots(ctx, snap.resSummary.reconcilable)
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			if reconciled {
				continue
			}
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		var (
			strategy     Strategy
			appliedYield string
		)
		didEvictOrUnload := false

		switch {
		case exclusive:
			if minRequired > a.safeBudgetBytes {
				return nil, newArbiterLeaseError(
					ErrExceedsMemoryBudget,
					nil,
					fmt.Sprintf("pinned=%d + non_evictable=%d + requested=%d exceeds safe_budget=%d",
						pinnedBytes, nonEvictableBytes, requestedPeak, a.safeBudgetBytes),
				)
			}
			if stillLoadedAfterUnload {
				return nil, newArbiterLeaseError(
					ErrExceedsMemoryBudget,
					nil,
					"unpinned LLM remained resident after unload for exclusive lease",
				)
			}
			if req.DisallowSoftYield && (len(evictableResidents) > 0 || len(unpinned) > 0) {
				return nil, newArbiterLeaseError(ErrSoftYieldDisallowed, nil, "")
			}
			if len(evictableResidents) > 0 {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				if err := a.claimSlotEvictionAuthority(ctx); err != nil {
					return nil, err
				}
				evictedRes, evErr := a.runAuthorizedResidentEviction(ctx, evictableResidents)
				if evErr != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					return nil, newArbiterLeaseError(ErrSoftYieldFailed, evErr, "")
				}
				for _, r := range evictableResidents {
					evictedResidentGen[r.name] = r.gen
				}
				yieldedModels = append(yieldedModels, evictedRes...)
				didEvictOrUnload = true
				didYieldAny = true
			}
			if len(unpinned) > 0 {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				if a.isClosed() {
					return nil, ErrArbiterClosed
				}
				unloadBatch, hasUnnamed := dedupeUnnamedUnloadModels(unpinned)
				yielded, unloadErr := a.unloadModels(ctx, unloadBatch)
				if unloadErr != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					return nil, newArbiterLeaseError(ErrSoftYieldFailed, unloadErr, "")
				}
				for _, m := range unloadBatch {
					if m.ID != "" {
						unloadedLLMSet[m.ID] = struct{}{}
					}
				}
				if hasUnnamed {
					pendingUnnamedShrinkCheck = true
					lastUnnamedCount = curUnnamedCount
					lastUnnamedBytes = curUnnamedBytes
				}
				pendingUnloadCheck = true
				lastUnpinnedCount = curUnpinnedCount
				yieldedModels = append(yieldedModels, yielded...)
				didEvictOrUnload = true
				didYieldAny = true
			}
			if didEvictOrUnload {
				// Always take a fresh consistent snapshot across all providers
				// and LLMs after eviction/unload before granting admission.
				continue
			}
			strategy = StrategyExclusiveLease
			appliedYield = yieldReason

		case totalBeforeYield <= a.safeBudgetBytes:
			strategy = StrategyCoexist
			if didYieldAny {
				strategy = StrategySoftYield
				appliedYield = yieldReason
			}

		case minRequired <= a.safeBudgetBytes:
			if req.DisallowSoftYield {
				return nil, newArbiterLeaseError(ErrSoftYieldDisallowed, nil, "")
			}
			if a.isClosed() {
				return nil, ErrArbiterClosed
			}
			remainingEvictableBytes := evictableResidentBytes
			remainingEvictableLLMBytes := evictableLLMBytes
			projected := totalBeforeYield
			// First evict conflicting evictable non-LLM resident weights (e.g. ONNX or sibling audio) if needed.
			if len(evictableResidents) > 0 && projected > a.safeBudgetBytes {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				if err := a.claimSlotEvictionAuthority(ctx); err != nil {
					return nil, err
				}
				evictedRes, evErr := a.runAuthorizedResidentEviction(ctx, evictableResidents)
				if evErr != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					return nil, newArbiterLeaseError(ErrSoftYieldFailed, evErr, "")
				}
				for _, r := range evictableResidents {
					evictedResidentGen[r.name] = r.gen
				}
				yieldedModels = append(yieldedModels, evictedRes...)
				remainingEvictableBytes = 0
				didEvictOrUnload = true
				didYieldAny = true
				projected = saturatingAddUint64(fixedFloorBytes, remainingEvictableLLMBytes, remainingEvictableBytes, requestedPeak)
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
				if m.MemoryBytes >= remainingEvictableLLMBytes {
					remainingEvictableLLMBytes = 0
				} else {
					remainingEvictableLLMBytes -= m.MemoryBytes
				}
				projected = saturatingAddUint64(fixedFloorBytes, remainingEvictableLLMBytes, remainingEvictableBytes, requestedPeak)
			}
			if projected > a.safeBudgetBytes {
				return nil, newArbiterLeaseError(
					ErrExceedsMemoryBudget,
					nil,
					fmt.Sprintf("pinned=%d + non_evictable=%d + requested=%d exceeds safe_budget=%d",
						pinnedBytes, nonEvictableBytes, requestedPeak, a.safeBudgetBytes),
				)
			}
			if len(toUnload) > 0 {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				if a.isClosed() {
					return nil, ErrArbiterClosed
				}
				unloadBatch, hasUnnamed := dedupeUnnamedUnloadModels(toUnload)
				yielded, unloadErr := a.unloadModels(ctx, unloadBatch)
				if unloadErr != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					return nil, newArbiterLeaseError(ErrSoftYieldFailed, unloadErr, "")
				}
				for _, m := range unloadBatch {
					if m.ID != "" {
						unloadedLLMSet[m.ID] = struct{}{}
					}
				}
				if hasUnnamed {
					pendingUnnamedShrinkCheck = true
					lastUnnamedCount = curUnnamedCount
					lastUnnamedBytes = curUnnamedBytes
				}
				pendingUnloadCheck = true
				lastUnpinnedCount = curUnpinnedCount
				yieldedModels = append(yieldedModels, yielded...)
				didEvictOrUnload = true
				didYieldAny = true
			}
			if didEvictOrUnload {
				// Always re-snapshot across all providers after eviction/unload
				// and re-verify the budget invariant before granting admission.
				continue
			}
			strategy = StrategySoftYield
			appliedYield = yieldReason

		default:
			return nil, newArbiterLeaseError(
				ErrExceedsMemoryBudget,
				nil,
				fmt.Sprintf("pinned=%d + non_evictable=%d + requested=%d exceeds safe_budget=%d",
					pinnedBytes, nonEvictableBytes, requestedPeak, a.safeBudgetBytes),
			)
		}

		// Atomic CAS commit: verify no competing LLM load, resident admission,
		// or resident registration occurred since snap was captured.
		leaseID := "mm_lease_" + strconv.FormatUint(a.leaseSeq.Add(1), 10)
		now := a.now().UTC()
		lease := &Lease{
			ID:                  leaseID,
			Modality:            req.Modality,
			ModelID:             trimmedModelID,
			Strategy:            strategy,
			EstimatedPeakBytes:  req.EstimatedPeakBytes,
			YieldedModels:       slices.Clone(yieldedModels),
			YieldReason:         appliedYield,
			AcquiredAt:          now,
			usedReusableOverlap: usedReusableOverlap,
			arbiter:             a,
		}

		a.mu.Lock()
		if a.closed {
			a.mu.Unlock()
			return nil, ErrArbiterClosed
		}
		versionChanged := a.admissionVersion != snap.admissionVersion || a.stateVersion != snap.version
		if versionChanged || (exclusive && (len(a.llmAdmissions) > 0 || len(a.residentAdmissions) > 0)) {
			a.mu.Unlock()
			continue
		}
		a.admittingExclusive = false
		a.admittingModality = ""
		a.admittingModelID = ""
		a.admittingProviderName = ""
		a.admittingPeakBytes = 0
		a.admittingDisallowOverlap = false
		a.activeLeaseID = leaseID
		a.activeLeaseSlotGen = slotGen
		a.activeModality = req.Modality
		a.activeModelID = lease.ModelID
		a.activeProviderName = resolvedProvider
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
			eventDone := false
			defer func() {
				if !eventDone {
					a.releaseLease(leaseID)
				}
			}()
			onEvent(ArbiterEvent{
				Kind:               string(strategy),
				Modality:           req.Modality,
				ModelID:            lease.ModelID,
				YieldedModels:      slices.Clone(yieldedModels),
				EstimatedPeakBytes: req.EstimatedPeakBytes,
				Timestamp:          now,
			})
			eventDone = true
		}

		return lease, nil
	}
}

func dedupeUnnamedUnloadModels(models []LoadedModelInfo) ([]LoadedModelInfo, bool) {
	out := make([]LoadedModelInfo, 0, len(models))
	hasUnnamed := false
	for _, m := range models {
		if m.ID == "" {
			if hasUnnamed {
				continue
			}
			hasUnnamed = true
		}
		out = append(out, m)
	}
	return out, hasUnnamed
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
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return yielded, err
			}
		}
		keys := []string{m.ID}
		if norm := localmodels.NormalizeOMLXModelID(m.ID); norm != "" && norm != m.ID {
			keys = append(keys, norm)
		}
		unloadToken, finishUnload, busyErr := a.beginArbiterModelUnload(keys)
		if busyErr != nil {
			return yielded, fmt.Errorf("unload %s: %w", m.ID, busyErr)
		}
		err := func() error {
			defer finishUnload()
			unloadCtx, cancel := context.WithTimeout(ctx, a.unloadTimeout)
			defer cancel()
			return a.llm.UnloadModel(localmodels.WithMemoryArbiterUnloadToken(unloadCtx, unloadToken), m.ID)
		}()
		if err != nil {
			return yielded, fmt.Errorf("unload %s: %w", m.ID, err)
		}
		if m.ID != "" {
			yielded = append(yielded, m.ID)
		}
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
	a.activeLeaseSlotGen = 0
	a.activeModality = ""
	a.activeModelID = ""
	a.activeProviderName = ""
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
	a.admissionVersion++
	a.broadcastLeaseChangedLocked()
	a.mu.Unlock()
}

func (a *MemoryArbiter) releaseResidentAdmission(admID string) {
	a.mu.Lock()
	if _, ok := a.residentAdmissions[admID]; !ok {
		a.mu.Unlock()
		return
	}
	delete(a.residentAdmissions, admID)
	a.stateVersion++
	a.admissionVersion++
	a.broadcastLeaseChangedLocked()
	a.mu.Unlock()
}

func (a *MemoryArbiter) releaseSlotIfCurrent(slotGen uint64) {
	a.mu.Lock()
	if !a.slotBusy || a.activeSlotGen != slotGen {
		a.mu.Unlock()
		return
	}
	next := a.popNextWaiterLocked()
	a.mu.Unlock()
	if next != nil {
		close(next.ch)
	}
}

func (a *MemoryArbiter) popNextWaiterLocked() *arbiterWaiter {
	if len(a.waiters) == 0 {
		a.slotBusy = false
		a.activeSlotGen = 0
		return nil
	}
	a.slotGenSeq++
	a.activeSlotGen = a.slotGenSeq
	next := a.waiters[0]
	a.waiters[0] = nil
	a.waiters = a.waiters[1:]
	return next
}
