//go:build windows

package sandbox

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsProcessLivenessThreeStateConservativeAccessDenied(t *testing.T) {
	origOpen := openWindowsProcessForLivenessFn
	origExit := getWindowsProcessExitCodeFn
	origCreate := getWindowsProcessCreateTimeFn
	origClose := closeWindowsProcessHandleFn
	t.Cleanup(func() {
		openWindowsProcessForLivenessFn = origOpen
		getWindowsProcessExitCodeFn = origExit
		getWindowsProcessCreateTimeFn = origCreate
		closeWindowsProcessHandleFn = origClose
	})
	closeWindowsProcessHandleFn = func(windows.Handle) error { return nil }

	// 1. ERROR_ACCESS_DENIED must return windowsProcessUnknown (NEVER Dead!).
	openWindowsProcessForLivenessFn = func(uint32) (windows.Handle, error) {
		return 0, windows.ERROR_ACCESS_DENIED
	}
	if got := probeWindowsProcessLiveness(88888, 123456); got != windowsProcessUnknown {
		t.Fatalf("probeWindowsProcessLiveness(ACCESS_DENIED) = %v, want windowsProcessUnknown", got)
	}

	// 2. ERROR_INVALID_PARAMETER (non-existent PID) returns windowsProcessDead.
	openWindowsProcessForLivenessFn = func(uint32) (windows.Handle, error) {
		return 0, windows.ERROR_INVALID_PARAMETER
	}
	if got := probeWindowsProcessLiveness(88888, 123456); got != windowsProcessDead {
		t.Fatalf("probeWindowsProcessLiveness(INVALID_PARAMETER) = %v, want windowsProcessDead", got)
	}

	// 3. Exited process (exit code != STILL_ACTIVE) returns windowsProcessDead.
	openWindowsProcessForLivenessFn = func(uint32) (windows.Handle, error) { return 42, nil }
	getWindowsProcessExitCodeFn = func(windows.Handle) (uint32, error) { return 0, nil }
	if got := probeWindowsProcessLiveness(88888, 123456); got != windowsProcessDead {
		t.Fatalf("probeWindowsProcessLiveness(exited) = %v, want windowsProcessDead", got)
	}

	// 4. STILL_ACTIVE + mismatched creation FILETIME (PID reused) returns windowsProcessDead.
	getWindowsProcessExitCodeFn = func(windows.Handle) (uint32, error) { return windowsProcessStillActive, nil }
	getWindowsProcessCreateTimeFn = func(windows.Handle) (uint64, error) { return 999999, nil }
	if got := probeWindowsProcessLiveness(88888, 123456); got != windowsProcessDead {
		t.Fatalf("probeWindowsProcessLiveness(reused PID) = %v, want windowsProcessDead", got)
	}

	// 5. STILL_ACTIVE + matching creation FILETIME returns windowsProcessAlive.
	getWindowsProcessCreateTimeFn = func(windows.Handle) (uint64, error) { return 123456, nil }
	if got := probeWindowsProcessLiveness(88888, 123456); got != windowsProcessAlive {
		t.Fatalf("probeWindowsProcessLiveness(alive) = %v, want windowsProcessAlive", got)
	}

	// 6. GetProcessTimes failure returns windowsProcessUnknown conservatively.
	getWindowsProcessCreateTimeFn = func(windows.Handle) (uint64, error) { return 0, windows.ERROR_ACCESS_DENIED }
	if got := probeWindowsProcessLiveness(88888, 123456); got != windowsProcessUnknown {
		t.Fatalf("probeWindowsProcessLiveness(GetProcessTimes denied) = %v, want windowsProcessUnknown", got)
	}
}

func TestWindowsACLJournalPersistenceRetryableRecoveryAndLiveNTFS(t *testing.T) {
	t.Run("crash_recovery_restores_exact_baseline_and_never_latches_on_unknown_or_error", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		root := t.TempDir()
		runtimeHome := filepath.Join(root, "rh-crash")
		claudeDir := filepath.Join(runtimeHome, ".claude")
		if err := os.MkdirAll(claudeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settings := filepath.Join(claudeDir, "settings.json")
		if err := os.WriteFile(settings, []byte(`{"crash":"test"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origHome := captureExactDACL(t, runtimeHome)
		origClaude := captureExactDACL(t, claudeDir)
		origSettings := captureExactDACL(t, settings)

		applied, err := Apply(exec.Command("cmd.exe", "/c", "exit", "0"), Policy{
			WritablePaths: []string{runtimeHome},
			ReadOnlyPaths: []string{settings},
		}, ApplyOptions{RequireEnforcement: true})
		if err != nil {
			t.Fatalf("Apply: %v", err)
		}

		store := openWindowsACLJournalStore(journalDir)
		records, listErrs := store.listEntries()
		if len(listErrs) != 0 || len(records) != 3 {
			applied.Cleanup()
			t.Fatalf("expected 3 persisted journal entries while active, got %d (errs=%v)", len(records), listErrs)
		}

		// Live current-process entries must NOT be touched by recovery.
		liveSummary, liveErr := recoverWindowsACLLeasesFromDir(journalDir)
		if liveErr != nil {
			applied.Cleanup()
			t.Fatalf("recoverWindowsACLLeasesFromDir(live): %v", liveErr)
		}
		if liveSummary.SkippedLiveOwner != 3 || liveSummary.Recovered != 0 {
			applied.Cleanup()
			t.Fatalf("expected 3 live entries skipped, got %+v", liveSummary)
		}

		// Simulate abrupt daemon crash: drop in-memory state and close pin handles.
		selfOwner, err := currentWindowsLeaseOwner()
		if err != nil {
			applied.Cleanup()
			t.Fatalf("currentWindowsLeaseOwner: %v", err)
		}
		windowsSealMu.Lock()
		for _, rec := range records {
			k := makeWindowsSealKey(rec.entry.CanonicalPath, windowsFileIdentity{
				volumeSerial:  rec.entry.VolumeSerialNumber,
				fileIndexHigh: rec.entry.FileIndexHigh,
				fileIndexLow:  rec.entry.FileIndexLow,
			}, true)
			if st, ok := windowsSealState[k]; ok {
				st.closePinHandle()
				deleteWindowsSealEntryLocked(k, st)
			}
		}
		windowsSealMu.Unlock()

		// 1. ERROR_ACCESS_DENIED -> windowsProcessUnknown -> MUST SKIP, NEVER LATCH,
		// AND EXPLICITLY INVALIDATE ANY PRIOR LATCHED-DONE FLAG!
		preGen, _ := beginWindowsACLRecoverySweep(journalDir, false)
		finishWindowsACLRecoverySweep(journalDir, preGen, windowsACLRecoverySummary{}, nil)
		if !isWindowsACLRecoveryLatched(journalDir) {
			t.Fatal("failed to seed prior latched-done state")
		}

		origOpen := openWindowsProcessForLivenessFn
		openWindowsProcessForLivenessFn = func(uint32) (windows.Handle, error) {
			return 0, windows.ERROR_ACCESS_DENIED
		}
		for _, rec := range records {
			_ = os.Remove(store.entryPath(rec.filename))
			entry := rec.entry
			mode := windowsSealModeReadOnly.String()
			if entry.IsDir {
				mode = windowsSealModeParentPin.String()
			}
			unknownOwner := windowsACLLeaseJournalOwner{PID: 77777, CreationTime: 55555, InstanceID: "elevated", Mode: mode}
			if _, werr := store.registerOwner(entry, unknownOwner, nil); werr != nil {
				openWindowsProcessForLivenessFn = origOpen
				t.Fatalf("seed unknown-owner journal: %v", werr)
			}
		}
		if err := RecoverStaleWindowsACLLeases(); err != nil {
			openWindowsProcessForLivenessFn = origOpen
			t.Fatalf("RecoverStaleWindowsACLLeases(unknown) unexpected err: %v", err)
		}
		openWindowsProcessForLivenessFn = origOpen

		if isWindowsACLRecoveryLatched(journalDir) {
			t.Fatal("RecoverStaleWindowsACLLeases failed to invalidate prior latched done=true despite windowsProcessUnknown owners")
		}
		if writeErr := os.WriteFile(settings, []byte(`{"bypass":true}`), 0o600); writeErr == nil {
			t.Fatal("settings.json became writable after ERROR_ACCESS_DENIED unknown-owner recovery pass")
		}

		// 2. Now rewrite owners to dead / PID-reused generations and prove retryable
		// ensureWindowsACLJournalRecovered does NOT latch done on transient error!
		for i, rec := range records {
			_ = os.Remove(store.entryPath(rec.filename))
			entry := rec.entry
			mode := windowsSealModeReadOnly.String()
			if entry.IsDir {
				mode = windowsSealModeParentPin.String()
			}
			var deadOwner windowsACLLeaseJournalOwner
			if i == 0 {
				deadOwner = windowsACLLeaseJournalOwner{PID: selfOwner.PID, CreationTime: selfOwner.CreationTime - 1, InstanceID: "reused-self", Mode: mode}
			} else {
				deadOwner = windowsACLLeaseJournalOwner{PID: 999999, CreationTime: 1, InstanceID: "dead-peer", Mode: mode}
			}
			if _, werr := store.registerOwner(entry, deadOwner, nil); werr != nil {
				t.Fatalf("seed dead-owner journal %s: %v", entry.CanonicalPath, werr)
			}
		}

		origBackoffs := restoreRetryBackoffs
		restoreRetryBackoffs = nil
		t.Cleanup(func() { restoreRetryBackoffs = origBackoffs })

		transientErr := errors.New("simulated transient startup recovery failure")
		failOnce := true
		origRestoreFn := restoreWindowsDACLHandleFn
		restoreWindowsDACLHandleFn = func(handle windows.Handle, cleanPath, origSDDL string, wasProtected bool) error {
			if failOnce && matchesWindowsTestPath(cleanPath, settings) {
				return transientErr
			}
			return origRestoreFn(handle, cleanPath, origSDDL, wasProtected)
		}
		t.Cleanup(func() { restoreWindowsDACLHandleFn = origRestoreFn })

		firstErr := ensureWindowsACLJournalRecovered()
		if !errors.Is(firstErr, transientErr) {
			t.Fatalf("first ensureWindowsACLJournalRecovered err = %v, want wrapped %v", firstErr, transientErr)
		}
		if isWindowsACLRecoveryLatched(journalDir) {
			t.Fatal("ensureWindowsACLJournalRecovered prematurely latched done=true despite transient failure")
		}

		// P2-4: Monotonic generation guard prevents an older clean sweep from
		// overwriting a concurrent invalidation.
		staleGen, _ := beginWindowsACLRecoverySweep(journalDir, false)
		invalidateWindowsACLRecoveryLatch(journalDir)
		finishWindowsACLRecoverySweep(journalDir, staleGen, windowsACLRecoverySummary{}, nil)
		if isWindowsACLRecoveryLatched(journalDir) {
			t.Fatal("stale clean sweep overwrote newer concurrent recovery invalidation")
		}

		// Second call retries and succeeds cleanly.
		failOnce = false
		if secondErr := ensureWindowsACLJournalRecovered(); secondErr != nil {
			t.Fatalf("retry ensureWindowsACLJournalRecovered err = %v, want nil", secondErr)
		}
		if !isWindowsACLRecoveryLatched(journalDir) {
			t.Fatal("expected ensureWindowsACLJournalRecovered to latch done=true after clean recovery")
		}
		if rem, _ := store.listEntries(); len(rem) != 0 {
			t.Fatalf("expected 0 remaining journal entries after crash recovery, got %d", len(rem))
		}
		assertExactDACLEqual(t, "runtimeHome after crash recovery", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir after crash recovery", origClaude, captureExactDACL(t, claudeDir))
		assertExactDACLEqual(t, "settings after crash recovery", origSettings, captureExactDACL(t, settings))
		if err := os.WriteFile(settings, []byte(`{"recovered":true}`), 0o600); err != nil {
			t.Fatalf("expected settings writable after crash recovery: %v", err)
		}
	})

	t.Run("crash_recovery_skips_mismatched_file_id_reparse_junction_and_invalid_file_id", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		store := openWindowsACLJournalStore(journalDir)
		root := t.TempDir()
		deadOwner := windowsACLLeaseJournalOwner{PID: 999998, CreationTime: 1, InstanceID: "dead", Mode: "read-only"}

		// 1. Replacement file with a different NTFS File-ID must never be mutated.
		replaced := filepath.Join(root, "replaced.json")
		if err := os.WriteFile(replaced, []byte(`{"new":"owner"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		origReplacedDACL := captureExactDACL(t, replaced)
		if _, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      replaced,
			NormalizedPath:     normalizeWindowsSealPath(replaced),
			IsDir:              false,
			VolumeSerialNumber: 0xDEADBEEF,
			FileIndexHigh:      0x00001234,
			FileIndexLow:       0x56789ABC,
			OriginalSDDL:       "D:P(A;;FA;;;SY)",
			OriginalProtected:  true,
		}, deadOwner, nil); err != nil {
			t.Fatalf("register mismatch journal: %v", err)
		}

		// 2. Directory junction at recorded path must never mutate outside target.
		outsideDir := filepath.Join(root, "outside-target")
		if err := os.MkdirAll(outsideDir, 0o700); err != nil {
			t.Fatal(err)
		}
		origOutsideDACL := captureExactDACL(t, outsideDir)
		junctionDir := filepath.Join(root, "swapped-dir")
		mklinkCtx, mklinkCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer mklinkCancel()
		if out, err := exec.CommandContext(mklinkCtx, "cmd.exe", "/c", "mklink", "/J", junctionDir, outsideDir).CombinedOutput(); err != nil {
			if mklinkCtx.Err() != nil {
				t.Fatalf("mklink /J timed out: %v", mklinkCtx.Err())
			}
			t.Fatalf("mklink /J failed: %v (%s)", err, out)
		}
		if _, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      junctionDir,
			NormalizedPath:     normalizeWindowsSealPath(junctionDir),
			IsDir:              true,
			VolumeSerialNumber: 0x11112222,
			FileIndexHigh:      0x00003333,
			FileIndexLow:       0x44445555,
			OriginalSDDL:       "D:P(A;OICI;FA;;;SY)",
			OriginalProtected:  true,
		}, deadOwner, nil); err != nil {
			t.Fatalf("register junction journal: %v", err)
		}

		summary, err := recoverWindowsACLLeasesFromDir(journalDir)
		if err != nil {
			t.Fatalf("recoverWindowsACLLeasesFromDir(mismatch/junction): %v", err)
		}
		if summary.CleanedMismatch != 2 || summary.Recovered != 0 || summary.Failed != 0 {
			t.Fatalf("expected 2 cleaned mismatches, got %+v", summary)
		}
		assertExactDACLEqual(t, "replaced file untouched", origReplacedDACL, captureExactDACL(t, replaced))
		assertExactDACLEqual(t, "outside junction target untouched", origOutsideDACL, captureExactDACL(t, outsideDir))

		// 3. Direct invalid/zero File-ID refused on both persist and restore.
		if _, err := acquireWindowsACLJournalAndApply(0, replaced, normalizeWindowsSealPath(replaced), nil, false, windowsFileIdentity{}, true, windowsSealModeReadOnly, nil); !errors.Is(err, errInvalidWindowsFileIdentity) {
			t.Fatalf("acquireWindowsACLJournalAndApply(zero File-ID) = %v, want errInvalidWindowsFileIdentity", err)
		}
		if outcome, err := restoreJournalEntryOnWindowsLocked(windowsACLJournalEntry{
			CanonicalPath:      replaced,
			NormalizedPath:     normalizeWindowsSealPath(replaced),
			VolumeSerialNumber: 0,
			FileIndexHigh:      0,
			FileIndexLow:       1,
			OriginalSDDL:       "D:",
		}); outcome != windowsACLRecoveryFailed || !errors.Is(err, errInvalidWindowsFileIdentity) {
			t.Fatalf("restoreJournalEntryOnWindowsLocked(zero vol) = (%v, %v), want (Failed, errInvalidWindowsFileIdentity)", outcome, err)
		}
	})

	t.Run("failed_initial_setsecurityinfo_verifies_baseline_or_retains_journal", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		store := openWindowsACLJournalStore(journalDir)
		root := t.TempDir()

		origBackoffs := restoreRetryBackoffs
		restoreRetryBackoffs = []time.Duration{0}
		t.Cleanup(func() { restoreRetryBackoffs = origBackoffs })

		// Case A: initial SetSecurityInfo fails cleanly (disk untouched at baseline) -> journal removed.
		cleanFile := filepath.Join(root, "clean-fail.json")
		if err := os.WriteFile(cleanFile, []byte(`{"a":1}`), 0o600); err != nil {
			t.Fatal(err)
		}
		applyErr := errors.New("simulated initial SetSecurityInfo error")
		origApply := applyWindowsSDDLToHandleFn
		applyWindowsSDDLToHandleFn = func(windows.Handle, string, windows.SECURITY_INFORMATION) error {
			return applyErr
		}
		t.Cleanup(func() { applyWindowsSDDLToHandleFn = origApply })

		if err := SealReadOnlyPath(cleanFile); !errors.Is(err, applyErr) {
			t.Fatalf("SealReadOnlyPath(clean fail) = %v, want wrapped %v", err, applyErr)
		}
		if rem, _ := store.listEntries(); len(rem) != 0 {
			t.Fatalf("expected journal cleaned after verified-intact initial SetSecurityInfo failure, got %d entries", len(rem))
		}

		// Case B: initial SetSecurityInfo fails AND baseline cannot be verified or restored -> journal RETAINED!
		unverifiableFile := filepath.Join(root, "unverifiable-fail.json")
		if err := os.WriteFile(unverifiableFile, []byte(`{"b":2}`), 0o600); err != nil {
			t.Fatal(err)
		}
		verifyErr := errors.New("cannot verify baseline on disk")
		origVerify := verifyWindowsBaselineHandleFn
		verifyWindowsBaselineHandleFn = func(windows.Handle, bool, string, bool) error {
			return verifyErr
		}
		t.Cleanup(func() { verifyWindowsBaselineHandleFn = origVerify })

		err := SealReadOnlyPath(unverifiableFile)
		if !errors.Is(err, applyErr) || !errors.Is(err, verifyErr) {
			t.Fatalf("expected joined applyErr + verifyErr, got %v", err)
		}
		if rem, _ := store.listEntries(); len(rem) != 1 {
			t.Fatalf("expected journal entry RETAINED when baseline unverifiable, got %d entries", len(rem))
		}
		verifyWindowsBaselineHandleFn = origVerify
		applyWindowsSDDLToHandleFn = origApply
		for _, r := range func() []windowsACLJournalRecord { recs, _ := store.listEntries(); return recs }() {
			_ = os.Remove(store.entryPath(r.filename))
		}

		// Case C: journal delete error on failed initial rollback is propagated (never swallowed).
		delErr := errors.New("simulated journal delete failure")
		origRemove := windowsACLJournalRemoveFn
		windowsACLJournalRemoveFn = func(string) error { return delErr }
		t.Cleanup(func() { windowsACLJournalRemoveFn = origRemove })
		applyWindowsSDDLToHandleFn = func(windows.Handle, string, windows.SECURITY_INFORMATION) error {
			return applyErr
		}
		err = SealReadOnlyPath(cleanFile)
		if !errors.Is(err, applyErr) || !errors.Is(err, delErr) {
			t.Fatalf("expected joined applyErr + delErr, got %v", err)
		}
		windowsACLJournalRemoveFn = origRemove
		applyWindowsSDDLToHandleFn = origApply
		for _, r := range func() []windowsACLJournalRecord { recs, _ := store.listEntries(); return recs }() {
			_ = os.Remove(store.entryPath(r.filename))
		}

		// Case D: failed initial SetSecurityInfo when a live peer ALREADY owns
		// the journal entry removes only our owner and NEVER touches on-disk DACL.
		peerFile := filepath.Join(root, "peer-active.json")
		if err := os.WriteFile(peerFile, []byte(`{"peer":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		peerTarget, err := openPinnedWindowsTarget(peerFile, windowsSealModifyAccess)
		if err != nil {
			t.Fatalf("openPinnedWindowsTarget(peerFile): %v", err)
		}
		peerFID := peerTarget.fileID
		peerTarget.Close()
		livePeer := windowsACLLeaseJournalOwner{PID: 65432, CreationTime: 777777, InstanceID: "live-peer", Mode: "read-only"}
		peerReg, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      peerFile,
			NormalizedPath:     normalizeWindowsSealPath(peerFile),
			IsDir:              false,
			VolumeSerialNumber: peerFID.volumeSerial,
			FileIndexHigh:      peerFID.fileIndexHigh,
			FileIndexLow:       peerFID.fileIndexLow,
			OriginalSDDL:       "D:",
			OriginalProtected:  false,
		}, livePeer, nil)
		if err != nil {
			t.Fatalf("seed livePeer journal: %v", err)
		}
		origLiveness := windowsProcessLivenessFn
		windowsProcessLivenessFn = func(pid int, ct uint64) windowsProcessLiveness {
			if pid == livePeer.PID && ct == livePeer.CreationTime {
				return windowsProcessAlive
			}
			return origLiveness(pid, ct)
		}
		t.Cleanup(func() { windowsProcessLivenessFn = origLiveness })
		verifyCalled := false
		verifyWindowsBaselineHandleFn = func(windows.Handle, bool, string, bool) error {
			verifyCalled = true
			return errors.New("should not inspect or restore while live peer owns lease")
		}
		applyWindowsSDDLToHandleFn = func(windows.Handle, string, windows.SECURITY_INFORMATION) error {
			return applyErr
		}
		if err := SealReadOnlyPath(peerFile); !errors.Is(err, applyErr) {
			t.Fatalf("SealReadOnlyPath(peerFile) = %v, want wrapped %v", err, applyErr)
		}
		if verifyCalled {
			t.Fatal("failed initial rollback must not touch on-disk DACL while live peer owns lease")
		}
		gotPeerEntry, err := store.readEntryFile(peerReg.filename)
		if err != nil {
			t.Fatalf("live peer journal missing after failed local seal: %v", err)
		}
		if len(gotPeerEntry.Owners) != 1 || gotPeerEntry.Owners[0] != livePeer {
			t.Fatalf("expected only livePeer remaining in journal, got %+v", gotPeerEntry.Owners)
		}
		windowsProcessLivenessFn = origLiveness
		verifyWindowsBaselineHandleFn = origVerify
		applyWindowsSDDLToHandleFn = origApply
		_ = os.Remove(store.entryPath(peerReg.filename))
	})

	t.Run("peer_readonly_plus_local_pin_then_local_readonly_upgrade_and_dead_peer_recovery", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		store := openWindowsACLJournalStore(journalDir)
		root := t.TempDir()
		dir := filepath.Join(root, "shared-peer-dir")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		sibling := filepath.Join(dir, "sib.txt")
		if err := os.WriteFile(sibling, []byte("init"), 0o600); err != nil {
			t.Fatal(err)
		}
		origDir := captureExactDACL(t, dir)

		// Capture real File-ID and baseline, then seed an active cross-process ReadOnly peer.
		tgt, err := openPinnedWindowsTarget(dir, windowsSealModifyAccess)
		if err != nil {
			t.Fatalf("openPinnedWindowsTarget: %v", err)
		}
		snap, err := snapshotWindowsDACLFromHandle(tgt.handle, true)
		if err != nil {
			tgt.Close()
			t.Fatalf("snapshotWindowsDACLFromHandle: %v", err)
		}
		if err := applyWindowsSDDLToHandle(tgt.handle, snap.readOnlySDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
			tgt.Close()
			t.Fatalf("seed peer ReadOnly DACL: %v", err)
		}
		dirFID := tgt.fileID
		tgt.Close()

		peerOwner := windowsACLLeaseJournalOwner{PID: 61111, CreationTime: 811111, InstanceID: "peer-ro", Mode: "read-only"}
		peerAlive := true
		origLiveness := windowsProcessLivenessFn
		windowsProcessLivenessFn = func(pid int, ct uint64) windowsProcessLiveness {
			if pid == peerOwner.PID && ct == peerOwner.CreationTime {
				if peerAlive {
					return windowsProcessAlive
				}
				return windowsProcessDead
			}
			return origLiveness(pid, ct)
		}
		t.Cleanup(func() { windowsProcessLivenessFn = origLiveness })

		peerReg, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      dir,
			NormalizedPath:     normalizeWindowsSealPath(dir),
			IsDir:              true,
			VolumeSerialNumber: dirFID.volumeSerial,
			FileIndexHigh:      dirFID.fileIndexHigh,
			FileIndexLow:       dirFID.fileIndexLow,
			OriginalSDDL:       snap.origSDDL,
			OriginalProtected:  snap.wasProtected,
			ParentPinSDDL:      snap.parentPinSDDL,
		}, peerOwner, nil)
		if err != nil {
			t.Fatalf("seed peer journal: %v", err)
		}

		// Local acquires ParentPin under active peer ReadOnly -> stays ReadOnly on disk.
		pinLease, _, err := sealParentPinPathLease(dir)
		if err != nil {
			t.Fatalf("sealParentPinPathLease under peer ReadOnly: %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(pinLease) }()

		// Simulate peer releasing its ReadOnly lease AND downgrading disk to
		// ParentPin RIGHT BEFORE our local ParentPin -> ReadOnly upgrade (P1-2):
		// local upgrade MUST reconcile on-disk DACL back to ReadOnly!
		otherRemain, remMode, err := store.releaseOwnerAndRestore(
			peerReg.entryID,
			peerOwner,
			"",
			false,
			windowsProcessLivenessFn,
			func(pinSDDL string) error {
				tPeer, oerr := openPinnedWindowsTarget(dir, windowsSealModifyAccess)
				if oerr != nil {
					return oerr
				}
				defer tPeer.Close()
				return applyWindowsSDDLToHandle(tPeer.handle, pinSDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION)
			},
			func(string, bool) (bool, error) {
				return false, errors.New("unexpected full restore")
			},
		)
		if err != nil || !otherRemain || remMode != windowsSealModeParentPin {
			t.Fatalf("peer release before local upgrade: otherRemain=%v remMode=%v err=%v", otherRemain, remMode, err)
		}
		// Local state still caches stale appliedMode=ReadOnly, while disk was
		// downgraded to ParentPin by peer release. Local ParentPin -> ReadOnly
		// upgrade MUST re-apply ReadOnly to disk AND record ReadOnly in journal!
		roLease, _, err := sealReadOnlyPathLease(dir)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease upgrade after peer downgrade: %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(roLease) }()
		if err := os.WriteFile(sibling, []byte("still-ro"), 0o600); err == nil {
			t.Fatal("sibling remained writable after local ParentPin -> ReadOnly upgrade following peer downgrade")
		}

		// Release local ReadOnly -> downgrades cleanly to ParentPin.
		if err := releaseWindowsSealLease(roLease); err != nil {
			t.Fatalf("release local ReadOnly: %v", err)
		}
		if err := os.WriteFile(sibling, []byte("writable-pin"), 0o600); err != nil {
			t.Fatalf("expected sibling writable after local ReadOnly downgraded to ParentPin: %v", err)
		}

		// P2-2: Now simulate a second peer acquiring ReadOnly and crashing while
		// our local process still holds ParentPin; RecoverStaleWindowsACLLeases
		// MUST downgrade disk from dead peer ReadOnly back to our active local ParentPin!
		deadPeer := windowsACLLeaseJournalOwner{PID: 62222, CreationTime: 822222, InstanceID: "dead-ro", Mode: "read-only"}
		if _, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      dir,
			NormalizedPath:     normalizeWindowsSealPath(dir),
			IsDir:              true,
			VolumeSerialNumber: dirFID.volumeSerial,
			FileIndexHigh:      dirFID.fileIndexHigh,
			FileIndexLow:       dirFID.fileIndexLow,
			OriginalSDDL:       snap.origSDDL,
			OriginalProtected:  snap.wasProtected,
			ParentPinSDDL:      snap.parentPinSDDL,
		}, deadPeer, nil); err != nil {
			t.Fatalf("seed deadPeer ReadOnly: %v", err)
		}
		tgt2, err := openPinnedWindowsTarget(dir, windowsSealModifyAccess)
		if err != nil {
			t.Fatalf("reopen dir: %v", err)
		}
		if err := applyWindowsSDDLToHandle(tgt2.handle, snap.readOnlySDDL, windows.PROTECTED_DACL_SECURITY_INFORMATION); err != nil {
			tgt2.Close()
			t.Fatalf("seed deadPeer ReadOnly DACL: %v", err)
		}
		tgt2.Close()
		windowsSealMu.Lock()
		if st := windowsSealState[pinLease.key]; st != nil {
			st.appliedMode = windowsSealModeReadOnly
		}
		windowsSealMu.Unlock()

		if err := RecoverStaleWindowsACLLeases(); err != nil {
			t.Fatalf("RecoverStaleWindowsACLLeases(dead ReadOnly + live local ParentPin): %v", err)
		}
		if err := os.WriteFile(sibling, []byte("recovered-pin"), 0o600); err != nil {
			t.Fatalf("expected sibling writable after dead ReadOnly peer reconciled to local ParentPin: %v", err)
		}
		if err := releaseWindowsSealLease(pinLease); err != nil {
			t.Fatalf("release final local pinLease: %v", err)
		}
		assertExactDACLEqual(t, "dir restored to original baseline", origDir, captureExactDACL(t, dir))
	})

	t.Run("peer_watched_ancestor_wakes_deferred_child_parent_pin_and_stale_final_alias_restores_survivor", func(t *testing.T) {
		journalDir := useIsolatedWindowsJournalDir(t)
		store := openWindowsACLJournalStore(journalDir)
		root := t.TempDir()

		// Part 1 (P1-3 + P2-4): Local ancestor holds BOTH ReadOnly AND retained
		// ParentPin while cross-process ReadOnly peer remains -> releasing local
		// ReadOnly keeps ancestor blocking AND peer watch independent of retained
		// ParentPin -> deferred child ParentPin wakes once peer finishes!
		runtimeHome := filepath.Join(root, "rh-peer-anc")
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

		origSchedule := windowsPendingRetrySchedule
		windowsPendingRetrySchedule = nil
		t.Cleanup(func() { windowsPendingRetrySchedule = origSchedule })

		homeRO, _, err := sealReadOnlyPathLease(runtimeHome)
		if err != nil {
			t.Fatalf("sealReadOnlyPathLease(runtimeHome): %v", err)
		}
		homePin, _, err := sealParentPinPathLease(runtimeHome)
		if err != nil {
			_ = releaseWindowsSealLease(homeRO)
			t.Fatalf("sealParentPinPathLease(runtimeHome): %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(homePin) }()
		claudePin, _, err := sealParentPinPathLease(claudeDir)
		if err != nil {
			_ = releaseWindowsSealLease(homeRO)
			t.Fatalf("sealParentPinPathLease(claudeDir): %v", err)
		}
		defer func() { _ = releaseWindowsSealLease(claudePin) }()

		// Add a live cross-process ReadOnly peer on runtimeHome.
		peerOwner := windowsACLLeaseJournalOwner{PID: 63333, CreationTime: 833333, InstanceID: "peer-anc", Mode: "read-only"}
		peerAlive := true
		origLiveness := windowsProcessLivenessFn
		windowsProcessLivenessFn = func(pid int, ct uint64) windowsProcessLiveness {
			if pid == peerOwner.PID && ct == peerOwner.CreationTime {
				if peerAlive {
					return windowsProcessAlive
				}
				return windowsProcessDead
			}
			return origLiveness(pid, ct)
		}
		t.Cleanup(func() { windowsProcessLivenessFn = origLiveness })

		windowsSealMu.Lock()
		homeState := windowsSealState[homeRO.key]
		homeEntryID := homeState.journalEntryID
		homeFID := homeState.fileID
		homeOrigSDDL := homeState.origSDDL
		homeOrigProt := homeState.wasProtected
		homePinSDDL := homeState.parentPinSDDL
		windowsSealMu.Unlock()

		if _, err := store.registerOwner(windowsACLJournalEntry{
			CanonicalPath:      runtimeHome,
			NormalizedPath:     normalizeWindowsSealPath(runtimeHome),
			IsDir:              true,
			VolumeSerialNumber: homeFID.volumeSerial,
			FileIndexHigh:      homeFID.fileIndexHigh,
			FileIndexLow:       homeFID.fileIndexLow,
			OriginalSDDL:       homeOrigSDDL,
			OriginalProtected:  homeOrigProt,
			ParentPinSDDL:      homePinSDDL,
		}, peerOwner, nil); err != nil {
			t.Fatalf("register peer-anc: %v", err)
		}

		// Local process releases runtimeHome ReadOnly while retaining local homePin
		// AND while peer-anc still holds ReadOnly: ancestor MUST keep blocking
		// descendants (awaitingPeerAncestor=true) so claudePin stays deferred!
		if err := releaseWindowsSealLease(homeRO); err != nil {
			t.Fatalf("release local homeRO while peer alive: %v", err)
		}
		windowsSealMu.Lock()
		ancState := windowsSealState[homeRO.key]
		watching := ancState != nil && ancState.awaitingPeerAncestor && ancState.blocksDescendants()
		windowsSealMu.Unlock()
		if !watching {
			t.Fatalf("expected retained local ParentPin to preserve awaitingPeerAncestor and blocksDescendants (entry=%s)", homeEntryID)
		}
		if err := os.WriteFile(sibling, []byte("still-deferred"), 0o600); err == nil {
			t.Fatal("child became writable while cross-process ReadOnly ancestor peer was alive")
		}

		// Cross-process peer exits and recovers -> homePin downgrades to ParentPin
		// AND deferred claudePin wakes cleanly!
		peerAlive = false
		if err := RecoverStaleWindowsACLLeases(); err != nil {
			t.Fatalf("RecoverStaleWindowsACLLeases(peer-anc exit): %v", err)
		}
		if err := os.WriteFile(sibling, []byte("woken-after-peer"), 0o600); err != nil {
			t.Fatalf("deferred child ParentPin did not wake after cross-process ancestor peer cleared (entry=%s): %v", homeEntryID, err)
		}
		if err := releaseWindowsSealLease(claudePin); err != nil {
			t.Fatalf("release claudePin: %v", err)
		}
		if err := releaseWindowsSealLease(homePin); err != nil {
			t.Fatalf("release homePin: %v", err)
		}
		assertExactDACLEqual(t, "runtimeHome restored", origHome, captureExactDACL(t, runtimeHome))
		assertExactDACLEqual(t, "claudeDir restored", origClaude, captureExactDACL(t, claudeDir))

		// Part 2 (P2-5 + P2-6): Crash recovery restores surviving hard-link alias
		// via persisted journal Aliases even after the original primary path is deleted,
		// AND live final UnlockPath on a replaced hard-link alias restores survivor!
		crashPrimary := filepath.Join(root, "crash-primary.txt")
		if err := os.WriteFile(crashPrimary, []byte("crash-alias"), 0o600); err != nil {
			t.Fatal(err)
		}
		origCrashAlias := captureExactDACL(t, crashPrimary)
		crashSurvivor := filepath.Join(root, "crash-survivor.txt")
		if err := os.Link(crashPrimary, crashSurvivor); err != nil {
			t.Fatalf("os.Link(crash): %v", err)
		}
		if err := SealReadOnlyPath(crashPrimary); err != nil {
			t.Fatalf("SealReadOnlyPath(crashPrimary): %v", err)
		}
		if err := SealReadOnlyPath(crashSurvivor); err != nil {
			_ = UnlockPath(crashPrimary)
			t.Fatalf("SealReadOnlyPath(crashSurvivor): %v", err)
		}
		// Simulate crash: drop in-memory state, replace owner with dead PID, and
		// delete crashPrimary so ONLY crashSurvivor remains on disk!
		crashKey := resolveWindowsSealKey(filepath.Clean(crashPrimary), win32SealPath(crashPrimary))
		windowsSealMu.Lock()
		crashSt := windowsSealState[crashKey]
		crashEntryID := crashSt.journalEntryID
		deleteWindowsSealEntryLocked(crashKey, crashSt)
		windowsSealMu.Unlock()
		crashEntry, err := store.readEntryFile(crashEntryID + ".json")
		if err != nil {
			t.Fatalf("read crash alias journal: %v", err)
		}
		_ = os.Remove(store.entryPath(crashEntryID + ".json"))
		if _, err := store.registerOwner(crashEntry, windowsACLLeaseJournalOwner{PID: 999997, CreationTime: 1, InstanceID: "dead-alias", Mode: "read-only"}, nil); err != nil {
			t.Fatalf("reseed dead crash alias journal: %v", err)
		}
		if err := os.Remove(crashPrimary); err != nil {
			t.Fatalf("remove crashPrimary: %v", err)
		}
		if err := RecoverStaleWindowsACLLeases(); err != nil {
			t.Fatalf("RecoverStaleWindowsACLLeases(surviving hard-link alias): %v", err)
		}
		assertExactDACLEqual(t, "crashSurvivor restored via persisted journal Aliases", origCrashAlias, captureExactDACL(t, crashSurvivor))
		if err := os.WriteFile(crashSurvivor, []byte("recovered-alias"), 0o600); err != nil {
			t.Fatalf("crashSurvivor stayed sealed after alias crash recovery: %v", err)
		}

		// Part 2 (P2-6): Final UnlockPath on a deleted or replaced hard-link alias
		// checks ALL remaining recorded aliases by File-ID and restores survivor!
		survivor := filepath.Join(root, "survivor-p26.txt")
		if err := os.WriteFile(survivor, []byte("alive"), 0o600); err != nil {
			t.Fatal(err)
		}
		origSurv := captureExactDACL(t, survivor)
		staleLink := filepath.Join(root, "stale-link-p26.txt")
		if err := os.Link(survivor, staleLink); err != nil {
			t.Fatalf("os.Link: %v", err)
		}
		if err := SealReadOnlyPath(survivor); err != nil {
			t.Fatalf("SealReadOnlyPath(survivor): %v", err)
		}
		if err := SealReadOnlyPath(staleLink); err != nil {
			_ = UnlockPath(survivor)
			t.Fatalf("SealReadOnlyPath(staleLink): %v", err)
		}
		if err := UnlockPath(survivor); err != nil {
			t.Fatalf("UnlockPath(survivor first): %v", err)
		}
		// Replace staleLink with a distinct new file (different NTFS File-ID).
		if err := os.Remove(staleLink); err != nil {
			t.Fatalf("remove staleLink: %v", err)
		}
		if err := os.WriteFile(staleLink, []byte("replacement"), 0o600); err != nil {
			t.Fatalf("write replacement at staleLink: %v", err)
		}
		origReplacement := captureExactDACL(t, staleLink)

		// Final UnlockPath on replaced staleLink must leave replacement untouched
		// AND restore survivor via its recorded alias matching NTFS File-ID!
		if err := UnlockPath(staleLink); err != nil {
			t.Fatalf("UnlockPath(replaced staleLink): %v", err)
		}
		assertExactDACLEqual(t, "replacement untouched", origReplacement, captureExactDACL(t, staleLink))
		assertExactDACLEqual(t, "survivor restored via remaining alias", origSurv, captureExactDACL(t, survivor))
		if err := os.WriteFile(survivor, []byte("writable-again"), 0o600); err != nil {
			t.Fatalf("survivor stayed sealed after final stale-alias unlock: %v", err)
		}
	})
}
