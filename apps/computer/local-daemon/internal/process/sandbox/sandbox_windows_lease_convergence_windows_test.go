//go:build windows

package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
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
}
