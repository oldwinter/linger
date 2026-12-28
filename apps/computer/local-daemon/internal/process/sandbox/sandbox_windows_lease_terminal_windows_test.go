//go:build windows

package sandbox

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"golang.org/x/sys/windows"
)

// TestWindowsDeferredDrainReverifiesStateAfterSlotAcquisition verifies P2-1:
// if a deferred descendant transitions into a normal pending retry (or no
// longer matches the cleared ancestor) between candidate selection and slot
// acquisition inside releaseReadyKey, releaseDeferredChildren MUST NOT drain
// or restore its DACL.
func TestWindowsDeferredDrainReverifiesStateAfterSlotAcquisition(t *testing.T) {
	useIsolatedWindowsJournalDir(t)
	resetPendingJournalOpsForTest(t)

	origSchedule := windowsPendingRetrySchedule
	windowsPendingRetrySchedule = nil
	t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

	root := t.TempDir()
	ancDir := filepath.Join(root, "rh-p21")
	childFirst := filepath.Join(ancDir, "a-first")
	childSecond := filepath.Join(ancDir, "z-second")
	for _, d := range []string{childFirst, childSecond} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	ancLease, _, err := sealReadOnlyPathLease(ancDir)
	if err != nil {
		t.Fatalf("sealReadOnlyPathLease(ancDir): %v", err)
	}
	firstLease, _, err := sealParentPinPathLease(childFirst)
	if err != nil {
		_ = releaseWindowsSealLease(ancLease)
		t.Fatalf("sealParentPinPathLease(childFirst): %v", err)
	}
	secondLease, _, err := sealParentPinPathLease(childSecond)
	if err != nil {
		_ = releaseWindowsSealLease(firstLease)
		_ = releaseWindowsSealLease(ancLease)
		t.Fatalf("sealParentPinPathLease(childSecond): %v", err)
	}
	t.Cleanup(func() {
		windowsSealMu.Lock()
		if st, ok := windowsSealState[secondLease.key]; ok {
			st.pendingRestore = false
			st.deferredByAncestor = false
		}
		windowsSealMu.Unlock()
		_ = releaseWindowsSealLease(secondLease)
		_ = releaseWindowsSealLease(firstLease)
	})

	// Intercept childFirst's restore (which runs AFTER drainReadyUnlocks has
	// already selected BOTH childFirst and childSecond into its ready slice)
	// and transition childSecond into a normal pending retry BEFORE
	// releaseReadyKey(childSecond) acquires childSecond's slot.
	var firstRestores atomic.Int32
	var secondRestores atomic.Int32
	origRestore := restoreWindowsDACLHandleFn
	restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, origSDDL string, wasProtected bool) error {
		if matchesWindowsTestPath(cleanPath, childFirst) {
			firstRestores.Add(1)
			windowsSealMu.Lock()
			if st, ok := windowsSealState[secondLease.key]; ok {
				st.deferredByAncestor = false
				st.pendingRestore = true
			}
			windowsSealMu.Unlock()
		}
		if matchesWindowsTestPath(cleanPath, childSecond) {
			secondRestores.Add(1)
		}
		return origRestore(handle, cleanPath, origSDDL, wasProtected)
	}
	t.Cleanup(func() { restoreWindowsDACLHandleFn = origRestore })

	if err := releaseWindowsSealLease(ancLease); err != nil {
		t.Fatalf("releaseWindowsSealLease(ancDir): %v", err)
	}
	if firstRestores.Load() != 1 {
		t.Fatalf("expected childFirst to drain once, got %d restores", firstRestores.Load())
	}
	if secondRestores.Load() != 0 {
		t.Fatalf("childSecond transitioned to normal pendingRestore before slot acquisition and MUST NOT be drained, got %d restores", secondRestores.Load())
	}
	windowsSealMu.Lock()
	stSecond := windowsSealState[secondLease.key]
	stillPending := stSecond != nil && !stSecond.deferredByAncestor && stSecond.pendingRestore && stSecond.appliedMode == windowsSealModeReadOnly
	windowsSealMu.Unlock()
	if !stillPending {
		t.Fatal("expected childSecond to remain pendingRestore=true, deferredByAncestor=false, appliedMode=ReadOnly")
	}
}

// TestWindowsNonAliasRetryOpsTerminateOnSchemaAliasCapError verifies P2-2:
// non-alias retry ops (RemoveOwner, RollbackAcquire, SyncOwnerMode) hitting a
// schema-parse alias-cap error (>32 aliases in journal JSON) classify it via
// isTerminalWindowsJournalError, warn once, and exit the retry queue without
// spinning infinitely.
func TestWindowsNonAliasRetryOpsTerminateOnSchemaAliasCapError(t *testing.T) {
	journalDir := useIsolatedWindowsJournalDir(t)
	resetPendingJournalOpsForTest(t)

	origSchedule := windowsPendingRetrySchedule
	origWarn := windowsPendingRetryWarnFn
	windowsPendingRetrySchedule = nil
	var warnCount atomic.Int32
	windowsPendingRetryWarnFn = func(error) { warnCount.Add(1) }
	t.Cleanup(func() {
		windowsPendingRetrySchedule = origSchedule
		windowsPendingRetryWarnFn = origWarn
	})

	root := t.TempDir()
	fRemove := filepath.Join(root, "op-remove.txt")
	fRollback := filepath.Join(root, "op-rollback.txt")
	dirSync := filepath.Join(root, "op-sync-dir")
	for _, f := range []string{fRemove, fRollback} {
		if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(dirSync, 0o700); err != nil {
		t.Fatal(err)
	}

	overflowAliases := make([]string, 0, maxWindowsACLJournalAliases+1)
	for i := range maxWindowsACLJournalAliases + 1 {
		overflowAliases = append(overflowAliases, `C:\schema-cap\`+strings.Repeat("a", i+1))
	}

	writeOverflowJournal := func(version int, entryID, targetPath string, isDir bool, fid windowsFileIdentity, origSDDL string, origProt bool, owner windowsACLLeaseJournalOwner) {
		t.Helper()
		entry := windowsACLJournalEntry{
			Version:            version,
			CanonicalPath:      targetPath,
			NormalizedPath:     normalizeWindowsSealPath(targetPath),
			Aliases:            overflowAliases,
			IsDir:              isDir,
			VolumeSerialNumber: fid.volumeSerial,
			FileIndexHigh:      fid.fileIndexHigh,
			FileIndexLow:       fid.fileIndexLow,
			OriginalSDDL:       origSDDL,
			OriginalProtected:  origProt,
			Owners:             []windowsACLLeaseJournalOwner{owner},
		}
		raw, err := json.Marshal(entry)
		if err != nil {
			t.Fatalf("json.Marshal overflow journal: %v", err)
		}
		if err := os.WriteFile(filepath.Join(journalDir, entryID+".json"), raw, 0o600); err != nil {
			t.Fatalf("write overflow journal: %v", err)
		}
	}

	owner := windowsACLLeaseJournalOwner{PID: 99101, CreationTime: 991010, InstanceID: "cap-inst", Mode: windowsSealModeReadOnly.String()}
	rmKey := windowsSealKey{fallbackPath: `c:\p22-cap-rm`}
	rbKey := windowsSealKey{fallbackPath: `c:\p22-cap-rb`}

	// Seed a real sealed directory for SyncOwnerMode first so journalDir is
	// created on disk before writing overflow fixtures, and so we also verify
	// terminalJournalBlocked preserves fail-closed descendant blocking.
	roDirLease, _, err := sealReadOnlyPathLease(dirSync)
	if err != nil {
		t.Fatalf("sealReadOnlyPathLease(dirSync): %v", err)
	}
	pinDirLease, _, err := sealParentPinPathLease(dirSync)
	if err != nil {
		_ = releaseWindowsSealLease(roDirLease)
		t.Fatalf("sealParentPinPathLease(dirSync): %v", err)
	}
	windowsSealMu.Lock()
	syncSt := windowsSealState[roDirLease.key]
	syncEntryID := syncSt.journalEntryID
	syncFID := syncSt.fileID
	syncOrigSDDL := syncSt.origSDDL
	syncOrigProt := syncSt.wasProtected
	syncOwner := syncSt.journalOwner
	// Simulate local ReadOnly ref already dropped to ParentPin while SyncOwnerMode
	// retry converges the journal.
	syncSt.readOnlyRefs = 0
	syncSt.refCount = 1
	windowsSealMu.Unlock()
	t.Cleanup(func() {
		windowsSealMu.Lock()
		if st, ok := windowsSealState[roDirLease.key]; ok {
			st.closePinHandle()
			deleteWindowsSealEntryLocked(roDirLease.key, st)
		}
		windowsSealMu.Unlock()
		_, _ = verifyAndRestoreWindowsDACL(dirSync, syncOrigSDDL, syncOrigProt, syncFID, true, true, true)
	})
	_ = pinDirLease
	writeOverflowJournal(windowsACLJournalSchemaVersion, "cap-remove-entry", fRemove, false, windowsFileIdentity{volumeSerial: 1, fileIndexLow: 11}, "D:", false, owner)
	writeOverflowJournal(windowsACLJournalSchemaVersionV1, "cap-rollback-entry", fRollback, false, windowsFileIdentity{volumeSerial: 1, fileIndexLow: 12}, "D:", false, owner)
	writeOverflowJournal(windowsACLJournalSchemaVersion, syncEntryID, dirSync, true, syncFID, syncOrigSDDL, syncOrigProt, syncOwner)

	enqueuePendingJournalOp(windowsPendingJournalOp{
		kind:       windowsPendingJournalOpRemoveOwner,
		key:        rmKey,
		journalDir: journalDir,
		entryID:    "cap-remove-entry",
		owner:      owner,
	})
	enqueuePendingJournalOp(windowsPendingJournalOp{
		kind:          windowsPendingJournalOpRollbackAcquire,
		key:           rbKey,
		journalDir:    journalDir,
		entryID:       "cap-rollback-entry",
		owner:         owner,
		canonicalPath: fRollback,
		fileID:        windowsFileIdentity{volumeSerial: 1, fileIndexLow: 12},
		hasFileID:     true,
		origSDDL:      "D:",
	})
	enqueuePendingJournalOp(windowsPendingJournalOp{
		kind:       windowsPendingJournalOpSyncOwnerMode,
		key:        roDirLease.key,
		journalDir: journalDir,
		entryID:    syncEntryID,
		owner:      syncOwner,
	})

	retryErr := RetryPendingUnlocks()
	if !errors.Is(retryErr, errWindowsJournalAliasCapExceeded) {
		t.Fatalf("RetryPendingUnlocks() err = %v, want errWindowsJournalAliasCapExceeded", retryErr)
	}
	if warnCount.Load() < 3 {
		t.Fatalf("expected >=3 terminal warnings across non-alias ops, got %d", warnCount.Load())
	}
	windowsSealMu.Lock()
	remainingOps := len(windowsPendingJournalOps)
	syncStateAfter := windowsSealState[roDirLease.key]
	syncBlocked := syncStateAfter != nil && syncStateAfter.terminalJournalBlocked && syncStateAfter.blocksDescendants()
	stillHasWork := hasPendingRetryWorkLocked()
	windowsSealMu.Unlock()
	if remainingOps != 0 {
		t.Fatalf("expected all 3 non-alias ops evicted on terminal schema alias cap error, got %d", remainingOps)
	}
	if !syncBlocked {
		t.Fatal("expected SyncOwnerMode terminal error to preserve fail-closed terminalJournalBlocked state")
	}
	if stillHasWork {
		t.Fatal("expected auto-retry queue idle after terminal alias-cap errors")
	}
	if err := RetryPendingUnlocks(); err != nil {
		t.Fatalf("second RetryPendingUnlocks() should be clean no-op, got %v", err)
	}
}

// TestWindowsOversizedJournalStopsAutoRetryAndPreservesBlocking verifies P2-3:
// encountering an oversized (>64 KiB) journal on release, downgrade, or
// peer-watch preserves fail-closed ancestor blocking (blocksDescendants()==true)
// while terminating background auto-retry instead of spinning indefinitely.
func TestWindowsOversizedJournalStopsAutoRetryAndPreservesBlocking(t *testing.T) {
	oversizedPayload := []byte(strings.Repeat("x", maxWindowsACLLeaseJournalBytes+256))

	// cleanupTerminalHierarchy unblocks and restores the terminal ancestor
	// BEFORE releasing any deferred child lease and running RetryPendingUnlocks,
	// so t.TempDir() cleanly deletes the directory tree on real Windows NTFS.
	cleanupTerminalHierarchy := func(t *testing.T, dir string, key windowsSealKey, origSDDL string, origProt bool, fid windowsFileIdentity, childLeasePtr **windowsSealLease) {
		t.Helper()
		t.Cleanup(func() {
			windowsSealMu.Lock()
			if st, ok := windowsSealState[key]; ok {
				st.closePinHandle()
				deleteWindowsSealEntryLocked(key, st)
			}
			windowsSealMu.Unlock()
			_, _ = verifyAndRestoreWindowsDACL(dir, origSDDL, origProt, fid, true, true, true)
			if childLeasePtr != nil && *childLeasePtr != nil {
				_ = releaseWindowsSealLease(**childLeasePtr)
				_ = RetryPendingUnlocks()
			}
		})
	}

	t.Run("release_oversized_journal_preserves_blocking_and_stops_retry", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origSchedule := windowsPendingRetrySchedule
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

		root := t.TempDir()
		ancDir := filepath.Join(root, "rh-oversize-rel")
		childDir := filepath.Join(ancDir, ".claude")
		if err := os.MkdirAll(childDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(childDir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}

		ancLease, _, err := sealReadOnlyPathLease(ancDir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease(ancDir): %v", err)
		}
		windowsSealMu.Lock()
		st := windowsSealState[ancLease.key]
		entryID, origSDDL, origProt, fid := st.journalEntryID, st.origSDDL, st.wasProtected, st.fileID
		windowsSealMu.Unlock()
		var childLeaseRef *windowsSealLease
		cleanupTerminalHierarchy(t, ancDir, ancLease.key, origSDDL, origProt, fid, &childLeaseRef)

		if err := os.WriteFile(filepath.Join(journalDir, entryID+".json"), oversizedPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := releaseWindowsSealLease(ancLease); !errors.Is(err, errWindowsJournalOversize) {
			t.Fatalf("releaseWindowsSealLease(oversized) = %v, want errWindowsJournalOversize", err)
		}

		windowsSealMu.Lock()
		stAfter := windowsSealState[ancLease.key]
		blocked := stAfter != nil && stAfter.terminalJournalBlocked && stAfter.blocksDescendants() && !stAfter.pendingRestore && !stAfter.awaitingPeerAncestor
		hasWork := hasPendingRetryWorkLocked()
		windowsSealMu.Unlock()
		if !blocked {
			t.Fatal("expected release terminalJournalBlocked=true, blocksDescendants=true, pendingRestore=false, awaitingPeerAncestor=false")
		}
		if hasWork {
			t.Fatal("expected auto-retry stopped after oversized journal release")
		}

		// Newly arriving child ParentPin MUST remain strictly blocked/deferred!
		childLease, _, err := sealParentPinPathLease(childDir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease(childDir): %v", err)
		}
		childLeaseRef = &childLease
		windowsSealMu.Lock()
		childSt := windowsSealState[childLease.key]
		childDeferred := childSt != nil && childSt.deferredByAncestor
		windowsSealMu.Unlock()
		if !childDeferred {
			t.Fatal("expected child ParentPin deferred under terminalJournalBlocked ancestor")
		}
		if err := os.WriteFile(sibling, []byte("blocked"), 0o600); err == nil {
			t.Fatal("expected sibling write blocked under terminalJournalBlocked ancestor")
		}
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks() should not loop on terminalJournalBlocked release, got %v", err)
		}
	})

	t.Run("downgrade_oversized_journal_preserves_blocking_and_stops_retry", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origSchedule := windowsPendingRetrySchedule
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

		root := t.TempDir()
		ancDir := filepath.Join(root, "rh-oversize-dg")
		childDir := filepath.Join(ancDir, ".claude")
		if err := os.MkdirAll(childDir, 0o700); err != nil {
			t.Fatal(err)
		}

		roLease, _, err := sealReadOnlyPathLease(ancDir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease: %v", err)
		}
		pinLease, _, err := sealParentPinPathLease(ancDir)
		if err != nil {
			_ = releaseWindowsSealLease(roLease)
			t.Fatalf("sealParentPinPathLease: %v", err)
		}
		_ = pinLease
		windowsSealMu.Lock()
		st := windowsSealState[roLease.key]
		entryID, origSDDL, origProt, fid := st.journalEntryID, st.origSDDL, st.wasProtected, st.fileID
		windowsSealMu.Unlock()
		var childLeaseRef *windowsSealLease
		cleanupTerminalHierarchy(t, ancDir, roLease.key, origSDDL, origProt, fid, &childLeaseRef)

		if err := os.WriteFile(filepath.Join(journalDir, entryID+".json"), oversizedPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := releaseWindowsSealLease(roLease); !errors.Is(err, errWindowsJournalOversize) {
			t.Fatalf("downgrade releaseWindowsSealLease(oversized) = %v, want errWindowsJournalOversize", err)
		}

		windowsSealMu.Lock()
		stAfter := windowsSealState[roLease.key]
		blocked := stAfter != nil && stAfter.terminalJournalBlocked && stAfter.blocksDescendants() && !stAfter.pendingRestore && !stAfter.awaitingPeerAncestor
		hasWork := hasPendingRetryWorkLocked()
		windowsSealMu.Unlock()
		if !blocked {
			t.Fatal("expected downgrade terminalJournalBlocked=true, blocksDescendants=true, pendingRestore=false, awaitingPeerAncestor=false")
		}
		if hasWork {
			t.Fatal("expected auto-retry stopped after oversized journal downgrade")
		}

		childLease, _, err := sealParentPinPathLease(childDir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease(childDir): %v", err)
		}
		childLeaseRef = &childLease
		windowsSealMu.Lock()
		childDeferred := windowsSealState[childLease.key] != nil && windowsSealState[childLease.key].deferredByAncestor
		windowsSealMu.Unlock()
		if !childDeferred {
			t.Fatal("expected child ParentPin deferred under terminalJournalBlocked downgraded ancestor")
		}
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks() should not loop on terminalJournalBlocked downgrade, got %v", err)
		}
	})

	t.Run("peer_watch_oversized_journal_preserves_blocking_and_stops_retry", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)
		store := openWindowsACLJournalStore(journalDir)

		origSchedule := windowsPendingRetrySchedule
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

		root := t.TempDir()
		ancDir := filepath.Join(root, "rh-oversize-pw")
		childDir := filepath.Join(ancDir, ".claude")
		if err := os.MkdirAll(childDir, 0o700); err != nil {
			t.Fatal(err)
		}

		ancLease, _, err := sealReadOnlyPathLease(ancDir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease: %v", err)
		}
		peerOwner := windowsACLLeaseJournalOwner{PID: 64222, CreationTime: 842222, InstanceID: "peer-pw-oversize", Mode: "read-only"}
		origLiveness := windowsProcessLivenessFn
		windowsProcessLivenessFn = func(pid int, ct uint64) windowsProcessLiveness {
			if pid == peerOwner.PID && ct == peerOwner.CreationTime {
				return windowsProcessAlive
			}
			return origLiveness(pid, ct)
		}
		t.Cleanup(func() { windowsProcessLivenessFn = origLiveness })

		windowsSealMu.Lock()
		st := windowsSealState[ancLease.key]
		entryID, origSDDL, origProt, pinSDDL, fid := st.journalEntryID, st.origSDDL, st.wasProtected, st.parentPinSDDL, st.fileID
		windowsSealMu.Unlock()
		var childLeaseRef *windowsSealLease
		cleanupTerminalHierarchy(t, ancDir, ancLease.key, origSDDL, origProt, fid, &childLeaseRef)

		if _, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      ancDir,
			NormalizedPath:     normalizeWindowsSealPath(ancDir),
			IsDir:              true,
			VolumeSerialNumber: fid.volumeSerial,
			FileIndexHigh:      fid.fileIndexHigh,
			FileIndexLow:       fid.fileIndexLow,
			OriginalSDDL:       origSDDL,
			OriginalProtected:  origProt,
			ParentPinSDDL:      pinSDDL,
		}, peerOwner, nil); err != nil {
			t.Fatalf("seed peerOwner: %v", err)
		}
		childLease, _, err := sealParentPinPathLease(childDir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease(childDir): %v", err)
		}
		childLeaseRef = &childLease
		if err := releaseWindowsSealLease(ancLease); err != nil {
			t.Fatalf("releaseWindowsSealLease(ancDir with peer): %v", err)
		}

		windowsSealMu.Lock()
		watchingBefore := windowsSealState[ancLease.key] != nil && windowsSealState[ancLease.key].awaitingPeerAncestor
		windowsSealMu.Unlock()
		if !watchingBefore {
			t.Fatal("expected ancDir in awaitingPeerAncestor before journal oversize")
		}

		if err := os.WriteFile(filepath.Join(journalDir, entryID+".json"), oversizedPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := RetryPendingUnlocks(); !errors.Is(err, errWindowsJournalOversize) {
			t.Fatalf("RetryPendingUnlocks(oversized peer-watch) = %v, want errWindowsJournalOversize", err)
		}

		windowsSealMu.Lock()
		stAfter := windowsSealState[ancLease.key]
		blocked := stAfter != nil && stAfter.terminalJournalBlocked && stAfter.blocksDescendants() && !stAfter.awaitingPeerAncestor && !stAfter.pendingRestore
		hasWatch := hasActivePeerAncestorWatchLocked()
		hasWork := hasPendingRetryWorkLocked()
		windowsSealMu.Unlock()
		if !blocked {
			t.Fatal("expected peer-watch terminalJournalBlocked=true, blocksDescendants=true, awaitingPeerAncestor=false, pendingRestore=false")
		}
		if hasWatch || hasWork {
			t.Fatalf("expected peer-watch auto-retry stopped (hasWatch=%v hasWork=%v)", hasWatch, hasWork)
		}
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("second RetryPendingUnlocks() should be clean no-op after peer-watch terminal block, got %v", err)
		}
	})

	t.Run("repaired_terminal_downgrade_transient_final_release_clears_terminal_block_and_converges", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		resetPendingJournalOpsForTest(t)

		origSchedule := windowsPendingRetrySchedule
		origBackoffs := restoreRetryBackoffs
		windowsPendingRetrySchedule = nil
		restoreRetryBackoffs = nil
		t.Cleanup(func() {
			windowsPendingRetrySchedule = origSchedule
			restoreRetryBackoffs = origBackoffs
		})

		root := t.TempDir()
		ancDir := filepath.Join(root, "rh-repaired-dg")
		childDir := filepath.Join(ancDir, ".claude")
		if err := os.MkdirAll(childDir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(childDir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		origAncDACL := captureExactDACL(t, ancDir)

		roLease, _, err := sealReadOnlyPathLease(ancDir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease: %v", err)
		}
		pinLease, _, err := sealParentPinPathLease(ancDir)
		if err != nil {
			_ = releaseWindowsSealLease(roLease)
			t.Fatalf("sealParentPinPathLease: %v", err)
		}
		windowsSealMu.Lock()
		st := windowsSealState[roLease.key]
		entryID, origSDDL, origProt, fid := st.journalEntryID, st.origSDDL, st.wasProtected, st.fileID
		windowsSealMu.Unlock()
		var childLeaseRef *windowsSealLease
		cleanupTerminalHierarchy(t, ancDir, roLease.key, origSDDL, origProt, fid, &childLeaseRef)

		journalPath := filepath.Join(journalDir, entryID+".json")
		validJournalBytes, err := os.ReadFile(journalPath)
		if err != nil {
			t.Fatalf("read valid journal before oversize: %v", err)
		}

		// Step 1: Oversized journal during downgrade sets terminalJournalBlocked.
		if err := os.WriteFile(journalPath, oversizedPayload, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := releaseWindowsSealLease(roLease); !errors.Is(err, errWindowsJournalOversize) {
			t.Fatalf("downgrade releaseWindowsSealLease(oversized) = %v, want errWindowsJournalOversize", err)
		}
		childLease, _, err := sealParentPinPathLease(childDir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease(childDir): %v", err)
		}
		childLeaseRef = &childLease

		// Step 2: Repair the journal file back to valid JSON, then inject a
		// transient non-terminal restore error during final ParentPin release.
		if err := os.WriteFile(journalPath, validJournalBytes, 0o600); err != nil {
			t.Fatalf("restore valid journal bytes: %v", err)
		}
		transientErr := errors.New("simulated transient final restore error")
		var failRestore atomic.Bool
		failRestore.Store(true)
		origRestore := restoreWindowsDACLHandleFn
		restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, sddl string, protected bool) error {
			if failRestore.Load() && matchesWindowsTestPath(cleanPath, ancDir) {
				return transientErr
			}
			return origRestore(handle, cleanPath, sddl, protected)
		}
		t.Cleanup(func() {
			failRestore.Store(false)
			restoreWindowsDACLHandleFn = origRestore
		})
		if err := releaseWindowsSealLease(pinLease); !errors.Is(err, transientErr) {
			t.Fatalf("final releaseWindowsSealLease(transient) = %v, want %v", err, transientErr)
		}

		// Step 3: Stale terminalJournalBlocked MUST be cleared so pendingRestore
		// stays queued and retries cleanly while still blocking descendants.
		windowsSealMu.Lock()
		stMid := windowsSealState[roLease.key]
		midOK := stMid != nil && !stMid.terminalJournalBlocked && stMid.pendingRestore && stMid.blocksDescendants()
		hasWork := hasPendingRetryWorkLocked()
		windowsSealMu.Unlock()
		if !midOK {
			t.Fatal("expected stale terminalJournalBlocked cleared with pendingRestore=true and blocksDescendants=true")
		}
		if !hasWork {
			t.Fatal("expected pendingRestore visible to retry queue after clearing stale terminalJournalBlocked")
		}

		// Step 4: Clearing the transient fault allows RetryPendingUnlocks to
		// restore ancDir and wake the deferred child cleanly.
		failRestore.Store(false)
		if err := RetryPendingUnlocks(); err != nil {
			t.Fatalf("RetryPendingUnlocks(after transient fault cleared): %v", err)
		}
		assertExactDACLEqual(t, "ancDir restored after repaired downgrade + transient retry", origAncDACL, captureExactDACL(t, ancDir))
		if err := os.WriteFile(sibling, []byte("writable-after-converge"), 0o600); err != nil {
			t.Fatalf("expected child sibling writable after ancestor converged: %v", err)
		}
	})
}
