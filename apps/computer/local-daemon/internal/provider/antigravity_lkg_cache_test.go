package provider

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func sampleEightAntigravityModels() []RuntimeModel {
	return []RuntimeModel{
		{ID: "gemini-3-pro", Label: "Gemini 3 Pro", IsDefault: true, AllowedReasoningEffort: []string{"low", "medium", "high"}, DefaultReasoningEffort: "high"},
		{ID: "gemini-3-flash", Label: "Gemini 3 Flash", AllowedReasoningEffort: []string{"none", "low", "medium", "high"}},
		{ID: "gemini-2.5-pro", Label: "Gemini 2.5 Pro", AllowedReasoningEffort: []string{"low", "medium", "high"}},
		{ID: "gemini-2.5-flash", Label: "Gemini 2.5 Flash", AllowedReasoningEffort: []string{"none", "low", "medium"}},
		{ID: "claude-sonnet-4-6", Label: "Claude Sonnet 4.6", AllowedReasoningEffort: []string{"low", "medium", "high"}},
		{ID: "claude-opus-4-6", Label: "Claude Opus 4.6", AllowedReasoningEffort: []string{"medium", "high", "max"}},
		{ID: "gpt-oss-120b", Label: "GPT-OSS 120B", AllowedReasoningEffort: []string{"low", "high", "xhigh"}},
		{ID: "gemini-2.5-flash-lite", Label: "Gemini 2.5 Flash Lite", AllowedReasoningEffort: []string{}},
	}
}

func TestAntigravityLKGCacheSurvivesTenConsecutiveTransientFailuresAndReloadsFromDisk(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
	cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

	readyDiag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		ExecutablePath: "/usr/local/bin/agy",
		Version:        "1.6.4",
		AccountKeyHash: "acct-hash-alice",
		Models:         sampleEightAntigravityModels(),
	}
	if !cache.SaveFromDiagnostic(readyDiag) {
		t.Fatal("expected SaveFromDiagnostic to persist 8 models")
	}

	// Verify 0600 permissions on disk.
	info, err := os.Stat(cache.Path())
	if err != nil {
		t.Fatalf("stat LKG cache file %q: %v", cache.Path(), err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("LKG cache file perms = %#o, want 0600", info.Mode().Perm())
	}

	// Simulate 10 consecutive transient empty-catalog failures across all transient error codes.
	transientCodes := []string{
		RuntimeErrorCodeProxyUnreachable,
		RuntimeErrorCodeCatalogUpstreamFailed,
		RuntimeErrorCodeCatalogTimeout,
		RuntimeErrorCodeCatalogEmpty,
		"RUNTIME_DIAGNOSTIC_FAILED",
	}
	for i := 0; i < 10; i++ {
		code := transientCodes[i%len(transientCodes)]
		failedDiag := RuntimeDiagnostic{
			Type:            "antigravity",
			Status:          "error",
			ExecutablePath:  "/usr/local/bin/agy",
			Version:         "1.6.4",
			AccountKeyHash:  "acct-hash-alice",
			Models:          []RuntimeModel{},
			authProbeFailed: true,
			Error: &DiagnosticError{
				Code:    code,
				Message: "Antigravity transient failure",
			},
		}
		if cache.SaveFromDiagnostic(failedDiag) {
			t.Fatalf("iteration %d: transient failure must never overwrite LKG", i)
		}
		resolved, usedLKG := cache.ReconcileAntigravityDiagnostic(failedDiag, nil, "acct-hash-alice")
		if !usedLKG {
			t.Fatalf("iteration %d (%s): expected LKG fallback to be applied", i, code)
		}
		if resolved.Status != "ready" {
			t.Fatalf("iteration %d: Status = %q, want ready", i, resolved.Status)
		}
		if len(resolved.Models) != 8 {
			t.Fatalf("iteration %d: len(Models) = %d, want 8", i, len(resolved.Models))
		}
		if resolved.Error == nil || resolved.Error.Code != RuntimeErrorCodeCatalogStale {
			t.Fatalf("iteration %d: Error = %+v, want %s", i, resolved.Error, RuntimeErrorCodeCatalogStale)
		}
		if !resolved.authProbeDegraded {
			t.Fatalf("iteration %d: expected authProbeDegraded=true", i)
		}
	}

	// Verify fresh daemon restart reloads all 8 models from disk.
	reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now.Add(time.Hour) })
	entry, ok := reloaded.Lookup("antigravity", "/usr/local/bin/agy", "1.6.4", "acct-hash-alice")
	if !ok || len(entry.Models) != 8 {
		t.Fatalf("reloaded Lookup() = (%d models, %v), want (8, true)", len(entry.Models), ok)
	}
}

func TestAntigravityLKGCacheInvalidatesOnAuthRequiredAccountSwitchExecutableChangeAndTTL(t *testing.T) {
	t.Run("authentication_required immediately purges memory and disk", func(t *testing.T) {
		stateDir := t.TempDir()
		cache := NewAntigravityLKGCache(stateDir)
		ready := RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: "/usr/local/bin/agy",
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}
		cache.SaveFromDiagnostic(ready)

		authRequired := RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "authentication_required",
			ExecutablePath: "/usr/local/bin/agy",
			Version:        "1.6.4",
			Models:         []RuntimeModel{},
			Error:          &DiagnosticError{Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Sign in required"},
		}
		out, used := cache.ReconcileAntigravityDiagnostic(authRequired, nil, "acct-hash-alice")
		if used || out.Status != "authentication_required" || len(out.Models) != 0 {
			t.Fatalf("expected auth_required not to use LKG, got used=%v diag=%+v", used, out)
		}
		if _, exists := cache.Snapshot("antigravity"); exists {
			t.Fatal("expected in-memory LKG purged on authentication_required")
		}
		if _, err := os.Stat(filepath.Join(stateDir, RuntimeCatalogLKGFilename)); !os.IsNotExist(err) {
			t.Fatalf("expected disk LKG file removed on authentication_required, stat err=%v", err)
		}
	})

	t.Run("accountKeyHash change rejects and purges old account LKG", func(t *testing.T) {
		stateDir := t.TempDir()
		cache := NewAntigravityLKGCache(stateDir)
		cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: "/usr/local/bin/agy",
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		})
		if _, ok := cache.Lookup("antigravity", "/usr/local/bin/agy", "1.6.4", "acct-hash-bob"); ok {
			t.Fatal("expected account switch to reject old account LKG")
		}
		if _, exists := cache.Snapshot("antigravity"); exists {
			t.Fatal("expected conflicting account LKG to be purged from memory")
		}
		if _, err := os.Stat(cache.Path()); !os.IsNotExist(err) {
			t.Fatalf("expected conflicting account LKG to be purged from disk, err=%v", err)
		}
	})

	t.Run("canonicalExecutable change rejects old executable LKG", func(t *testing.T) {
		stateDir := t.TempDir()
		cache := NewAntigravityLKGCache(stateDir)
		cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: "/usr/local/bin/agy",
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		})
		if _, ok := cache.Lookup("antigravity", "/opt/homebrew/bin/agy", "1.6.4", "acct-hash-alice"); ok {
			t.Fatal("expected executable change to reject old LKG")
		}
	})

	t.Run("TTL expiry (>24h) rejects expired LKG", func(t *testing.T) {
		stateDir := t.TempDir()
		now := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
		cache := NewAntigravityLKGCacheWithClock(stateDir, 24*time.Hour, func() time.Time { return now })
		cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: "/usr/local/bin/agy",
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		})

		now = now.Add(23*time.Hour + 59*time.Minute)
		if _, ok := cache.Lookup("antigravity", "/usr/local/bin/agy", "1.6.4", "acct-hash-alice"); !ok {
			t.Fatal("expected LKG to remain valid before 24h TTL")
		}

		now = now.Add(2 * time.Minute)
		if _, ok := cache.Lookup("antigravity", "/usr/local/bin/agy", "1.6.4", "acct-hash-alice"); ok {
			t.Fatal("expected LKG to expire after 24h TTL")
		}
	})
}

func TestAuthProbeGuardCapsLKGBackoffAtFiveMinutesWithoutExhaustion(t *testing.T) {
	now := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
	backoff := newRuntimeProbeBackoff()
	for _, timedOut := range []bool{true, false} {
		backoff.reset("antigravity")
		for i := 0; i < 20; i++ {
			_, delay, exhausted := backoff.recordFailureWithCap(
				"antigravity",
				timedOut,
				now,
				now.Add(100*time.Millisecond),
				15*time.Second,
				5*time.Minute,
				RuntimeCatalogLKGMaxBackoff,
				false,
			)
			if exhausted {
				t.Fatalf("timedOut=%v attempt %d: LKG-backed antigravity probe must never exhaust", timedOut, i+1)
			}
			if delay > RuntimeCatalogLKGMaxBackoff {
				t.Fatalf("timedOut=%v attempt %d: backoff delay = %v, exceeds 5m cap %v", timedOut, i+1, delay, RuntimeCatalogLKGMaxBackoff)
			}
			now = now.Add(delay + time.Second)
		}
	}
}
