package native

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
)

func TestClaudeResidentSandboxCleanupLeaseRetentionAcrossParkedTurns(t *testing.T) {
	origApply := applySandboxFn
	t.Cleanup(func() {
		_, _ = StopAllParkedResidents()
		applySandboxFn = origApply
	})

	newFakeSandboxProfile := func(t *testing.T, rootDir string, onApply func() func()) (Profile, *[]func(), *sync.Mutex) {
		t.Helper()
		sessionRoot := filepath.Join(rootDir, "sessions")
		env := map[string]string{
			"CLAUDE_FAKE_DIR":     rootDir,
			"CLAUDE_FAKE_SESSION": claudeTestSession,
			claudeSessionRoot:     sessionRoot,
		}
		profile := claudeFakeProfile(t, "resident", env)
		profile.SandboxPolicy = &sandbox.Policy{
			ReadOnlyPaths: []string{filepath.Join(rootDir, ".claude", "settings.json")},
			WritablePaths: []string{rootDir},
		}
		var opMu sync.Mutex
		var opCleanups []func()
		profile.OnSandboxCleanup = func(fn func()) {
			if fn == nil {
				return
			}
			opMu.Lock()
			opCleanups = append(opCleanups, fn)
			opMu.Unlock()
		}
		applySandboxFn = func(_ *exec.Cmd, _ sandbox.Policy, _ sandbox.ApplyOptions) (sandbox.Applied, error) {
			return sandbox.Applied{
				Enforced: true,
				Backend:  sandbox.BackendWindowsACLJob,
				Cleanup:  onApply(),
			}, nil
		}
		return profile, &opCleanups, &opMu
	}

	drainSimulatedExecutorFinish := func(opCleanups *[]func(), opMu *sync.Mutex) {
		opMu.Lock()
		pending := *opCleanups
		*opCleanups = nil
		opMu.Unlock()
		for i := len(pending) - 1; i >= 0; i-- {
			pending[i]()
		}
	}

	t.Run("parked_turn_retains_lease_across_adoption_and_releases_once_on_retire", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 2)
		t.Cleanup(func() { _, _ = StopAllParkedResidents() })

		var applyCalls atomic.Int32
		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, opCleanups, opMu := newFakeSandboxProfile(t, rootDir, func() func() {
			applyCalls.Add(1)
			return func() { cleanupCalls.Add(1) }
		})

		// Turn 1 spawns resident and parks it.
		_, out1 := claudeFinish(t, claudeStart(t, profile, "turn 1", RunSpec{
			AssignSessionID:   claudeTestSession,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out1.Status != statusCompleted || out1.ExitConfirmed || out1.ExitUnconfirmed {
			t.Fatalf("Turn 1 outcome = %+v, want completed+parked (ExitConfirmed=false)", out1)
		}
		if live, _ := claudeResidents.peek(filepath.Join(rootDir, "sessions"), func(*claudeProcess) []string { return nil }); !live {
			t.Fatal("Turn 1 did not leave Claude resident parked")
		}
		// Simulate Executor.Start's finish() draining per-Operation cleanups.
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if got := applyCalls.Load(); got != 1 {
			t.Fatalf("Turn 1 applyCalls = %d, want 1", got)
		}
		if got := cleanupCalls.Load(); got != 0 {
			t.Fatalf("sandbox cleanup ran during Turn 1 finish() while resident is parked: count=%d", got)
		}

		// Turn 2 adopts the parked resident (no new sandbox.Apply) and re-parks.
		_, out2 := claudeFinish(t, claudeStart(t, profile, "turn 2", RunSpec{
			ResumeID:          claudeTestSession,
			ResumeRequired:    true,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out2.Status != statusCompleted || out2.ExitConfirmed || out2.ExitUnconfirmed || out2.Output != "done 2" {
			t.Fatalf("Turn 2 outcome = %+v, want completed+parked with reused output 'done 2'", out2)
		}
		if live, _ := claudeResidents.peek(filepath.Join(rootDir, "sessions"), func(*claudeProcess) []string { return nil }); !live {
			t.Fatal("Turn 2 did not keep Claude resident parked")
		}
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if got := applyCalls.Load(); got != 1 {
			t.Fatalf("Turn 2 unexpectedly re-spawned instead of adopting resident: applyCalls=%d", got)
		}
		if got := cleanupCalls.Load(); got != 0 {
			t.Fatalf("sandbox cleanup ran during Turn 2 finish() while resident is still parked: count=%d", got)
		}

		// Retire parked resident -> cleanup must execute exactly once.
		if err := StopParkedClaudeResidentForCredentials(filepath.Join(rootDir, "sessions")); err != nil {
			t.Fatalf("StopParkedClaudeResidentForCredentials: %v", err)
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after resident retire = %d, want 1", got)
		}
		// Repeated stops must be idempotent.
		if _, err := StopAllParkedResidents(); err != nil {
			t.Fatalf("StopAllParkedResidents: %v", err)
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after repeated stop = %d, want 1", got)
		}
	})

	t.Run("prestart_retains_lease_until_adoption_and_retire", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 2)
		t.Cleanup(func() { _, _ = StopAllParkedResidents() })

		var applyCalls atomic.Int32
		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, opCleanups, opMu := newFakeSandboxProfile(t, rootDir, func() func() {
			applyCalls.Add(1)
			return func() { cleanupCalls.Add(1) }
		})

		_, preOut := claudeFinish(t, claudeStart(t, profile, "", RunSpec{
			PrepareOnly:     true,
			AssignSessionID: claudeTestSession,
		}), 15*time.Second)
		if preOut.Status != statusCompleted || !preOut.Parked {
			t.Fatalf("prestart outcome = %+v, want completed+Parked", preOut)
		}
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if applyCalls.Load() != 1 || cleanupCalls.Load() != 0 {
			t.Fatalf("after prestart: apply=%d cleanup=%d, want 1/0", applyCalls.Load(), cleanupCalls.Load())
		}

		// Adopt prestarted resident on Turn 1.
		_, out1 := claudeFinish(t, claudeStart(t, profile, "adopt prestart", RunSpec{
			AssignSessionID:   claudeTestSession,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out1.Status != statusCompleted || out1.ExitConfirmed || out1.ExitUnconfirmed {
			t.Fatalf("adopted Turn 1 outcome = %+v, want completed+parked (ExitConfirmed=false)", out1)
		}
		if live, _ := claudeResidents.peek(filepath.Join(rootDir, "sessions"), func(*claudeProcess) []string { return nil }); !live {
			t.Fatal("adopted Turn 1 did not keep prestarted Claude resident parked")
		}
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if applyCalls.Load() != 1 || cleanupCalls.Load() != 0 {
			t.Fatalf("after adopted Turn 1: apply=%d cleanup=%d, want 1/0", applyCalls.Load(), cleanupCalls.Load())
		}

		if _, err := StopAllParkedResidents(); err != nil {
			t.Fatalf("StopAllParkedResidents: %v", err)
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after prestarted resident retire = %d, want 1", got)
		}
	})

	t.Run("non_parked_turn_releases_lease_on_exit", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 0)

		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, _, _ := newFakeSandboxProfile(t, rootDir, func() func() {
			return func() { cleanupCalls.Add(1) }
		})

		_, out := claudeFinish(t, claudeStart(t, profile, "one-shot", RunSpec{
			AssignSessionID:   claudeTestSession,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out.Status != statusCompleted || !out.ExitConfirmed {
			t.Fatalf("non-parked outcome = %+v, want completed+ExitConfirmed", out)
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after non-parked exit = %d, want 1", got)
		}
	})

	t.Run("launch_failure_releases_lease_immediately", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 2)

		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, _, _ := newFakeSandboxProfile(t, rootDir, func() func() {
			return func() { cleanupCalls.Add(1) }
		})
		profile.RetainProcessTemp = func() (func() error, error) {
			return nil, errors.New("simulated retain temp failure")
		}

		rt := newClaudeRuntime(profile)
		_, err := rt.Start(context.Background(), "hello", RunSpec{
			AssignSessionID: claudeTestSession,
			ClaudePolicy:    &ClaudeToolPolicy{},
		})
		if err == nil {
			t.Fatal("expected Start to fail when RetainProcessTemp fails")
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after launch failure = %d, want 1 (zero lease leak)", got)
		}
	})
}

func TestResidentSandboxFingerprintIncludesSealedFilesInWritableDirs(t *testing.T) {
	root := t.TempDir()
	base := Profile{
		SandboxPolicy: &sandbox.Policy{
			WritablePaths: []string{root},
		},
	}
	sealed := Profile{
		SandboxPolicy: &sandbox.Policy{
			WritablePaths:             []string{root},
			SealedFilesInWritableDirs: []string{filepath.Join(root, ".claude", "settings.json")},
		},
	}
	if residentSandboxFingerprint(base) == residentSandboxFingerprint(sealed) {
		t.Fatal("residentSandboxFingerprint must distinguish policies with different SealedFilesInWritableDirs")
	}
}
