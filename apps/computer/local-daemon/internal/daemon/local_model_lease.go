package daemon

import (
	"context"
	"errors"
	"strings"

	leaselm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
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

type localModelExecutionChecker interface {
	CheckModelExecutionAllowed(piModelOrID string) error
}

const maxLocalModelLeaseAttempts = 8

var errLocalModelLeaseUnavailable = errors.New("local model is unloading, unavailable, or restarting; unable to acquire active use lease")

func (d *Daemon) checkLocalModelArbiterExecution(model string) error {
	if d == nil {
		return nil
	}
	trimmed := strings.TrimSpace(model)
	if leaselm.IsRemoteKitModel(trimmed) || leaselm.IsByokRuntimeModel(trimmed) {
		return nil
	}
	if d.localModels != nil {
		if checker, ok := d.localModels.(localModelExecutionChecker); ok {
			if err := checker.CheckModelExecutionAllowed(trimmed); err != nil {
				return err
			}
		}
	}
	if d.localMedia != nil {
		if arb := d.localMedia.Arbiter(); arb != nil {
			pinned := false
			if d.localModels != nil {
				if pc, ok := d.localModels.(localModelPinnedChecker); ok && trimmed != "" {
					pinned = pc.IsModelPinned(trimmed)
				}
			}
			if err := arb.AllowModelExecution(trimmed, pinned); err != nil {
				if code, retryable, ok := leaselm.IsMemoryArbiterError(err); ok {
					return &leaselm.LocalModelLoadError{
						Code:      code,
						ModelID:   trimmed,
						Retryable: retryable,
						Cause:     err,
					}
				}
				return err
			}
		}
	}
	return nil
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
	leasedModel, release, healthy, _ := d.acquireLocalModelUseForHealthyCheckWithArbiter(ctx, runtimeType, model)
	return leasedModel, release, healthy
}

// acquireLocalModelUseForHealthyCheckWithArbiter behaves like
// acquireLocalModelUseForHealthyCheck and additionally distinguishes a
// MemoryArbiter denial (such as an active ExclusiveLease) from a standby model
// so callers do not misclassify arbiter contention as local_model_standby.
func (d *Daemon) acquireLocalModelUseForHealthyCheckWithArbiter(ctx context.Context, runtimeType, model string) (string, func(), bool, error) {
	if d.localModels == nil || runtimeType != "pi" {
		return "", func() {}, true, nil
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
		if leaselm.IsLocalRuntimeModel(leaseTarget) || strings.HasPrefix(leaseTarget, "localmodels-omlx/") || (isDefaultPiModelSelector(model) && pinned != "") {
			if arbErr := d.checkLocalModelArbiterExecution(leaseTarget); arbErr != nil {
				return "", func() {}, false, arbErr
			}
		}
		release := d.localModels.AcquireUse(leaseTarget)
		transferred := false
		defer func() {
			if !transferred && release != nil {
				release()
			}
		}()
		healthy := d.isLocalModelLoadedHealthy(ctx, runtimeType, leaseTarget)
		if !healthy {
			return "", func() {}, false, nil
		}
		transferred = true
		return pinned, release, true, nil
	}

	isDefault := isDefaultPiModelSelector(model)
	targetModel, needsLease := d.resolveLocalModelLeaseTarget(model, guard)
	if !needsLease {
		return "", func() {}, true, nil
	}
	leaseTarget := targetModel
	if !isDefault {
		leaseTarget = strings.TrimSpace(model)
	}
	if arbErr := d.checkLocalModelArbiterExecution(leaseTarget); arbErr != nil {
		return "", func() {}, false, arbErr
	}
	if guard.HasPendingUnload() {
		return "", func() {}, false, nil
	}

	leasedModel, release, acquired := guard.AcquireUseChecked(leaseTarget)
	if !acquired && leaselm.IsRemoteKitModel(leaseTarget) {
		// Remote Kit discovery never starts or wakes an engine; probe once so a
		// healthy remote Kit can be leased even before startup restore finishes.
		if d.isLocalModelLoadedHealthy(ctx, runtimeType, leaseTarget) {
			leasedModel, release, acquired = guard.AcquireUseChecked(leaseTarget)
		}
	}
	if !acquired {
		// Re-check arbiter after a failed AcquireUseChecked to distinguish a
		// racing ExclusiveLease refusal from ordinary standby.
		if arbErr := d.checkLocalModelArbiterExecution(leaseTarget); arbErr != nil {
			return "", func() {}, false, arbErr
		}
		// Fail closed: never allow a local-targeting call to proceed unleased.
		return "", func() {}, false, nil
	}
	transferred := false
	defer func() {
		if !transferred && release != nil {
			release()
		}
	}()
	checkTarget := leasedModel
	if checkTarget == "" {
		checkTarget = leaseTarget
	}
	if arbErr := d.checkLocalModelArbiterExecution(checkTarget); arbErr != nil {
		return "", func() {}, false, arbErr
	}
	if !d.isLocalModelLoadedHealthy(ctx, runtimeType, checkTarget) ||
		!guard.IsModelLoadedReady(checkTarget) ||
		(isDefault && guard.HasPendingUnload()) {
		if arbErr := d.checkLocalModelArbiterExecution(checkTarget); arbErr != nil {
			return "", func() {}, false, arbErr
		}
		return "", func() {}, false, nil
	}
	if leasedModel == "" && !isDefaultPiModelSelector(leaseTarget) {
		leasedModel = leaseTarget
	}
	transferred = true
	return leasedModel, release, true, nil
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
		release := d.localModels.AcquireUse(ensureTarget)
		transferred := false
		defer func() {
			if !transferred && release != nil {
				release()
			}
		}()
		if failureCode, err := d.ensureLocalModel(ctx, runtimeType, ensureTarget); err != nil {
			return "", func() {}, failureCode, err
		}
		transferred = true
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

		// Execute each retry round inside a closure with per-round defer
		// cleanup so any panic inside EnsureLoaded or AcquireUseChecked never
		// leaks an active use lease.
		var (
			roundDone        bool
			roundLeasedModel string
			roundRelease     func()
			roundFailureCode string
			roundErr         error
		)
		func() {
			var (
				release     func()
				transferred bool
			)
			defer func() {
				if !transferred && release != nil {
					release()
				}
			}()

			targetModel, needsLease := d.resolveLocalModelLeaseTarget(model, guard)
			if targetModel != "" {
				lastResolvedModelID = targetModel
			}
			if !needsLease {
				if !requiredLease {
					roundDone = true
					roundRelease = func() {}
					return
				}
				// Irreversible lease invariant: once ANY attempt resolved this
				// request to a local model (including "" or "pi-default"), NEVER
				// downgrade to an unleased (noop, nil) return on retry after a
				// health failure or unload cleared the default. Attempt recovery
				// against lastResolvedModelID or fail closed.
				if lastResolvedModelID == "" {
					roundDone = true
					roundRelease = func() {}
					roundFailureCode = d.localModelUnavailableFailureCode(ctx)
					roundErr = errLocalModelLeaseUnavailable
					return
				}
				targetModel = lastResolvedModelID
			}
			requiredLease = true
			if guard.HasPendingUnload() {
				if err := guard.WaitPendingUnloads(ctx); err != nil {
					roundDone = true
					roundRelease = func() {}
					roundErr = err
					return
				}
				targetModel, needsLease = d.resolveLocalModelLeaseTarget(model, guard)
				if targetModel != "" {
					lastResolvedModelID = targetModel
				}
				if !needsLease {
					if lastResolvedModelID == "" {
						roundDone = true
						roundRelease = func() {}
						roundFailureCode = d.localModelUnavailableFailureCode(ctx)
						roundErr = errLocalModelLeaseUnavailable
						return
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

			leasedModel, acquiredRelease, acquired := guard.AcquireUseChecked(leaseTarget)
			if acquired {
				release = acquiredRelease
				if leasedModel != "" {
					lastResolvedModelID = leasedModel
				}
			}
			if !acquired {
				if isDefault && leaseTarget == "" {
					if guard.HasPendingUnload() {
						if err := guard.WaitPendingUnloads(ctx); err != nil {
							roundDone = true
							roundRelease = func() {}
							roundErr = err
							return
						}
						return
					}
					roundDone = true
					roundRelease = func() {}
					roundFailureCode = d.localModelUnavailableFailureCode(ctx)
					roundErr = errLocalModelLeaseUnavailable
					return
				}
				if failureCode, err := d.ensureLocalModel(ctx, runtimeType, leaseTarget); err != nil {
					roundDone = true
					roundRelease = func() {}
					roundFailureCode = failureCode
					roundErr = err
					return
				}
				if guard.HasPendingUnload() {
					if err := guard.WaitPendingUnloads(ctx); err != nil {
						roundDone = true
						roundRelease = func() {}
						roundErr = err
						return
					}
					return
				}
				leasedModel, acquiredRelease, acquired = guard.AcquireUseChecked(leaseTarget)
				if acquired {
					release = acquiredRelease
				}
				if !acquired {
					if arbErr := d.checkLocalModelArbiterExecution(leaseTarget); arbErr != nil {
						roundDone = true
						roundRelease = func() {}
						roundFailureCode = d.localModelUnavailableFailureCode(ctx)
						roundErr = arbErr
						return
					}
					if guard.HasPendingUnload() {
						if err := guard.WaitPendingUnloads(ctx); err != nil {
							roundDone = true
							roundRelease = func() {}
							roundErr = err
							return
						}
						return
					}
					// Ensure returned nil yet the model is STILL not loaded/ready
					// (for example an unload-only backend leaving state="idle").
					// Allow at most one retry for a concurrent completed unload
					// before failing closed.
					postEnsureNotLoadedMisses++
					if postEnsureNotLoadedMisses >= 2 {
						roundDone = true
						roundRelease = func() {}
						roundFailureCode = d.localModelUnavailableFailureCode(ctx)
						roundErr = errLocalModelLeaseUnavailable
						return
					}
					return
				}
				checkTarget := leasedModel
				if checkTarget == "" {
					checkTarget = leaseTarget
				}
				if checkTarget == "" || !guard.IsModelLoadedReady(checkTarget) {
					postEnsureNotLoadedMisses++
					if postEnsureNotLoadedMisses >= 2 {
						roundDone = true
						roundRelease = func() {}
						roundFailureCode = d.localModelUnavailableFailureCode(ctx)
						roundErr = errLocalModelLeaseUnavailable
						return
					}
					return
				}
			} else {
				ensureCheckTarget := leasedModel
				if ensureCheckTarget == "" {
					ensureCheckTarget = leaseTarget
				}
				if failureCode, err := d.ensureLocalModel(ctx, runtimeType, ensureCheckTarget); err != nil {
					roundDone = true
					roundRelease = func() {}
					roundFailureCode = failureCode
					roundErr = err
					return
				}
				// Positive readiness invariant: after health check / Refresh /
				// Ensure, strictly require IsModelLoadedReady == true instead of
				// only excluding standby. Missing rows, unavailable snapshots, or
				// non-loaded rows MUST release the stale lease and retry or fail
				// closed with activeLeases == 0.
				if (isDefault && guard.HasPendingUnload()) ||
					ensureCheckTarget == "" ||
					!guard.IsModelLoadedReady(ensureCheckTarget) {
					if guard.HasPendingUnload() {
						if err := guard.WaitPendingUnloads(ctx); err != nil {
							roundDone = true
							roundRelease = func() {}
							roundErr = err
							return
						}
						return
					}
					postEnsureNotLoadedMisses++
					if postEnsureNotLoadedMisses >= 2 {
						roundDone = true
						roundRelease = func() {}
						roundFailureCode = d.localModelUnavailableFailureCode(ctx)
						roundErr = errLocalModelLeaseUnavailable
						return
					}
					return
				}
			}

			if leasedModel == "" && !isDefaultPiModelSelector(leaseTarget) {
				leasedModel = leaseTarget
			}
			transferred = true
			roundDone = true
			roundLeasedModel = leasedModel
			roundRelease = release
		}()

		if roundDone {
			return roundLeasedModel, roundRelease, roundFailureCode, roundErr
		}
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
