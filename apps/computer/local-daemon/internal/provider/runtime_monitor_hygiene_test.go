package provider

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

func TestMonitorInconclusiveAntigravityFingerprintDoesNotTriggerCredentialChange(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	var step atomic.Int32
	var credChanges atomic.Int32
	var discoverCalls atomic.Int32

	initial := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: "/usr/bin/agy",
			CheckedAt:      time.Now(),
		}},
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       10 * time.Millisecond,
			FullRefreshEveryTicks: 100,
			ReadyRefreshInterval:  time.Hour,
			AntigravityCredentialFingerprintChecked: func(map[string]string) (string, bool) {
				n := step.Add(1)
				switch {
				case n == 1:
					return "acct-A", false
				case n <= 4:
					// Simulate repeated transient macOS Keychain timeouts.
					return "", true
				case n <= 6:
					// Keychain recovers with the exact same account.
					return "acct-A", false
				default:
					cancel()
					return "acct-A", false
				}
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				discoverCalls.Add(1)
				return initial, nil
			},
			OnCredentialsChanged: func(string) {
				credChanges.Add(1)
			},
			OnChanged: func(DiscoveryResult) error {
				return nil
			},
		})
	}()

	select {
	case <-errCh:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("timed out waiting for monitor")
	}

	if credChanges.Load() != 0 {
		t.Fatalf("expected 0 OnCredentialsChanged calls on inconclusive Keychain timeouts, got %d", credChanges.Load())
	}
	if discoverCalls.Load() != 0 {
		t.Fatalf("expected 0 forced discovery calls on inconclusive Keychain timeouts, got %d", discoverCalls.Load())
	}
}

func TestMonitorSkipsRoutineProbesWhenBusyUnderMemoryPressure(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	var pressure atomic.Value
	pressure.Store("warning")
	var discoverCalls atomic.Int32

	initial := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{{
			Type:           "codex",
			Status:         "ready",
			ExecutablePath: "/usr/bin/codex",
			CheckedAt:      time.Now().Add(-time.Hour),
		}},
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"codex"}},
			RefreshInterval:       10 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			RuntimeBusy:           func() bool { return true },
			MemoryPressure:        func() string { return pressure.Load().(string) },
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				if discoverCalls.Add(1) >= 1 {
					cancel()
				}
				return initial, nil
			},
			OnChanged: func(DiscoveryResult) error {
				return nil
			},
		})
	}()

	// While busy under warning pressure, routine probes must be skipped.
	time.Sleep(80 * time.Millisecond)
	if got := discoverCalls.Load(); got != 0 {
		cancel()
		t.Fatalf("expected 0 routine probes while busy under warning memory pressure, got %d", got)
	}

	// Once pressure returns to normal, routine probes resume.
	pressure.Store("normal")
	select {
	case <-errCh:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("expected routine probes to resume once pressure returned to normal")
	}
	if discoverCalls.Load() == 0 {
		t.Fatal("expected at least 1 probe after pressure returned to normal")
	}
}
