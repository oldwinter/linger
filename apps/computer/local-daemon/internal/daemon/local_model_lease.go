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
	AcquireUseChecked(piModel string) (func(), bool)
	RequiresUseLease(piModel string) bool
}

type localModelDefaultResolver interface {
	ResolveDefaultLocalPiModel() string
}

const maxLocalModelLeaseAttempts = 8

var errLocalModelLeaseUnavailable = errors.New("local model is unloading, unavailable, or restarting; unable to acquire active use lease")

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

// acquireLocalModelUseForHealthyCheck obtains an active local model use lease
// for a wake_local_model=false call and confirms the target is loaded and
// healthy while holding that lease. It never returns ok=true for a known local
// model or local-targeting default selector ("", "pi-default", "default")
// without holding a real active lease.
func (d *Daemon) acquireLocalModelUseForHealthyCheck(ctx context.Context, runtimeType, model string) (func(), bool) {
	if d.localModels == nil || runtimeType != "pi" {
		return func() {}, true
	}
	guard, hasGuard := d.localModels.(localModelUnloadGuard)
	if !hasGuard {
		leaseTarget := model
		if isDefaultPiModelSelector(model) {
			if resolved, _ := d.resolveLocalModelLeaseTarget(model, nil); resolved != "" {
				leaseTarget = resolved
			}
		}
		release := d.localModels.AcquireUse(leaseTarget)
		return release, d.isLocalModelLoadedHealthy(ctx, runtimeType, leaseTarget)
	}

	isDefault := isDefaultPiModelSelector(model)
	targetModel, needsLease := d.resolveLocalModelLeaseTarget(model, guard)
	if !needsLease {
		return func() {}, true
	}
	if guard.HasPendingUnload() {
		return func() {}, false
	}
	leaseTarget := targetModel
	if !isDefault {
		leaseTarget = strings.TrimSpace(model)
	}

	release, acquired := guard.AcquireUseChecked(leaseTarget)
	if !acquired {
		// Fail closed: never allow a local-targeting call to proceed unleased.
		return func() {}, false
	}
	if !d.isLocalModelLoadedHealthy(ctx, runtimeType, leaseTarget) || (isDefault && guard.HasPendingUnload()) {
		release()
		return func() {}, false
	}
	return release, true
}

// ensureAndAcquireLocalModelUse enforces the hard lease invariant before a Pi
// Run, model_invoke, or session_compact invokes a local model: wait for any
// pending unload or engine restart transitions, resolve concrete target model
// IDs (including "" and "pi-default"), ensure the model is loaded, and loop
// (bounded) until AcquireUseChecked confirms acquired==true. Never returns a
// nil error without holding a real active lease for any local-targeting call;
// fails closed when no default local model can be resolved or leased.
func (d *Daemon) ensureAndAcquireLocalModelUse(ctx context.Context, runtimeType, model string) (func(), string, error) {
	if d.localModels == nil || runtimeType != "pi" {
		return func() {}, "", nil
	}
	guard, hasGuard := d.localModels.(localModelUnloadGuard)
	if !hasGuard {
		ensureTarget := model
		if isDefaultPiModelSelector(model) {
			if resolved, _ := d.resolveLocalModelLeaseTarget(model, nil); resolved != "" {
				ensureTarget = resolved
			}
		}
		release := d.localModels.AcquireUse(ensureTarget)
		if failureCode, err := d.ensureLocalModel(ctx, runtimeType, ensureTarget); err != nil {
			release()
			return func() {}, failureCode, err
		}
		return release, "", nil
	}

	isDefault := isDefaultPiModelSelector(model)
	for attempt := 0; attempt < maxLocalModelLeaseAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return func() {}, "", err
		}

		targetModel, needsLease := d.resolveLocalModelLeaseTarget(model, guard)
		if !needsLease {
			return func() {}, "", nil
		}
		if guard.HasPendingUnload() {
			if err := guard.WaitPendingUnloads(ctx); err != nil {
				return func() {}, "", err
			}
			targetModel, needsLease = d.resolveLocalModelLeaseTarget(model, guard)
			if !needsLease {
				return func() {}, "", nil
			}
		}

		leaseTarget := targetModel
		if !isDefault {
			leaseTarget = strings.TrimSpace(model)
		}

		release, acquired := guard.AcquireUseChecked(leaseTarget)
		if !acquired {
			if isDefault && leaseTarget == "" {
				if guard.HasPendingUnload() {
					if err := guard.WaitPendingUnloads(ctx); err != nil {
						return func() {}, "", err
					}
					continue
				}
				return func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
			}
			if failureCode, err := d.ensureLocalModel(ctx, runtimeType, leaseTarget); err != nil {
				return func() {}, failureCode, err
			}
			if guard.HasPendingUnload() {
				if err := guard.WaitPendingUnloads(ctx); err != nil {
					return func() {}, "", err
				}
				continue
			}
			release, acquired = guard.AcquireUseChecked(leaseTarget)
			if !acquired {
				if guard.HasPendingUnload() {
					if err := guard.WaitPendingUnloads(ctx); err != nil {
						return func() {}, "", err
					}
				}
				continue
			}
		} else {
			if failureCode, err := d.ensureLocalModel(ctx, runtimeType, leaseTarget); err != nil {
				release()
				return func() {}, failureCode, err
			}
			if (isDefault && guard.HasPendingUnload()) || (leaseTarget != "" && d.isLocalModelStandby(runtimeType, leaseTarget)) {
				release()
				if guard.HasPendingUnload() {
					if err := guard.WaitPendingUnloads(ctx); err != nil {
						return func() {}, "", err
					}
				}
				continue
			}
		}

		return release, "", nil
	}

	return func() {}, d.localModelUnavailableFailureCode(ctx), errLocalModelLeaseUnavailable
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
