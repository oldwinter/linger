package localmodels

import (
	"context"
	"errors"
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	// CodeMemoryArbiterExclusiveLeaseActive is the structured refusal code
	// returned when an active or pending ExclusiveLease blocks competing LLM
	// loads or active inference execution.
	CodeMemoryArbiterExclusiveLeaseActive = "MEMORY_ARBITER_EXCLUSIVE_LEASE_ACTIVE"
	// CodeMemoryArbiterInsufficientHeadroom is the structured refusal code
	// returned when remaining unified memory headroom cannot fit an incoming
	// LLM or auxiliary model load.
	CodeMemoryArbiterInsufficientHeadroom = "MEMORY_ARBITER_INSUFFICIENT_HEADROOM"

	// DefaultAuxiliaryModelFallbackBytes is the conservative non-zero unified
	// memory floor assigned to an active loaded auxiliary/embedding model whose
	// engine omitted both VRAM and disk size metadata, so auxiliary models are
	// never silently accounted as 0 bytes.
	DefaultAuxiliaryModelFallbackBytes uint64 = 750_000_000
)

// MemoryAdmissionRequest describes an incoming local model load admission
// request evaluated by the centralized unified-memory arbiter.
type MemoryAdmissionRequest struct {
	ModelID               string
	EstimatedBytes        uint64
	Pinned                bool
	DisallowResidentEvict bool
	UnloadModelIDs        []string
}

// MemoryAdmissionGrant represents an active task-bound unified-memory
// reservation held by a Library load task until terminal publication or
// rollback. Release must be idempotent and safe to call on nil receivers.
type MemoryAdmissionGrant interface {
	Release()
}

// MemoryArbiterGuard gates local model loads, already-loaded inference
// execution leases, and speculative prefix warm-ups against unified-memory
// budgets and exclusive multimodal leases.
type MemoryArbiterGuard interface {
	AdmitModelLoad(ctx context.Context, req MemoryAdmissionRequest) (MemoryAdmissionGrant, error)
	AllowModelExecution(modelID string, pinned bool) error
	AllowSpeculativeWarmup() bool
}

// AuxiliaryModelFootprint describes a loaded non-chat auxiliary model (such as
// an oMLX embedding model) tracked outside the primary chat model rows.
type AuxiliaryModelFootprint struct {
	ID          string
	Engine      string
	MemoryBytes uint64
	Pinned      bool
	State       string
}

type memoryArbiterErrorCarrier interface {
	MemoryArbiterCode() string
	MemoryArbiterRetryable() bool
}

type memoryArbiterHolder struct {
	guard MemoryArbiterGuard
}

// IsMemoryArbiterRefusalCode reports whether code is a structured MemoryArbiter
// refusal code.
func IsMemoryArbiterRefusalCode(code string) bool {
	switch strings.TrimSpace(code) {
	case CodeMemoryArbiterExclusiveLeaseActive, CodeMemoryArbiterInsufficientHeadroom:
		return true
	default:
		return false
	}
}

// IsMemoryArbiterError inspects err via structured types (never prose matching)
// and reports whether it represents a MemoryArbiter denial, returning its
// structured refusal code and retryability flag.
func IsMemoryArbiterError(err error) (code string, retryable bool, ok bool) {
	if err == nil {
		return "", false, false
	}
	var carrier memoryArbiterErrorCarrier
	if errors.As(err, &carrier) {
		c := strings.TrimSpace(carrier.MemoryArbiterCode())
		if IsMemoryArbiterRefusalCode(c) {
			return c, carrier.MemoryArbiterRetryable(), true
		}
	}
	var loadErr *LocalModelLoadError
	if errors.As(err, &loadErr) {
		c := strings.TrimSpace(loadErr.Code)
		if IsMemoryArbiterRefusalCode(c) {
			return c, loadErr.Retryable || c == CodeMemoryArbiterExclusiveLeaseActive, true
		}
	}
	return "", false, false
}

// MemoryArbiterSafeMessage returns a sanitized, static user-facing message for
// a MemoryArbiter refusal code without leaking internal model names, byte
// counts, or host diagnostics.
func MemoryArbiterSafeMessage(code string) string {
	switch strings.TrimSpace(code) {
	case CodeMemoryArbiterExclusiveLeaseActive:
		return "Local model is temporarily unavailable while another exclusive local workload is active; retry shortly."
	case CodeMemoryArbiterInsufficientHeadroom:
		return "Local model is temporarily unavailable due to insufficient unified memory headroom; retry shortly."
	default:
		return "Local model is temporarily unavailable due to unified memory arbitration; retry shortly."
	}
}

// EstimateModelMemoryBytes computes the unified conservative memory footprint
// for a catalog or loaded model row: the maximum of live MemoryBytes,
// MinimumMemoryBytes (honored for loaded rows as well), and DownloadBytes.
// Returns 0 only when all size metadata fields are absent or zero.
func EstimateModelMemoryBytes(row wire.LocalModel) uint64 {
	est := row.MemoryBytes
	if row.MinimumMemoryBytes != nil && *row.MinimumMemoryBytes > est {
		est = *row.MinimumMemoryBytes
	}
	if row.DownloadBytes > est {
		est = row.DownloadBytes
	}
	return est
}

// EstimateEmbeddingMemoryBytes computes the conservative memory footprint for
// an oMLX auxiliary/embedding model entry. Returns 0 when both VRAMBytes and
// SizeBytes are unset.
func EstimateEmbeddingMemoryBytes(em OMLXEmbeddingModel) uint64 {
	if em.VRAMBytes >= em.SizeBytes {
		return em.VRAMBytes
	}
	return em.SizeBytes
}

// SetMemoryArbiter attaches or replaces the centralized MemoryArbiterGuard on
// this Library. Passing nil detaches arbitration.
func (l *Library) SetMemoryArbiter(guard MemoryArbiterGuard) {
	if l == nil {
		return
	}
	if guard == nil {
		l.memoryArbiterGuard.Store(nil)
		return
	}
	l.memoryArbiterGuard.Store(&memoryArbiterHolder{guard: guard})
}

// HasMemoryArbiter reports whether this Library has a MemoryArbiterGuard wired.
func (l *Library) HasMemoryArbiter() bool {
	return l.memoryArbiter() != nil
}

func (l *Library) memoryArbiter() MemoryArbiterGuard {
	if l == nil {
		return nil
	}
	holder := l.memoryArbiterGuard.Load()
	if holder == nil {
		return nil
	}
	return holder.guard
}

// IsModelPinned reports whether any configured backend marks modelID as pinned.
func (l *Library) IsModelPinned(modelID string) bool {
	if l == nil {
		return false
	}
	return l.isModelPinnedByBackend(strings.TrimSpace(modelID))
}

type embeddingModelsProvider interface {
	EmbeddingModels() []OMLXEmbeddingModel
}

// LoadedAuxiliaryModels returns currently loaded auxiliary/embedding models
// exposed by registered backends (such as oMLX) that are not already present
// in the primary chat snapshot, ensuring auxiliary footprints are accounted by
// real memory bytes (never silently 0 bytes).
func (l *Library) LoadedAuxiliaryModels() []AuxiliaryModelFootprint {
	if l == nil || len(l.backends) == 0 {
		return nil
	}
	primaryLoaded := make(map[string]struct{})
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		for _, row := range l.current.Models {
			if row.State == "loaded" {
				if id := strings.TrimSpace(row.ID); id != "" {
					primaryLoaded[id] = struct{}{}
				}
			}
		}
	}
	l.mu.Unlock()

	seen := make(map[string]struct{})
	var out []AuxiliaryModelFootprint
	for _, backend := range l.backends {
		embProv, ok := backend.(embeddingModelsProvider)
		if !ok {
			continue
		}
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
			if _, exists := primaryLoaded[id]; exists {
				continue
			}
			if _, dup := seen[id]; dup {
				continue
			}
			seen[id] = struct{}{}
			memBytes := EstimateEmbeddingMemoryBytes(em)
			if memBytes == 0 {
				memBytes = DefaultAuxiliaryModelFallbackBytes
			}
			pinned := l.isModelPinnedByBackend(id)
			if !pinned && strings.TrimSpace(em.ServedModel) != "" {
				pinned = l.isModelPinnedByBackend(em.ServedModel)
			}
			out = append(out, AuxiliaryModelFootprint{
				ID:          id,
				Engine:      EngineOMLX,
				MemoryBytes: memBytes,
				Pinned:      pinned,
				State:       "loaded",
			})
		}
	}
	return out
}

// CheckModelExecutionAllowed verifies with the centralized MemoryArbiter
// whether piModelOrID may currently execute inference (blocking unpinned local
// execution during an active or pending ExclusiveLease). Returns nil when no
// arbiter is configured or execution is permitted.
func (l *Library) CheckModelExecutionAllowed(piModelOrID string) error {
	arb := l.memoryArbiter()
	if arb == nil {
		return nil
	}
	trimmed := strings.TrimSpace(piModelOrID)
	if IsRemoteKitModel(trimmed) || IsByokRuntimeModel(trimmed) {
		return nil
	}
	modelID := trimmed
	pinned := false
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		if row := l.rowByIDLocked(trimmed); row != nil {
			modelID = row.ID
		} else if row := l.rowByPiModelLocked(trimmed); row != nil {
			modelID = row.ID
		}
	}
	l.mu.Unlock()
	if modelID != "" {
		pinned = l.isModelPinnedByBackend(modelID)
	}
	if err := arb.AllowModelExecution(modelID, pinned); err != nil {
		return wrapArbiterLoadError(modelID, err)
	}
	return nil
}

func (l *Library) allowSpeculativeWarmup() bool {
	arb := l.memoryArbiter()
	if arb == nil {
		return true
	}
	return arb.AllowSpeculativeWarmup()
}

func (l *Library) estimateModelMemoryBytesForID(modelID string) (estimatedBytes uint64, pinned bool) {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return 0, false
	}
	pinned = l.isModelPinnedByBackend(id)
	l.mu.Lock()
	var matched *wire.LocalModel
	if l.current != nil && l.current.Available {
		if row := l.rowByIDLocked(id); row != nil {
			copied := *row
			matched = &copied
		} else if row := l.rowByPiModelLocked(id); row != nil {
			copied := *row
			matched = &copied
		}
	}
	l.mu.Unlock()
	if matched != nil {
		if !pinned {
			pinned = l.isModelPinnedByBackend(matched.ID)
		}
		return EstimateModelMemoryBytes(*matched), pinned
	}
	for _, backend := range l.backends {
		embProv, ok := backend.(embeddingModelsProvider)
		if !ok {
			continue
		}
		for _, em := range embProv.EmbeddingModels() {
			if strings.TrimSpace(em.ID) == id || strings.TrimSpace(em.ServedModel) == id {
				if !pinned && strings.TrimSpace(em.ServedModel) != "" {
					pinned = l.isModelPinnedByBackend(em.ServedModel)
				}
				return EstimateEmbeddingMemoryBytes(em), pinned
			}
		}
	}
	return 0, pinned
}

func (l *Library) admitModelLoadForAction(
	ctx context.Context,
	modelID string,
	unloadFirst []string,
) (MemoryAdmissionGrant, *wire.LocalModelActionRefusal, error) {
	arb := l.memoryArbiter()
	if arb == nil {
		return nil, nil, nil
	}
	id := strings.TrimSpace(modelID)
	estBytes, pinned := l.estimateModelMemoryBytesForID(id)
	var cleanUnload []string
	if len(unloadFirst) > 0 {
		cleanUnload = make([]string, 0, len(unloadFirst))
		for _, u := range unloadFirst {
			if trimmed := strings.TrimSpace(u); trimmed != "" {
				cleanUnload = append(cleanUnload, trimmed)
			}
		}
	}
	grant, err := arb.AdmitModelLoad(ctx, MemoryAdmissionRequest{
		ModelID:        id,
		EstimatedBytes: estBytes,
		Pinned:         pinned,
		UnloadModelIDs: cleanUnload,
	})
	if err == nil {
		return grant, nil, nil
	}
	return nil, arbiterActionRefusal(err), wrapArbiterLoadError(id, err)
}

func (l *Library) checkArbiterExecutionBeforeAction(modelID string) (*wire.LocalModelActionRefusal, error) {
	arb := l.memoryArbiter()
	if arb == nil {
		return nil, nil
	}
	id := strings.TrimSpace(modelID)
	pinned := l.isModelPinnedByBackend(id)
	if err := arb.AllowModelExecution(id, pinned); err != nil {
		return arbiterActionRefusal(err), wrapArbiterLoadError(id, err)
	}
	return nil, nil
}

func arbiterActionRefusal(err error) *wire.LocalModelActionRefusal {
	if err == nil {
		return nil
	}
	if code, _, ok := IsMemoryArbiterError(err); ok {
		return &wire.LocalModelActionRefusal{
			Code:   code,
			Detail: MemoryArbiterSafeMessage(code),
		}
	}
	return &wire.LocalModelActionRefusal{
		Code:   CodeLoadFailed,
		Detail: "local model load was blocked by unified memory arbitration",
	}
}

func wrapArbiterLoadError(modelID string, err error) error {
	if err == nil {
		return nil
	}
	if code, retryable, ok := IsMemoryArbiterError(err); ok {
		return &LocalModelLoadError{
			Code:      code,
			ModelID:   strings.TrimSpace(modelID),
			Retryable: retryable,
			Cause:     err,
		}
	}
	return err
}

func (l *Library) resolveRestoreAdmissionTarget(stateDir string, source *OverlayState, planID string) (modelID string, estBytes uint64, shouldAdmit bool) {
	var candidates []string
	if stateDir != "" {
		if resumeModels, exists := ReadResumeLocalModels(stateDir); exists {
			if len(resumeModels) == 0 && !(source.UsesLocalKit() || (source == nil && planID != "")) {
				return "", 0, false
			}
			for _, id := range resumeModels {
				if trimmed := strings.TrimSpace(id); trimmed != "" {
					candidates = append(candidates, trimmed)
				}
			}
		}
	}
	selected := source.UsesLocalKit() || (source == nil && planID != "")
	if len(candidates) == 0 && !selected {
		return "", 0, false
	}
	if len(candidates) == 0 {
		if source != nil && strings.TrimSpace(source.RuntimeModel) != "" {
			candidates = append(candidates, NormalizeLocalPiModel(source.RuntimeModel))
		}
		if trimmedPlan := strings.TrimSpace(planID); trimmedPlan != "" {
			candidates = append(candidates, trimmedPlan)
		}
	}
	if len(candidates) == 0 {
		return "", 0, true
	}
	primaryID := candidates[0]
	for _, cand := range candidates {
		est, _ := l.estimateModelMemoryBytesForID(cand)
		if est > estBytes {
			estBytes = est
			primaryID = cand
		}
	}
	// Resolve canonical ID from snapshot when candidate was a piModel selector.
	l.mu.Lock()
	if l.current != nil && l.current.Available {
		if row := l.rowByPiModelLocked(primaryID); row != nil {
			primaryID = row.ID
			if rowEst := EstimateModelMemoryBytes(*row); rowEst > estBytes {
				estBytes = rowEst
			}
		}
	}
	l.mu.Unlock()
	return primaryID, estBytes, true
}

type auxiliaryEmbeddingUnloader struct {
	backend     IdleUnloadableBackend
	servedModel string
}

func (u auxiliaryEmbeddingUnloader) HandlesModel(wire.LocalModel) bool { return true }

func (u auxiliaryEmbeddingUnloader) UnloadModel(ctx context.Context, _ string) error {
	return u.backend.UnloadModel(ctx, u.servedModel)
}

func (l *Library) auxiliaryBackendForModelUnload(modelID string) (IdleUnloadableBackend, string) {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" || len(l.backends) == 0 {
		return nil, ""
	}
	for _, backend := range l.backends {
		embProv, ok := backend.(embeddingModelsProvider)
		if !ok {
			continue
		}
		unloadable, ok := backend.(IdleUnloadableBackend)
		if !ok {
			continue
		}
		for _, em := range embProv.EmbeddingModels() {
			if strings.TrimSpace(em.ID) == trimmed || strings.TrimSpace(em.ServedModel) == trimmed {
				served := strings.TrimSpace(em.ServedModel)
				if served == "" {
					served = trimmed
				}
				return auxiliaryEmbeddingUnloader{
					backend:     unloadable,
					servedModel: served,
				}, EngineOMLX
			}
		}
	}
	return nil, ""
}
