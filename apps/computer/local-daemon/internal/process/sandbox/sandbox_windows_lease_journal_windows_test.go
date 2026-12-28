//go:build windows

package sandbox

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

		// 1. ERROR_ACCESS_DENIED -> windowsProcessUnknown -> MUST SKIP AND MUST NOT LATCH DONE!
		normDir := normalizeWindowsSealPath(journalDir)
		windowsJournalRecoveryMu.Lock()
		delete(windowsJournalRecoveredDir, normDir)
		windowsJournalRecoveryMu.Unlock()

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
		if err := ensureWindowsACLJournalRecovered(); err != nil {
			openWindowsProcessForLivenessFn = origOpen
			t.Fatalf("ensureWindowsACLJournalRecovered(unknown) unexpected err: %v", err)
		}
		openWindowsProcessForLivenessFn = origOpen

		windowsJournalRecoveryMu.Lock()
		_, latchedOnUnknown := windowsJournalRecoveredDir[normDir]
		windowsJournalRecoveryMu.Unlock()
		if latchedOnUnknown {
			t.Fatal("ensureWindowsACLJournalRecovered latched done=true despite windowsProcessUnknown owners")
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
			if failOnce && strings.EqualFold(cleanPath, filepath.Clean(settings)) {
				return transientErr
			}
			return origRestoreFn(handle, cleanPath, origSDDL, wasProtected)
		}
		t.Cleanup(func() { restoreWindowsDACLHandleFn = origRestoreFn })

		firstErr := ensureWindowsACLJournalRecovered()
		if !errors.Is(firstErr, transientErr) {
			t.Fatalf("first ensureWindowsACLJournalRecovered err = %v, want wrapped %v", firstErr, transientErr)
		}
		windowsJournalRecoveryMu.Lock()
		_, latched := windowsJournalRecoveredDir[normDir]
		windowsJournalRecoveryMu.Unlock()
		if latched {
			t.Fatal("ensureWindowsACLJournalRecovered prematurely latched done=true despite transient failure")
		}

		// Second call retries and succeeds cleanly.
		failOnce = false
		if secondErr := ensureWindowsACLJournalRecovered(); secondErr != nil {
			t.Fatalf("retry ensureWindowsACLJournalRecovered err = %v, want nil", secondErr)
		}
		windowsJournalRecoveryMu.Lock()
		_, latchedAfter := windowsJournalRecoveredDir[normDir]
		windowsJournalRecoveryMu.Unlock()
		if !latchedAfter {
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
		if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", junctionDir, outsideDir).CombinedOutput(); err != nil {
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
		if _, err := persistWindowsACLJournalBaselineWithCapture(0, replaced, normalizeWindowsSealPath(replaced), false, windowsFileIdentity{}, true, windowsSealModeReadOnly); !errors.Is(err, errInvalidWindowsFileIdentity) {
			t.Fatalf("persistWindowsACLJournalBaselineWithCapture(zero File-ID) = %v, want errInvalidWindowsFileIdentity", err)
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
}
