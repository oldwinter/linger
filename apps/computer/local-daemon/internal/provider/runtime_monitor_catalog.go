package provider

import (
	"slices"
	"time"
)

// observeReadyCatalogs invokes callback for each fresh, non-degraded "ready"
// diagnostic with models in observed (filtered by onlyTypes when non-empty).
// It returns true if alreadyReconciled is true or any callback call reports
// that externally filtered catalog visibility changed.
func observeReadyCatalogs(
	callback func(runtimeType string, observedAt time.Time, models []RuntimeModel) bool,
	observed []RuntimeDiagnostic,
	onlyTypes []string,
	startedAt time.Time,
	alreadyReconciled bool,
) bool {
	if callback == nil || startedAt.IsZero() {
		return alreadyReconciled
	}
	reconciled := alreadyReconciled
	for _, diagnostic := range observed {
		if len(onlyTypes) > 0 && !slices.Contains(onlyTypes, diagnostic.Type) {
			continue
		}
		if diagnostic.Status != "ready" || diagnostic.authProbeDegraded || diagnostic.AccountObservationCached || diagnostic.AccountIdentityInconclusive || diagnostic.ModelCatalogError != "" || len(diagnostic.Models) == 0 {
			continue
		}
		if callback(diagnostic.Type, startedAt, slices.Clone(diagnostic.Models)) {
			reconciled = true
		}
	}
	return reconciled
}

func observeReadyCatalogsByRuntime(
	callback func(runtimeType string, observedAt time.Time, models []RuntimeModel) bool,
	observed []RuntimeDiagnostic,
	observedByType map[string]time.Time,
	alreadyReconciled bool,
) bool {
	reconciled := alreadyReconciled
	for kind, observedAt := range observedByType {
		reconciled = observeReadyCatalogs(callback, observed, []string{kind}, observedAt, reconciled)
	}
	return reconciled
}

func recordAuthCatalogObservation(
	observed map[string]time.Time,
	runtimeType string,
	probeStarted time.Time,
	models []RuntimeModel,
) map[string]time.Time {
	if len(models) == 0 {
		return observed
	}
	if observed == nil {
		observed = make(map[string]time.Time)
	}
	observed[runtimeType] = probeStarted
	return observed
}

func captureAntigravityRefreshGeneration(read func() uint64) uint64 {
	if read == nil {
		return 0
	}
	return read()
}

func settleAntigravityUrgentRefresh(
	settle func(seq uint64, freshReady bool),
	fresh bool,
	seq uint64,
	diagnostics []RuntimeDiagnostic,
) {
	if !fresh || seq == 0 || settle == nil {
		return
	}
	agy := findRuntimeDiagnostic(diagnostics, "antigravity")
	settle(seq, agy != nil && agy.Status == "ready")
}
