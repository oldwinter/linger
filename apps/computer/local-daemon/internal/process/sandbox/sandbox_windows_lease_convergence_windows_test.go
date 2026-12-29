//go:build windows

package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"golang.org/x/sys/windows"
)

// TestWindowsMissingJournalUpgradeRollbackAndAliasRetryConvergence verifies
// P2-3, P2-4, and P2-5 end-to-end on Windows NTFS.
func TestWindowsMissingJournalUpgradeRollbackAndAliasRetryConvergence(t *testing.T) {
	t.Run("missing_journal_upgrade_fails_closed", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		root := t.TempDir()
		dir := filepath.Join(root, "rh-p23-missing")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		pinLease, _, err := sealParentPinPathLease(dir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease: %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(pinLease) }()

		windowsSealMu.Lock()
		entryID := windowsSealState[pinLease.key].journalEntryID
		windowsSealMu.Unlock()
		if err := os.Remove(filepath.Join(journalDir, entryID+".json")); err != nil {
			t.Fatalf("remove journal before upgrade: %v", err)
		}

		if _, _, upErr := sealReadOnlyPathLease(dir); !errors.Is(upErr, errWindowsJournalMissing) {
			t.Fatalf("sealReadOnlyPathLease(missing journal) = %v, want errWindowsJournalMissing", upErr)
		}
		windowsSealMu.Lock()
		roRefs := windowsSealState[pinLease.key].readOnlyRefs
		windowsSealMu.Unlock()
		if roRefs != 0 {
			t.Fatalf("readOnlyRefs bumped to %d after failed missing-journal upgrade", roRefs)
		}
	})

	t.Run("rollback_and_stale_alias_cleanup_failures_enqueue_retry_and_converge", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)
		store := openWindowsACLJournalStore(journalDir)

		origSchedule := windowsPendingRetrySchedule
		origApply := applyWindowsSDDLToHandleFn
		origWrite := windowsACLJournalWriteFn
		origRemove := windowsACLJournalRemoveFn
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() {
			windowsPendingRetrySchedule = origSchedule
			applyWindowsSDDLToHandleFn = origApply
			windowsACLJournalWriteFn = origWrite
			windowsACLJournalRemoveFn = origRemove
		})

		root := t.TempDir()

		// (a) acquireOwnerAndApply rollback unlink failure enqueues RollbackAcquire retry.
		fAcq := filepath.Join(root, "acq-rb.txt")
		if err := os.WriteFile(fAcq, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		applyWindowsSDDLToHandleFn = func(_ windows.Handle, _ string, _ windows.SECURITY_INFORMATION) error {
			return errors.New("simulated apply failure")
		}
		failUnlink := true
		windowsACLJournalRemoveFn = func(path string) error {
			if failUnlink {
				return errors.New("simulated rollback unlink failure")
			}
			return os.Remove(path)
		}
		if _, _, err := sealReadOnlyPathLease(fAcq); !errors.Is(err, errWindowsJournalRollbackFailed) {
			t.Fatalf("expected errWindowsJournalRollbackFailed on acquire rollback failure, got %v", err)
		}
		applyWindowsSDDLToHandleFn = origApply
		windowsSealMu.Lock()
		pendingCount := len(windowsPendingJournalOps)
		windowsSealMu.Unlock()
		if pendingCount == 0 {
			t.Fatal("expected pending RollbackAcquire journal op enqueued")
		}
		failUnlink = false
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(RollbackAcquire): %v", err)
		}
		if recs, _ := store.listEntries(); len(recs) != 0 {
			t.Fatalf("expected rollback acquire journal cleaned up, found %d entries", len(recs))
		}

		// (b) updateOwnerMode rollback write failure on ReadOnly upgrade enqueues SyncOwnerMode retry.
		dirUp := filepath.Join(root, "up-rb-dir")
		if err := os.MkdirAll(dirUp, 0o700); err != nil {
			t.Fatal(err)
		}
		pinLease, _, err := sealParentPinPathLease(dirUp)
		if err != nil {
			t.Fatalf("sealParentPinPathLease: %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(pinLease) }()
		windowsSealMu.Lock()
		upEntryID := windowsSealState[pinLease.key].journalEntryID
		windowsSealMu.Unlock()

		applyWindowsSDDLToHandleFn = func(_ windows.Handle, _ string, _ windows.SECURITY_INFORMATION) error {
			return errors.New("simulated upgrade apply failure")
		}
		writeCalls := 0
		failRbWrite := true
		windowsACLJournalWriteFn = func(path string, data []byte, _ bool) error {
			writeCalls++
			if failRbWrite && writeCalls == 2 {
				return errors.New("simulated upgrade rollback write failure")
			}
			return os.WriteFile(path, data, 0o600)
		}
		if _, _, err := sealReadOnlyPathLease(dirUp); !errors.Is(err, errWindowsJournalRollbackFailed) {
			t.Fatalf("expected errWindowsJournalRollbackFailed on upgrade rollback write failure, got %v", err)
		}
		applyWindowsSDDLToHandleFn = origApply
		failRbWrite = false
		windowsACLJournalWriteFn = nil
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(SyncOwnerMode): %v", err)
		}
		entryAfterSync, err := store.readEntryFile(upEntryID + ".json")
		if err != nil {
			t.Fatalf("readEntryFile(upEntryID): %v", err)
		}
		if effectiveJournalOwnersMode(entryAfterSync.Owners) != windowsSealModeParentPin {
			t.Fatalf("expected owner mode converged back to parent-pin, got %+v", entryAfterSync.Owners)
		}

		// (c) handleStaleAliasUnlock removeOwnerOnly failure enqueues RemoveOwner retry.
		fStale := filepath.Join(root, "stale-rm.txt")
		if err := os.WriteFile(fStale, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		staleLease, _, err := sealReadOnlyPathLease(fStale)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease(fStale): %v", err)
		}
		windowsSealMu.Lock()
		staleEntryID := windowsSealState[staleLease.key].journalEntryID
		windowsSealMu.Unlock()
		if err := os.Remove(fStale); err != nil {
			t.Fatalf("remove fStale: %v", err)
		}
		failUnlink = true
		if err := UnlockPath(fStale); err == nil {
			t.Fatal("expected error when removeOwnerOnly unlink fails in handleStaleAliasUnlock")
		}
		failUnlink = false
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(RemoveOwner): %v", err)
		}
		if _, err := store.readEntryFile(staleEntryID + ".json"); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected stale journal removed after retry, got %v", err)
		}
	})

	t.Run("alias_write_failures_at_all_three_sites_enqueue_retry_and_converge", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)
		store := openWindowsACLJournalStore(journalDir)

		origSchedule := windowsPendingRetrySchedule
		origWrite := windowsACLJournalWriteFn
		origAliasWarn := windowsJournalAliasWarnFn
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() {
			windowsPendingRetrySchedule = origSchedule
			windowsACLJournalWriteFn = origWrite
			windowsJournalAliasWarnFn = origAliasWarn
		})

		var warnCount atomic.Int32
		windowsJournalAliasWarnFn = func(string, error) { warnCount.Add(1) }

		root := t.TempDir()

		// Site 2 (lease.go:208 - same-mode re-acquire via new hard link alias):
		f1 := filepath.Join(root, "alias-s2-primary.txt")
		f2 := filepath.Join(root, "alias-s2-link.txt")
		if err := os.WriteFile(f1, []byte("s2"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(f1, f2); err != nil {
			t.Fatalf("os.Link: %v", err)
		}
		l1, _, err := sealReadOnlyPathLease(f1)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = releaseWindowsSealLease(l1) }()
		windowsSealMu.Lock()
		s2EntryID := windowsSealState[l1.key].journalEntryID
		windowsSealMu.Unlock()

		failWrite := true
		windowsACLJournalWriteFn = func(path string, data []byte, _ bool) error {
			if failWrite {
				return errors.New("simulated alias write fault")
			}
			return os.WriteFile(path, data, 0o600)
		}
		l2, _, err := sealReadOnlyPathLease(f2)
		if err != nil {
			t.Fatalf("Site 2 sealReadOnlyPathLease(f2): %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(l2) }()
		if warnCount.Load() < 1 {
			t.Fatal("Site 2: expected alias write failure warning")
		}
		failWrite = false
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("Site 2 RetryPendingUnlocks: %v", err)
		}
		s2Entry, err := store.readEntryFile(s2EntryID + ".json")
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(s2Entry.Aliases, func(a string) bool { return matchesWindowsTestPath(a, f2) }) {
			t.Fatalf("Site 2: expected alias %q persisted after retry, got %v", f2, s2Entry.Aliases)
		}

		// Site 1 (lease.go:182 - ReadOnly upgrade via newly observed alias):
		dir1 := filepath.Join(root, "alias-s1-dir")
		if err := os.MkdirAll(dir1, 0o700); err != nil {
			t.Fatal(err)
		}
		windowsACLJournalWriteFn = nil
		d1Pin, _, err := sealParentPinPathLease(dir1)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = releaseWindowsSealLease(d1Pin) }()
		windowsSealMu.Lock()
		s1State := windowsSealState[d1Pin.key]
		s1EntryID := s1State.journalEntryID
		clear(s1State.aliases)
		windowsSealMu.Unlock()

		s1Writes := 0
		failS1Alias := true
		windowsACLJournalWriteFn = func(path string, data []byte, _ bool) error {
			s1Writes++
			if failS1Alias && s1Writes == 2 {
				return errors.New("simulated site-1 alias write fault")
			}
			return os.WriteFile(path, data, 0o600)
		}
		prevWarns := warnCount.Load()
		entryS1, err := store.readEntryFile(s1EntryID + ".json")
		if err != nil {
			t.Fatal(err)
		}
		entryS1.CanonicalPath = `C:\alt-canonical-s1`
		entryS1.Aliases = nil
		rawS1, err := marshalWindowsACLJournalEntry(entryS1)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(store.entryPath(s1EntryID+".json"), rawS1, 0o600); err != nil {
			t.Fatal(err)
		}
		d1RO, _, err := sealReadOnlyPathLease(dir1)
		if err != nil {
			t.Fatalf("Site 1 sealReadOnlyPathLease(dir1): %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(d1RO) }()
		if warnCount.Load() <= prevWarns {
			t.Fatal("Site 1: expected alias write failure warning")
		}
		failS1Alias = false
		windowsACLJournalWriteFn = nil
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("Site 1 RetryPendingUnlocks: %v", err)
		}
		s1After, err := store.readEntryFile(s1EntryID + ".json")
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(s1After.Aliases, func(a string) bool { return matchesWindowsTestPath(a, dir1) }) {
			t.Fatalf("Site 1: expected alias %q persisted after retry, got %v", dir1, s1After.Aliases)
		}

		// Site 3 (lease.go:255 - ParentPin under active ReadOnly via newly observed alias):
		anc3 := filepath.Join(root, "alias-s3-anc")
		dir3 := filepath.Join(anc3, "sub")
		if err := os.MkdirAll(dir3, 0o700); err != nil {
			t.Fatal(err)
		}
		anc3RO, _, err := sealReadOnlyPathLease(anc3)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = releaseWindowsSealLease(anc3RO) }()
		d3RO, _, err := sealReadOnlyPathLease(dir3)
		if err != nil {
			t.Fatal(err)
		}
		// Release d3RO while anc3RO blocks it -> dir3 stays deferredByAncestor at ReadOnly!
		if err := releaseWindowsSealLease(d3RO); err != nil {
			t.Fatal(err)
		}
		windowsSealMu.Lock()
		s3State := windowsSealState[d3RO.key]
		s3EntryID := s3State.journalEntryID
		clear(s3State.aliases)
		windowsSealMu.Unlock()
		entryS3, err := store.readEntryFile(s3EntryID + ".json")
		if err != nil {
			t.Fatal(err)
		}
		entryS3.CanonicalPath = `C:\alt-canonical-s3`
		entryS3.Aliases = nil
		rawS3, err := marshalWindowsACLJournalEntry(entryS3)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(store.entryPath(s3EntryID+".json"), rawS3, 0o600); err != nil {
			t.Fatal(err)
		}

		failS3Alias := true
		windowsACLJournalWriteFn = func(path string, data []byte, _ bool) error {
			if failS3Alias {
				return errors.New("simulated site-3 alias write fault")
			}
			return os.WriteFile(path, data, 0o600)
		}
		prevWarns = warnCount.Load()
		d3Pin, _, err := sealParentPinPathLease(dir3)
		if err != nil {
			t.Fatalf("Site 3 sealParentPinPathLease(dir3): %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(d3Pin) }()
		if warnCount.Load() <= prevWarns {
			t.Fatal("Site 3: expected alias write failure warning")
		}
		failS3Alias = false
		windowsACLJournalWriteFn = nil
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("Site 3 RetryPendingUnlocks: %v", err)
		}
		s3After, err := store.readEntryFile(s3EntryID + ".json")
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(s3After.Aliases, func(a string) bool { return matchesWindowsTestPath(a, dir3) }) {
			t.Fatalf("Site 3: expected alias %q persisted after retry, got %v", dir3, s3After.Aliases)
		}
	})

	t.Run("missing_journal_downgrade_and_retained_pin_peer_watch_preserve_ancestor_blocking", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)
		store := openWindowsACLJournalStore(journalDir)

		origSchedule := windowsPendingRetrySchedule
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

		root := t.TempDir()

		// P1-2(a): Missing journal during ReadOnly -> ParentPin downgrade MUST
		// retain ancestor blocking + pendingRestore so a new child ParentPin is deferred!
		ancA := filepath.Join(root, "rh-p12a")
		childA := filepath.Join(ancA, ".claude")
		if err := os.MkdirAll(childA, 0o700); err != nil {
			t.Fatal(err)
		}
		sibA := filepath.Join(childA, "sib.txt")
		if err := os.WriteFile(sibA, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		ancRO, _, err := sealReadOnlyPathLease(ancA)
		if err != nil {
			t.Fatal(err)
		}
		ancPin, _, err := sealParentPinPathLease(ancA)
		if err != nil {
			_ = releaseWindowsSealLease(ancRO)
			t.Fatal(err)
		}
		windowsSealMu.Lock()
		ancAEntryID := windowsSealState[ancRO.key].journalEntryID
		windowsSealMu.Unlock()
		if err := os.Remove(filepath.Join(journalDir, ancAEntryID+".json")); err != nil {
			t.Fatal(err)
		}
		if err := releaseWindowsSealLease(ancRO); !errors.Is(err, errWindowsJournalMissing) {
			t.Fatalf("releaseWindowsSealLease(missing journal downgrade) = %v, want errWindowsJournalMissing", err)
		}
		windowsSealMu.Lock()
		stA := windowsSealState[ancRO.key]
		stillBlockedA := stA != nil && stA.blocksDescendants() && stA.pendingRestore
		windowsSealMu.Unlock()
		if !stillBlockedA {
			t.Fatal("missing-journal downgrade failure dropped ancestor blocking or pending retry")
		}
		childALease, _, err := sealParentPinPathLease(childA)
		if err != nil {
			t.Fatal(err)
		}
		if writeErr := os.WriteFile(sibA, []byte("blocked"), 0o600); writeErr == nil {
			t.Fatal("new child ParentPin bypassed ancestor blocking after missing-journal downgrade error")
		}
		// Final release of ancPin restores original baseline via fallbackSDDL and wakes childA.
		if err := releaseWindowsSealLease(ancPin); err != nil {
			t.Fatalf("releaseWindowsSealLease(ancPin final): %v", err)
		}
		if err := os.WriteFile(sibA, []byte("unblocked"), 0o600); err != nil {
			t.Fatalf("childA did not wake after ancPin final release: %v", err)
		}
		if err := releaseWindowsSealLease(childALease); err != nil {
			t.Fatal(err)
		}

		// P1-2(b): Retained local ParentPin with ZERO deferred children + active
		// peer ReadOnly MUST keep awaitingPeerAncestor blocking and block a NEW
		// child ParentPin arriving afterward!
		ancB := filepath.Join(root, "rh-p12b")
		childB := filepath.Join(ancB, ".claude")
		if err := os.MkdirAll(childB, 0o700); err != nil {
			t.Fatal(err)
		}
		sibB := filepath.Join(childB, "sib.txt")
		if err := os.WriteFile(sibB, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		ancBRO, _, err := sealReadOnlyPathLease(ancB)
		if err != nil {
			t.Fatal(err)
		}
		ancBPin, _, err := sealParentPinPathLease(ancB)
		if err != nil {
			_ = releaseWindowsSealLease(ancBRO)
			t.Fatal(err)
		}
		defer func() { _ = releaseWindowsSealLease(ancBPin) }()

		peerB := windowsACLLeaseJournalOwner{PID: 64222, CreationTime: 842222, InstanceID: "peer-p12b", Mode: "read-only"}
		var peerBAlive atomic.Bool
		peerBAlive.Store(true)
		origLiveness := windowsProcessLivenessFn
		windowsProcessLivenessFn = func(pid int, ct uint64) windowsProcessLiveness {
			if pid == peerB.PID && ct == peerB.CreationTime {
				if peerBAlive.Load() {
					return windowsProcessAlive
				}
				return windowsProcessDead
			}
			return origLiveness(pid, ct)
		}
		t.Cleanup(func() { windowsProcessLivenessFn = origLiveness })

		windowsSealMu.Lock()
		stB := windowsSealState[ancBRO.key]
		bFID, bOrigSDDL, bOrigProt, bPinSDDL := stB.fileID, stB.origSDDL, stB.wasProtected, stB.parentPinSDDL
		windowsSealMu.Unlock()
		if _, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      ancB,
			NormalizedPath:     normalizeWindowsSealPath(ancB),
			IsDir:              true,
			VolumeSerialNumber: bFID.volumeSerial,
			FileIndexHigh:      bFID.fileIndexHigh,
			FileIndexLow:       bFID.fileIndexLow,
			OriginalSDDL:       bOrigSDDL,
			OriginalProtected:  bOrigProt,
			ParentPinSDDL:      bPinSDDL,
		}, peerB, nil); err != nil {
			t.Fatal(err)
		}

		// Release local ReadOnly while ZERO deferred children exist!
		if err := releaseWindowsSealLease(ancBRO); err != nil {
			t.Fatalf("releaseWindowsSealLease(ancBRO): %v", err)
		}
		windowsSealMu.Lock()
		stBAfter := windowsSealState[ancBRO.key]
		keptWatch := stBAfter != nil && stBAfter.awaitingPeerAncestor && stBAfter.blocksDescendants()
		windowsSealMu.Unlock()
		if !keptWatch {
			t.Fatal("retained local ParentPin with 0 deferred children dropped awaitingPeerAncestor watch")
		}

		// A brand-new child ParentPin arriving now MUST be blocked/deferred!
		childBLease, _, err := sealParentPinPathLease(childB)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = releaseWindowsSealLease(childBLease) }()
		if writeErr := os.WriteFile(sibB, []byte("blocked"), 0o600); writeErr == nil {
			t.Fatal("newly arriving child ParentPin bypassed retained ParentPin peer-ReadOnly watch")
		}

		// Once peer exits and recovers, BOTH ancB ParentPin and childB ParentPin wake cleanly.
		peerBAlive.Store(false)
		if err := RecoverStaleWindowsACLLeases(); err != nil {
			t.Fatalf("RecoverStaleWindowsACLLeases(peerB exit): %v", err)
		}
		if err := os.WriteFile(sibB, []byte("woken-b"), 0o600); err != nil {
			t.Fatalf("childB did not wake after peerB exited: %v", err)
		}
	})

	t.Run("stale_dir_unlock_failure_no_sync_reentry_and_terminal_mismatch_rollback_cleanup", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)
		store := openWindowsACLJournalStore(journalDir)

		origSchedule := windowsPendingRetrySchedule
		origRemove := windowsACLJournalRemoveFn
		origApply := applyWindowsSDDLToHandleFn
		origAliasWarn := windowsJournalAliasWarnFn
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() {
			windowsPendingRetrySchedule = origSchedule
			windowsACLJournalRemoveFn = origRemove
			applyWindowsSDDLToHandleFn = origApply
			windowsJournalAliasWarnFn = origAliasWarn
		})

		root := t.TempDir()

		// P2-1: Failing removeOwnerOnly in handleStaleAliasUnlock on a deleted
		// ReadOnly dir MUST NOT synchronously re-enter the same failing key!
		staleDir := filepath.Join(root, "rh-p21-stale")
		if err := os.MkdirAll(staleDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if _, _, err := sealReadOnlyPathLease(staleDir); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(staleDir); err != nil {
			t.Fatalf("remove staleDir: %v", err)
		}
		var removeCalls atomic.Int32
		failRemove := true
		windowsACLJournalRemoveFn = func(path string) error {
			removeCalls.Add(1)
			if failRemove {
				return errors.New("persistent stale dir unlink fault")
			}
			return os.Remove(path)
		}
		if err := UnlockPath(staleDir); err == nil {
			t.Fatal("expected UnlockPath(staleDir) error on removeOwnerOnly failure")
		}
		if got := removeCalls.Load(); got != 1 {
			t.Fatalf("handleStaleAliasUnlock synchronously re-entered failing key: got %d remove calls, want 1", got)
		}
		failRemove = false
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(staleDir): %v", err)
		}

		// P2-5(a): RollbackAcquire with terminal identity mismatch + clean unlink
		// leaves replacement DACL untouched and immediately exits retry queue.
		fMisA := filepath.Join(root, "p25-mismatch-clean.txt")
		if err := os.WriteFile(fMisA, []byte("orig"), 0o600); err != nil {
			t.Fatal(err)
		}
		applyWindowsSDDLToHandleFn = func(_ windows.Handle, _ string, _ windows.SECURITY_INFORMATION) error {
			return errors.New("simulated apply fail")
		}
		failRemove = true
		if _, _, err := sealReadOnlyPathLease(fMisA); !errors.Is(err, errWindowsJournalRollbackFailed) {
			t.Fatalf("seed RollbackAcquire(a) err = %v, want errWindowsJournalRollbackFailed", err)
		}
		applyWindowsSDDLToHandleFn = origApply
		// Replace fMisA with a distinct file (different NTFS File-ID).
		if err := os.Remove(fMisA); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fMisA, []byte("replacement"), 0o600); err != nil {
			t.Fatal(err)
		}
		origReplA := captureExactDACL(t, fMisA)
		failRemove = false
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(terminal mismatch + clean unlink): %v", err)
		}
		assertExactDACLEqual(t, "replacement A untouched", origReplA, captureExactDACL(t, fMisA))
		windowsSealMu.Lock()
		remOpsA := len(windowsPendingJournalOps)
		windowsSealMu.Unlock()
		if remOpsA != 0 {
			t.Fatalf("expected retry queue empty after terminal mismatch clean unlink, got %d", remOpsA)
		}

		// P2-5(b): RollbackAcquire with terminal identity mismatch + FAILING unlink
		// stays queued until unlink succeeds, then clears cleanly.
		fMisB := filepath.Join(root, "p25-mismatch-unlink-fail.txt")
		if err := os.WriteFile(fMisB, []byte("orig"), 0o600); err != nil {
			t.Fatal(err)
		}
		applyWindowsSDDLToHandleFn = func(_ windows.Handle, _ string, _ windows.SECURITY_INFORMATION) error {
			return errors.New("simulated apply fail B")
		}
		failRemove = true
		if _, _, err := sealReadOnlyPathLease(fMisB); !errors.Is(err, errWindowsJournalRollbackFailed) {
			t.Fatalf("seed RollbackAcquire(b) err = %v, want errWindowsJournalRollbackFailed", err)
		}
		applyWindowsSDDLToHandleFn = origApply
		if err := os.Remove(fMisB); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(fMisB, []byte("replacement-b"), 0o600); err != nil {
			t.Fatal(err)
		}
		origReplB := captureExactDACL(t, fMisB)
		if err := RetryPendingUnlocks(); !errors.Is(err, errWindowsJournalUnlinkFailed) {
			t.Fatalf("expected errWindowsJournalUnlinkFailed while unlink fails, got %v", err)
		}
		windowsSealMu.Lock()
		remOpsB := len(windowsPendingJournalOps)
		windowsSealMu.Unlock()
		if remOpsB == 0 {
			t.Fatal("expected op retained in retry queue while journal unlink still fails")
		}
		failRemove = false
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(unlink cleared): %v", err)
		}
		assertExactDACLEqual(t, "replacement B untouched", origReplB, captureExactDACL(t, fMisB))
		windowsSealMu.Lock()
		remOpsB2 := len(windowsPendingJournalOps)
		windowsSealMu.Unlock()
		if remOpsB2 != 0 {
			t.Fatalf("expected retry queue cleared once unlink succeeded, got %d", remOpsB2)
		}

		// P2-6 / P3-1: Non-retryable alias cap exceeded and missing journal warn
		// with exact per-entry typed errors and never spin in windowsPendingJournalOps.
		var aliasWarns atomic.Int32
		var aliasWarnMu sync.Mutex
		aliasWarnErrs := make(map[string]error)
		windowsJournalAliasWarnFn = func(entryID string, warnErr error) {
			aliasWarns.Add(1)
			aliasWarnMu.Lock()
			aliasWarnErrs[entryID] = warnErr
			aliasWarnMu.Unlock()
		}
		fCap := filepath.Join(root, "p26-cap.txt")
		if err := os.WriteFile(fCap, []byte("cap"), 0o600); err != nil {
			t.Fatal(err)
		}
		lCap, _, err := sealReadOnlyPathLease(fCap)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = releaseWindowsSealLease(lCap) }()
		windowsSealMu.Lock()
		capEntryID := windowsSealState[lCap.key].journalEntryID
		windowsSealMu.Unlock()
		capEntry, err := store.readEntryFile(capEntryID + ".json")
		if err != nil {
			t.Fatalf("read capEntry before fill: %v", err)
		}
		remainingSlots := maxWindowsACLJournalAliases - len(capEntry.Aliases)
		if remainingSlots > 0 {
			fillAliases := make([]string, 0, remainingSlots)
			for i := range remainingSlots {
				fillAliases = append(fillAliases, `C:\cap\`+strings.Repeat("k", i+1))
			}
			if err := store.recordAliases(capEntryID, fillAliases...); err != nil {
				t.Fatalf("fill %d remaining alias slots (initial=%d): %v", remainingSlots, len(capEntry.Aliases), err)
			}
		}
		if err := store.recordAliases(capEntryID, `C:\cap\direct-overflow-33`); !errors.Is(err, errWindowsJournalAliasCapExceeded) {
			t.Fatalf("33rd direct alias err = %v, want errWindowsJournalAliasCapExceeded", err)
		}
		persistWindowsJournalAliases(lCap.key, journalDir, capEntryID, `C:\cap\overflow`)
		persistWindowsJournalAliases(lCap.key, journalDir, "missing-entry-id", `C:\cap\missing`)
		if aliasWarns.Load() != 2 {
			t.Fatalf("expected 2 alias warnings for cap exceeded + missing journal, got %d", aliasWarns.Load())
		}
		aliasWarnMu.Lock()
		capWarnErr := aliasWarnErrs[capEntryID]
		missingWarnErr := aliasWarnErrs["missing-entry-id"]
		aliasWarnMu.Unlock()
		if !errors.Is(capWarnErr, errWindowsJournalAliasCapExceeded) {
			t.Fatalf("capEntryID warning err = %v, want errWindowsJournalAliasCapExceeded", capWarnErr)
		}
		if !errors.Is(missingWarnErr, errWindowsJournalMissing) {
			t.Fatalf("missing-entry-id warning err = %v, want errWindowsJournalMissing", missingWarnErr)
		}
		windowsSealMu.Lock()
		queuedCapOps := len(windowsPendingJournalOps)
		windowsSealMu.Unlock()
		if queuedCapOps != 0 {
			t.Fatalf("terminal alias cap/missing errors must not enqueue infinite retries, got %d ops", queuedCapOps)
		}

		// P2-3 / P3-1: Checked alias merge in enqueuePendingJournalOp drops
		// overflowing SyncAliases ops from the queue and warns with
		// errWindowsJournalAliasCapExceeded instead of truncating.
		prevAliasWarns := aliasWarns.Load()
		basePendingAliases := make([]string, 0, maxWindowsACLJournalAliases)
		for i := range maxWindowsACLJournalAliases {
			basePendingAliases = append(basePendingAliases, `C:\pending\`+strings.Repeat("m", i+1))
		}
		enqueuePendingJournalOp(windowsPendingJournalOp{
			kind:       windowsPendingJournalOpSyncAliases,
			key:        lCap.key,
			journalDir: journalDir,
			entryID:    "pending-cap-entry",
			aliases:    basePendingAliases,
		})
		enqueuePendingJournalOp(windowsPendingJournalOp{
			kind:       windowsPendingJournalOpSyncAliases,
			key:        lCap.key,
			journalDir: journalDir,
			entryID:    "pending-cap-entry",
			aliases:    []string{`C:\pending\overflow-33`},
		})
		if aliasWarns.Load() != prevAliasWarns+1 {
			t.Fatalf("expected 1 warning on enqueuePendingJournalOp alias overflow, got %d", aliasWarns.Load()-prevAliasWarns)
		}
		aliasWarnMu.Lock()
		pendingCapWarnErr := aliasWarnErrs["pending-cap-entry"]
		aliasWarnMu.Unlock()
		if !errors.Is(pendingCapWarnErr, errWindowsJournalAliasCapExceeded) {
			t.Fatalf("pending-cap-entry warning err = %v, want errWindowsJournalAliasCapExceeded", pendingCapWarnErr)
		}
		windowsSealMu.Lock()
		remOverflowOps := len(windowsPendingJournalOps)
		windowsSealMu.Unlock()
		if remOverflowOps != 0 {
			t.Fatalf("overflowing pending alias op must be dropped from retry queue, got %d", remOverflowOps)
		}

		// P2-4: Oversized (>64 KiB) journal file on disk maps to typed
		// errWindowsJournalOversize and exits the retry queue instead of looping.
		oversizeID := "oversize-journal-entry"
		if err := os.WriteFile(filepath.Join(journalDir, oversizeID+".json"), []byte(strings.Repeat("z", maxWindowsACLLeaseJournalBytes+256)), 0o600); err != nil {
			t.Fatal(err)
		}
		enqueuePendingJournalOp(windowsPendingJournalOp{
			kind:       windowsPendingJournalOpSyncAliases,
			key:        lCap.key,
			journalDir: journalDir,
			entryID:    oversizeID,
			aliases:    []string{`C:\oversize\a`},
		})
		enqueuePendingJournalOp(windowsPendingJournalOp{
			kind:       windowsPendingJournalOpRemoveOwner,
			key:        windowsSealKey{fallbackPath: `c:\oversize-rm`},
			journalDir: journalDir,
			entryID:    oversizeID,
			owner:      windowsACLLeaseJournalOwner{PID: 123, CreationTime: 456, InstanceID: "ov", Mode: "read-only"},
		})
		ovErr := RetryPendingUnlocks()
		if !errors.Is(ovErr, errWindowsJournalOversize) {
			t.Fatalf("RetryPendingUnlocks(oversize journal) = %v, want errWindowsJournalOversize", ovErr)
		}
		windowsSealMu.Lock()
		remOvOps := len(windowsPendingJournalOps)
		windowsSealMu.Unlock()
		if remOvOps != 0 {
			t.Fatalf("oversized journal ops must exit retry queue immediately, got %d remaining", remOvOps)
		}
	})

	t.Run("failed_final_release_clears_peer_watch_and_ancestor_drain_scopes_to_matching_children", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origSchedule := windowsPendingRetrySchedule
		origRemove := windowsACLJournalRemoveFn
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() {
			windowsPendingRetrySchedule = origSchedule
			windowsACLJournalRemoveFn = origRemove
		})

		root := t.TempDir()

		// P2-1: Failed final release of an entry that previously had
		// awaitingPeerAncestor=true MUST clear awaitingPeerAncestor, keep
		// pendingRestore=true, survive reconcilePeerWatchedAncestors/RetryPendingUnlocks
		// without deletion, and converge once fault clears.
		dirWatch := filepath.Join(root, "p21-watch-final")
		if err := os.MkdirAll(dirWatch, 0o700); err != nil {
			t.Fatal(err)
		}
		origDirWatch := captureExactDACL(t, dirWatch)
		watchPin, _, err := sealParentPinPathLease(dirWatch)
		if err != nil {
			t.Fatal(err)
		}
		windowsSealMu.Lock()
		windowsSealState[watchPin.key].awaitingPeerAncestor = true
		windowsSealState[watchPin.key].appliedMode = windowsSealModeReadOnly
		windowsSealMu.Unlock()

		failRemove := true
		windowsACLJournalRemoveFn = func(path string) error {
			if failRemove {
				return errors.New("simulated final release unlink fault")
			}
			return os.Remove(path)
		}
		if err := releaseWindowsSealLease(watchPin); !errors.Is(err, errWindowsJournalUnlinkFailed) {
			t.Fatalf("failed final release err = %v, want errWindowsJournalUnlinkFailed", err)
		}
		windowsSealMu.Lock()
		stW := windowsSealState[watchPin.key]
		keptRetry := stW != nil && !stW.awaitingPeerAncestor && stW.pendingRestore
		windowsSealMu.Unlock()
		if !keptRetry {
			t.Fatalf("failed final release must clear awaitingPeerAncestor and retain pendingRestore (journalDir=%s)", journalDir)
		}
		// Running RetryPendingUnlocks while fault persists must NOT drop the entry!
		if err := RetryPendingUnlocks(); !errors.Is(err, errWindowsJournalUnlinkFailed) {
			t.Fatalf("RetryPendingUnlocks(still failing) = %v, want errWindowsJournalUnlinkFailed", err)
		}
		windowsSealMu.Lock()
		stillThere := windowsSealState[watchPin.key] != nil && windowsSealState[watchPin.key].pendingRestore
		windowsSealMu.Unlock()
		if !stillThere {
			t.Fatal("reconcilePeerWatchedAncestors wrongly deleted pending failed final release")
		}
		failRemove = false
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(converge watchPin): %v", err)
		}
		assertExactDACLEqual(t, "dirWatch restored", origDirWatch, captureExactDACL(t, dirWatch))

		// P2-2: Clearing ancestor A MUST drain ONLY deferred children under A
		// (including alias spellings) and leave unrelated pending key B untouched!
		ancA := filepath.Join(root, "p22-anc-a")
		childA := filepath.Join(ancA, ".claude")
		if err := os.MkdirAll(childA, 0o700); err != nil {
			t.Fatal(err)
		}
		sibA := filepath.Join(childA, "sib.txt")
		if err := os.WriteFile(sibA, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		unrelB := filepath.Join(root, "p22-unrelated-b.txt")
		if err := os.WriteFile(unrelB, []byte("b"), 0o600); err != nil {
			t.Fatal(err)
		}
		lB, _, err := sealReadOnlyPathLease(unrelB)
		if err != nil {
			t.Fatal(err)
		}
		// Leave unrelated key B as a pendingRestore entry.
		failRemove = true
		if err := releaseWindowsSealLease(lB); err == nil {
			t.Fatal("expected initial unlink failure on unrelated key B")
		}
		failRemove = false

		lA, _, err := sealReadOnlyPathLease(ancA)
		if err != nil {
			t.Fatal(err)
		}
		lChildA, _, err := sealParentPinPathLease(childA)
		if err != nil {
			_ = releaseWindowsSealLease(lA)
			t.Fatal(err)
		}
		defer func() { _ = releaseWindowsSealLease(lChildA) }()

		// Release ancestor A: childA MUST wake immediately, while unrelated
		// pending key B MUST remain untouched (still pendingRestore=true)!
		if err := releaseWindowsSealLease(lA); err != nil {
			t.Fatalf("releaseWindowsSealLease(ancA): %v", err)
		}
		if err := os.WriteFile(sibA, []byte("woken-a"), 0o600); err != nil {
			t.Fatalf("deferred childA under ancA did not wake: %v", err)
		}
		windowsSealMu.Lock()
		stB := windowsSealState[lB.key]
		bUntouched := stB != nil && stB.pendingRestore && !stB.deferredByAncestor
		windowsSealMu.Unlock()
		if !bUntouched {
			t.Fatal("clearing ancestor A unexpectedly drained unrelated pending key B")
		}

		// Clean up unrelated key B via explicit RetryPendingUnlocks.
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(cleanup B): %v", err)
		}
	})
}
