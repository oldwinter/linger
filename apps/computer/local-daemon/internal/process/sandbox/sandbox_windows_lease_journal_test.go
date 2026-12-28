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
)

func TestWindowsACLJournalMultiOwnerRegisterReleaseAndLocking(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-journal")
	store := newWindowsACLJournalStore(journalDir)

	ownerA := windowsACLLeaseJournalOwner{PID: 4001, CreationTime: 100001, InstanceID: "inst-a", Mode: "read-only"}
	ownerB := windowsACLLeaseJournalOwner{PID: 4002, CreationTime: 100002, InstanceID: "inst-b", Mode: "parent-pin"}
	baselineA := windowsACLJournalEntry{
		CanonicalPath:      `C:\Users\alice\rh\.claude`,
		NormalizedPath:     `c:\users\alice\rh\.claude`,
		IsDir:              true,
		VolumeSerialNumber: 0x11223344,
		FileIndexHigh:      0x00000001,
		FileIndexLow:       0x0000ABCD,
		OriginalSDDL:       "D:",
		OriginalProtected:  false,
		ParentPinSDDL:      "D:P(A;;0x001201bf;;;S-1-5-21-1)(A;OICIIO;FA;;;S-1-5-21-1)",
	}

	regA, err := store.registerOwner(baselineA, ownerA, nil)
	if err != nil {
		t.Fatalf("registerOwner(A): %v", err)
	}
	if regA.origSDDL != "D:" || regA.origProtected || regA.effectiveMode != windowsSealModeReadOnly {
		t.Fatalf("registerOwner(A) = %+v", regA)
	}

	// Owner B sees an already-sealed DACL on disk and tries to register its own
	// snapshot; registerOwner must preserve Owner A's immutable OriginalSDDL.
	baselineB := baselineA
	baselineB.OriginalSDDL = "D:P(A;;0x001200a9;;;S-1-5-21-1)"
	baselineB.OriginalProtected = true
	regB, err := store.registerOwner(baselineB, ownerB, nil)
	if err != nil {
		t.Fatalf("registerOwner(B): %v", err)
	}
	if regB.entryID != regA.entryID || regB.filename != regA.filename {
		t.Fatalf("entry ID/filename mismatch: (%s,%s) vs (%s,%s)", regB.entryID, regB.filename, regA.entryID, regA.filename)
	}
	if regB.origSDDL != "D:" || regB.origProtected || regB.effectiveMode != windowsSealModeReadOnly {
		t.Fatalf("registerOwner(B) overwrote immutable baseline or mode: %+v", regB)
	}

	got, err := store.readEntryFile(regA.filename)
	if err != nil {
		t.Fatalf("readEntryFile: %v", err)
	}
	if got.Version != windowsACLJournalSchemaVersion {
		t.Fatalf("journal schema version = %d, want %d", got.Version, windowsACLJournalSchemaVersion)
	}
	if len(got.Owners) != 2 || !slices.Contains(got.Owners, ownerA) || !slices.Contains(got.Owners, ownerB) {
		t.Fatalf("unexpected multi-owner list: %+v", got.Owners)
	}

	// Releasing Owner A (ReadOnly) while Owner B (ParentPin) is alive must
	// downgrade disk from ReadOnly to ParentPin (NOT restore baseline or delete
	// journal!).
	livenessBothAlive := func(pid int, ct uint64) windowsProcessLiveness {
		if (pid == ownerA.PID && ct == ownerA.CreationTime) || (pid == ownerB.PID && ct == ownerB.CreationTime) {
			return windowsProcessAlive
		}
		return windowsProcessDead
	}
	var downgradedSDDL string
	restoreCalls := 0
	otherRemain, remMode, err := store.releaseOwnerAndRestore(
		regA.entryID,
		ownerA,
		"",
		false,
		livenessBothAlive,
		func(pinSDDL string) error {
			downgradedSDDL = pinSDDL
			return nil
		},
		func(string, bool) (bool, error) {
			restoreCalls++
			return true, nil
		},
	)
	if err != nil || !otherRemain || remMode != windowsSealModeParentPin || restoreCalls != 0 {
		t.Fatalf("releaseOwner(A while B ParentPin): otherRemain=%v remMode=%v restoreCalls=%d err=%v", otherRemain, remMode, restoreCalls, err)
	}
	if downgradedSDDL != baselineA.ParentPinSDDL {
		t.Fatalf("expected downgrade to %q, got %q", baselineA.ParentPinSDDL, downgradedSDDL)
	}

	gotAfterA, err := store.readEntryFile(regA.filename)
	if err != nil {
		t.Fatalf("journal deleted while Owner B still alive: %v", err)
	}
	if !slices.Equal(gotAfterA.Owners, []windowsACLLeaseJournalOwner{ownerB}) {
		t.Fatalf("owners after A release = %+v, want [%+v]", gotAfterA.Owners, ownerB)
	}

	// Releasing Owner B (last owner) invokes restore with the immutable baseline
	// and propagates any journal delete error rather than swallowing it.
	deleteErr := errors.New("simulated journal unlink error")
	failDelete := true
	store.removeFn = func(p string) error {
		if failDelete {
			return deleteErr
		}
		return os.Remove(p)
	}
	var restoredSDDL string
	var restoredProt bool
	otherRemain, remMode, err = store.releaseOwnerAndRestore(
		regA.entryID,
		ownerB,
		"WRONG",
		true,
		livenessBothAlive,
		nil,
		func(sddl string, prot bool) (bool, error) {
			restoreCalls++
			restoredSDDL = sddl
			restoredProt = prot
			return true, nil
		},
	)
	if otherRemain || remMode != windowsSealModeNone || restoreCalls != 1 || restoredSDDL != "D:" || restoredProt {
		t.Fatalf("releaseOwner(B) restore check failed: otherRemain=%v remMode=%v calls=%d sddl=%q prot=%v", otherRemain, remMode, restoreCalls, restoredSDDL, restoredProt)
	}
	if !errors.Is(err, deleteErr) {
		t.Fatalf("expected propagated journal delete error %v, got %v", deleteErr, err)
	}

	// Clean up with working delete.
	failDelete = false
	if _, err := store.removeOwnerOnly(regA.entryID, ownerB, livenessBothAlive); err != nil {
		t.Fatalf("removeOwnerOnly cleanup: %v", err)
	}
	if _, err := store.readEntryFile(regA.filename); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected journal file removed, got %v", err)
	}

	// Dead owners are pruned on registerOwner while preserving the immutable baseline.
	staleDead := windowsACLLeaseJournalOwner{PID: 9999, CreationTime: 1, InstanceID: "stale-dead", Mode: "read-only"}
	if _, err := store.registerOwner(baselineA, staleDead, nil); err != nil {
		t.Fatalf("registerOwner(staleDead): %v", err)
	}
	regPruned, err := store.registerOwner(baselineB, ownerB, func(pid int, _ uint64) windowsProcessLiveness {
		if pid == staleDead.PID {
			return windowsProcessDead
		}
		return windowsProcessAlive
	})
	if err != nil {
		t.Fatalf("registerOwner(prune dead): %v", err)
	}
	if regPruned.origSDDL != "D:" || regPruned.origProtected || regPruned.effectiveMode != windowsSealModeParentPin {
		t.Fatalf("registerOwner(prune dead) lost original baseline/mode: %+v", regPruned)
	}
	prunedEntry, err := store.readEntryFile(regPruned.filename)
	if err != nil {
		t.Fatalf("readEntryFile(pruned): %v", err)
	}
	if !slices.Equal(prunedEntry.Owners, []windowsACLLeaseJournalOwner{ownerB}) {
		t.Fatalf("expected dead owner pruned on registerOwner, got %+v", prunedEntry.Owners)
	}
}

func TestWindowsACLJournalBaselineCaptureRunsInsidePerObjectLockAndMixedModeDowngrade(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-capture-lock")
	store := newWindowsACLJournalStore(journalDir)

	var lockHeld atomic.Bool
	var capturedUnderLock atomic.Bool
	origLock := store.lockFn
	store.lockFn = func(lockPath string) (func(), error) {
		unlock, err := origLock(lockPath)
		if err != nil {
			return nil, err
		}
		lockHeld.Store(true)
		return func() {
			lockHeld.Store(false)
			unlock()
		}, nil
	}

	ownerA := windowsACLLeaseJournalOwner{PID: 4101, CreationTime: 1001, InstanceID: "a", Mode: "read-only"}
	ownerB := windowsACLLeaseJournalOwner{PID: 4102, CreationTime: 1002, InstanceID: "b", Mode: "read-only"}
	base := windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\.claude`,
		NormalizedPath:     `c:\rh\.claude`,
		IsDir:              true,
		VolumeSerialNumber: 0x3344,
		FileIndexLow:       0x88,
	}

	reg, err := store.registerOwnerWithCapture(base, ownerA, nil, func() (windowsACLJournalCapturedBaseline, error) {
		capturedUnderLock.Store(lockHeld.Load())
		return windowsACLJournalCapturedBaseline{
			origSDDL:      "D:",
			origProtected: false,
			parentPinSDDL: "D:P(A;;0x001201bf;;;S-1-5-21-1)(A;OICIIO;FA;;;S-1-5-21-1)",
		}, nil
	})
	if err != nil {
		t.Fatalf("registerOwnerWithCapture: %v", err)
	}
	if !capturedUnderLock.Load() {
		t.Fatal("captureBaselineFn was NOT invoked inside per-object cross-process lock")
	}

	// Register live peer ownerB also in ReadOnly mode.
	if _, err := store.registerOwnerWithCapture(base, ownerB, nil, func() (windowsACLJournalCapturedBaseline, error) {
		return windowsACLJournalCapturedBaseline{origSDDL: "D:P(WRONG)", origProtected: true}, nil
	}); err != nil {
		t.Fatalf("registerOwnerWithCapture(B): %v", err)
	}

	// Owner A downgrades locally ReadOnly -> ParentPin while Owner B still holds ReadOnly:
	// disk MUST NOT be downgraded (applyFn must not run!) and effectiveMode stays ReadOnly.
	livenessBothAlive := func(int, uint64) windowsProcessLiveness { return windowsProcessAlive }
	applyCalled := false
	effMode, err := store.updateOwnerMode(reg.entryID, ownerA, windowsSealModeParentPin, livenessBothAlive, func(windowsSealMode, string) (bool, error) {
		applyCalled = true
		return true, nil
	})
	if err != nil || effMode != windowsSealModeReadOnly || applyCalled {
		t.Fatalf("downgrade under live ReadOnly peer: effMode=%v applyCalled=%v err=%v", effMode, applyCalled, err)
	}

	// Now Owner B releases its ReadOnly lease -> remaining Owner A holds ParentPin,
	// so Owner B MUST downgrade disk from ReadOnly to ParentPin!
	var downgradedTo string
	otherRemain, remMode, err := store.releaseOwnerAndRestore(
		reg.entryID,
		ownerB,
		"",
		false,
		livenessBothAlive,
		func(pinSDDL string) error {
			downgradedTo = pinSDDL
			return nil
		},
		func(string, bool) (bool, error) {
			t.Fatal("must not restore full baseline while Owner A holds ParentPin")
			return false, nil
		},
	)
	if err != nil || !otherRemain || remMode != windowsSealModeParentPin || downgradedTo == "" {
		t.Fatalf("release Owner B while Owner A ParentPin: otherRemain=%v remMode=%v downgradedTo=%q err=%v", otherRemain, remMode, downgradedTo, err)
	}
}

func TestWindowsACLJournalCrossProcessLockSerializesConcurrentOwners(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-lock-concurrent")
	store := newWindowsACLJournalStore(journalDir)

	var inCritical atomic.Int32
	var overlapDetected atomic.Bool
	origLock := store.lockFn
	store.lockFn = func(lockPath string) (func(), error) {
		unlock, err := origLock(lockPath)
		if err != nil {
			return nil, err
		}
		if inCritical.Add(1) > 1 {
			overlapDetected.Store(true)
		}
		return func() {
			inCritical.Add(-1)
			unlock()
		}, nil
	}

	base := windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\.claude\settings.json`,
		NormalizedPath:     `c:\rh\.claude\settings.json`,
		VolumeSerialNumber: 0x55AA,
		FileIndexHigh:      0,
		FileIndexLow:       0x77,
		OriginalSDDL:       "D:",
		OriginalProtected:  false,
	}

	const workers = 6
	var wg sync.WaitGroup
	errs := make([]error, workers)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			owner := windowsACLLeaseJournalOwner{
				PID:          5000 + idx,
				CreationTime: uint64(200000 + idx),
				InstanceID:   strings.Repeat("a", idx+1),
				Mode:         "read-only",
			}
			_, errs[idx] = store.registerOwner(base, owner, nil)
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("worker %d registerOwner failed: %v", i, err)
		}
	}
	if overlapDetected.Load() {
		t.Fatal("detected overlapping critical sections across per-object journal lock")
	}

	entry, err := store.readEntryFile(base.filename())
	if err != nil {
		t.Fatalf("readEntryFile: %v", err)
	}
	if len(entry.Owners) != workers {
		t.Fatalf("expected all %d concurrent owners preserved under lock, got %d", workers, len(entry.Owners))
	}
}

func TestWindowsACLJournalValidationOversizeCapAndMandatoryFileID(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-validate")
	store := newWindowsACLJournalStore(journalDir)
	validOwner := windowsACLLeaseJournalOwner{PID: 100, CreationTime: 12345, InstanceID: "inst-1", Mode: "read-only"}

	// 1. Mandatory valid non-zero File-ID on write AND validation.
	for _, tc := range []struct {
		name string
		vol  uint32
		hi   uint32
		lo   uint32
	}{
		{"all_zero", 0, 0, 0},
		{"zero_volume_serial", 0, 0, 42},
		{"zero_file_index", 0xABCD, 0, 0},
	} {
		t.Run("reject_invalid_fileid_"+tc.name, func(t *testing.T) {
			entry := windowsACLJournalEntry{
				Version:            windowsACLJournalSchemaVersion,
				CanonicalPath:      `C:\rh\settings.json`,
				NormalizedPath:     `c:\rh\settings.json`,
				VolumeSerialNumber: tc.vol,
				FileIndexHigh:      tc.hi,
				FileIndexLow:       tc.lo,
				OriginalSDDL:       "D:",
				Owners:             []windowsACLLeaseJournalOwner{validOwner},
			}
			if _, err := store.registerOwner(entry, validOwner, nil); !errors.Is(err, errInvalidWindowsFileIdentity) {
				t.Fatalf("registerOwner(%s) = %v, want errInvalidWindowsFileIdentity", tc.name, err)
			}
		})
	}

	// 2. Symmetric 64 KiB cap enforced BEFORE creating journal dir or .lock file on disk.
	oversizeDir := filepath.Join(t.TempDir(), "acl-oversize")
	oversizeStore := newWindowsACLJournalStore(oversizeDir)
	oversizeEntry := windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\settings.json`,
		NormalizedPath:     `c:\rh\settings.json`,
		VolumeSerialNumber: 0x1234,
		FileIndexLow:       0x5678,
		OriginalSDDL:       "D:P" + strings.Repeat("(A;;FA;;;SY)", maxWindowsACLLeaseJournalBytes/10),
	}
	if _, err := oversizeStore.registerOwner(oversizeEntry, validOwner, nil); !errors.Is(err, errWindowsJournalOversize) {
		t.Fatalf("oversize registerOwner = %v, want errWindowsJournalOversize", err)
	}
	if entries, statErr := os.ReadDir(oversizeDir); !errors.Is(statErr, os.ErrNotExist) && len(entries) > 0 {
		t.Fatalf("oversize write must not create ANY .json or .lock files on disk; found %d entries", len(entries))
	}

	// 3. Recovery rejects legacy v1 schema, zero-File-ID, and >64 KiB files without mutating disk.
	corruptDir := filepath.Join(t.TempDir(), "acl-corrupt")
	corruptStore := newWindowsACLJournalStore(corruptDir)
	if err := os.MkdirAll(corruptDir, 0o700); err != nil {
		t.Fatal(err)
	}
	legacyV1JSON := `{"version":1,"canonical_path":"C:\\rh\\v1.json","normalized_path":"c:\\rh\\v1.json","volume_serial_number":1,"file_index_high":0,"file_index_low":1,"original_sddl":"D:","owners":[{"pid":1,"creation_time":1,"instance_id":"x","mode":"read-only"}]}`
	zeroFIDJSON := `{"version":2,"canonical_path":"C:\\rh\\s.json","normalized_path":"c:\\rh\\s.json","volume_serial_number":0,"file_index_high":0,"file_index_low":0,"original_sddl":"D:","owners":[{"pid":1,"creation_time":1,"instance_id":"x","mode":"read-only"}]}`
	if err := os.WriteFile(filepath.Join(corruptDir, "legacyv1.json"), []byte(legacyV1JSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, "zerofid.json"), []byte(zeroFIDJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, "huge.json"), []byte(strings.Repeat("x", maxWindowsACLLeaseJournalBytes+128)), 0o600); err != nil {
		t.Fatal(err)
	}
	restoreCalled := false
	summary, err := recoverWindowsACLJournalEntries(
		corruptStore,
		func(int, uint64) windowsProcessLiveness { return windowsProcessDead },
		nil,
		nil,
		func(windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
			restoreCalled = true
			return windowsACLRecoveryRestored, nil
		},
	)
	if restoreCalled {
		t.Fatal("recovery must never call restoreFn on legacy v1, zero-File-ID, or oversize entries")
	}
	if err == nil || summary.Failed != 3 || !errors.Is(err, errInvalidWindowsFileIdentity) {
		t.Fatalf("expected 3 failures including errInvalidWindowsFileIdentity, got summary=%+v err=%v", summary, err)
	}
}

func TestRecoverWindowsACLJournalEntriesThreeStateLivenessMultiOwnerAndOrdering(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-recovery")
	store := newWindowsACLJournalStore(journalDir)

	deadRO := windowsACLLeaseJournalOwner{PID: 5001, CreationTime: 1001, InstanceID: "dead-ro", Mode: "read-only"}
	reusedPIDRO := windowsACLLeaseJournalOwner{PID: 7000, CreationTime: 2001, InstanceID: "reused-old", Mode: "read-only"}
	liveRO := windowsACLLeaseJournalOwner{PID: 7000, CreationTime: 9999, InstanceID: "live-ro", Mode: "read-only"}
	livePin := windowsACLLeaseJournalOwner{PID: 7001, CreationTime: 9998, InstanceID: "live-pin", Mode: "parent-pin"}
	unknownRO := windowsACLLeaseJournalOwner{PID: 8000, CreationTime: 8888, InstanceID: "elevated-denied", Mode: "read-only"}

	register := func(path string, isDir bool, fidLow uint32, owners ...windowsACLLeaseJournalOwner) {
		base := windowsACLJournalEntry{
			CanonicalPath:      path,
			NormalizedPath:     strings.ToLower(path),
			IsDir:              isDir,
			VolumeSerialNumber: 0xAA,
			FileIndexLow:       fidLow,
			OriginalSDDL:       "D:",
			OriginalProtected:  false,
		}
		if isDir {
			base.ParentPinSDDL = "D:P(A;;0x001201bf;;;S-1-5-21-1)(A;OICIIO;FA;;;S-1-5-21-1)"
		}
		for _, o := range owners {
			if _, err := store.registerOwner(base, o, nil); err != nil {
				t.Fatalf("registerOwner(%s, %+v): %v", path, o, err)
			}
		}
	}

	// Shallowest-first chain: all owners dead (including PID reuse).
	register(`C:\rh\.claude\settings.json`, false, 10, deadRO)
	register(`C:\rh\.claude`, true, 11, reusedPIDRO)
	register(`C:\rh`, true, 12, deadRO)
	// Multi-owner [dead ReadOnly, live ReadOnly]: prune dead, keep live, NO disk mutation.
	register(`C:\shared\live.json`, false, 13, deadRO, liveRO)
	// Multi-owner [dead ReadOnly, unknown (ERROR_ACCESS_DENIED)]: prune dead, keep unknown, NO disk mutation.
	register(`C:\shared\unknown.json`, false, 14, deadRO, unknownRO)
	// Multi-owner [dead ReadOnly, live ParentPin] on a dir: MUST downgrade disk ReadOnly -> ParentPin!
	register(`C:\shared\mixed-dir`, true, 18, deadRO, livePin)
	// Missing target, mismatched target, and transient failure (all dead).
	register(`C:\gone\settings.json`, false, 15, deadRO)
	register(`C:\swapped\settings.json`, false, 16, deadRO)
	register(`C:\transient\settings.json`, false, 17, deadRO)

	livenessFn := func(pid int, ct uint64) windowsProcessLiveness {
		switch {
		case (pid == liveRO.PID && ct == liveRO.CreationTime) || (pid == livePin.PID && ct == livePin.CreationTime):
			return windowsProcessAlive
		case pid == unknownRO.PID && ct == unknownRO.CreationTime:
			return windowsProcessUnknown
		default:
			return windowsProcessDead
		}
	}

	failTransient := true
	transientErr := errors.New("transient sharing violation")
	var visitOrder []string
	var downgradedDirs []string
	downgradeFn := func(e windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
		downgradedDirs = append(downgradedDirs, e.CanonicalPath)
		return windowsACLRecoveryRestored, nil
	}
	restoreFn := func(e windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
		visitOrder = append(visitOrder, e.CanonicalPath)
		switch e.CanonicalPath {
		case `C:\gone\settings.json`:
			return windowsACLRecoveryTargetMissing, nil
		case `C:\swapped\settings.json`:
			return windowsACLRecoveryIdentityMismatch, nil
		case `C:\transient\settings.json`:
			if failTransient {
				return windowsACLRecoveryFailed, transientErr
			}
			return windowsACLRecoveryRestored, nil
		default:
			return windowsACLRecoveryRestored, nil
		}
	}

	summary, err := recoverWindowsACLJournalEntries(store, livenessFn, nil, downgradeFn, restoreFn)
	if !errors.Is(err, transientErr) {
		t.Fatalf("recover err = %v, want wrapped %v", err, transientErr)
	}
	if summary.Recovered != 3 || summary.Downgraded != 1 || summary.CleanedMissing != 1 || summary.CleanedMismatch != 1 ||
		summary.SkippedLiveOwner != 2 || summary.SkippedUnknownOwner != 1 || summary.Failed != 1 {
		t.Fatalf("unexpected recovery summary: %+v", summary)
	}
	if !slices.Equal(downgradedDirs, []string{`C:\shared\mixed-dir`}) {
		t.Fatalf("expected mixed-dir downgraded from dead ReadOnly to live ParentPin, got %v", downgradedDirs)
	}

	rhIdx := slices.Index(visitOrder, `C:\rh`)
	claudeIdx := slices.Index(visitOrder, `C:\rh\.claude`)
	settingsIdx := slices.Index(visitOrder, `C:\rh\.claude\settings.json`)
	if rhIdx < 0 || claudeIdx < 0 || settingsIdx < 0 || !(rhIdx < claudeIdx && claudeIdx < settingsIdx) {
		t.Fatalf("expected shallowest-first recovery order rh -> .claude -> settings.json, got %v", visitOrder)
	}
	if slices.Contains(visitOrder, `C:\shared\live.json`) || slices.Contains(visitOrder, `C:\shared\unknown.json`) || slices.Contains(visitOrder, `C:\shared\mixed-dir`) {
		t.Fatalf("live/unknown/mixed entries must never call full restoreFn: %v", visitOrder)
	}

	// Verify dead owners were pruned while surviving live/unknown owners remained.
	remaining, listErrs := store.listEntries()
	if len(listErrs) != 0 {
		t.Fatalf("unexpected remaining list errors: %v", listErrs)
	}
	remByPath := make(map[string]windowsACLJournalEntry, len(remaining))
	for _, r := range remaining {
		remByPath[r.entry.CanonicalPath] = r.entry
	}
	if len(remByPath) != 4 {
		t.Fatalf("expected 4 remaining journal entries (live, unknown, mixed-dir, transient), got %d", len(remByPath))
	}
	if !slices.Equal(remByPath[`C:\shared\live.json`].Owners, []windowsACLLeaseJournalOwner{liveRO}) {
		t.Fatalf("dead owner not pruned from live.json: %+v", remByPath[`C:\shared\live.json`].Owners)
	}
	if !slices.Equal(remByPath[`C:\shared\unknown.json`].Owners, []windowsACLLeaseJournalOwner{unknownRO}) {
		t.Fatalf("dead owner not pruned from unknown.json: %+v", remByPath[`C:\shared\unknown.json`].Owners)
	}
	if !slices.Equal(remByPath[`C:\shared\mixed-dir`].Owners, []windowsACLLeaseJournalOwner{livePin}) {
		t.Fatalf("dead ReadOnly owner not pruned from mixed-dir: %+v", remByPath[`C:\shared\mixed-dir`].Owners)
	}

	// Retry clears transient failure while still respecting live and unknown owners.
	failTransient = false
	summary2, err2 := recoverWindowsACLJournalEntries(store, livenessFn, nil, downgradeFn, restoreFn)
	if err2 != nil {
		t.Fatalf("second recovery err = %v, want nil", err2)
	}
	if summary2.Recovered != 1 || summary2.Downgraded != 0 || summary2.SkippedLiveOwner != 2 || summary2.SkippedUnknownOwner != 1 || summary2.Failed != 0 {
		t.Fatalf("unexpected second recovery summary: %+v", summary2)
	}
}

func TestResolveWindowsTransitionOutcomeNeverMarksFailedDowngradeApplied(t *testing.T) {
	mismatchErr := errors.New("identity mismatch")
	transientErr := errors.New("sharing violation")

	t.Run("downgrade_missing_target_does_not_mark_applied", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, true, nil, false)
		if out.action != windowsTransitionKeepApplied || out.triggerDeferred || out.removeJournal || !errors.Is(out.err, os.ErrNotExist) {
			t.Fatalf("unexpected missing downgrade outcome: %+v", out)
		}
	})
	t.Run("downgrade_identity_mismatch_does_not_mark_applied", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, false, mismatchErr, true)
		if out.action != windowsTransitionKeepApplied || out.triggerDeferred || out.removeJournal || !errors.Is(out.err, mismatchErr) {
			t.Fatalf("unexpected mismatched downgrade outcome: %+v", out)
		}
	})
	t.Run("downgrade_transient_error_schedules_retry_without_marking_applied", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, false, transientErr, false)
		if out.action != windowsTransitionScheduleRetry || out.triggerDeferred || out.removeJournal || !errors.Is(out.err, transientErr) {
			t.Fatalf("unexpected transient downgrade outcome: %+v", out)
		}
	})
	t.Run("downgrade_verified_write_success_marks_applied_and_keeps_journal", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, false, nil, false)
		if out.action != windowsTransitionMarkApplied || !out.triggerDeferred || out.removeJournal || out.err != nil {
			t.Fatalf("unexpected successful downgrade outcome: %+v", out)
		}
	})
	t.Run("final_restore_removes_journal_only_on_completion_gone_or_mismatch", func(t *testing.T) {
		okOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, false, nil, false)
		if okOut.action != windowsTransitionDeleteEntry || !okOut.removeJournal || !okOut.triggerDeferred || okOut.err != nil {
			t.Fatalf("unexpected final restore ok outcome: %+v", okOut)
		}
		goneOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, true, nil, false)
		if goneOut.action != windowsTransitionDeleteEntry || !goneOut.removeJournal || !goneOut.triggerDeferred || goneOut.err != nil {
			t.Fatalf("unexpected final restore gone outcome: %+v", goneOut)
		}
		misOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, false, mismatchErr, true)
		if misOut.action != windowsTransitionDeleteEntry || !misOut.removeJournal || !misOut.triggerDeferred || !errors.Is(misOut.err, mismatchErr) {
			t.Fatalf("unexpected final restore mismatch outcome: %+v", misOut)
		}
		retryOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, false, transientErr, false)
		if retryOut.action != windowsTransitionScheduleRetry || retryOut.removeJournal || retryOut.triggerDeferred || !errors.Is(retryOut.err, transientErr) {
			t.Fatalf("unexpected final restore transient outcome: %+v", retryOut)
		}
	})
}
