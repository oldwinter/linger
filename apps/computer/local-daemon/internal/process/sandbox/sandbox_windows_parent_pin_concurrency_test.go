//go:build windows

package sandbox

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func useIsolatedWindowsJournalDir(t *testing.T) string {
	t.Helper()
	journalDir := filepath.Join(t.TempDir(), "acl-journal")
	prevConfigured := ConfigureWindowsACLJournalDir(journalDir)
	t.Cleanup(func() {
		ConfigureWindowsACLJournalDir(prevConfigured)
		normDir := normalizeWindowsSealPath(journalDir)
		windowsJournalRecoveryMu.Lock()
		delete(windowsJournalCurrentGen, normDir)
		delete(windowsJournalRecoveredGen, normDir)
		windowsJournalRecoveryMu.Unlock()
	})
	return journalDir
}

func TestWindowsParentPinLeasePrecedenceConcurrencyAndRollback(t *testing.T) {
	t.Run("overlapping parent-pin leases are ref-counted", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		f1 := filepath.Join(claudeDir, "settings.json")
		f2 := filepath.Join(claudeDir, "settings.local.json")
		if err := os.WriteFile(f1, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f2, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origF1 := captureExactDACL(t, f1)
		origF2 := captureExactDACL(t, f2)

		appliedA, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{f1},
		}, ApplyOptions{RequireEnforcement: true})
		if appliedA.Cleanup != nil {
			defer appliedA.Cleanup()
		}
		if err != nil {
			t.Fatalf("Apply A: %v", err)
		}
		appliedB, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{f2},
		}, ApplyOptions{RequireEnforcement: true})
		if appliedB.Cleanup != nil {
			defer appliedB.Cleanup()
		}
		if err != nil {
			t.Fatalf("Apply B: %v", err)
		}

		appliedA.Cleanup()
		assertExactDACLEqual(t, "f1 restored while Session B holds parent-pin", origF1, captureExactDACL(t, f1))
		if !captureExactDACL(t, claudeDir).Protected {
			t.Fatal("claudeDir lost parent-pin protection while Session B was still active")
		}
		assertRestrictedChildBlockedDeleteAndRename(t, f2)

		appliedB.Cleanup()
		assertExactDACLEqual(t, "runtimeHome restored after final parent-pin", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after final parent-pin", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "f2 restored after Session B cleanup", origF2, captureExactDACL(t, f2))
	})

	t.Run("same-path parent-pin then read-only upgrades and downgrades cleanly", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		dir := filepath.Join(root, "shared-dir")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		origDir := captureExactDACL(t, dir)

		pinLease, skipped, err := sealParentPinPathLease(dir)
		if err != nil || skipped {
			t.Fatalf("sealParentPinPathLease: skipped=%v err=%v", skipped, err)
		}
		sib1 := filepath.Join(dir, "sib1.txt")
		if err := os.WriteFile(sib1, []byte("ok"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("expected sibling write under ParentPin: %v", err)
		}
		_ = os.Remove(sib1)

		roLease, skipped, err := sealReadOnlyPathLease(dir)
		if err != nil || skipped {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("sealReadOnlyPathLease upgrade: skipped=%v err=%v", skipped, err)
		}
		if err := os.WriteFile(filepath.Join(dir, "blocked.txt"), []byte("no"), 0o600); err == nil {
			_ = releaseWindowsSealLease(roLease)
			_ = releaseWindowsSealLease(pinLease)
			t.Fatal("expected sibling write blocked after ReadOnly upgrade")
		}

		if err := releaseWindowsSealLease(roLease); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("release ReadOnly lease: %v", err)
		}
		if !captureExactDACL(t, dir).Protected {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatal("expected dir to stay protected in ParentPin mode after ReadOnly downgrade")
		}
		sib2 := filepath.Join(dir, "sib2.txt")
		if err := os.WriteFile(sib2, []byte("ok-after-downgrade"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinLease)
			t.Fatalf("expected sibling write after downgrade to ParentPin: %v", err)
		}
		_ = os.Remove(sib2)

		if err := releaseWindowsSealLease(pinLease); err != nil {
			t.Fatalf("release final ParentPin lease: %v", err)
		}
		assertExactDACLEqual(t, "dir after ParentPin -> ReadOnly -> ParentPin -> None", origDir, captureExactDACL(t, dir))
	})

	t.Run("same-path read-only first then parent-pin in both release orders", func(t *testing.T) {
		for _, releaseReadOnlyFirst := range []bool{false, true} {
			name := "release_pin_first"
			if releaseReadOnlyFirst {
				name = "release_readonly_first"
			}
			t.Run(name, func(t *testing.T) {
				useIsolatedWindowsJournalDir(t)
				root := t.TempDir()
				dir := filepath.Join(root, "ro-first-dir")
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				origDir := captureExactDACL(t, dir)

				roLease, _, err := sealReadOnlyPathLease(dir)
				if err != nil {
					t.Fatalf("sealReadOnlyPathLease: %v", err)
				}
				pinLease, _, err := sealParentPinPathLease(dir)
				if err != nil {
					_ = releaseWindowsSealLease(roLease)
					t.Fatalf("sealParentPinPathLease under active ReadOnly: %v", err)
				}
				if err := os.WriteFile(filepath.Join(dir, "nope1.txt"), []byte("no"), 0o600); err == nil {
					_ = releaseWindowsSealLease(pinLease)
					_ = releaseWindowsSealLease(roLease)
					t.Fatal("acquiring ParentPin weakened active ReadOnly seal")
				}

				if releaseReadOnlyFirst {
					if err := releaseWindowsSealLease(roLease); err != nil {
						_ = releaseWindowsSealLease(pinLease)
						t.Fatalf("release ReadOnly: %v", err)
					}
					sib := filepath.Join(dir, "sib-after-ro.txt")
					if err := os.WriteFile(sib, []byte("ok"), 0o600); err != nil {
						_ = releaseWindowsSealLease(pinLease)
						t.Fatalf("expected sibling write after ReadOnly downgraded to ParentPin: %v", err)
					}
					_ = os.Remove(sib)
					if err := os.Rename(dir, dir+".bak"); err == nil {
						_ = os.Rename(dir+".bak", dir)
						_ = releaseWindowsSealLease(pinLease)
						t.Fatal("dir was renameable while ParentPin was still active")
					}
					if err := releaseWindowsSealLease(pinLease); err != nil {
						t.Fatalf("release final ParentPin: %v", err)
					}
				} else {
					if err := releaseWindowsSealLease(pinLease); err != nil {
						_ = releaseWindowsSealLease(roLease)
						t.Fatalf("release ParentPin under active ReadOnly: %v", err)
					}
					if err := os.WriteFile(filepath.Join(dir, "nope2.txt"), []byte("no"), 0o600); err == nil {
						_ = releaseWindowsSealLease(roLease)
						t.Fatal("releasing ParentPin weakened active ReadOnly seal")
					}
					if err := releaseWindowsSealLease(roLease); err != nil {
						t.Fatalf("release final ReadOnly: %v", err)
					}
				}
				assertExactDACLEqual(t, "dir after mixed ReadOnly/ParentPin", origDir, captureExactDACL(t, dir))
			})
		}
	})

	t.Run("ancestor ReadOnlySweep first then descendant ParentPin does not poison sibling writes", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-sweep-first")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		sibling := filepath.Join(claudeDir, "history.jsonl")
		cred := filepath.Join(claudeDir, ".credentials.json")
		if err := os.WriteFile(settings, []byte(`{"sealed":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(sibling, []byte("initial\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cred, []byte(`{"token":"old"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)
		origSibling := captureExactDACL(t, sibling)

		sweepApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			ReadOnlySweep: true,
			ReadOnlyPaths: []string{runtimeHome},
		}, ApplyOptions{RequireEnforcement: true})
		if sweepApplied.Cleanup != nil {
			defer sweepApplied.Cleanup()
		}
		if err != nil {
			t.Fatalf("Apply(sweep): %v", err)
		}

		stdApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if stdApplied.Cleanup != nil {
			defer stdApplied.Cleanup()
		}
		if err != nil {
			t.Fatalf("Apply(standard under sweep): %v", err)
		}

		if err := os.WriteFile(sibling, []byte("should-fail\n"), 0o600); err == nil {
			t.Fatal("sibling became writable while ancestor ReadOnlySweep was still active")
		}

		sweepApplied.Cleanup()

		if err := os.WriteFile(sibling, []byte("writable-after-sweep\n"), 0o600); err != nil {
			t.Fatalf("sibling stayed read-only after ancestor sweep released: %v", err)
		}
		tmpCred := filepath.Join(claudeDir, ".credentials.json.tmp")
		if err := os.WriteFile(tmpCred, []byte(`{"token":"new"}`), 0o600); err != nil {
			t.Fatalf("create sibling tmp after ancestor sweep released: %v", err)
		}
		if err := os.Rename(tmpCred, cred); err != nil {
			t.Fatalf("atomic replace sibling cred after ancestor sweep released: %v", err)
		}
		assertRestrictedChildBlockedDeleteAndRename(t, settings)

		stdApplied.Cleanup()
		assertExactDACLEqual(t, "runtimeHome restored after sweep-first overlap", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after sweep-first overlap", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings restored after sweep-first overlap", origSettings, captureExactDACL(t, settings))
		assertExactDACLEqual(t, "sibling restored after sweep-first overlap", origSibling, captureExactDACL(t, sibling))
	})

	t.Run("descendant ParentPin first then ancestor ReadOnlySweep in both release orders", func(t *testing.T) {
		for _, releasePinFirst := range []bool{false, true} {
			name := "release_sweep_first"
			if releasePinFirst {
				name = "release_pin_first"
			}
			t.Run(name, func(t *testing.T) {
				useIsolatedWindowsJournalDir(t)
				root := t.TempDir()
				runtimeHome := filepath.Join(root, "rh-pin-first")
				claudeDir := filepath.Join(runtimeHome, ".claude")
				if err := os.MkdirAll(claudeDir, 0o700); err != nil {
					t.Fatal(err)
				}
				settings := filepath.Join(claudeDir, "settings.json")
				sibling := filepath.Join(claudeDir, "history.jsonl")
				if err := os.WriteFile(settings, []byte(`{"sealed":true}`), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(sibling, []byte("initial\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				origHome := captureExactDACL(t, runtimeHome)
				origClaude := captureExactDACL(t, claudeDir)
				origSettings := captureExactDACL(t, settings)
				origSibling := captureExactDACL(t, sibling)

				stdApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
					WritablePaths: []string{runtimeHome},
					ReadOnlyPaths: []string{settings},
				}, ApplyOptions{RequireEnforcement: true})
				if stdApplied.Cleanup != nil {
					defer stdApplied.Cleanup()
				}
				if err != nil {
					t.Fatalf("Apply(standard): %v", err)
				}
				sweepApplied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
					ReadOnlySweep: true,
					ReadOnlyPaths: []string{runtimeHome},
				}, ApplyOptions{RequireEnforcement: true})
				if sweepApplied.Cleanup != nil {
					defer sweepApplied.Cleanup()
				}
				if err != nil {
					t.Fatalf("Apply(sweep): %v", err)
				}

				if err := os.WriteFile(sibling, []byte("blocked-by-sweep\n"), 0o600); err == nil {
					t.Fatal("sibling was writable while concurrent ReadOnlySweep was active")
				}

				if releasePinFirst {
					stdApplied.Cleanup()
					if err := os.WriteFile(sibling, []byte("still-blocked\n"), 0o600); err == nil {
						t.Fatal("releasing ParentPin weakened active ReadOnlySweep")
					}
					sweepApplied.Cleanup()
				} else {
					sweepApplied.Cleanup()
					if err := os.WriteFile(sibling, []byte("writable-after-sweep\n"), 0o600); err != nil {
						t.Fatalf("sibling remained read-only after sweep downgrade to ParentPin: %v", err)
					}
					assertRestrictedChildBlockedDeleteAndRename(t, settings)
					stdApplied.Cleanup()
				}

				assertExactDACLEqual(t, "runtimeHome restored", origHome, captureExactDACL(t, runtimeHome))
				assertExactDACLEqual(t, "claudeDir restored", origClaude, captureExactDACL(t, claudeDir))
				assertExactDACLEqual(t, "settings restored", origSettings, captureExactDACL(t, settings))
				assertExactDACLEqual(t, "sibling restored", origSibling, captureExactDACL(t, sibling))
			})
		}
	})

	t.Run("interleaved ancestor release during child ParentPin publication reconciles with bounded retry", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-interleaved")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(claudeDir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSibling := captureExactDACL(t, sibling)

		roHomeLease, _, err := sealReadOnlyPathLease(runtimeHome)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease(runtimeHome): %v", err)
		}

		origBackoffs := restoreRetryBackoffs
		restoreRetryBackoffs = []time.Duration{0, 0}
		t.Cleanup(func() { restoreRetryBackoffs = origBackoffs })

		// Interleave: the moment child applies its deferred ReadOnly DACL,
		// trigger ancestor ReadOnly release concurrently and wait until the
		// ancestor removes its ReadOnly entry from windowsSealState (before
		// releaseDeferredChildren blocks on child's key slot), then inject one
		// transient failure on the first child ParentPin reconciliation write
		// to prove bounded retry reconciles cleanly without leaving child stuck!
		childApplying := make(chan struct{})
		cancelCh := make(chan struct{})
		var cancelOnce sync.Once
		cancel := func() { cancelOnce.Do(func() { close(cancelCh) }) }
		var triggered atomic.Bool
		var pollTimedOut atomic.Bool
		var reconcileAttempts atomic.Int32

		origApply := applyWindowsSDDLToHandleFn
		origRestore := restoreWindowsDACLHandleFn
		applyWindowsSDDLToHandleFn = func(handle windows.Handle, sddl string, flag windows.SECURITY_INFORMATION) error {
			err := origApply(handle, sddl, flag)
			if err == nil && triggered.CompareAndSwap(false, true) {
				close(childApplying)
				cleared := false
				deadline := time.Now().Add(5 * time.Second)
				for time.Now().Before(deadline) {
					select {
					case <-cancelCh:
						return err
					default:
					}
					windowsSealMu.Lock()
					_, stillSealed := windowsSealState[roHomeLease.key]
					windowsSealMu.Unlock()
					if !stillSealed {
						cleared = true
						break
					}
					select {
					case <-cancelCh:
						return err
					case <-time.After(time.Millisecond):
					}
				}
				if !cleared {
					pollTimedOut.Store(true)
					t.Errorf("timed out waiting for interleaved ancestor ReadOnly entry %s to clear", runtimeHome)
				}
			}
			return err
		}
		restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, sddl string, protected bool) error {
			if matchesWindowsTestPath(cleanPath, claudeDir) {
				if reconcileAttempts.Add(1) == 1 {
					return errors.New("simulated transient reconciliation failure")
				}
			}
			return origRestore(handle, cleanPath, sddl, protected)
		}

		ancErrCh := make(chan error, 1)
		workerDone := make(chan struct{})
		t.Cleanup(func() {
			cancel()
			select {
			case <-workerDone:
				applyWindowsSDDLToHandleFn = origApply
				restoreWindowsDACLHandleFn = origRestore
			case <-time.After(5 * time.Second):
				t.Errorf("timed out joining interleaved ancestor release worker during cleanup; skipping global hook restore")
			}
		})
		go func() {
			defer close(workerDone)
			select {
			case <-childApplying:
			case <-cancelCh:
				ancErrCh <- errors.New("interleaved ancestor worker canceled during cleanup")
				return
			case <-time.After(5 * time.Second):
				t.Errorf("interleaved ancestor worker timed out waiting for childApplying")
				ancErrCh <- errors.New("timed out waiting for childApplying")
				return
			}
			ancErrCh <- releaseWindowsSealLease(roHomeLease)
		}()

		pinClaudeLease, _, pinErr := sealParentPinPathLease(claudeDir)
		if pinErr != nil {
			t.Fatalf("sealParentPinPathLease(interleaved): %v", pinErr)
		}
		if pollTimedOut.Load() {
			_ = releaseWindowsSealLease(pinClaudeLease)
			t.Fatal("interleaved ancestor-clear poll timed out")
		}
		select {
		case ancErr := <-ancErrCh:
			if ancErr != nil {
				_ = releaseWindowsSealLease(pinClaudeLease)
				t.Fatalf("concurrent ancestor release err = %v", ancErr)
			}
		case <-time.After(5 * time.Second):
			_ = releaseWindowsSealLease(pinClaudeLease)
			t.Fatal("timed out waiting for concurrent ancestor release")
		}
		if reconcileAttempts.Load() < 2 {
			_ = releaseWindowsSealLease(pinClaudeLease)
			t.Fatalf("expected bounded retry on transient reconciliation error (>=2 attempts), got %d", reconcileAttempts.Load())
		}
		if err := os.WriteFile(sibling, []byte("writable-after-interleave"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinClaudeLease)
			t.Fatalf("child remained stuck read-only after interleaved ancestor release: %v", err)
		}

		if err := releaseWindowsSealLease(pinClaudeLease); err != nil {
			t.Fatalf("release child ParentPin: %v", err)
		}
		assertExactDACLEqual(t, "runtimeHome restored after interleave", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after interleave", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "sibling restored after interleave", origSibling, captureExactDACL(t, sibling))
	})

	t.Run("persistent descendant reconciliation error is propagated and recovers on retry", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-persist-reconcile")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(claudeDir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)

		origBackoffs := restoreRetryBackoffs
		origSchedule := windowsPendingRetrySchedule
		restoreRetryBackoffs = []time.Duration{0}
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() {
			restoreRetryBackoffs = origBackoffs
			windowsPendingRetrySchedule = origSchedule
		})

		roHomeLease, _, err := sealReadOnlyPathLease(runtimeHome)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease: %v", err)
		}
		pinClaudeLease, _, err := sealParentPinPathLease(claudeDir)
		if err != nil {
			_ = releaseWindowsSealLease(roHomeLease)
			t.Fatalf("sealParentPinPathLease: %v", err)
		}

		persistErr := errors.New("persistent reconciliation failure")
		failReconcile := true
		origRestore := restoreWindowsDACLHandleFn
		restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, sddl string, protected bool) error {
			if failReconcile && matchesWindowsTestPath(cleanPath, claudeDir) {
				return persistErr
			}
			return origRestore(handle, cleanPath, sddl, protected)
		}
		t.Cleanup(func() { restoreWindowsDACLHandleFn = origRestore })

		if err := releaseWindowsSealLease(roHomeLease); !errors.Is(err, persistErr) {
			failReconcile = false
			_ = releaseWindowsSealLease(pinClaudeLease)
			t.Fatalf("releaseWindowsSealLease(roHome) = %v, want wrapped %v", err, persistErr)
		}

		failReconcile = false
		if err := RetryPendingUnlocks(); err != nil {
			_ = releaseWindowsSealLease(pinClaudeLease)
			t.Fatalf("RetryPendingUnlocks: %v", err)
		}
		if err := os.WriteFile(sibling, []byte("writable-after-retry"), 0o600); err != nil {
			_ = releaseWindowsSealLease(pinClaudeLease)
			t.Fatalf("expected sibling writable after RetryPendingUnlocks: %v", err)
		}
		if err := releaseWindowsSealLease(pinClaudeLease); err != nil {
			t.Fatalf("release final pinClaudeLease: %v", err)
		}
		assertExactDACLEqual(t, "runtimeHome restored", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored", origClaude, captureExactDACL(t, claudeDir))
	})

	t.Run("failed ancestor initial seal rollback does not strand deferred child ParentPin", func(t *testing.T) {
		const syncTimeout = 5 * time.Second
		useIsolatedWindowsJournalDir(t)
		if err := RecoverStaleWindowsACLLeases(); err != nil {
			t.Fatalf("RecoverStaleWindowsACLLeases(pre-pause): %v", err)
		}
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-anc-fail")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(claudeDir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)

		ancEnteredApply := make(chan struct{})
		releaseAncApply := make(chan struct{})
		var unblockOnce sync.Once
		unblock := func() { unblockOnce.Do(func() { close(releaseAncApply) }) }

		ancApplyErr := errors.New("simulated ancestor SetSecurityInfo failure")
		var hooked atomic.Bool
		origApply := applyWindowsSDDLToHandleFn
		applyWindowsSDDLToHandleFn = func(handle windows.Handle, sddl string, flag windows.SECURITY_INFORMATION) error {
			if hooked.CompareAndSwap(false, true) {
				close(ancEnteredApply)
				select {
				case <-releaseAncApply:
				case <-time.After(syncTimeout):
					t.Errorf("paused apply hook timed out waiting for releaseAncApply")
				}
				return ancApplyErr
			}
			return origApply(handle, sddl, flag)
		}

		ancErrCh := make(chan error, 1)
		workerDone := make(chan struct{})
		t.Cleanup(func() {
			unblock()
			select {
			case <-workerDone:
				applyWindowsSDDLToHandleFn = origApply
			case <-time.After(syncTimeout):
				t.Errorf("timed out joining paused ancestor seal worker during cleanup; skipping global hook restore")
			}
		})
		go func() {
			defer close(workerDone)
			_, _, err := sealReadOnlyPathLease(runtimeHome)
			ancErrCh <- err
		}()

		select {
		case <-ancEnteredApply:
		case <-time.After(syncTimeout):
			t.Fatal("timed out waiting for ancestor seal to enter apply hook")
		}
		// Child acquires ParentPin while ancestor is published as ReadOnly ->
		// child defers under ancestor!
		pinLease, _, err := sealParentPinPathLease(claudeDir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease under in-flight ancestor: %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(pinLease) }()
		if err := os.WriteFile(sibling, []byte("blocked-while-deferred"), 0o600); err == nil {
			t.Fatal("expected sibling blocked while child ParentPin is deferred under in-flight ancestor")
		}

		unblock()
		select {
		case err := <-ancErrCh:
			if !errors.Is(err, ancApplyErr) {
				t.Fatalf("ancestor seal err = %v, want wrapped %v", err, ancApplyErr)
			}
		case <-time.After(syncTimeout):
			t.Fatal("timed out waiting for failed ancestor seal rollback")
		}
		if err := os.WriteFile(sibling, []byte("unstranded"), 0o600); err != nil {
			t.Fatalf("child ParentPin remained stranded after failed ancestor rollback: %v", err)
		}
		if err := releaseWindowsSealLease(pinLease); err != nil {
			t.Fatalf("release child ParentPin: %v", err)
		}
		assertExactDACLEqual(t, "runtimeHome intact after failed seal", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored after unstranded child release", origClaude, captureExactDACL(t, claudeDir))
	})

	t.Run("partial parent-pin failure rolls back sealed files and inner pinned dirs", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-rollback")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"v":1}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		homeShortNorm := normalizeWindowsSealPath(runtimeHome)
		homeLongNorm := homeShortNorm
		if longAlias := expandWindowsLongPathAlias(runtimeHome); longAlias != "" {
			homeLongNorm = normalizeWindowsSealPath(longAlias)
		}
		injectedErr := errors.New("simulated outer parent-pin failure")
		origPinFn := sealParentPinPathLeaseFn
		sealParentPinPathLeaseFn = func(path string) (windowsSealLease, bool, error) {
			norm := normalizeWindowsSealPath(path)
			if norm == homeShortNorm || norm == homeLongNorm {
				return windowsSealLease{}, false, injectedErr
			}
			return origPinFn(path)
		}
		t.Cleanup(func() { sealParentPinPathLeaseFn = origPinFn })

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: false})
		if applied.Cleanup != nil {
			defer applied.Cleanup()
		}
		if err != nil {
			t.Fatalf("Apply unexpected error: %v", err)
		}
		if applied.Enforced || applied.Backend != BackendNone || !strings.Contains(applied.FallbackReason, injectedErr.Error()) {
			t.Fatalf("unexpected degraded result: %+v", applied)
		}
		assertExactDACLEqual(t, "runtimeHome untouched on rollback", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir rolled back", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings rolled back", origSettings, captureExactDACL(t, settings))
		if err := os.WriteFile(settings, []byte(`{"writable":true}`), 0o600); err != nil {
			t.Fatalf("settings not writable after rollback: %v", err)
		}
	})

	t.Run("mixed 8.3 short and long path aliases pin parent cleanly", func(t *testing.T) {
		useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "Long Runtime Home Directory")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"short":"alias"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		srcUTF16, err := windows.UTF16PtrFromString(runtimeHome)
		if err != nil {
			t.Fatal(err)
		}
		buf := make([]uint16, len(runtimeHome)+64)
		n, err := windows.GetShortPathName(srcUTF16, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 || int(n) >= len(buf) {
			t.Skipf("8.3 short names unavailable on test volume: n=%d err=%v", n, err)
		}
		shortRuntimeHome := windows.UTF16ToString(buf[:n])
		if strings.EqualFold(shortRuntimeHome, runtimeHome) {
			t.Skip("8.3 short names disabled on test volume")
		}

		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{shortRuntimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply(short writable + long readOnly): %v", err)
		}
		defer applied.Cleanup()
		assertRestrictedChildBlockedDeleteAndRename(t, settings)
		applied.Cleanup()
		assertExactDACLEqual(t, "claudeDir restored after short/long alias", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings restored after short/long alias", origSettings, captureExactDACL(t, settings))
	})
}

func TestWindowsParentPinDowngradeFailsClosedOnMissingOrMismatchedTarget(t *testing.T) {
	for _, tc := range []struct {
		name    string
		fault   string
		wantErr error
	}{
		{name: "target_missing", fault: "missing", wantErr: os.ErrNotExist},
		{name: "identity_mismatch", fault: "mismatch", wantErr: errSealIdentityMismatch},
	} {
		t.Run(tc.name, func(t *testing.T) {
			useIsolatedWindowsJournalDir(t)
			root := t.TempDir()
			dir := filepath.Join(root, "downgrade-dir")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			origDir := captureExactDACL(t, dir)

			pinLease, _, err := sealParentPinPathLease(dir)
			if err != nil {
				t.Fatalf("sealParentPinPathLease: %v", err)
			}
			roLease, _, err := sealReadOnlyPathLease(dir)
			if err != nil {
				_ = releaseWindowsSealLease(pinLease)
				t.Fatalf("sealReadOnlyPathLease: %v", err)
			}

			dirShortNorm := normalizeWindowsSealPath(dir)
			dirLongNorm := dirShortNorm
			if longAlias := expandWindowsLongPathAlias(dir); longAlias != "" {
				dirLongNorm = normalizeWindowsSealPath(longAlias)
			}
			origOpen := openPinnedWindowsTargetFn
			injectFault := true
			openPinnedWindowsTargetFn = func(rawPath string, access uint32) (*pinnedWindowsTarget, error) {
				norm := normalizeWindowsSealPath(rawPath)
				if injectFault && (norm == dirShortNorm || norm == dirLongNorm) {
					if tc.fault == "missing" {
						return nil, &os.PathError{Op: "open target", Path: rawPath, Err: windows.ERROR_FILE_NOT_FOUND}
					}
					return &pinnedWindowsTarget{
						cleanPath: filepath.Clean(rawPath),
						isDir:     true,
						hasFileID: true,
						fileID:    windowsFileIdentity{volumeSerial: 0xDEAD, fileIndexHigh: 0xBEEF, fileIndexLow: 0x1},
					}, nil
				}
				return origOpen(rawPath, access)
			}
			t.Cleanup(func() { openPinnedWindowsTargetFn = origOpen })

			downgradeErr := releaseWindowsSealLease(roLease)
			if !errors.Is(downgradeErr, tc.wantErr) {
				injectFault = false
				_ = releaseWindowsSealLease(pinLease)
				t.Fatalf("downgrade error = %v, want wrapped %v", downgradeErr, tc.wantErr)
			}

			windowsSealMu.Lock()
			st := windowsSealState[roLease.key]
			gotApplied := windowsSealModeNone
			if st != nil {
				gotApplied = st.appliedMode
			}
			windowsSealMu.Unlock()
			if gotApplied != windowsSealModeReadOnly {
				injectFault = false
				_ = releaseWindowsSealLease(pinLease)
				t.Fatalf("failed downgrade falsely updated appliedMode to %s, want read-only", gotApplied)
			}

			injectFault = false
			if err := releaseWindowsSealLease(pinLease); err != nil {
				t.Fatalf("final releaseWindowsSealLease(pinLease): %v", err)
			}
			assertExactDACLEqual(t, "dir restored after final release", origDir, captureExactDACL(t, dir))
		})
	}
}
