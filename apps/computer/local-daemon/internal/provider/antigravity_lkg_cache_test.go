package provider

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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

func seedSyntheticHostOAuthEnv(t *testing.T, homeDir, email, accessToken, refreshToken string) (map[string]string, string) {
	t.Helper()
	appDataDir := filepath.Join(homeDir, ".config", "antigravity")
	if err := os.MkdirAll(appDataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tokenPayload := fmt.Sprintf(`{"email":%q,"access_token":%q,"refresh_token":%q}`, email, accessToken, refreshToken)
	tokenPath := filepath.Join(appDataDir, "antigravity-oauth-token")
	if err := os.WriteFile(tokenPath, []byte(tokenPayload), 0o600); err != nil {
		t.Fatal(err)
	}
	parsed, ok := localworkspace.ParseAntigravityPublicIdentity([]byte(tokenPayload))
	if !ok || strings.TrimSpace(parsed.AccountKeyHash) == "" {
		t.Fatalf("failed to parse synthetic host OAuth identity")
	}
	env := map[string]string{
		"HOME":                 homeDir,
		"XDG_CONFIG_HOME":      filepath.Join(homeDir, ".config"),
		"ANTIGRAVITY_HOME":     homeDir,
		"ANTIGRAVITY_DATA_DIR": appDataDir,
	}
	return env, parsed.AccountKeyHash
}

func TestAntigravityLKGCacheInvalidateIfAccountNotAndMalformedAccountRejection(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("invalidate_if_account_not_preserves_matching_and_purges_other_or_invalid", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		execPath := filepath.Join(stateDir, "agy")
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

		seed := func(acct string) {
			if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: acct,
				Models:         sampleEightAntigravityModels(),
			}) {
				t.Fatalf("SaveFromDiagnostic(%s) failed", acct)
			}
		}

		seed("acct-hash-alice")
		cache.InvalidateIfAccountNot("antigravity", "acct-hash-alice")
		if snap, ok := cache.Snapshot("antigravity"); !ok || snap.Key.AccountKeyHash != "acct-hash-alice" {
			t.Fatalf("matching keepAccountKeyHash was unexpectedly invalidated: ok=%v snap=%+v", ok, snap)
		}

		// Non-matching account purges memory and disk.
		cache.InvalidateIfAccountNot("antigravity", "acct-hash-bob")
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("non-matching keepAccountKeyHash did not purge memory")
		}
		if _, err := os.Stat(cache.Path()); !os.IsNotExist(err) {
			t.Fatalf("non-matching keepAccountKeyHash did not purge disk: err=%v", err)
		}

		// Empty and malformed keepAccountKeyHash fail closed and invalidate unconditionally.
		for _, badKeep := range []string{"", "   ", "acct with space", "acct\nline", "acct\x00nul", strings.Repeat("a", 300)} {
			seed("acct-hash-alice")
			cache.InvalidateIfAccountNot("antigravity", badKeep)
			if _, ok := cache.Snapshot("antigravity"); ok {
				t.Fatalf("InvalidateIfAccountNot(%q) failed to invalidate fail-closed", badKeep)
			}
			if _, err := os.Stat(cache.Path()); !os.IsNotExist(err) {
				t.Fatalf("InvalidateIfAccountNot(%q) left disk file behind: err=%v", badKeep, err)
			}
		}
	})

	t.Run("rejects_empty_and_malformed_account_hashes_and_runtime_keys", func(t *testing.T) {
		t.Parallel()
		for _, badDir := range []string{"", "   ", ".", "..", "bad\x00dir"} {
			if got := NewAntigravityLKGCacheWithClock(badDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now }).Path(); got != "" {
				t.Fatalf("NewAntigravityLKGCacheWithClock(%q).Path() = %q, want empty", badDir, got)
			}
		}
		stateDir := t.TempDir()
		execPath := filepath.Join(stateDir, "agy")
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

		badAccounts := []string{"", "   ", "acct space", "acct\tbad", "acct\nbad", "acct\x00bad", strings.Repeat("x", 257)}
		for _, acct := range badAccounts {
			if cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: acct,
				Models:         sampleEightAntigravityModels(),
			}) {
				t.Fatalf("SaveFromDiagnostic accepted malformed AccountKeyHash %q", acct)
			}
		}

		badRuntimeKeys := []string{"", "  ", "../escape", "AntiGravity", "bad key", "a/b", "-leading-dash", strings.Repeat("a", 65)}
		for _, rt := range badRuntimeKeys {
			if cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           rt,
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: "acct-hash-alice",
				Models:         sampleEightAntigravityModels(),
			}) {
				t.Fatalf("SaveFromDiagnostic accepted malformed runtime key %q", rt)
			}
		}

		// Seed valid entry, then verify Lookup with blank or malformed account rejects and purges.
		for _, badAcct := range badAccounts {
			if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: "acct-hash-alice",
				Models:         sampleEightAntigravityModels(),
			}) {
				t.Fatal("failed to seed valid Alice entry")
			}
			if _, ok := cache.Lookup("antigravity", execPath, "1.6.4", badAcct); ok {
				t.Fatalf("Lookup accepted invalid account %q", badAcct)
			}
			if _, ok := cache.Snapshot("antigravity"); ok {
				t.Fatalf("Lookup(%q) did not purge conflicting entry", badAcct)
			}
		}
	})

	t.Run("reconcile_never_borrows_host_oauth_env_and_rejects_conflicting_or_inconclusive_signals", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		hostHome := filepath.Join(root, "host")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-agy-binary"), 0o700); err != nil {
			t.Fatal(err)
		}
		hostEnv, hostHashA := seedSyntheticHostOAuthEnv(t, hostHome, "alice@example.com", "access-a", "refresh-a")

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		seedA := func() {
			if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: hostHashA,
				Models:         sampleEightAntigravityModels(),
			}) {
				t.Fatal("failed to seed Alice LKG")
			}
		}

		// 1. Missing both diag.AccountKeyHash and fallbackAccountKeyHash must fail closed
		// even when env contains a matching host OAuth token file.
		seedA()
		out, used := cache.ReconcileAntigravityDiagnostic(RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    execPath,
			Version:           "1.6.4",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}, hostEnv, "")
		if used || out.Status != "error" {
			t.Fatalf("ReconcileAntigravityDiagnostic borrowed host OAuth from env: used=%v out=%+v", used, out)
		}

		// 2. Explicit valid caller fallbackAccountKeyHash works only when diag has zero
		// conflicting, revoked, or inconclusive signals.
		seedA()
		out, used = cache.ReconcileAntigravityDiagnostic(RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    execPath,
			Version:           "1.6.4",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}, hostEnv, hostHashA)
		if !used || out.Status != "ready" || len(out.Models) != 8 {
			t.Fatalf("expected explicit well-formed fallbackAccountKeyHash to apply: used=%v out=%+v", used, out)
		}

		// 3. Inconclusive or known-store-without-hash signals fail closed and purge even
		// when explicit fallbackAccountKeyHash matches cached Alice.
		blockedCases := []RuntimeDiagnostic{
			{
				Type:                        "antigravity",
				Status:                      "error",
				ExecutablePath:              execPath,
				Version:                     "1.6.4",
				AccountIdentityInconclusive: true,
				authProbeTimedOut:           true,
				Error:                       &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "inconclusive"},
			},
			{
				Type:                        "antigravity",
				Status:                      "error",
				ExecutablePath:              execPath,
				Version:                     "1.6.4",
				AccountKeyHash:              hostHashA,
				AccountIdentityInconclusive: true,
				authProbeTimedOut:           true,
				Error:                       &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "inconclusive-with-hash"},
			},
			{
				Type:                 "antigravity",
				Status:               "error",
				ExecutablePath:       execPath,
				Version:              "1.6.4",
				AccountIdentityKnown: true,
				authProbeTimedOut:    true,
				Error:                &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "known-empty-hash"},
			},
			{
				Type:                   "antigravity",
				Status:                 "error",
				ExecutablePath:         execPath,
				Version:                "1.6.4",
				AntigravityLoginSource: localworkspace.AntigravityStorageKeychain,
				authProbeTimedOut:      true,
				Error:                  &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "login-source-empty-hash"},
			},
			{
				Type:              "antigravity",
				Status:            "error",
				ExecutablePath:    execPath,
				Version:           "1.6.4",
				AccountEmail:      "bob@example.com",
				authProbeTimedOut: true,
				Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "email-empty-hash"},
			},
		}
		for i, badDiag := range blockedCases {
			seedA()
			if fb, ok := cache.ReconcileAntigravityDiagnostic(badDiag, hostEnv, hostHashA); ok || fb.Status != "error" {
				t.Fatalf("case %d: ReconcileAntigravityDiagnostic bypassed fail-closed guard: ok=%v fb=%+v", i, ok, fb)
			}
			if _, exists := cache.Snapshot("antigravity"); exists {
				t.Fatalf("case %d: ReconcileAntigravityDiagnostic did not purge Alice", i)
			}
			seedA()
			if fb, ok := cache.ApplyFallback(badDiag, hostHashA); ok || fb.Status != "error" {
				t.Fatalf("case %d: ApplyFallback bypassed fail-closed guard: ok=%v fb=%+v", i, ok, fb)
			}
			if _, exists := cache.Snapshot("antigravity"); exists {
				t.Fatalf("case %d: ApplyFallback did not purge Alice", i)
			}
		}

		// 4. Conflicting diag.AccountKeyHash vs fallbackAccountKeyHash fails closed.
		seedA()
		if fb, ok := cache.ReconcileAntigravityDiagnostic(RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    execPath,
			Version:           "1.6.4",
			AccountKeyHash:    "acct-hash-bob",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}, hostEnv, hostHashA); ok || fb.Status != "error" {
			t.Fatalf("conflicting diag/fallback account hashes were not rejected: ok=%v fb=%+v", ok, fb)
		}
		if _, exists := cache.Snapshot("antigravity"); exists {
			t.Fatal("conflicting diag/fallback account hashes did not purge Alice")
		}

		// 5. Malformed fallbackAccountKeyHash fails closed and purges.
		seedA()
		if fb, ok := cache.ReconcileAntigravityDiagnostic(RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    execPath,
			Version:           "1.6.4",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}, hostEnv, "bad\nhash"); ok || fb.Status != "error" {
			t.Fatalf("malformed fallbackAccountKeyHash was not rejected: ok=%v fb=%+v", ok, fb)
		}
		if _, exists := cache.Snapshot("antigravity"); exists {
			t.Fatal("malformed fallbackAccountKeyHash did not purge Alice")
		}

		// 6. Terminal statuses (not_installed, incompatible) invalidate LKG.
		for _, termStatus := range []string{"not_installed", "incompatible"} {
			seedA()
			if fb, ok := cache.ReconcileAntigravityDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         termStatus,
				ExecutablePath: execPath,
				Version:        "1.6.4",
			}, hostEnv, hostHashA); ok || fb.Status != termStatus {
				t.Fatalf("terminal status %q unexpectedly fell back: ok=%v fb=%+v", termStatus, ok, fb)
			}
			if _, exists := cache.Snapshot("antigravity"); exists {
				t.Fatalf("terminal status %q did not invalidate Alice", termStatus)
			}
		}

		// 7. Cached ready diagnostic never overwrites or refreshes TTL.
		seedA()
		cachedReadyA := RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			ExecutablePath:           execPath,
			Version:                  "1.6.4",
			AccountKeyHash:           hostHashA,
			AccountObservationCached: true,
			Models:                   sampleEightAntigravityModels(),
		}
		if cache.SaveFromDiagnostic(cachedReadyA) {
			t.Fatal("SaveFromDiagnostic accepted AccountObservationCached diagnostic")
		}
	})
}

func TestAntigravityLKGCacheDiskDirtySelfHealingAndMalformedDiskPurge(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("failed_disk_write_and_purge_self_heal_without_resurrecting_stale_account", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		execPath := filepath.Join(stateDir, "agy")
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		readyA := RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         []RuntimeModel{{ID: "model-a", Label: "Model A"}},
		}
		readyB := readyA
		readyB.AccountKeyHash = "acct-hash-bob"
		readyB.Models = []RuntimeModel{{ID: "model-b", Label: "Model B"}}

		if !cache.SaveFromDiagnostic(readyA) {
			t.Fatal("failed to save A")
		}

		ioErr := errors.New("injected total disk failure")
		cache.mu.Lock()
		cache.testAtomicWriteHook = func(string, []byte) error { return ioErr }
		cache.testRemoveFileHook = func(string) error { return ioErr }
		cache.testOverwriteFileHook = func(string, []byte) error { return ioErr }
		cache.mu.Unlock()

		// Save(B) must return false, clear stale A from memory, and mark diskDirty=true.
		if cache.SaveFromDiagnostic(readyB) {
			t.Fatal("SaveFromDiagnostic(B) returned true despite failed disk write")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("failed SaveFromDiagnostic(B) left stale A in memory")
		}
		cache.mu.Lock()
		dirty := cache.diskDirty
		cache.mu.Unlock()
		if !dirty {
			t.Fatal("expected diskDirty=true after failed disk write and purge")
		}

		// Restore I/O and invoke InvalidateIfAccountNot(B): must purge stale disk A and clear diskDirty.
		cache.mu.Lock()
		cache.testAtomicWriteHook = nil
		cache.testRemoveFileHook = nil
		cache.testOverwriteFileHook = nil
		cache.mu.Unlock()

		cache.InvalidateIfAccountNot("antigravity", "acct-hash-bob")
		cache.mu.Lock()
		dirtyAfter := cache.diskDirty
		cache.mu.Unlock()
		if dirtyAfter {
			t.Fatal("expected diskDirty=false after self-healing purge")
		}
		reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if snap, ok := reloaded.Snapshot("antigravity"); ok {
			t.Fatalf("restart resurrected stale disk A after recovery: %+v", snap)
		}

		// Non-empty map fallback: another runtime key survives while antigravity is invalidated
		// under atomic write failure; disk is purged immediately and healed on next operation.
		if !cache.SaveFromDiagnostic(readyA) {
			t.Fatal("failed to re-save A")
		}
		cache.mu.Lock()
		cache.entries["other-runtime"] = RuntimeCatalogLKGEntry{
			Key: RuntimeCatalogLKGKey{
				RuntimeType:         "other-runtime",
				CanonicalExecutable: execPath,
				Version:             "1.0.0",
				AccountKeyHash:      "acct-other",
			},
			Models:     []RuntimeModel{{ID: "other-model", Label: "Other"}},
			ObservedAt: now,
			ExpiresAt:  now.Add(time.Hour),
		}
		cache.testAtomicWriteHook = func(string, []byte) error { return ioErr }
		cache.mu.Unlock()

		cache.Invalidate("antigravity")
		reloadedAfterFail := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if snap, ok := reloadedAfterFail.Snapshot("antigravity"); ok {
			t.Fatalf("restart resurrected invalidated antigravity A: %+v", snap)
		}
		cache.mu.Lock()
		dirtyNonEmpty := cache.diskDirty
		cache.testAtomicWriteHook = nil
		cache.mu.Unlock()
		if !dirtyNonEmpty {
			t.Fatal("expected diskDirty=true after failed non-empty atomic write")
		}

		cache.InvalidateIfAccountNot("other-runtime", "acct-other")
		reloadedHealed := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if _, ok := reloadedHealed.Snapshot("antigravity"); ok {
			t.Fatal("healed disk still contained antigravity A")
		}
		if _, ok := reloadedHealed.Snapshot("other-runtime"); !ok {
			t.Fatal("healed disk lost surviving other-runtime entry")
		}
	})

	t.Run("unremovable_disk_file_falls_back_to_empty_v1_in_place_overwrite", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		execPath := filepath.Join(stateDir, "agy")
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("failed to save Alice")
		}

		// Simulate RemoveFile and AtomicOverwriteFile failing while OverwriteExistingFile succeeds.
		cache.mu.Lock()
		cache.testRemoveFileHook = func(string) error { return errors.New("unlink denied") }
		cache.testAtomicWriteHook = func(string, []byte) error { return errors.New("rename denied") }
		cache.mu.Unlock()

		cache.Invalidate("antigravity")
		reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if snap, ok := reloaded.Snapshot("antigravity"); ok {
			t.Fatalf("restart resurrected stale Alice after in-place empty overwrite fallback: %+v", snap)
		}
	})

	t.Run("load_from_disk_rejects_and_purges_bad_schema_corrupt_json_malformed_keys_oversize_and_zero_expiry", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name string
			raw  []byte
		}{
			{
				name: "corrupt_json",
				raw:  []byte(`{"schema_version":1,"entries":BROKEN`),
			},
			{
				name: "future_schema_version_2",
				raw:  []byte(`{"schema_version":2,"entries":{"antigravity":{"key":{"runtime_type":"antigravity","canonical_executable":"/bin/agy","version":"1.6.4","account_key_hash":"acct-a"},"models":[{"id":"m1","label":"M1"}],"observed_at":"2026-12-30T12:00:00Z","expires_at":"2026-12-31T12:00:00Z"}}}`),
			},
			{
				name: "zero_schema_version",
				raw:  []byte(`{"schema_version":0,"entries":{"antigravity":{"key":{"runtime_type":"antigravity","canonical_executable":"/bin/agy","version":"1.6.4","account_key_hash":"acct-a"},"models":[{"id":"m1","label":"M1"}],"observed_at":"2026-12-30T12:00:00Z","expires_at":"2026-12-31T12:00:00Z"}}}`),
			},
			{
				name: "malformed_runtime_map_key",
				raw:  []byte(`{"schema_version":1,"entries":{"../bad":{"key":{"runtime_type":"antigravity","canonical_executable":"/bin/agy","version":"1.6.4","account_key_hash":"acct-a"},"models":[{"id":"m1","label":"M1"}],"observed_at":"2026-12-30T12:00:00Z","expires_at":"2026-12-31T12:00:00Z"}}}`),
			},
			{
				name: "mismatched_map_key_vs_entry_runtime_type",
				raw:  []byte(`{"schema_version":1,"entries":{"codex":{"key":{"runtime_type":"antigravity","canonical_executable":"/bin/agy","version":"1.6.4","account_key_hash":"acct-a"},"models":[{"id":"m1","label":"M1"}],"observed_at":"2026-12-30T12:00:00Z","expires_at":"2026-12-31T12:00:00Z"}}}`),
			},
			{
				name: "malformed_account_key_hash",
				raw:  []byte(`{"schema_version":1,"entries":{"antigravity":{"key":{"runtime_type":"antigravity","canonical_executable":"/bin/agy","version":"1.6.4","account_key_hash":"acct with space"},"models":[{"id":"m1","label":"M1"}],"observed_at":"2026-12-30T12:00:00Z","expires_at":"2026-12-31T12:00:00Z"}}}`),
			},
			{
				name: "zero_expires_at",
				raw:  []byte(`{"schema_version":1,"entries":{"antigravity":{"key":{"runtime_type":"antigravity","canonical_executable":"/bin/agy","version":"1.6.4","account_key_hash":"acct-a"},"models":[{"id":"m1","label":"M1"}],"observed_at":"2026-12-30T12:00:00Z"}}}`),
			},
			{
				name: "oversized_payload_gt_2mib",
				raw:  bytes.Repeat([]byte("A"), antigravityLKGMaxFileBytes+128),
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				stateDir := filepath.Join(t.TempDir(), "state")
				if err := os.MkdirAll(stateDir, 0o700); err != nil {
					t.Fatal(err)
				}
				cachePath := filepath.Join(stateDir, RuntimeCatalogLKGFilename)
				if err := os.WriteFile(cachePath, tc.raw, 0o600); err != nil {
					t.Fatal(err)
				}

				reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
				if snap, ok := reloaded.Snapshot("antigravity"); ok {
					t.Fatalf("%s: loadFromDisk unexpectedly loaded entry: %+v", tc.name, snap)
				}
				if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
					t.Fatalf("%s: loadFromDisk did not purge invalid disk file: stat err=%v", tc.name, err)
				}
			})
		}
	})

	t.Run("enforces_2mib_budget_before_mutating_memory_or_disk", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		execPath := filepath.Join(stateDir, "agy")
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         []RuntimeModel{{ID: "valid-model", Label: "Valid"}},
		}) {
			t.Fatal("failed to save initial valid entry")
		}

		hugeLabel := strings.Repeat("Z", antigravityLKGMaxFileBytes)
		if cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-bob",
			Models:         []RuntimeModel{{ID: "huge-model", Label: hugeLabel}},
		}) {
			t.Fatal("SaveFromDiagnostic accepted >2 MiB payload")
		}
		snap, ok := cache.Snapshot("antigravity")
		if !ok || snap.Key.AccountKeyHash != "acct-hash-alice" {
			t.Fatalf("oversized rejected Save corrupted prior valid entry: ok=%v snap=%+v", ok, snap)
		}
	})
}

func TestAntigravityLKGCacheExecutableDigestSaveTOCTOUAndEntryPathValidation(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("save_time_toctou_executable_swap_between_hash_and_commit_fails_closed", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-binary-v1"), 0o700); err != nil {
			t.Fatal(err)
		}

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		hookFired := false
		cache.mu.Lock()
		cache.testAfterSaveInspectHook = func() {
			hookFired = true
			// Swap the file on disk AFTER outside-lock hashing and BEFORE commit under c.mu.
			if err := os.WriteFile(execPath, []byte("native-binary-v2-swapped"), 0o700); err != nil {
				t.Errorf("swap binary during save hook: %v", err)
			}
		}
		cache.mu.Unlock()

		if cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("SaveFromDiagnostic committed entry despite executable swap between hash and lock")
		}
		if !hookFired {
			t.Fatal("expected testAfterSaveInspectHook to execute")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("TOCTOU-rejected Save populated memory cache")
		}
		if _, err := os.Stat(cache.Path()); !os.IsNotExist(err) {
			t.Fatalf("TOCTOU-rejected Save wrote disk file: err=%v", err)
		}
	})

	t.Run("over_4mib_binary_replacement_and_fingerprintless_disk_entry_rejected_and_purged", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		const fiveMiB = 5 << 20
		v1 := bytes.Repeat([]byte("X"), fiveMiB)
		v2 := bytes.Repeat([]byte("X"), fiveMiB)
		v2[fiveMiB-1] = 'Y'
		sameMtime := now.Add(-15 * time.Minute)
		if err := os.WriteFile(execPath, v1, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(execPath, sameMtime, sameMtime); err != nil {
			t.Fatal(err)
		}

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("failed to save 5 MiB binary LKG")
		}
		snap, ok := cache.Snapshot("antigravity")
		if !ok || !strings.HasPrefix(snap.Key.ExecutableFingerprint, "sha256:") {
			t.Fatalf("expected sha256 fingerprint for 5 MiB binary, got (%+v, %v)", snap.Key, ok)
		}

		// Replace with distinct 5 MiB binary of identical size and identical mtime.
		if err := os.WriteFile(execPath, v2, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(execPath, sameMtime, sameMtime); err != nil {
			t.Fatal(err)
		}
		if _, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-alice"); ok {
			t.Fatal("Lookup matched replaced 5 MiB binary with identical size and mtime")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("Lookup did not purge replaced 5 MiB binary")
		}

		// Legacy v1 disk entry lacking executable_fingerprint for an existing binary
		// must be rejected and purged on loadFromDisk.
		legacyPayload := runtimeCatalogLKGFile{
			SchemaVersion: 1,
			Entries: map[string]RuntimeCatalogLKGEntry{
				"antigravity": {
					Key: RuntimeCatalogLKGKey{
						RuntimeType:         "antigravity",
						CanonicalExecutable: execPath,
						Version:             "1.6.4",
						AccountKeyHash:      "acct-hash-alice",
					},
					Models:     sampleEightAntigravityModels(),
					ObservedAt: now,
					ExpiresAt:  now.Add(time.Hour),
				},
			},
		}
		raw, err := json.Marshal(legacyPayload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cache.Path(), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if _, ok := reloaded.Snapshot("antigravity"); ok {
			t.Fatal("loadFromDisk accepted fingerprintless v1 entry for existing binary")
		}
		if _, err := os.Stat(cache.Path()); !os.IsNotExist(err) {
			t.Fatalf("loadFromDisk did not purge fingerprintless v1 entry: stat err=%v", err)
		}
	})

	t.Run("entry_path_validated_before_and_under_lock_prevents_alias_retarget", func(t *testing.T) {
		t.Parallel()
		if runtime.GOOS == "windows" {
			t.Skip("POSIX symlink alias test")
		}
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		binX := filepath.Join(root, "bin-x", "agy")
		binY := filepath.Join(root, "bin-y", "agy")
		if err := os.MkdirAll(filepath.Dir(binX), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(binY), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binX, []byte("native-x"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(binY, []byte("native-y"), 0o700); err != nil {
			t.Fatal(err)
		}
		alias := filepath.Join(root, "agy-alias")
		if err := os.Symlink(binX, alias); err != nil {
			t.Fatal(err)
		}
		canonicalX, err := filepath.EvalSymlinks(binX)
		if err != nil {
			t.Fatal(err)
		}

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		var sawPreLock, sawUnderLock atomic.Bool
		cache.mu.Lock()
		cache.testValidateExecutableHook = func(entryPath, canonicalPath string) error {
			if cache.mu.TryLock() {
				cache.mu.Unlock()
				sawPreLock.Store(true)
			} else {
				sawUnderLock.Store(true)
			}
			return ValidateRuntimeExecutable(entryPath, canonicalPath)
		}
		cache.mu.Unlock()

		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			EntryPath:      alias,
			ExecutablePath: canonicalX,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("SaveFromDiagnostic rejected valid alias -> X")
		}
		if !sawPreLock.Load() || !sawUnderLock.Load() {
			t.Fatalf("expected EntryPath validation both pre-lock and under-lock, got pre=%v under=%v", sawPreLock.Load(), sawUnderLock.Load())
		}

		// Retarget alias -> Y: ApplyFallback must reject and purge X.
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(binY, alias); err != nil {
			t.Fatal(err)
		}
		if fb, used := cache.ApplyFallback(RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			EntryPath:         alias,
			ExecutablePath:    canonicalX,
			Version:           "1.6.4",
			AccountKeyHash:    "acct-hash-alice",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}, "acct-hash-alice"); used || fb.Status != "error" {
			t.Fatalf("ApplyFallback served X after alias retargeted to Y: used=%v fb=%+v", used, fb)
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("ApplyFallback did not purge X after alias retarget")
		}
	})

	t.Run("concurrent_save_lookup_invalidate_and_fallback_race_isolation", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-race-agy"), 0o700); err != nil {
			t.Fatal(err)
		}
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

		var wg sync.WaitGroup
		errCh := make(chan error, 16)
		for g := 0; g < 4; g++ {
			acct := "acct-hash-alice"
			modelID := "model-alice"
			if g%2 == 1 {
				acct = "acct-hash-bob"
				modelID = "model-bob"
			}
			wg.Add(1)
			go func(acctHash, wantModel string) {
				defer wg.Done()
				for i := 0; i < 25; i++ {
					cache.SaveFromDiagnostic(RuntimeDiagnostic{
						Type:           "antigravity",
						Status:         "ready",
						ExecutablePath: execPath,
						Version:        "1.6.4",
						AccountKeyHash: acctHash,
						Models:         []RuntimeModel{{ID: wantModel, Label: wantModel}},
					})
					fb, used := cache.ApplyFallback(RuntimeDiagnostic{
						Type:              "antigravity",
						Status:            "error",
						ExecutablePath:    execPath,
						Version:           "1.6.4",
						AccountKeyHash:    acctHash,
						authProbeTimedOut: true,
						Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
					}, acctHash)
					if used {
						if fb.AccountKeyHash != acctHash || len(fb.Models) != 1 || fb.Models[0].ID != wantModel {
							errCh <- fmt.Errorf("cross-account leak: wanted (%s, %s), got (%s, %+v)", acctHash, wantModel, fb.AccountKeyHash, fb.Models)
							return
						}
					}
					if i%5 == 0 {
						cache.InvalidateIfAccountNot("antigravity", acctHash)
					}
				}
			}(acct, modelID)
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}
	})
}

func TestAntigravityLKGCacheSaveFailureRollbackVsCrossTenantEviction(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("same_account_atomic_write_failure_preserves_memory_and_disk_without_hole", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-agy-v1"), 0o700); err != nil {
			t.Fatal(err)
		}

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		readyAInitial := RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         []RuntimeModel{{ID: "model-a-v1", Label: "Model A v1"}},
		}
		if !cache.SaveFromDiagnostic(readyAInitial) {
			t.Fatal("failed to save initial Alice entry")
		}

		// Inject transient atomic write failure on same-account refresh.
		cache.mu.Lock()
		cache.testAtomicWriteHook = func(string, []byte) error { return errors.New("injected ENOSPC") }
		cache.mu.Unlock()

		readyARefresh := readyAInitial
		readyARefresh.Models = []RuntimeModel{{ID: "model-a-v2", Label: "Model A v2"}}
		if cache.SaveFromDiagnostic(readyARefresh) {
			t.Fatal("SaveFromDiagnostic returned true despite atomic write failure")
		}

		// Valid pre-call Alice entry must remain intact in memory with diskDirty=false.
		snap, ok := cache.Snapshot("antigravity")
		if !ok || snap.Key.AccountKeyHash != "acct-hash-alice" || len(snap.Models) != 1 || snap.Models[0].ID != "model-a-v1" {
			t.Fatalf("same-account write failure dropped or corrupted valid entry: ok=%v snap=%+v", ok, snap)
		}
		cache.mu.Lock()
		dirty := cache.diskDirty
		cache.testAtomicWriteHook = nil
		cache.mu.Unlock()
		if dirty {
			t.Fatal("same-account atomic write failure unexpectedly marked diskDirty=true")
		}

		// Subsequent Lookup and InvalidateIfAccountNot must continue serving Alice
		// and must NOT overwrite or wipe the intact disk file.
		lookedUp, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-alice")
		if !ok || len(lookedUp.Models) != 1 || lookedUp.Models[0].ID != "model-a-v1" {
			t.Fatalf("Lookup after same-account write failure = (%+v, %v), want model-a-v1", lookedUp, ok)
		}
		cache.InvalidateIfAccountNot("antigravity", "acct-hash-alice")

		reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		reloadedEntry, ok := reloaded.Lookup("antigravity", execPath, "1.6.4", "acct-hash-alice")
		if !ok || len(reloadedEntry.Models) != 1 || reloadedEntry.Models[0].ID != "model-a-v1" {
			t.Fatalf("disk file was wiped or corrupted after same-account write failure: (%+v, %v)", reloadedEntry, ok)
		}
	})

	t.Run("empty_runtime_atomic_write_failure_does_not_mark_disk_dirty_or_drop_other_runtimes", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })

		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "other-runtime",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.0.0",
			AccountKeyHash: "acct-other",
			Models:         []RuntimeModel{{ID: "other-m1", Label: "Other M1"}},
		}) {
			t.Fatal("failed to save other-runtime")
		}

		cache.mu.Lock()
		cache.testAtomicWriteHook = func(string, []byte) error { return errors.New("injected ENOSPC") }
		cache.mu.Unlock()

		if cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("expected antigravity SaveFromDiagnostic to fail")
		}

		cache.mu.Lock()
		dirty := cache.diskDirty
		cache.testAtomicWriteHook = nil
		cache.mu.Unlock()
		if dirty {
			t.Fatal("failed initial save for absent runtime unexpectedly marked diskDirty=true")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("failed initial save populated antigravity in memory")
		}
		reloaded := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if _, ok := reloaded.Snapshot("other-runtime"); !ok {
			t.Fatal("failed antigravity save disturbed existing other-runtime on disk")
		}
	})

	t.Run("cross_binary_write_failure_evicts_stale_binary_entry", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-agy-v1"), 0o700); err != nil {
			t.Fatal(err)
		}

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         []RuntimeModel{{ID: "model-v1", Label: "Model v1"}},
		}) {
			t.Fatal("failed to save v1 binary entry")
		}

		// Upgrade binary on disk to v2 (new SHA-256 fingerprint) and fail disk write.
		if err := os.WriteFile(execPath, []byte("native-agy-v2-upgraded"), 0o700); err != nil {
			t.Fatal(err)
		}
		cache.mu.Lock()
		cache.testAtomicWriteHook = func(string, []byte) error { return errors.New("injected write error") }
		cache.mu.Unlock()

		if cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         []RuntimeModel{{ID: "model-v2", Label: "Model v2"}},
		}) {
			t.Fatal("expected SaveFromDiagnostic to fail on injected write error")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("cross-binary write failure left stale v1 entry in memory")
		}
		if _, err := os.Stat(cache.Path()); !os.IsNotExist(err) {
			t.Fatalf("cross-binary write failure did not purge stale v1 disk file: stat err=%v", err)
		}
	})
}

func TestAntigravityLKGCacheThreePhaseUnlockedHashingAndConcurrency(t *testing.T) {
	t.Parallel()

	t.Run("ttl_expiry_and_account_mismatch_fail_fast_before_binary_hashing", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-agy-binary"), 0o700); err != nil {
			t.Fatal(err)
		}
		curNow := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
		var clockMu sync.Mutex
		nowFn := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return curNow
		}

		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, nowFn)
		seed := func() {
			if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: "acct-hash-alice",
				Models:         sampleEightAntigravityModels(),
			}) {
				t.Fatal("failed to seed Alice")
			}
		}

		var inspectCalls atomic.Int32
		installInspector := func() {
			cache.mu.Lock()
			cache.testInspectExecutableHook = func(canonicalPath, overridePath string) localworkspace.AntigravityExecutableInspection {
				inspectCalls.Add(1)
				return localworkspace.InspectAntigravityExecutable(canonicalPath, overridePath)
			}
			cache.mu.Unlock()
		}

		// 1. Account mismatch must fail fast and purge in Phase 1 with 0 binary hashes.
		seed()
		installInspector()
		if _, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-bob"); ok {
			t.Fatal("expected account mismatch to miss")
		}
		if got := inspectCalls.Load(); got != 0 {
			t.Fatalf("account mismatch hashed executable %d times, want 0", got)
		}

		// 2. Expired TTL must fail fast and purge in Phase 1 with 0 binary hashes.
		cache.mu.Lock()
		cache.testInspectExecutableHook = nil
		cache.mu.Unlock()
		seed()
		installInspector()
		clockMu.Lock()
		curNow = curNow.Add(DefaultRuntimeCatalogLKGTTL + time.Minute)
		clockMu.Unlock()
		if _, used := cache.ApplyFallback(RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    execPath,
			Version:           "1.6.4",
			AccountKeyHash:    "acct-hash-alice",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}, "acct-hash-alice"); used {
			t.Fatal("expected expired entry to miss")
		}
		if got := inspectCalls.Load(); got != 0 {
			t.Fatalf("expired entry hashed executable %d times, want 0", got)
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("expired entry was not purged in Phase 1")
		}
	})

	t.Run("mutex_is_unlocked_during_binary_inspection_and_held_during_phase3_fallback_build", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-agy-binary"), 0o700); err != nil {
			t.Fatal(err)
		}
		now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, func() time.Time { return now })
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			ExecutablePath: execPath,
			Version:        "1.6.4",
			AccountKeyHash: "acct-hash-alice",
			Models:         sampleEightAntigravityModels(),
		}) {
			t.Fatal("failed to seed Alice")
		}

		var inspectCalls atomic.Int32
		var phase3Locked atomic.Bool
		cache.mu.Lock()
		cache.testInspectExecutableHook = func(canonicalPath, overridePath string) localworkspace.AntigravityExecutableInspection {
			inspectCalls.Add(1)
			if !cache.mu.TryLock() {
				t.Errorf("c.mu was held during executable SHA-256 inspection")
			} else {
				cache.mu.Unlock()
			}
			return localworkspace.InspectAntigravityExecutable(canonicalPath, overridePath)
		}
		cache.mu.Unlock()
		cache.setTestAfterLookupLockedHook(func(_ RuntimeDiagnostic, _, _ RuntimeCatalogLKGEntry) {
			if cache.mu.TryLock() {
				cache.mu.Unlock()
				t.Errorf("c.mu was NOT held during Phase 3 fallback diagnostic build")
			} else {
				phase3Locked.Store(true)
			}
		})

		if _, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-alice"); !ok {
			t.Fatal("expected Lookup to hit")
		}
		if got := inspectCalls.Load(); got != 1 {
			t.Fatalf("Lookup inspectCalls = %d, want 1", got)
		}
		if _, used := cache.ApplyFallback(RuntimeDiagnostic{
			Type:              "antigravity",
			Status:            "error",
			ExecutablePath:    execPath,
			Version:           "1.6.4",
			AccountKeyHash:    "acct-hash-alice",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}, "acct-hash-alice"); !used {
			t.Fatal("expected ApplyFallback to hit")
		}
		if got := inspectCalls.Load(); got != 2 {
			t.Fatalf("ApplyFallback inspectCalls = %d, want 2", got)
		}
		if !phase3Locked.Load() {
			t.Fatal("expected Phase 3 post-build hook to observe c.mu held")
		}
	})

	t.Run("concurrent_invalidate_account_switch_binary_swap_and_expiry_during_phase2_fail_closed_in_phase3", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		execPath := filepath.Join(root, "bin", "agy")
		if err := os.MkdirAll(filepath.Dir(execPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(execPath, []byte("native-agy-v1"), 0o700); err != nil {
			t.Fatal(err)
		}

		var clockMu sync.Mutex
		curNow := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
		nowFn := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return curNow
		}
		cache := NewAntigravityLKGCacheWithClock(stateDir, DefaultRuntimeCatalogLKGTTL, nowFn)

		seedAlice := func() {
			if err := os.WriteFile(execPath, []byte("native-agy-v1"), 0o700); err != nil {
				t.Fatal(err)
			}
			clockMu.Lock()
			curNow = time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
			clockMu.Unlock()
			if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: "acct-hash-alice",
				Models:         []RuntimeModel{{ID: "model-alice", Label: "Alice"}},
			}) {
				t.Fatal("failed to seed Alice")
			}
		}

		makeTransientAlice := func() RuntimeDiagnostic {
			return RuntimeDiagnostic{
				Type:              "antigravity",
				Status:            "error",
				ExecutablePath:    execPath,
				Version:           "1.6.4",
				AccountKeyHash:    "acct-hash-alice",
				authProbeTimedOut: true,
				Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
			}
		}

		runWithPhase2Race := func(name string, mutator func()) (RuntimeDiagnostic, bool) {
			t.Helper()
			entered := make(chan struct{})
			release := make(chan struct{})
			cache.mu.Lock()
			cache.testAfterLookupInspectHook = func() {
				close(entered)
				<-release
			}
			cache.mu.Unlock()
			defer func() {
				cache.mu.Lock()
				cache.testAfterLookupInspectHook = nil
				cache.mu.Unlock()
			}()

			type fbRes struct {
				diag RuntimeDiagnostic
				used bool
			}
			done := make(chan fbRes, 1)
			go func() {
				fb, used := cache.ApplyFallback(makeTransientAlice(), "acct-hash-alice")
				done <- fbRes{diag: fb, used: used}
			}()

			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for Phase 2 hook", name)
			}

			// Mutator must complete cleanly WITHOUT blocking on Phase 2!
			mutDone := make(chan struct{})
			go func() {
				mutator()
				close(mutDone)
			}()
			select {
			case <-mutDone:
			case <-time.After(5 * time.Second):
				close(release)
				t.Fatalf("%s: concurrent mutator blocked during Phase 2 inspection", name)
			}

			close(release)
			select {
			case res := <-done:
				return res.diag, res.used
			case <-time.After(5 * time.Second):
				t.Fatalf("%s: timed out waiting for ApplyFallback completion", name)
				return RuntimeDiagnostic{}, false
			}
		}

		// Case 1: Concurrent Invalidate during Phase 2 -> Phase 3 fails closed.
		seedAlice()
		if fb, used := runWithPhase2Race("concurrent_invalidate", func() {
			cache.Invalidate("antigravity")
		}); used || fb.Status != "error" {
			t.Fatalf("ApplyFallback served post-invalidation fallback after Phase 2 Invalidate: used=%v fb=%+v", used, fb)
		}

		// Case 2: Concurrent InvalidateIfAccountNot(Bob) during Phase 2 -> Phase 3 fails closed.
		seedAlice()
		if fb, used := runWithPhase2Race("concurrent_invalidate_if_not_bob", func() {
			cache.InvalidateIfAccountNot("antigravity", "acct-hash-bob")
		}); used || fb.Status != "error" {
			t.Fatalf("ApplyFallback served stale Alice after Phase 2 InvalidateIfAccountNot(Bob): used=%v fb=%+v", used, fb)
		}

		// Case 3: Concurrent SaveFromDiagnostic(Bob) during Phase 2 -> Alice's ApplyFallback
		// fails closed AND MUST NOT clobber Bob's freshly saved entry.
		seedAlice()
		if fb, used := runWithPhase2Race("concurrent_save_bob", func() {
			if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
				Type:           "antigravity",
				Status:         "ready",
				ExecutablePath: execPath,
				Version:        "1.6.4",
				AccountKeyHash: "acct-hash-bob",
				Models:         []RuntimeModel{{ID: "model-bob", Label: "Bob"}},
			}) {
				t.Errorf("concurrent SaveFromDiagnostic(Bob) failed")
			}
		}); used || fb.Status != "error" {
			t.Fatalf("ApplyFallback served Alice after Phase 2 Save(Bob): used=%v fb=%+v", used, fb)
		}
		bobSnap, ok := cache.Lookup("antigravity", execPath, "1.6.4", "acct-hash-bob")
		if !ok || len(bobSnap.Models) != 1 || bobSnap.Models[0].ID != "model-bob" {
			t.Fatalf("stale Phase 3 Alice lookup clobbered Bob's entry: ok=%v snap=%+v", ok, bobSnap)
		}

		// Case 4: Binary replaced on disk between Phase 2 inspection and Phase 3 -> fails closed and purges.
		seedAlice()
		if fb, used := runWithPhase2Race("concurrent_binary_swap", func() {
			tmpBin := filepath.Join(root, "bin", "agy.new")
			if err := os.WriteFile(tmpBin, []byte("native-agy-v2-swapped"), 0o700); err != nil {
				t.Errorf("write tmp binary: %v", err)
				return
			}
			if err := os.Rename(tmpBin, execPath); err != nil {
				t.Errorf("rename tmp binary: %v", err)
			}
		}); used || fb.Status != "error" {
			t.Fatalf("ApplyFallback served fallback after Phase 2 binary swap: used=%v fb=%+v", used, fb)
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("Phase 3 binary swap did not purge stale Alice entry")
		}

		// Case 5: TTL expires during Phase 2 -> Phase 3 fresh clock check fails closed and purges.
		seedAlice()
		if fb, used := runWithPhase2Race("concurrent_ttl_expiry", func() {
			clockMu.Lock()
			curNow = curNow.Add(DefaultRuntimeCatalogLKGTTL + time.Minute)
			clockMu.Unlock()
		}); used || fb.Status != "error" {
			t.Fatalf("ApplyFallback served expired fallback after Phase 2 TTL expiry: used=%v fb=%+v", used, fb)
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("Phase 3 TTL expiry did not purge expired Alice entry")
		}
	})
}
