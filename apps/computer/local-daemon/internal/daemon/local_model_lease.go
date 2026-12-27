package daemon

import (
	"context"
	"errors"
	"strings"

	leaselm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

type localModelUnloadGuard interface {
	HasPendingUnload() bool
	WaitPendingUnloads(ctx context.Context) error
	AcquireUseChecked(piModel string) (string, func(), bool)
	RequiresUseLease(piModel string) bool
	IsModelLoadedReady(piModel string) bool
}

type localModelDefaultResolver interface {
	ResolveDefaultLocalPiModel() string
}

type localModelWakeChecker interface {
	CanWakeModel(piModel string) bool
}

const maxLocalModelLeaseAttempts = 8

var errLocalModelLeaseUnavailable = errors.New("local model is unloading, unavailable, or restarting; unable to acquire active use lease")

type localModelArbiterBlockedError struct {
	admissionErr *multimodal.LLMAdmissionError
	loadErr      *leaselm.LocalModelLoadError
	cause        error
}

func (e *localModelArbiterBlockedError) Error() string {
	if e == nil {
		return ""
	}
	if e.admissionErr != nil {
		return e.admissionErr.Error()
	}
	if e.cause != nil {
		return e.cause.Error()
	}
	if e.loadErr != nil {
		return e.loadErr.Error()
	}
	return ""
}

func (e *localModelArbiterBlockedError) Unwrap() []error {
	if e == nil {
		return nil
	}
	var out []error
	if e.admissionErr != nil {
		out = append(out, e.admissionErr)
	} else if e.cause != nil {
		out = append(out, e.cause)
	}
	if e.loadErr != nil {
		out = append(out, e.loadErr)
	}
	return out
}

func (d *Daemon) localModelArbiter() *multimodal.MemoryArbiter {
	if d == nil || d.localMedia == nil {
		return nil
	}
	return d.localMedia.Arbiter()
}

func (d *Daemon) isKnownLocalModelInSnapshot(piModel string) bool {
	trimmed := strings.TrimSpace(piModel)
	if trimmed == "" || d == nil || d.localModels == nil {
		return false
	}
	snapReader, ok := d.localModels.(localModelSnapshotReader)
	if !ok {
		return false
	}
	snap := snapReader.Snapshot()
	if snap == nil || !snap.Available {
		return false
	}
	normalized := leaselm.NormalizeLocalPiModel(trimmed)
	for _, row := range snap.Models {
		if row.ID == trimmed || row.PiModel == trimmed ||
			(normalized != "" && leaselm.NormalizeLocalPiModel(row.PiModel) == normalized) {
			return true
		}
	}
	return false
}

func (d *Daemon) resolveLocalModelArbiterRequest(piModel string, forceNotLoaded, disallowResidentEvict bool) multimodal.LLMAdmissionRequest {
	trimmed := strings.TrimSpace(piModel)
	normalized := leaselm.NormalizeLocalPiModel(trimmed)
	req := multimodal.LLMAdmissionRequest{
		ModelID:               normalized,
		DisallowResidentEvict: disallowResidentEvict,
	}
	if d == nil || d.localModels == nil {
		if forceNotLoaded {
			req.AlreadyLoaded = false
		}
		return req
	}
	matchedSnapshot := false
	if snapReader, ok := d.localModels.(localModelSnapshotReader); ok {
		if snap := snapReader.Snapshot(); snap != nil && snap.Available {
			for _, row := range snap.Models {
				if (normalized != "" && leaselm.NormalizeLocalPiModel(row.PiModel) == normalized) ||
					(trimmed != "" && (row.ID == trimmed || row.PiModel == trimmed)) {
					if row.ID != "" {
						req.ModelID = row.ID
					}
					req.EstimatedBytes = row.MemoryBytes
					if req.EstimatedBytes == 0 && row.MinimumMemoryBytes != nil {
						req.EstimatedBytes = *row.MinimumMemoryBytes
					}
					req.AlreadyLoaded = row.State == "loaded"
					matchedSnapshot = true
					break
				}
			}
		}
	}
	if !matchedSnapshot && trimmed != "" {
		req.AlreadyLoaded = !d.localModels.WillLoad(trimmed) && !d.localModels.IsStandbyModel(trimmed)
	}
	if forceNotLoaded {
		req.AlreadyLoaded = false
	}
	return req
}

func (d *Daemon) admitLocalModelWithArbiter(
	ctx context.Context,
	piModel string,
	forceNotLoaded bool,
	disallowResidentEvict bool,
) (*multimodal.LLMAdmission, string, error) {
	arbiter := d.localModelArbiter()
	if arbiter == nil {
		return nil, "", nil
	}
	req := d.resolveLocalModelArbiterRequest(piModel, forceNotLoaded, disallowResidentEvict)
	admission, err := arbiter.AdmitLLM(ctx, req)
	if err == nil {
		return admission, "", nil
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, "", err
	}
	modelID := req.ModelID
	if modelID == "" {
		modelID = strings.TrimSpace(piModel)
	}
	var admErr *multimodal.LLMAdmissionError
	if errors.As(err, &admErr) {
		code := admErr.Code
		if code == "" {
			code = leaselm.CodeLoadFailed
		}
		return nil, d.localModelUnavailableFailureCode(ctx), &localModelArbiterBlockedError{
			admissionErr: admErr,
			loadErr:      &leaselm.LocalModelLoadError{Code: code, ModelID: modelID},
			cause:        err,
		}
	}
	return nil, d.localModelUnavailableFailureCode(ctx), &localModelArbiterBlockedError{
		loadErr: &leaselm.LocalModelLoadError{Code: leaselm.CodeLoadFailed, ModelID: modelID},
		cause:   err,
	}
}

func isDefaultPiModelSelector(model string) bool {
	trimmed := strings.TrimSpace(model)
	return trimmed == "" || trimmed == "pi-default" || trimmed == "default"
}

// resolveLocalModelLeaseTarget resolves whether a Pi selector targets a local
// library model and, for empty / "pi-default" / "default" selectors, resolves
// the concrete local model ID to ensure and lease.
func (d *Daemon) resolveLocalModelLeaseTarget(model string, guard localModelUnloadGuard) (resolvedModel string, needsLease bool) {
	trimmed := strings.TrimSpace(model)
	if !isDefaultPiModelSelector(trimmed) {
		if guard != nil {
			return trimmed, guard.RequiresUseLease(trimmed)
		}
		return trimmed, leaselm.IsLocalRuntimeModel(trimmed)
	}

	piDefault := leaselm.ManagedPiDefaultModel(d.localModelsStateDir)
	if leaselm.IsLocalRuntimeModel(piDefault) {
		return leaselm.NormalizeLocalPiModel(piDefault), true
	}

	gwMode := ""
	if d.modelSource != nil {
		gwMode = d.modelSource.GatewayMode("pi")
	}
	overlay := leaselm.ReadOverlay(d.localModelsStateDir)
	if gwMode == "local" || (overlay != nil && overlay.Mode == "local") {
		if overlay != nil && leaselm.IsLocalRuntimeModel(overlay.RuntimeModel) {
			return leaselm.NormalizeLocalPiModel(overlay.RuntimeModel), true
		}
		if resolver, ok := d.localModels.(localModelDefaultResolver); ok {
			if resolved := strings.TrimSpace(resolver.ResolveDefaultLocalPiModel()); resolved != "" {
				return resolved, true
			}
		}
		// Explicitly configured in local mode: still require a lease so calls
		// fail closed if no local default model can be resolved or loaded.
		return "", true
	}
	if gwMode == "byok" || (overlay != nil && overlay.Mode != "" && overlay.Mode != "local") || piDefault != "" {
		return "", false
	}

	if resolver, ok := d.localModels.(localModelDefaultResolver); ok {
		if resolved := strings.TrimSpace(resolver.ResolveDefaultLocalPiModel()); resolved != "" {
			return resolved, true
		}
	}
	if guard != nil && (guard.HasPendingUnload() || guard.RequiresUseLease("") || guard.RequiresUseLease("pi-default")) {
		return "", true
	}
	return "", false
}

func (d *Daemon) hasLocalModelUnloadGuard() bool {
	if d.localModels == nil {
		return false
	}
	_, ok := d.localModels.(localModelUnloadGuard)
	return ok
}

func (d *Daemon) localModelUnavailableFailureCode(ctx context.Context) string {
	unavailableSupported := d.localModelUnavailable.Load()
	if snap, hasSnap := acceptedLocalModelFeaturesFromContext(ctx); hasSnap {
		unavailableSupported = snap.unavailable
	}
	if unavailableSupported {
		return "local_model_unavailable"
	}
	return "model_unavailable"
}

// canWakeDefaultLocalModel reports whether a Pi request with empty model and
// wake_local_model=true has a resolvable wakeable local default model (or a
// pending unload/restart transition) and should enter the unified lease/wake
// flow even when Pi's catalog currently reports LibraryOnly=true.
func (d *Daemon) canWakeDefaultLocalModel() bool {
	if d.localModels == nil {
		return false
	}
	guard, _ := d.localModels.(localModelUnloadGuard)
	targetModel, needsLease := d.resolveLocalModelLeaseTarget("", guard)
	if !needsLease {
		return false
	}
	if guard != nil && guard.HasPendingUnload() {
		return true
	}
	if targetModel == "" {
		return false
	}
	if checker, ok := d.localModels.(localModelWakeChecker); ok {
		return checker.CanWakeModel(targetModel)
	}
	return true
}

// acquireLocalModelUseForHealthyCheck obtains an active local model use lease
// for a wake_local_model=false call, pins the concrete leased model ID, and
// confirms the target is loaded and healthy while holding that lease. It never
// returns ok=true for a known local model or local-targeting default selector
// ("", "pi-default", "default") without holding a real active lease.
func (d *Daemon) acquireLocalModelUseForHealthyCheck(ctx context.Context, runtimeType, model string) (string, func(), bool) {
	if d.localModels == nil || runtimeType != "pi" {
		return "", func() {}, true
	}
	guard, hasGuard := d.localModels.(localModelUnloadGuard)
	if !hasGuard {
		leaseTarget := model
		pinned := ""
		if isDefaultPiModelSelector(model) {
			if resolved, _ := d.resolveLocalModelLeaseTarget(model, nil); resolved != "" {
				leaseTarget = resolved
				pinned = resolved
			}
		}
		isLocalTarget := leaselm.IsLocalRuntimeModel(leaseTarget) ||
			(isDefaultPiModelSelector(model) && pinned != "") ||
			d.isKnownLocalModelInSnapshot(leaseTarget)
		if isLocalTarget {
			adm, _, err := d.admitLocalModelWithArbiter(ctx, leaseTarget, false, true)
			if err != nil {
				return "", func() {}, false
			}
			defer adm.Release()
		}
		release := d.localModels.AcquireUse(leaseTarget)
		return pinned, release, d.isLocalModelLoadedHealthy(ctx, runtimeType, leaseTarget)
	}

	isDefault := isDefaultPiModelSelector(model)
	targetModel, needsLease := d.resolveLocalModelLeaseTarget(model, guard)
	if !needsLease {
		return "", func() {}, true
	}
	if guard.HasPendingUnload() {
		return "", func() {}, false
	}
	leaseTarget := targetModel
	if !isDefault {
		leaseTarget = strings.TrimSpace(model)
	}
	adm, _, admErr := d.admitLocalModelWithArbiter(ctx, leaseTarget, false, true)
	if admErr != nil {
		return "", func() {}, false
	}
	defer adm.Release()

	leasedModel, release, acquired := guard.AcquireUseChecked(leaseTarget)
	if !acquired {
		// Fail closed: never allow a local-targeting call to proceed unleased.
		return "", func() {}, false
	}
	checkTarget := leasedModel
	if checkTarget == "" {
		checkTarget = leaseTarget
	}
	if !d.isLocalModelLoadedHealthy(ctx, runtimeType, checkTarget) ||
		!guard.IsModelLoadedReady(checkTarget) ||
		(isDefault && guard.HasPendingUnload()) {
		release()
		return "", func() {}, false
	}
	if leasedModel == "" && !isDefaultPiModelSelector(leaseTarget) {
		leasedModel = leaseTarget
	}
	return leasedModel, release, true
}

// ensureAndAcquireLocalModelUse enforces the hard lease invariant before a Pi
// Run, model_invoke, or session_compact invokes a local model: wait for any
// pending unload or engine restart transitions, resolve concrete target model
// IDs (including "" and "pi-default"), ensure the model is loaded, and loop
// (bounded) until AcquireUseChecked confirms acquired==true on a truly loaded
// model. Returns the concrete pinned leased model ID so downstream Pi launches
// pass --model <leasedModel> and cannot drift if the default model changes.
// Never returns a nil error without holding a real active lease for any
// local-targeting call; fails closed if Ensure leaves the model unloaded.
func (d *Daemon) ensureAndAcquireLocalModelUse(ctx context.Context, runtimeType, model string) (string, func(), string, error) {
	if d.localModels == nil || runtimeType != "pi" {
		return "", func() {}, "", nil
	}
	guard, hasGuard := d.localModels.(localModelUnloadGuard)
	if !hasGuard {
		ensureTarget := model
		pinned := ""
		if isDefaultPiModelSelector(model) {
			if resolved, _ := d.resolveLocalModelLeaseTarget(model, nil); resolved != "" {
				ensureTarget = resolved
				pinned = resolved
			}
		}
		isLocalTarget := leaselm.IsLocalRuntimeModel(ensureTarget) ||
			(isDefaultPiModelSelector(model) && pinned != "") ||
			d.willLoadLocalModel(runtimeType, ensureTarget) ||
			d.isLocalModelStandby(runtimeType, ensureTarget) ||
			d.isKnownLocalModelInSnapshot(ensureTarget)
		if isLocalTarget {
			adm, failureCode, err := d.admitLocalModelWithArbiter(ctx, ensureTarget, false, false)
			if err != nil {
				return "", func() {}, failureCode, err
			}
			defer adm.Release()
		}
		release := d.localModels.AcquireUse(ensureTarget)
		if failureCode, err := d.ensureLocalModel(ctx, runtimeType, ensureTarget); err != nil {
			release()
			return "", func() {}, failureCode, err
		}
		return pinned, release, "", nil
	}

	isDefault := isDefaultPiModelSelector(model)
	postEnsureNotLoadedMisses := 0
	requiredLease := false
	lastResolvedModelID := ""
	for attempt := 0; attempt < maxLocalModelLeaseAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return "", func() {}, "", err
		}

		targetModel, needsLease := d.resolveLocalModelLeaseTarget(model, guard)
		if targetModel != "" {
			lastResolvedModelID = targetModel
		}
		if !needsLease {
			if !requiredLease {
				return "", func() {}, "", nil
			}
			// Irreversible lease invariant: once ANY attempt resolved this
			// request to a local model (including "" or "pi-default"), NEVER
			// downgrade to an unleased (noop, nil) return on retry after a
			// health failure or unload cleared the default. Attempt recovery
			// against lastResolvedModelID or fail closed.
			if lastResolvedModelID == "" {
				return "", func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
			}
			targetModel = lastResolvedModelID
		}
		requiredLease = true
		if guard.HasPendingUnload() {
			if err := guard.WaitPendingUnloads(ctx); err != nil {
				return "", func() {}, "", err
			}
			targetModel, needsLease = d.resolveLocalModelLeaseTarget(model, guard)
			if targetModel != "" {
				lastResolvedModelID = targetModel
			}
			if !needsLease {
				if lastResolvedModelID == "" {
					return "", func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
				}
				targetModel = lastResolvedModelID
			}
		}

		leaseTarget := targetModel
		if !isDefault {
			leaseTarget = strings.TrimSpace(model)
		} else if leaseTarget == "" {
			leaseTarget = lastResolvedModelID
		}

		leasedModel, release, acquired := guard.AcquireUseChecked(leaseTarget)
		if acquired && leasedModel != "" {
			lastResolvedModelID = leasedModel
		}
		if !acquired {
			if isDefault && leaseTarget == "" {
				if guard.HasPendingUnload() {
					if err := guard.WaitPendingUnloads(ctx); err != nil {
						return "", func() {}, "", err
					}
					continue
				}
				return "", func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
			}
			adm, admFailureCode, admErr := d.admitLocalModelWithArbiter(ctx, leaseTarget, true, false)
			if admErr != nil {
				return "", func() {}, admFailureCode, admErr
			}
			failureCode, err := d.ensureLocalModel(ctx, runtimeType, leaseTarget)
			if err != nil {
				adm.Release()
				return "", func() {}, failureCode, err
			}
			if guard.HasPendingUnload() {
				adm.Release()
				if err := guard.WaitPendingUnloads(ctx); err != nil {
					return "", func() {}, "", err
				}
				continue
			}
			leasedModel, release, acquired = guard.AcquireUseChecked(leaseTarget)
			adm.Release()
			if !acquired {
				if guard.HasPendingUnload() {
					if err := guard.WaitPendingUnloads(ctx); err != nil {
						return "", func() {}, "", err
					}
					continue
				}
				// Ensure returned nil yet the model is STILL not loaded/ready
				// (for example an unload-only backend leaving state="idle").
				// Allow at most one retry for a concurrent completed unload
				// before failing closed.
				postEnsureNotLoadedMisses++
				if postEnsureNotLoadedMisses >= 2 {
					return "", func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
				}
				continue
			}
			checkTarget := leasedModel
			if checkTarget == "" {
				checkTarget = leaseTarget
			}
			if checkTarget == "" || !guard.IsModelLoadedReady(checkTarget) {
				release()
				postEnsureNotLoadedMisses++
				if postEnsureNotLoadedMisses >= 2 {
					return "", func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
				}
				continue
			}
		} else {
			ensureCheckTarget := leasedModel
			if ensureCheckTarget == "" {
				ensureCheckTarget = leaseTarget
			}
			adm, admFailureCode, admErr := d.admitLocalModelWithArbiter(ctx, ensureCheckTarget, false, false)
			if admErr != nil {
				release()
				return "", func() {}, admFailureCode, admErr
			}
			failureCode, err := d.ensureLocalModel(ctx, runtimeType, ensureCheckTarget)
			adm.Release()
			if err != nil {
				release()
				return "", func() {}, failureCode, err
			}
			// Positive readiness invariant: after health check / Refresh /
			// Ensure, strictly require IsModelLoadedReady == true instead of
			// only excluding standby. Missing rows, unavailable snapshots, or
			// non-loaded rows MUST release the stale lease and retry or fail
			// closed with activeLeases == 0.
			if (isDefault && guard.HasPendingUnload()) ||
				ensureCheckTarget == "" ||
				!guard.IsModelLoadedReady(ensureCheckTarget) {
				release()
				if guard.HasPendingUnload() {
					if err := guard.WaitPendingUnloads(ctx); err != nil {
						return "", func() {}, "", err
					}
					continue
				}
				postEnsureNotLoadedMisses++
				if postEnsureNotLoadedMisses >= 2 {
					return "", func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
				}
				continue
			}
		}

		if leasedModel == "" && !isDefaultPiModelSelector(leaseTarget) {
			leasedModel = leaseTarget
		}
		return leasedModel, release, "", nil
	}

	return "", func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
}

// isLocalModelLoadedHealthy reports whether a Pi Runtime model_invoke with
// wake_local_model=false can run without loading a standby local model or
// racing with a model currently reserved for unloading.
func (d *Daemon) isLocalModelLoadedHealthy(ctx context.Context, runtimeType, model string) bool {
	if d.localModels == nil || runtimeType != "pi" {
		return true
	}
	trimmed := strings.TrimSpace(model)
	if trimmed == "" {
		if guard, ok := d.localModels.(localModelUnloadGuard); ok {
			return !guard.HasPendingUnload()
		}
		return true
	}
	if isDefaultPiModelSelector(trimmed) {
		guard, _ := d.localModels.(localModelUnloadGuard)
		resolved, needsLease := d.resolveLocalModelLeaseTarget(trimmed, guard)
		if !needsLease {
			return true
		}
		if guard != nil && guard.HasPendingUnload() {
			return false
		}
		if resolved != "" {
			return d.localModels.IsLoadedHealthy(ctx, resolved)
		}
		return false
	}
	return d.localModels.IsLoadedHealthy(ctx, trimmed)
}
