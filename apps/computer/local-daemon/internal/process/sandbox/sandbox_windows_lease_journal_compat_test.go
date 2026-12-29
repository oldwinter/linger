package sandbox

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestWindowsACLJournalLegacyV1ReadRecoverAndUpgradeToV2(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-legacy-v1")
	store := newWindowsACLJournalStore(journalDir)
	if err := os.MkdirAll(journalDir, 0o700); err != nil {
		t.Fatal(err)
	}

	// 1. Multi-owner v1 entry (no aliases, owner mode omitted) -> accepted on read,
	// owner mode defaults to "read-only", aliases normalized empty, recovered cleanly.
	v1MultiID := windowsACLJournalEntryID(0x1111, 0, 0x2222)
	v1MultiJSON := `{"version":1,"canonical_path":"C:\\rh\\.claude\\settings.json","normalized_path":"c:\\rh\\.claude\\settings.json","is_dir":false,"volume_serial_number":4369,"file_index_high":0,"file_index_low":8738,"original_sddl":"D:","original_protected":false,"owners":[{"pid":7001,"creation_time":12345,"instance_id":"v1-dead"}]}`
	if err := os.WriteFile(filepath.Join(journalDir, v1MultiID+".json"), []byte(v1MultiJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	// 2. Earliest single-owner v1 entry (orig_sddl/was_protected/owner_pid/owner_create_time).
	v1SingleID := windowsACLJournalEntryID(0x1111, 0, 0x3333)
	v1SingleJSON := `{"version":1,"canonical_path":"C:\\rh\\settings.local.json","normalized_path":"c:\\rh\\settings.local.json","is_dir":false,"has_file_id":true,"volume_serial_number":4369,"file_index_high":0,"file_index_low":13107,"orig_sddl":"D:P(A;;FA;;;SY)","was_protected":true,"owner_pid":7002,"owner_create_time":23456}`
	if err := os.WriteFile(filepath.Join(journalDir, v1SingleID+".json"), []byte(v1SingleJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	// 3. Live v1 entry that gets updated by a v2 owner -> re-persists as schema v2.
	v1LiveID := windowsACLJournalEntryID(0x1111, 0, 0x4444)
	v1LiveJSON := `{"version":1,"canonical_path":"C:\\rh\\.claude","normalized_path":"c:\\rh\\.claude","is_dir":true,"volume_serial_number":4369,"file_index_high":0,"file_index_low":17476,"original_sddl":"D:","original_protected":false,"owners":[{"pid":7003,"creation_time":34567,"instance_id":"v1-live"}]}`
	if err := os.WriteFile(filepath.Join(journalDir, v1LiveID+".json"), []byte(v1LiveJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	parsedMulti, err := store.readEntryFile(v1MultiID + ".json")
	if err != nil {
		t.Fatalf("readEntryFile(v1 multi): %v", err)
	}
	if len(parsedMulti.Aliases) != 0 || len(parsedMulti.Owners) != 1 || parsedMulti.Owners[0].Mode != "read-only" {
		t.Fatalf("unexpected normalized v1 multi entry: %+v", parsedMulti)
	}
	parsedSingle, err := store.readEntryFile(v1SingleID + ".json")
	if err != nil {
		t.Fatalf("readEntryFile(v1 single): %v", err)
	}
	if parsedSingle.OriginalSDDL != "D:P(A;;FA;;;SY)" || !parsedSingle.OriginalProtected ||
		len(parsedSingle.Owners) != 1 || parsedSingle.Owners[0].PID != 7002 || parsedSingle.Owners[0].Mode != "read-only" {
		t.Fatalf("unexpected normalized v1 single entry: %+v", parsedSingle)
	}

	var restored []string
	summary, err := recoverWindowsACLJournalEntries(
		store,
		func(pid int, _ uint64) windowsProcessLiveness {
			if pid == 7003 {
				return windowsProcessAlive
			}
			return windowsProcessDead
		},
		nil,
		nil,
		func(e windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
			restored = append(restored, e.CanonicalPath)
			return windowsACLRecoveryRestored, nil
		},
	)
	if err != nil {
		t.Fatalf("recoverWindowsACLJournalEntries(v1): %v", err)
	}
	if summary.Recovered != 2 || summary.SkippedLiveOwner != 1 || summary.Failed != 0 || summary.MigrationRequired != 0 {
		t.Fatalf("unexpected v1 recovery summary: %+v", summary)
	}
	if !slices.Contains(restored, `C:\rh\.claude\settings.json`) || !slices.Contains(restored, `C:\rh\settings.local.json`) {
		t.Fatalf("expected both dead v1 entries recovered, got %v", restored)
	}

	// Updating the surviving live v1 entry writes schema v2 on disk.
	v2Owner := windowsACLLeaseJournalOwner{PID: 8004, CreationTime: 45678, InstanceID: "v2-owner", Mode: "parent-pin"}
	if _, err := store.registerOwner(windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\.claude`,
		NormalizedPath:     `c:\rh\.claude`,
		Aliases:            []string{`C:\SHORT~1\.claude`},
		IsDir:              true,
		VolumeSerialNumber: 0x1111,
		FileIndexLow:       0x4444,
		OriginalSDDL:       "IGNORED",
		ParentPinSDDL:      "D:P(A;;0x001201bf;;;S-1-5-21-1)(A;OICIIO;FA;;;S-1-5-21-1)",
	}, v2Owner, func(int, uint64) windowsProcessLiveness { return windowsProcessAlive }); err != nil {
		t.Fatalf("registerOwner(upgrade v1 -> v2): %v", err)
	}
	upgraded, err := store.readEntryFile(v1LiveID + ".json")
	if err != nil {
		t.Fatalf("readEntryFile(upgraded v2): %v", err)
	}
	if upgraded.Version != windowsACLJournalSchemaVersion || upgraded.OriginalSDDL != "D:" || len(upgraded.Owners) != 2 || !slices.Contains(upgraded.Aliases, `C:\SHORT~1\.claude`) {
		t.Fatalf("expected v1 upgraded cleanly to v2 preserving original baseline, got %+v", upgraded)
	}
}

func TestWindowsACLJournalLegacyV1MissingFileIDRefusesBlindMutation(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-legacy-v1-nofid")
	store := newWindowsACLJournalStore(journalDir)
	if err := os.MkdirAll(journalDir, 0o700); err != nil {
		t.Fatal(err)
	}

	legacyNoFIDPath := filepath.Join(journalDir, "legacy-v1-no-fid.json")
	legacyNoFIDJSON := `{"version":1,"canonical_path":"C:\\rh\\legacy.json","normalized_path":"c:\\rh\\legacy.json","is_dir":false,"has_file_id":false,"volume_serial_number":0,"file_index_high":0,"file_index_low":0,"orig_sddl":"D:","was_protected":false,"owner_pid":7100,"owner_create_time":12345}`
	if err := os.WriteFile(legacyNoFIDPath, []byte(legacyNoFIDJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := store.readEntryFile("legacy-v1-no-fid.json"); !errors.Is(err, errWindowsJournalLegacyV1MissingFileID) {
		t.Fatalf("readEntryFile(legacy v1 missing File-ID) = %v, want errWindowsJournalLegacyV1MissingFileID", err)
	}

	restoreCalled := false
	downgradeCalled := false
	summary, err := recoverWindowsACLJournalEntries(
		store,
		func(int, uint64) windowsProcessLiveness { return windowsProcessDead },
		nil,
		func(windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
			downgradeCalled = true
			return windowsACLRecoveryRestored, nil
		},
		func(windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
			restoreCalled = true
			return windowsACLRecoveryRestored, nil
		},
	)
	if restoreCalled || downgradeCalled {
		t.Fatal("recovery must refuse blind DACL mutation on legacy v1 entry missing NTFS File-ID")
	}
	if !errors.Is(err, errWindowsJournalLegacyV1MissingFileID) {
		t.Fatalf("recover err = %v, want wrapped errWindowsJournalLegacyV1MissingFileID", err)
	}
	if summary.MigrationRequired != 1 || summary.Failed != 1 {
		t.Fatalf("expected MigrationRequired=1 Failed=1, got %+v", summary)
	}
	if _, statErr := os.Stat(legacyNoFIDPath); statErr != nil {
		t.Fatalf("legacy v1 journal file should remain untouched for manual migration, stat err=%v", statErr)
	}
}

func TestWindowsACLJournalMissingUpgradeRollbackTaggedAndRecordAliasesErrors(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-missing-and-rb")
	store := newWindowsACLJournalStore(journalDir)

	ownerA := windowsACLLeaseJournalOwner{PID: 9001, CreationTime: 11111, InstanceID: "owner-a", Mode: "parent-pin"}
	ownerB := windowsACLLeaseJournalOwner{PID: 9002, CreationTime: 22222, InstanceID: "owner-b", Mode: "parent-pin"}
	alive := func(int, uint64) windowsProcessLiveness { return windowsProcessAlive }

	// P2-3: Missing journal entry during updateOwnerMode MUST fail explicitly
	// with errWindowsJournalMissing (wrapping os.ErrNotExist) and NEVER call applyFn.
	missingID := windowsACLJournalEntryID(0xBEEF, 0, 0x1)
	applyCalled := false
	_, err := store.updateOwnerMode(missingID, ownerA, windowsSealModeReadOnly, alive, func(windowsSealMode, string) (bool, error) {
		applyCalled = true
		return true, nil
	})
	if applyCalled {
		t.Fatal("updateOwnerMode must NEVER invoke applyFn when journal entry is missing")
	}
	if !errors.Is(err, errWindowsJournalMissing) || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("updateOwnerMode(missing ReadOnly) = %v, want errWindowsJournalMissing wrapping os.ErrNotExist", err)
	}

	// P2-6: recordAliases explicitly reports missing journal, alias count cap,
	// 64 KiB budget cap, and recoverable write failure.
	if aliasErr := store.recordAliases(missingID, `C:\alias\missing.txt`); !errors.Is(aliasErr, errWindowsJournalMissing) || !errors.Is(aliasErr, os.ErrNotExist) {
		t.Fatalf("recordAliases(missing) = %v, want errWindowsJournalMissing wrapping os.ErrNotExist", aliasErr)
	}

	capBase := windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\cap.txt`,
		NormalizedPath:     `c:\rh\cap.txt`,
		VolumeSerialNumber: 0xBEEF,
		FileIndexLow:       0x10,
		OriginalSDDL:       "D:",
	}
	capReg, err := store.registerOwner(capBase, ownerA, alive)
	if err != nil {
		t.Fatalf("registerOwner(capBase): %v", err)
	}
	fullAliases := make([]string, 0, maxWindowsACLJournalAliases)
	for i := range maxWindowsACLJournalAliases {
		fullAliases = append(fullAliases, `C:\alias\slot-`+strings.Repeat("a", i+1))
	}
	if err := store.recordAliases(capReg.entryID, fullAliases...); err != nil {
		t.Fatalf("recordAliases(exact cap %d): %v", maxWindowsACLJournalAliases, err)
	}
	if err := store.recordAliases(capReg.entryID, `C:\alias\overflow-33`); !errors.Is(err, errWindowsJournalAliasCapExceeded) {
		t.Fatalf("recordAliases(overflow 33rd alias) = %v, want errWindowsJournalAliasCapExceeded", err)
	}

	// P2-3: Checked alias merge in acquireOwnerAndApply rejects overflow past cap
	// instead of silently discarding aliases.
	capOverflowBase := capBase
	capOverflowBase.CanonicalPath = `C:\alias\second-owner-overflow`
	capOverflowBase.NormalizedPath = `c:\alias\second-owner-overflow`
	if _, err := store.acquireOwnerAndApply(capOverflowBase, ownerB, alive, windowsACLJournalAcquireHooks{}); !errors.Is(err, errWindowsJournalAliasCapExceeded) {
		t.Fatalf("acquireOwnerAndApply(alias overflow) = %v, want errWindowsJournalAliasCapExceeded", err)
	}

	// P2-4: Oversized journal files on disk (> 64 KiB, both at max+1 and >> max+1)
	// map deterministically to typed errWindowsJournalOversize.
	for _, tc := range []struct {
		name string
		size int
	}{
		{"exact-max-plus-1.json", maxWindowsACLLeaseJournalBytes + 1},
		{"well-over-max.json", maxWindowsACLLeaseJournalBytes + 512},
	} {
		if err := os.WriteFile(filepath.Join(journalDir, tc.name), []byte(strings.Repeat("x", tc.size)), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, readErr := store.readEntryFile(tc.name); !errors.Is(readErr, errWindowsJournalOversize) {
			t.Fatalf("readEntryFile(%s) = %v, want errWindowsJournalOversize", tc.name, readErr)
		}
	}

	// 64 KiB budget cap on recordAliases returns errWindowsJournalAliasCapExceeded + errWindowsJournalOversize.
	budgetBase := windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\budget.txt`,
		NormalizedPath:     `c:\rh\budget.txt`,
		VolumeSerialNumber: 0xBEEF,
		FileIndexLow:       0x11,
		OriginalSDDL:       "D:P" + strings.Repeat("(A;;FA;;;SY)", 4000),
	}
	budgetReg, err := store.registerOwner(budgetBase, ownerA, alive)
	if err != nil {
		t.Fatalf("registerOwner(budgetBase): %v", err)
	}
	hugeAlias := `C:\alias\` + strings.Repeat("z", 20000)
	if err := store.recordAliases(budgetReg.entryID, hugeAlias); !errors.Is(err, errWindowsJournalAliasCapExceeded) || !errors.Is(err, errWindowsJournalOversize) {
		t.Fatalf("recordAliases(64 KiB budget) = %v, want errWindowsJournalAliasCapExceeded wrapping errWindowsJournalOversize", err)
	}
	// Existing journal remains intact and readable after rejected budget overflow.
	if _, err := store.readEntryFile(budgetReg.filename); err != nil {
		t.Fatalf("budget journal corrupted after oversize alias rejection: %v", err)
	}

	// Recoverable I/O failure propagates errWindowsJournalWriteFailed cleanly.
	ioErr := errors.New("simulated alias disk busy")
	store.writeFn = func(string, []byte, bool) error { return ioErr }
	if err := store.recordAliases(budgetReg.entryID, `C:\alias\small.txt`); !errors.Is(err, errWindowsJournalWriteFailed) || !errors.Is(err, ioErr) {
		t.Fatalf("recordAliases(ioErr) = %v, want errWindowsJournalWriteFailed wrapping %v", err, ioErr)
	}
	store.writeFn = nil

	// P2-4: Rollback failures in acquireOwnerAndApply and updateOwnerMode MUST
	// wrap errWindowsJournalRollbackFailed so callers enqueue async convergence.
	base := windowsACLJournalEntry{
		CanonicalPath:      `C:\rh\.claude`,
		NormalizedPath:     `c:\rh\.claude`,
		IsDir:              true,
		VolumeSerialNumber: 0xBEEF,
		FileIndexLow:       0x2,
		OriginalSDDL:       "D:",
	}
	if _, err := store.registerOwner(base, ownerA, alive); err != nil {
		t.Fatalf("seed ownerA: %v", err)
	}
	applyErr := errors.New("simulated apply failure")
	rbWriteErr := errors.New("simulated rollback write failure")
	rbUnlinkErr := errors.New("simulated rollback unlink failure")
	rbDACLErr := errors.New("simulated rollback DACL restore failure")

	// (a) Multi-owner acquire rollback write fails -> errWindowsJournalRollbackFailed.
	writes := 0
	store.writeFn = func(path string, data []byte, _ bool) error {
		writes++
		if writes == 2 {
			return rbWriteErr
		}
		return os.WriteFile(path, data, 0o600)
	}
	_, err = store.acquireOwnerAndApply(base, ownerB, alive, windowsACLJournalAcquireHooks{
		applyInsideLockFn: func(windowsSealMode, windowsACLJournalEntry) error { return applyErr },
	})
	store.writeFn = nil
	if !errors.Is(err, applyErr) || !errors.Is(err, errWindowsJournalRollbackFailed) || !errors.Is(err, rbWriteErr) {
		t.Fatalf("multi-owner acquire rollback err = %v, want applyErr + errWindowsJournalRollbackFailed + rbWriteErr", err)
	}

	// (b) Sole-owner acquire rollback DACL restore fails (!shouldRemove) -> errWindowsJournalRollbackFailed.
	soleBase := base
	soleBase.FileIndexLow = 0x3
	_, err = store.acquireOwnerAndApply(soleBase, ownerA, alive, windowsACLJournalAcquireHooks{
		applyInsideLockFn: func(windowsSealMode, windowsACLJournalEntry) error { return applyErr },
		rollbackIfSoleOwnerFn: func(string, bool) (bool, error) {
			return false, rbDACLErr
		},
	})
	if !errors.Is(err, applyErr) || !errors.Is(err, errWindowsJournalRollbackFailed) || !errors.Is(err, rbDACLErr) {
		t.Fatalf("sole-owner DACL rollback err = %v, want applyErr + errWindowsJournalRollbackFailed + rbDACLErr", err)
	}

	// (c) Sole-owner acquire rollback unlink fails -> errWindowsJournalRollbackFailed + errWindowsJournalUnlinkFailed.
	soleBase2 := base
	soleBase2.FileIndexLow = 0x4
	store.removeFn = func(string) error { return rbUnlinkErr }
	_, err = store.acquireOwnerAndApply(soleBase2, ownerA, alive, windowsACLJournalAcquireHooks{
		applyInsideLockFn: func(windowsSealMode, windowsACLJournalEntry) error { return applyErr },
		rollbackIfSoleOwnerFn: func(string, bool) (bool, error) {
			return true, nil
		},
	})
	store.removeFn = nil
	if !errors.Is(err, applyErr) || !errors.Is(err, errWindowsJournalRollbackFailed) || !errors.Is(err, errWindowsJournalUnlinkFailed) || !errors.Is(err, rbUnlinkErr) {
		t.Fatalf("sole-owner unlink rollback err = %v, want applyErr + errWindowsJournalRollbackFailed + errWindowsJournalUnlinkFailed", err)
	}

	// (d) updateOwnerMode ReadOnly upgrade rollback write fails -> errWindowsJournalRollbackFailed.
	writes = 0
	store.writeFn = func(path string, data []byte, _ bool) error {
		writes++
		if writes == 2 {
			return rbWriteErr
		}
		return os.WriteFile(path, data, 0o600)
	}
	_, err = store.updateOwnerMode(base.entryID(), ownerA, windowsSealModeReadOnly, alive, func(windowsSealMode, string) (bool, error) {
		return false, applyErr
	})
	store.writeFn = nil
	if !errors.Is(err, applyErr) || !errors.Is(err, errWindowsJournalRollbackFailed) || !errors.Is(err, rbWriteErr) {
		t.Fatalf("updateOwnerMode rollback err = %v, want applyErr + errWindowsJournalRollbackFailed + rbWriteErr", err)
	}
}

func TestWindowsACLJournalSchemaAliasCapAndTerminalClassification(t *testing.T) {
	t.Parallel()

	// Verify shared terminal error classification and transition action enum.
	if windowsTransitionTerminalBlock == windowsTransitionScheduleRetry {
		t.Fatal("windowsTransitionTerminalBlock must be distinct from windowsTransitionScheduleRetry")
	}
	for _, termErr := range []error{
		errWindowsJournalOversize,
		errWindowsJournalAliasCapExceeded,
		errWindowsJournalLegacyV1MissingFileID,
	} {
		if !isTerminalWindowsJournalError(termErr) {
			t.Fatalf("expected isTerminalWindowsJournalError(%v) == true", termErr)
		}
	}
	for _, nonTermErr := range []error{
		nil,
		errWindowsJournalWriteFailed,
		errWindowsJournalUnlinkFailed,
		errWindowsJournalMissing,
		errors.New("transient io error"),
	} {
		if isTerminalWindowsJournalError(nonTermErr) {
			t.Fatalf("expected isTerminalWindowsJournalError(%v) == false", nonTermErr)
		}
	}

	overflowAliases := make([]string, 0, maxWindowsACLJournalAliases+1)
	for i := range maxWindowsACLJournalAliases + 1 {
		overflowAliases = append(overflowAliases, `C:\cap-parse\`+strings.Repeat("x", i+1))
	}

	// Both v1 and v2 schema decode MUST reject > maxWindowsACLJournalAliases
	// with errWindowsJournalAliasCapExceeded.
	for _, tc := range []struct {
		name    string
		version int
	}{
		{name: "v1", version: windowsACLJournalSchemaVersionV1},
		{name: "v2", version: windowsACLJournalSchemaVersion},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entry := windowsACLJournalEntry{
				Version:            tc.version,
				CanonicalPath:      `C:\rh\settings.json`,
				NormalizedPath:     `c:\rh\settings.json`,
				Aliases:            overflowAliases,
				VolumeSerialNumber: 0xAA11,
				FileIndexLow:       0x77,
				OriginalSDDL:       "D:",
				Owners: []windowsACLLeaseJournalOwner{{
					PID:          1234,
					CreationTime: 5678,
					InstanceID:   "inst-cap",
					Mode:         windowsSealModeReadOnly.String(),
				}},
			}
			raw, err := json.Marshal(entry)
			if err != nil {
				t.Fatalf("json.Marshal(%s): %v", tc.name, err)
			}
			if _, err := parseWindowsACLJournalEntry(raw); !errors.Is(err, errWindowsJournalAliasCapExceeded) {
				t.Fatalf("parseWindowsACLJournalEntry(%s) err = %v, want errWindowsJournalAliasCapExceeded", tc.name, err)
			}
			if tc.version == windowsACLJournalSchemaVersion {
				if _, err := marshalWindowsACLJournalEntry(entry); !errors.Is(err, errWindowsJournalAliasCapExceeded) {
					t.Fatalf("marshalWindowsACLJournalEntry(v2) err = %v, want errWindowsJournalAliasCapExceeded", err)
				}
			}
		})
	}
}
