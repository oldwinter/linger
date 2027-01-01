package provider

import (
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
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

func TestAntigravityLKGCacheApplyFallbackHoldsLockAcrossLookupAndBuild(t *testing.T) {
	type applyResult struct {
		fb   RuntimeDiagnostic
		used bool
	}
	type hookSnapshot struct {
		fallback      RuntimeDiagnostic
		lookupEntry   RuntimeCatalogLKGEntry
		liveEntry     RuntimeCatalogLKGEntry
		lockStillHeld bool
	}

	makeTransientDiag := func(execPath string) RuntimeDiagnostic {
		return RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    execPath,
			Version:           "1.6.4",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "catalog timed out"},
		}
	}

	t.Run("blocks concurrent Invalidate until fallback build finishes and unlocks", func(t *testing.T) {
		stateDir := t.TempDir()
		execPath := filepath.Join(stateDir, "bin", "agy")
		now := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

		aliceModels := []RuntimeModel{
			{ID: "gemini-3-pro-alice", Label: "Gemini 3 Pro Alice", AllowedReasoningEffort: []string{"low", "high"}},
		}
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         aliceModels,
		}) {
			t.Fatal("expected SaveFromDiagnostic to persist Alice LKG entry")
		}

		hookEntered := make(chan hookSnapshot, 1)
		releaseHook := make(chan struct{})
		applyDone := make(chan applyResult, 1)
		released := false
		t.Cleanup(func() {
			if !released {
				close(releaseHook)
				<-applyDone
			}
			cache.setTestAfterLookupLockedHook(nil)
		})

		cache.setTestAfterLookupLockedHook(func(fallback RuntimeDiagnostic, lookupEntry, liveEntry RuntimeCatalogLKGEntry) {
			lockStillHeld := !cache.mu.TryLock()
			if !lockStillHeld {
				cache.mu.Unlock()
			}
			hookEntered <- hookSnapshot{
				fallback:      fallback,
				lookupEntry:   cloneRuntimeCatalogLKGEntry(lookupEntry),
				liveEntry:     cloneRuntimeCatalogLKGEntry(liveEntry),
				lockStillHeld: lockStillHeld,
			}
			<-releaseHook
		})

		go func() {
			fb, used := cache.ApplyFallback(makeTransientDiag(execPath), "acct-hash-alice")
			applyDone <- applyResult{fb: fb, used: used}
		}()

		var snap hookSnapshot
		select {
		case snap = <-hookEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ApplyFallback post-build hook")
		}
		if !snap.lockStillHeld {
			t.Fatal("expected c.mu to remain locked inside post-build hook before ApplyFallback unlocks")
		}
		if cache.mu.TryLock() {
			cache.mu.Unlock()
			t.Fatal("expected external c.mu.TryLock() to fail while ApplyFallback is paused in post-build hook")
		}
		if snap.fallback.Status != "ready" || snap.fallback.AccountKeyHash != "acct-hash-alice" ||
			snap.fallback.Error == nil || snap.fallback.Error.Code != RuntimeErrorCodeCatalogStale {
			t.Fatalf("post-build hook observed unbuilt fallback diagnostic: %+v", snap.fallback)
		}
		if !reflect.DeepEqual(snap.fallback.Models, snap.lookupEntry.Models) ||
			!reflect.DeepEqual(snap.lookupEntry.Models, snap.liveEntry.Models) {
			t.Fatalf("post-build hook models mismatch: fb=%+v lookup=%+v live=%+v",
				snap.fallback.Models, snap.lookupEntry.Models, snap.liveEntry.Models)
		}

		mutatorStarted := make(chan struct{})
		mutatorDone := make(chan struct{})
		go func() {
			close(mutatorStarted)
			cache.Invalidate("antigravity")
			close(mutatorDone)
		}()
		<-mutatorStarted

		select {
		case <-mutatorDone:
			t.Fatal("concurrent Invalidate completed while ApplyFallback still held c.mu")
		case <-time.After(30 * time.Millisecond):
		}

		released = true
		close(releaseHook)

		var res applyResult
		select {
		case res = <-applyDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ApplyFallback to return")
		}
		select {
		case <-mutatorDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for blocked Invalidate to finish after ApplyFallback unlocked")
		}
		cache.setTestAfterLookupLockedHook(nil)

		if !res.used {
			t.Fatal("expected ApplyFallback to return used=true")
		}
		if !reflect.DeepEqual(res.fb, snap.fallback) {
			t.Fatalf("returned fallback diagnostic differs from post-build hook diagnostic:\ngot:  %+v\nwant: %+v", res.fb, snap.fallback)
		}
		if _, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-alice"); ok {
			t.Fatal("expected subsequent Lookup to observe invalidated state")
		}
		if _, exists := cache.Snapshot("antigravity"); exists {
			t.Fatal("expected in-memory LKG cache to be empty after concurrent Invalidate")
		}
		if _, err := os.Stat(cache.Path()); !os.IsNotExist(err) {
			t.Fatalf("expected disk LKG file removed after concurrent Invalidate, stat err=%v", err)
		}
	})

	t.Run("blocks concurrent cross-account SaveFromDiagnostic until fallback build finishes and unlocks", func(t *testing.T) {
		stateDir := t.TempDir()
		execPath := filepath.Join(stateDir, "bin", "agy")
		now := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

		aliceModels := []RuntimeModel{
			{ID: "gemini-3-pro-alice", Label: "Gemini 3 Pro Alice", AllowedReasoningEffort: []string{"low", "high"}},
		}
		bobModels := []RuntimeModel{
			{ID: "gemini-3-pro-bob", Label: "Gemini 3 Pro Bob", AllowedReasoningEffort: []string{"medium"}},
		}
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         aliceModels,
		}) {
			t.Fatal("expected SaveFromDiagnostic to persist Alice LKG entry")
		}

		hookEntered := make(chan hookSnapshot, 1)
		releaseHook := make(chan struct{})
		applyDone := make(chan applyResult, 1)
		released := false
		t.Cleanup(func() {
			if !released {
				close(releaseHook)
				<-applyDone
			}
			cache.setTestAfterLookupLockedHook(nil)
		})

		cache.setTestAfterLookupLockedHook(func(fallback RuntimeDiagnostic, lookupEntry, liveEntry RuntimeCatalogLKGEntry) {
			lockStillHeld := !cache.mu.TryLock()
			if !lockStillHeld {
				cache.mu.Unlock()
			}
			hookEntered <- hookSnapshot{
				fallback:      fallback,
				lookupEntry:   cloneRuntimeCatalogLKGEntry(lookupEntry),
				liveEntry:     cloneRuntimeCatalogLKGEntry(liveEntry),
				lockStillHeld: lockStillHeld,
			}
			<-releaseHook
		})

		go func() {
			fb, used := cache.ApplyFallback(makeTransientDiag(execPath), "acct-hash-alice")
			applyDone <- applyResult{fb: fb, used: used}
		}()

		var snap hookSnapshot
		select {
		case snap = <-hookEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ApplyFallback post-build hook")
		}
		if !snap.lockStillHeld {
			t.Fatal("expected c.mu to remain locked inside post-build hook before ApplyFallback unlocks")
		}
		if cache.mu.TryLock() {
			cache.mu.Unlock()
			t.Fatal("expected external c.mu.TryLock() to fail while ApplyFallback is paused in post-build hook")
		}

		saveStarted := make(chan struct{})
		saveDone := make(chan bool, 1)
		go func() {
			close(saveStarted)
			saveDone <- cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: "acct-hash-bob",
				Models:         bobModels,
			})
		}()
		<-saveStarted

		select {
		case <-saveDone:
			t.Fatal("concurrent cross-account SaveFromDiagnostic completed while ApplyFallback still held c.mu")
		case <-time.After(30 * time.Millisecond):
		}

		released = true
		close(releaseHook)

		var res applyResult
		select {
		case res = <-applyDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ApplyFallback to return")
		}
		var savedBob bool
		select {
		case savedBob = <-saveDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for blocked SaveFromDiagnostic to finish after ApplyFallback unlocked")
		}
		cache.setTestAfterLookupLockedHook(nil)

		if !savedBob {
			t.Fatal("expected concurrent Bob SaveFromDiagnostic to succeed once ApplyFallback unlocked")
		}
		if !res.used {
			t.Fatal("expected ApplyFallback to return used=true")
		}
		if !reflect.DeepEqual(res.fb, snap.fallback) {
			t.Fatalf("returned fallback diagnostic differs from post-build hook diagnostic:\ngot:  %+v\nwant: %+v", res.fb, snap.fallback)
		}
		if res.fb.AccountKeyHash != "acct-hash-alice" || len(res.fb.Models) != 1 || res.fb.Models[0].ID != "gemini-3-pro-alice" {
			t.Fatalf("expected Alice fallback diagnostic, got acct=%q models=%+v", res.fb.AccountKeyHash, res.fb.Models)
		}

		bobEntry, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-bob")
		if !ok || len(bobEntry.Models) != 1 || bobEntry.Models[0].ID != "gemini-3-pro-bob" {
			t.Fatalf("expected subsequent Lookup for Bob to return Bob's catalog, got ok=%v entry=%+v", ok, bobEntry)
		}
		if _, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-alice"); ok {
			t.Fatal("expected Alice Lookup against Bob's cached catalog to reject and purge")
		}
	})
}

func TestAntigravityLKGCacheApplyFallbackDeepCopiesDiagnosticAndCache(t *testing.T) {
	stateDir := t.TempDir()
	execPath := filepath.Join(stateDir, "bin", "agy")
	candPath := filepath.Join(stateDir, "bin", "agy-alt")
	if err := os.MkdirAll(filepath.Dir(candPath), 0o700); err != nil {
		t.Fatalf("mkdir candidate dir: %v", err)
	}
	if err := os.WriteFile(candPath, []byte("#!/bin/sh\n"), 0o600); err != nil {
		t.Fatalf("write synthetic candidate binary: %v", err)
	}
	candInfo, err := os.Stat(candPath)
	if err != nil {
		t.Fatalf("stat synthetic candidate binary: %v", err)
	}

	now := time.Date(2026, 12, 27, 4, 0, 0, 0, time.UTC)
	cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

	if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		ExecutablePath: execPath,
		Version:        "1.6.4",
		AccountKeyHash: "acct-hash-alice",
		Models: []RuntimeModel{
			{
				ID:                     "gemini-3-pro",
				Label:                  "Gemini 3 Pro",
				IsDefault:              true,
				AllowedReasoningEffort: []string{"low", "high"},
				DefaultReasoningEffort: "high",
			},
		},
	}) {
		t.Fatal("expected SaveFromDiagnostic to persist model catalog")
	}

	inputDiag := RuntimeDiagnostic{
		Type:              "antigravity",
		Status:            "error",
		ExecutablePath:    execPath,
		Version:           "1.6.4",
		authProbeTimedOut: true,
		Health: &RuntimeHealth{
			Overall: HealthStateHealthy,
			Trigger: HealthTriggerAutomatic,
			Model:   HealthObservation{State: HealthStateHealthy, Evidence: "model_ok"},
			SandboxPassport: &sandbox.Passport{
				Backend:             "seatbelt",
				Enforced:            true,
				NetworkMode:         string(sandbox.NetworkModeOutboundAllowed),
				WritableScopeLabels: []string{"workspace", "operation_temp"},
				DeniedCategories:    []string{"ssh_keys", "host_keychain"},
				GitGatewayRepos:     []string{"oldwinter/linger"},
			},
		},
		AvailableCommands: []RuntimeCommand{
			{
				Name:        "review",
				Description: "Review current changes",
				Input:       &RuntimeCommandInput{Hint: "branch"},
			},
		},
		Error: &DiagnosticError{
			Code:    RuntimeErrorCodeCatalogTimeout,
			Message: "catalog probe timed out",
		},
		candidatePaths: []string{execPath, candPath},
		candidateInfos: []os.FileInfo{candInfo},
	}

	fallback, used := cache.ApplyFallback(inputDiag, "acct-hash-alice")
	if !used {
		t.Fatal("expected ApplyFallback to apply cached LKG entry")
	}
	if fallback.Health == inputDiag.Health {
		t.Fatal("expected fallback.Health to be deep-copied, not aliased to input")
	}
	if fallback.Health.SandboxPassport == inputDiag.Health.SandboxPassport {
		t.Fatal("expected fallback.Health.SandboxPassport to be deep-copied, not aliased to input")
	}
	if fallback.AvailableCommands[0].Input == inputDiag.AvailableCommands[0].Input {
		t.Fatal("expected fallback.AvailableCommands[0].Input to be deep-copied, not aliased to input")
	}
	if fallback.Error == inputDiag.Error {
		t.Fatal("expected fallback.Error to be a fresh pointer, not aliased to input")
	}

	// Mutate every mutable field on the returned fallback diagnostic.
	fallback.Models[0].ID = "mutated-model"
	fallback.Models[0].AllowedReasoningEffort[0] = "mutated-effort"
	fallback.Health.Overall = HealthStateFailed
	fallback.Health.Model.Evidence = "mutated-evidence"
	fallback.Health.SandboxPassport.Backend = "mutated-backend"
	fallback.Health.SandboxPassport.WritableScopeLabels[0] = "mutated-scope"
	fallback.Health.SandboxPassport.DeniedCategories[0] = "mutated-category"
	fallback.Health.SandboxPassport.GitGatewayRepos[0] = "mutated/repo"
	fallback.AvailableCommands[0].Name = "mutated-cmd"
	fallback.AvailableCommands[0].Input.Hint = "mutated-hint"
	fallback.Error.Code = "MUTATED_CODE"
	fallback.Error.Message = "mutated-message"
	fallback.candidatePaths[0] = filepath.Join(stateDir, "mutated")
	fallback.candidateInfos[0] = nil

	// Input diagnostic must be completely unaffected.
	if inputDiag.Health.Overall != HealthStateHealthy || inputDiag.Health.Model.Evidence != "model_ok" {
		t.Fatalf("mutating fallback mutated inputDiag.Health: %+v", inputDiag.Health)
	}
	if inputDiag.Health.SandboxPassport.Backend != "seatbelt" ||
		inputDiag.Health.SandboxPassport.WritableScopeLabels[0] != "workspace" ||
		inputDiag.Health.SandboxPassport.DeniedCategories[0] != "ssh_keys" ||
		inputDiag.Health.SandboxPassport.GitGatewayRepos[0] != "oldwinter/linger" {
		t.Fatalf("mutating fallback mutated inputDiag.Health.SandboxPassport: %+v", inputDiag.Health.SandboxPassport)
	}
	if inputDiag.AvailableCommands[0].Name != "review" || inputDiag.AvailableCommands[0].Input.Hint != "branch" {
		t.Fatalf("mutating fallback mutated inputDiag.AvailableCommands: %+v", inputDiag.AvailableCommands)
	}
	if inputDiag.Error.Code != RuntimeErrorCodeCatalogTimeout || inputDiag.Error.Message != "catalog probe timed out" {
		t.Fatalf("mutating fallback mutated inputDiag.Error: %+v", inputDiag.Error)
	}
	if inputDiag.candidatePaths[0] != execPath || inputDiag.candidateInfos[0] != candInfo {
		t.Fatalf("mutating fallback mutated inputDiag candidate slices: paths=%v infos=%v", inputDiag.candidatePaths, inputDiag.candidateInfos)
	}

	// Cached entry and subsequent ApplyFallback / Lookup calls must remain unaffected.
	lookedUp, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-alice")
	if !ok {
		t.Fatal("expected Lookup to succeed after mutating previous fallback")
	}
	if len(lookedUp.Models) != 1 || lookedUp.Models[0].ID != "gemini-3-pro" || lookedUp.Models[0].AllowedReasoningEffort[0] != "low" {
		t.Fatalf("mutating fallback corrupted cached Lookup models: %+v", lookedUp.Models)
	}

	secondFallback, secondUsed := cache.ApplyFallback(inputDiag, "acct-hash-alice")
	if !secondUsed {
		t.Fatal("expected second ApplyFallback to succeed")
	}
	if len(secondFallback.Models) != 1 || secondFallback.Models[0].ID != "gemini-3-pro" ||
		secondFallback.Models[0].AllowedReasoningEffort[0] != "low" {
		t.Fatalf("mutating first fallback corrupted second ApplyFallback models: %+v", secondFallback.Models)
	}
	if secondFallback.Health.Overall != HealthStateHealthy ||
		secondFallback.Health.SandboxPassport.WritableScopeLabels[0] != "workspace" ||
		secondFallback.AvailableCommands[0].Input.Hint != "branch" ||
		secondFallback.candidatePaths[0] != execPath || secondFallback.candidateInfos[0] != candInfo {
		t.Fatalf("second ApplyFallback observed mutated fields: health=%+v cmds=%+v paths=%v",
			secondFallback.Health, secondFallback.AvailableCommands, secondFallback.candidatePaths)
	}
}
