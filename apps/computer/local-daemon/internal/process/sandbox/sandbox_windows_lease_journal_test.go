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
	"time"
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

	// Owner B sees an already-sealed DACL on disk; registerOwner must preserve
	// Owner A's immutable OriginalSDDL and never overwrite it.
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

	// Dead owners are pruned on registerOwner while preserving immutable baseline.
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

func TestWindowsACLJournalApplyAndCaptureStrictlyInsideLockAndLocalModeUpgrades(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-lock-apply")
	store := newWindowsACLJournalStore(journalDir)

	var lockHeld atomic.Bool
	origLock := store.lockFn
	store.lockFn = func(dir, entryID string) (func(), error) {
		unlock, err := origLock(dir, entryID)
		if err != nil {
			return nil, err
		}
		lockHeld.Store(true)
		return func() {
			lockHeld.Store(false)
			unlock()
		}, nil
	}

	peerRO := windowsACLLeaseJournalOwner{PID: 4101, CreationTime: 1001, InstanceID: "peer-ro", Mode: "read-only"}
	localPin := windowsACLLeaseJournalOwner{PID: 4102, CreationTime: 1002, InstanceID: "local", Mode: "parent-pin"}
	base := windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\.claude`,
		NormalizedPath:     `c:\rh\.claude`,
		IsDir:              true,
		VolumeSerialNumber: 0x3344,
		FileIndexLow:       0x88,
	}

	// 1. First owner: captureFreshBaselineFn AND applyInsideLockFn MUST run inside lock.
	var capturedUnderLock, appliedUnderLock bool
	regPeer, err := store.acquireOwnerAndApply(base, peerRO, nil, windowsACLJournalAcquireHooks{
		captureFreshBaselineFn: func() (windowsACLJournalCapturedBaseline, error) {
			capturedUnderLock = lockHeld.Load()
			return windowsACLJournalCapturedBaseline{
				origSDDL:      "D:",
				origProtected: false,
				parentPinSDDL: "D:P(A;;0x001201bf;;;S-1-5-21-1)(A;OICIIO;FA;;;S-1-5-21-1)",
			}, nil
		},
		applyInsideLockFn: func(effectiveMode windowsSealMode, _ windowsACLJournalEntry) error {
			appliedUnderLock = lockHeld.Load()
			if effectiveMode != windowsSealModeReadOnly {
				return errors.New("expected read-only effective mode")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("acquireOwnerAndApply(peerRO): %v", err)
	}
	if !capturedUnderLock || !appliedUnderLock {
		t.Fatalf("expected capture (%v) and apply (%v) strictly inside lock", capturedUnderLock, appliedUnderLock)
	}

	// 2. Second owner (localPin) on existing journal: MUST NOT call captureFreshBaselineFn
	// (reads existing live journal FIRST) and MUST preserve OriginalSDDL!
	freshCaptureCalled := false
	var secondEffective windowsSealMode
	regLocal, err := store.acquireOwnerAndApply(base, localPin, nil, windowsACLJournalAcquireHooks{
		captureFreshBaselineFn: func() (windowsACLJournalCapturedBaseline, error) {
			freshCaptureCalled = true
			return windowsACLJournalCapturedBaseline{origSDDL: "POISONED", origProtected: true}, nil
		},
		deriveExistingSDDLsFn: func(existing windowsACLJournalEntry) (string, error) {
			if existing.OriginalSDDL != "D:" || existing.OriginalProtected {
				return "", errors.New("existing immutable baseline altered")
			}
			return existing.ParentPinSDDL, nil
		},
		applyInsideLockFn: func(effectiveMode windowsSealMode, _ windowsACLJournalEntry) error {
			if !lockHeld.Load() {
				return errors.New("apply not under lock")
			}
			secondEffective = effectiveMode
			return nil
		},
	})
	if err != nil {
		t.Fatalf("acquireOwnerAndApply(localPin): %v", err)
	}
	if freshCaptureCalled {
		t.Fatal("captureFreshBaselineFn must NEVER run when a live journal entry already exists")
	}
	if regLocal.origSDDL != "D:" || regLocal.origProtected || secondEffective != windowsSealModeReadOnly {
		t.Fatalf("unexpected second acquire result: reg=%+v eff=%v", regLocal, secondEffective)
	}

	// 3. P1-2: Local owner upgrades its own mode ParentPin -> ReadOnly even though
	// disk is ALREADY ReadOnly from peerRO! When peerRO later releases, disk MUST
	// STAY ReadOnly (NO downgrade!) because local owner recorded ReadOnly!
	livenessBothAlive := func(int, uint64) windowsProcessLiveness { return windowsProcessAlive }
	effMode, err := store.updateOwnerMode(regPeer.entryID, localPin, windowsSealModeReadOnly, livenessBothAlive, nil)
	if err != nil || effMode != windowsSealModeReadOnly {
		t.Fatalf("updateOwnerMode(local -> ReadOnly): eff=%v err=%v", effMode, err)
	}
	downgradeCalled := false
	otherRemain, remMode, err := store.releaseOwnerAndRestore(
		regPeer.entryID,
		peerRO,
		"",
		false,
		livenessBothAlive,
		func(string) error {
			downgradeCalled = true
			return nil
		},
		func(string, bool) (bool, error) {
			t.Fatal("must not restore full baseline while local owner holds ReadOnly")
			return false, nil
		},
	)
	if err != nil || !otherRemain || remMode != windowsSealModeReadOnly || downgradeCalled {
		t.Fatalf("peer release wrongly downgraded active local ReadOnly: otherRemain=%v remMode=%v downgradeCalled=%v err=%v", otherRemain, remMode, downgradeCalled, err)
	}

	// Verify inspectEffectiveMode observes surviving live mode, dead-owner clear, and missing entry.
	inspectedLive, err := store.inspectEffectiveMode(regPeer.entryID, livenessBothAlive)
	if err != nil || inspectedLive != windowsSealModeReadOnly {
		t.Fatalf("inspectEffectiveMode(live) = (%v, %v), want (read-only, nil)", inspectedLive, err)
	}
	inspectedDead, err := store.inspectEffectiveMode(regPeer.entryID, func(int, uint64) windowsProcessLiveness { return windowsProcessDead })
	if err != nil || inspectedDead != windowsSealModeNone {
		t.Fatalf("inspectEffectiveMode(all dead) = (%v, %v), want (none, nil)", inspectedDead, err)
	}
	inspectedMissing, err := store.inspectEffectiveMode("nonexistent-entry-id", livenessBothAlive)
	if err != nil || inspectedMissing != windowsSealModeNone {
		t.Fatalf("inspectEffectiveMode(missing) = (%v, %v), want (none, nil)", inspectedMissing, err)
	}

	// 4. Failed apply inside acquireOwnerAndApply runs rollbackIfSoleOwnerFn strictly INSIDE lock.
	soleBase := base
	soleBase.FileIndexLow = 0x99
	applyErr := errors.New("apply failure")
	var rollbackUnderLock bool
	_, err = store.acquireOwnerAndApply(soleBase, peerRO, nil, windowsACLJournalAcquireHooks{
		captureFreshBaselineFn: func() (windowsACLJournalCapturedBaseline, error) {
			return windowsACLJournalCapturedBaseline{origSDDL: "D:", origProtected: false}, nil
		},
		applyInsideLockFn: func(windowsSealMode, windowsACLJournalEntry) error {
			return applyErr
		},
		rollbackIfSoleOwnerFn: func(origSDDL string, origProt bool) (bool, error) {
			rollbackUnderLock = lockHeld.Load()
			if origSDDL != "D:" || origProt {
				return false, errors.New("wrong rollback baseline")
			}
			return true, nil
		},
	})
	if !errors.Is(err, applyErr) || !rollbackUnderLock {
		t.Fatalf("expected wrapped applyErr with rollback under lock: err=%v rollbackUnderLock=%v", err, rollbackUnderLock)
	}
	if _, statErr := os.Stat(store.entryPath(soleBase.filename())); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected failed sole acquire journal removed, got %v", statErr)
	}

	// 5. P2-3: Failed write on upgrade rollback and failed write/unlink on release
	// propagate explicit errors without silently leaving stale owners.
	failBase := base
	failBase.FileIndexLow = 0xAA
	failBase.OriginalSDDL = "D:"
	failReg, err := store.registerOwner(failBase, localPin, nil)
	if err != nil {
		t.Fatalf("registerOwner(failBase): %v", err)
	}
	rbWriteErr := errors.New("simulated journal write failure")
	writeCalls := 0
	store.writeFn = func(path string, data []byte, overwrite bool) error {
		writeCalls++
		if writeCalls == 2 {
			return rbWriteErr
		}
		return os.WriteFile(path, data, 0o600)
	}
	_, err = store.updateOwnerMode(failReg.entryID, localPin, windowsSealModeReadOnly, livenessBothAlive, func(windowsSealMode, string) (bool, error) {
		return false, applyErr
	})
	store.writeFn = nil
	if !errors.Is(err, applyErr) || !errors.Is(err, rbWriteErr) || !errors.Is(err, errWindowsJournalWriteFailed) {
		t.Fatalf("expected joined applyErr + errWindowsJournalWriteFailed, got %v", err)
	}

	// Failed unlink on final release returns errWindowsJournalUnlinkFailed.
	unlinkErr := errors.New("simulated unlink denied")
	store.removeFn = func(string) error { return unlinkErr }
	_, _, err = store.releaseOwnerAndRestore(
		failReg.entryID,
		localPin,
		"",
		false,
		livenessBothAlive,
		nil,
		func(string, bool) (bool, error) { return true, nil },
	)
	store.removeFn = nil
	if !errors.Is(err, unlinkErr) || !errors.Is(err, errWindowsJournalUnlinkFailed) {
		t.Fatalf("expected errWindowsJournalUnlinkFailed wrapping unlinkErr, got %v", err)
	}
	_ = os.Remove(store.entryPath(failReg.filename))

	// 6. P2-5: Bounded Aliases persistence and deduplication in v2 journal.
	aliasBase := base
	aliasBase.FileIndexLow = 0xBB
	aliasBase.OriginalSDDL = "D:"
	aliasBase.Aliases = []string{`C:\rh\.claude`, `C:\alias\link1`, `c:\ALIAS\LINK1`}
	aliasReg, err := store.registerOwner(aliasBase, peerRO, nil)
	if err != nil {
		t.Fatalf("registerOwner(aliasBase): %v", err)
	}
	extra := make([]string, 0, maxWindowsACLJournalAliases+5)
	for i := range maxWindowsACLJournalAliases + 5 {
		extra = append(extra, `C:\alias\extra-`+strings.Repeat("x", i+1))
	}
	if err := store.recordAliases(aliasReg.entryID, extra...); !errors.Is(err, errWindowsJournalAliasCapExceeded) {
		t.Fatalf("recordAliases(over cap) = %v, want errWindowsJournalAliasCapExceeded", err)
	}
	aliasEntry, err := store.readEntryFile(aliasReg.filename)
	if err != nil {
		t.Fatalf("readEntryFile(aliasBase): %v", err)
	}
	if len(aliasEntry.Aliases) != maxWindowsACLJournalAliases {
		t.Fatalf("expected aliases bounded to %d, got %d", maxWindowsACLJournalAliases, len(aliasEntry.Aliases))
	}
	if !slices.Contains(aliasEntry.Aliases, `C:\alias\link1`) {
		t.Fatalf("expected deduped alias link1 preserved, got %v", aliasEntry.Aliases)
	}
}

func TestWindowsACLJournalCrossProcessLockSerializesConcurrentOwners(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-lock-concurrent")
	store := newWindowsACLJournalStore(journalDir)

	var inCritical atomic.Int32
	var overlapDetected atomic.Bool
	origLock := store.lockFn
	store.lockFn = func(dir, entryID string) (func(), error) {
		unlock, err := origLock(dir, entryID)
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
	waitDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(waitDone)
	}()
	select {
	case <-waitDone:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for concurrent registerOwner workers")
	}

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

	// 2. P2-5: Symmetric 64 KiB cap on BOTH static AND dynamic captured SDDL
	// leaves ZERO files (.json or .lock) in the journal directory!
	for _, dynamicCapture := range []bool{false, true} {
		label := "static_oversize"
		if dynamicCapture {
			label = "dynamic_captured_oversize"
		}
		t.Run(label, func(t *testing.T) {
			oversizeDir := filepath.Join(t.TempDir(), "acl-oversize")
			oversizeStore := newWindowsACLJournalStore(oversizeDir)
			hugeSDDL := "D:P" + strings.Repeat("(A;;FA;;;SY)", maxWindowsACLLeaseJournalBytes/10)
			entry := windowsACLJournalEntry{
				CanonicalPath:      `C:\rh\settings.json`,
				NormalizedPath:     `c:\rh\settings.json`,
				VolumeSerialNumber: 0x1234,
				FileIndexLow:       0x5678,
			}
			var err error
			if dynamicCapture {
				_, err = oversizeStore.acquireOwnerAndApply(entry, validOwner, nil, windowsACLJournalAcquireHooks{
					captureFreshBaselineFn: func() (windowsACLJournalCapturedBaseline, error) {
						return windowsACLJournalCapturedBaseline{origSDDL: hugeSDDL, origProtected: true}, nil
					},
				})
			} else {
				entry.OriginalSDDL = hugeSDDL
				_, err = oversizeStore.registerOwner(entry, validOwner, nil)
			}
			if !errors.Is(err, errWindowsJournalOversize) {
				t.Fatalf("%s err = %v, want errWindowsJournalOversize", label, err)
			}
			if entries, statErr := os.ReadDir(oversizeDir); !errors.Is(statErr, os.ErrNotExist) && len(entries) > 0 {
				t.Fatalf("%s must leave 0 files (.json or .lock) on disk; found %d entries", label, len(entries))
			}
		})
	}

	// 3. Recovery rejects unsupported schema versions (v0/v99), zero-File-ID, and >64 KiB files without mutating disk.
	corruptDir := filepath.Join(t.TempDir(), "acl-corrupt")
	corruptStore := newWindowsACLJournalStore(corruptDir)
	if err := os.MkdirAll(corruptDir, 0o700); err != nil {
		t.Fatal(err)
	}
	unsupportedV99JSON := `{"version":99,"canonical_path":"C:\\rh\\v99.json","normalized_path":"c:\\rh\\v99.json","volume_serial_number":1,"file_index_high":0,"file_index_low":1,"original_sddl":"D:","owners":[{"pid":1,"creation_time":1,"instance_id":"x","mode":"read-only"}]}`
	zeroFIDJSON := `{"version":2,"canonical_path":"C:\\rh\\s.json","normalized_path":"c:\\rh\\s.json","volume_serial_number":0,"file_index_high":0,"file_index_low":0,"original_sddl":"D:","owners":[{"pid":1,"creation_time":1,"instance_id":"x","mode":"read-only"}]}`
	if err := os.WriteFile(filepath.Join(corruptDir, "unsupportedv99.json"), []byte(unsupportedV99JSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, "zerofid.json"), []byte(zeroFIDJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, "huge.json"), []byte(strings.Repeat("x", maxWindowsACLLeaseJournalBytes+128)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, hugeErr := corruptStore.readEntryFile("huge.json"); !errors.Is(hugeErr, errWindowsJournalOversize) {
		t.Fatalf("readEntryFile(huge.json) = %v, want errWindowsJournalOversize", hugeErr)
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
		t.Fatal("recovery must never call restoreFn on unsupported schema, zero-File-ID, or oversize entries")
	}
	if err == nil || summary.Failed != 3 || !errors.Is(err, errInvalidWindowsFileIdentity) || !errors.Is(err, errWindowsJournalOversize) {
		t.Fatalf("expected 3 failures including errInvalidWindowsFileIdentity and errWindowsJournalOversize, got summary=%+v err=%v", summary, err)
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
	unknownPin := windowsACLLeaseJournalOwner{PID: 8001, CreationTime: 8887, InstanceID: "elevated-pin", Mode: "parent-pin"}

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
	// P2-3: Multi-owner [dead ReadOnly, unknown ParentPin] on a dir: MUST tally SkippedUnknownOwner
	// BEFORE early return even when downgrade runs!
	register(`C:\shared\unknown-pin-dir`, true, 19, deadRO, unknownPin)
	// Missing target, mismatched target, and transient failure (all dead).
	register(`C:\gone\settings.json`, false, 15, deadRO)
	register(`C:\swapped\settings.json`, false, 16, deadRO)
	register(`C:\transient\settings.json`, false, 17, deadRO)

	livenessFn := func(pid int, ct uint64) windowsProcessLiveness {
		switch {
		case (pid == liveRO.PID && ct == liveRO.CreationTime) || (pid == livePin.PID && ct == livePin.CreationTime):
			return windowsProcessAlive
		case (pid == unknownRO.PID && ct == unknownRO.CreationTime) || (pid == unknownPin.PID && ct == unknownPin.CreationTime):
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
	if summary.Recovered != 3 || summary.Downgraded != 2 || summary.CleanedMissing != 1 || summary.CleanedMismatch != 1 ||
		summary.SkippedLiveOwner != 2 || summary.SkippedUnknownOwner != 2 || summary.Failed != 1 {
		t.Fatalf("unexpected recovery summary: %+v", summary)
	}
	if !slices.Contains(downgradedDirs, `C:\shared\mixed-dir`) || !slices.Contains(downgradedDirs, `C:\shared\unknown-pin-dir`) {
		t.Fatalf("expected mixed-dir and unknown-pin-dir downgraded, got %v", downgradedDirs)
	}

	rhIdx := slices.Index(visitOrder, `C:\rh`)
	claudeIdx := slices.Index(visitOrder, `C:\rh\.claude`)
	settingsIdx := slices.Index(visitOrder, `C:\rh\.claude\settings.json`)
	if rhIdx < 0 || claudeIdx < 0 || settingsIdx < 0 || !(rhIdx < claudeIdx && claudeIdx < settingsIdx) {
		t.Fatalf("expected shallowest-first recovery order rh -> .claude -> settings.json, got %v", visitOrder)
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
	if len(remByPath) != 5 {
		t.Fatalf("expected 5 remaining journal entries, got %d", len(remByPath))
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
	if !slices.Equal(remByPath[`C:\shared\unknown-pin-dir`].Owners, []windowsACLLeaseJournalOwner{unknownPin}) {
		t.Fatalf("dead ReadOnly owner not pruned from unknown-pin-dir: %+v", remByPath[`C:\shared\unknown-pin-dir`].Owners)
	}

	// Retry clears transient failure while still respecting live and unknown owners.
	failTransient = false
	summary2, err2 := recoverWindowsACLJournalEntries(store, livenessFn, nil, downgradeFn, restoreFn)
	if err2 != nil {
		t.Fatalf("second recovery err = %v, want nil", err2)
	}
	if summary2.Recovered != 1 || summary2.Downgraded != 0 || summary2.SkippedLiveOwner != 2 || summary2.SkippedUnknownOwner != 2 || summary2.Failed != 0 {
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
