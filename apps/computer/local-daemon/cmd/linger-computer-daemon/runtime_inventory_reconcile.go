package main

import (
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

// runtimeSupportsCatalogReconciliation reports whether a Runtime's live
// discovery probe fetches an authoritative, non-cached per-account model
// catalog rather than a static or disk-cached list that may still advertise
// tier-restricted models refused at turn time.
func runtimeSupportsCatalogReconciliation(runtimeType string) bool {
	return runtimeType == "antigravity"
}

func (i *runtimeInventory) captureRejectionSnapshot(runtimeType string) provider.RejectionSnapshot {
	if i == nil || i.rejected == nil {
		return provider.RejectionSnapshot{}
	}
	return i.rejected.Snapshot(runtimeType)
}

// reject runs on the Operation terminal path, so it publishes asynchronously.
func (i *runtimeInventory) reject(runtimeType, modelID string) {
	i.rejected.Reject(runtimeType, modelID)
	i.afterModelRejected(runtimeType, modelID)
}

// rejectWithSnapshot records a model refusal only when the Runtime's
// credential generation and fingerprint still match the operation start
// snapshot, ignoring late refusals after an account switch.
func (i *runtimeInventory) rejectWithSnapshot(runtimeType, modelID string, start provider.RejectionSnapshot) {
	if i == nil || i.rejected == nil {
		return
	}
	if !i.rejected.RejectIfCurrent(runtimeType, modelID, start) {
		slog.Info("runner.runtime_model.rejection_ignored_stale", "runtime_type", runtimeType, "model", modelID)
		return
	}
	i.afterModelRejected(runtimeType, modelID)
}

func (i *runtimeInventory) afterModelRejected(runtimeType, modelID string) {
	slog.Info("runner.runtime_model.rejected", "runtime_type", runtimeType, "model", modelID)
	if i.onRejected != nil && runtimeSupportsCatalogReconciliation(runtimeType) && i.hasCachedModel(runtimeType, modelID) {
		i.onRejected(runtimeType)
	}
	go i.republish()
}

func (i *runtimeInventory) hasCachedModel(runtimeType, modelID string) bool {
	i.mu.Lock()
	defer i.mu.Unlock()
	for _, diagnostic := range i.diagnostics {
		if diagnostic.Type != runtimeType {
			continue
		}
		for _, model := range diagnostic.Models {
			if model.ID == modelID {
				return true
			}
		}
	}
	return false
}

// reconcileOffered clears previously rejected models for runtimeType when a
// real, non-cached ready probe started strictly after rejection reports them
// available again. Never call this from visibleDiagnosticsLocked or cached
// snapshot broadcasts.
func (i *runtimeInventory) reconcileOffered(runtimeType string, observedAt time.Time, offered []provider.RuntimeModel) bool {
	if i == nil || i.rejected == nil || !runtimeSupportsCatalogReconciliation(runtimeType) {
		return false
	}
	reconciled := i.rejected.ReconcileOffered(runtimeType, observedAt, offered)
	for _, modelID := range reconciled {
		slog.Info("runner.runtime_model.reconciled", "runtime_type", runtimeType, "model", modelID)
	}
	return len(reconciled) > 0
}

func (i *runtimeInventory) reconcileDiscovery(observedAt time.Time, diagnostics []provider.RuntimeDiagnostic) bool {
	if i == nil || i.rejected == nil || observedAt.IsZero() {
		return false
	}
	reconciled := false
	for _, diagnostic := range diagnostics {
		if diagnostic.Status != "ready" || diagnostic.AccountIdentityInconclusive || diagnostic.AccountObservationCached || diagnostic.ModelCatalogError != "" || len(diagnostic.Models) == 0 {
			continue
		}
		if i.reconcileOffered(diagnostic.Type, observedAt, diagnostic.Models) {
			reconciled = true
		}
	}
	return reconciled
}

func (i *runtimeInventory) republish() {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.ctx == nil {
		return
	}
	if err := i.publishLocked(i.ctx, false); err != nil {
		slog.Warn("Runtime model catalog refresh failed", "error", err)
	}
}
