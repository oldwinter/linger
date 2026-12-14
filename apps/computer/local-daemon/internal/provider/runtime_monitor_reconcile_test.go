package provider

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestRuntimeMonitorOnCatalogObservedReconcilesFreshProbesOnly(t *testing.T) {
	ready := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "antigravity", Status: "ready", Protocol: "acp", ExecutablePath: "/bin/agy",
		Models: []RuntimeModel{
			{ID: "gemini-4-neon", Label: "Gemini 4 Neon", AllowedReasoningEffort: []string{}},
			{ID: "gemini-4-carbon", Label: "Gemini 4 Carbon", AllowedReasoningEffort: []string{}},
		},
	}}}
	transientErr := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
		Type: "antigravity", Status: "error", Protocol: "acp", ExecutablePath: "/bin/agy",
		Error: &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "transient probe error"},
	}}}

	rejected := NewRejectedModels(nil)
	rejected.Reject("antigravity", "gemini-4-neon")

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	var probeCalls atomic.Int32
	var catalogCalls atomic.Int32
	var onChangedCalls atomic.Int32

	err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               ready,
		Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
		RefreshInterval:       10 * time.Millisecond,
		FullRefreshEveryTicks: 1,
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			switch probeCalls.Add(1) {
			case 1:
				// Transient error retained as cached ready must NOT trigger OnCatalogObserved.
				return transientErr, nil
			default:
				return ready, nil
			}
		},
		OnCatalogObserved: func(runtimeType string, observedAt time.Time, models []RuntimeModel) bool {
			catalogCalls.Add(1)
			return len(rejected.ReconcileOffered(runtimeType, observedAt, models)) > 0
		},
		OnChanged: func(next DiscoveryResult) error {
			onChangedCalls.Add(1)
			filtered := rejected.Filter(next.Diagnostics)
			if len(filtered) != 1 || len(filtered[0].Models) != 2 {
				t.Fatalf("OnChanged after reconciliation saw filtered models = %+v, want 2 models", filtered)
			}
			cancel()
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("monitor exited with %v, want context.Canceled", err)
	}
	if probeCalls.Load() < 2 {
		t.Fatalf("probeCalls = %d, want >= 2", probeCalls.Load())
	}
	if catalogCalls.Load() != 1 {
		t.Fatalf("catalogCalls = %d, want 1 (transient retained error must not invoke OnCatalogObserved)", catalogCalls.Load())
	}
	if onChangedCalls.Load() != 1 {
		t.Fatalf("onChangedCalls = %d, want 1 (reconciliation must force OnChanged despite identical unshaped diagnostics)", onChangedCalls.Load())
	}
}
